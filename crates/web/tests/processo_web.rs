mod common;

use std::{process::Stdio, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn comando_web(url: &str, porta: u16) -> std::process::Command {
    let mut comando = std::process::Command::new(env!("CARGO_BIN_EXE_web"));
    comando.env_clear();
    common::preservar_perfil_std(&mut comando);
    comando
        .env("DATABASE_URL", url)
        .env("PHATI_PORTA", porta.to_string())
        .env("PHATI_CHAVE_CPF", common::banco_apoio::CHAVE_CPF_TESTE);
    comando
}

// Sobe o binário de produção num banco isolado: cobre main, instalar_log_global e o servidor
// real no mesmo caminho do deploy. Primeiro com a porta ocupada (sai normalmente, então o
// perfil de cobertura do cargo-llvm-cov é gravado); depois serve /saude no caminho feliz.
// A verificação roda em tarefa separada: se falhar, a limpeza do banco acontece antes de
// propagar a falha (nenhum assert antes da limpeza).
#[tokio::test]
async fn binario_web_instala_log_sobe_serve_saude_e_encerra() {
    let (pool, base, nome) = common::banco_isolado().await;
    let url = common::url_com_banco(&base, &nome);

    let ocupada = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("porta livre");
    let porta = ocupada.local_addr().expect("endereço local").port();

    let verificacao = tokio::spawn(async move {
        let falha = comando_web(&url, porta)
            .output()
            .expect("executa binário web");
        drop(ocupada);

        let mut comando = comando_web(&url, porta);
        comando.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut filho = comando.spawn().expect("sobe binário web");

        let mut resposta = String::new();
        let mut abriu = false;
        for _ in 0..120 {
            if let Ok(mut conexao) = tokio::net::TcpStream::connect(("127.0.0.1", porta)).await {
                conexao
                    .write_all(b"GET /saude HTTP/1.1\r\nHost: teste\r\nConnection: close\r\n\r\n")
                    .await
                    .unwrap();
                let mut bytes = Vec::new();
                conexao.read_to_end(&mut bytes).await.unwrap();
                resposta = String::from_utf8_lossy(&bytes).into_owned();
                abriu = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let _ = filho.kill();
        let saida = filho.wait_with_output().expect("aguarda binário web");
        (falha, abriu, resposta, saida)
    });
    let resultado = verificacao.await;

    common::limpar(&base, &nome).await;
    pool.close().await;

    let (falha, abriu, resposta, saida) = match resultado {
        Ok(valor) => valor,
        Err(falha) => match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação do processo web cancelada: {cancelada}"),
        },
    };

    assert!(
        !falha.status.success(),
        "binário deveria falhar na porta ocupada"
    );
    assert!(
        String::from_utf8_lossy(&falha.stderr).contains("AddrInUse"),
        "stderr: {}",
        String::from_utf8_lossy(&falha.stderr)
    );
    assert!(
        abriu,
        "binário web não abriu a porta {porta}: status={:?} stderr={}",
        saida.status,
        String::from_utf8_lossy(&saida.stderr)
    );
    assert!(resposta.starts_with("HTTP/1.1 200"), "{resposta}");
    assert!(resposta.ends_with("ok"), "{resposta}");
}
