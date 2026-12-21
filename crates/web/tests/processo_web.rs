mod common;

use std::{process::Stdio, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const PEDIDO_SAUDE: &[u8] = b"GET /saude HTTP/1.1\r\nHost: teste\r\nConnection: close\r\n\r\n";

async fn consultar_saude<S>(conexao: &mut S) -> Result<Vec<u8>, String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    conexao
        .write_all(PEDIDO_SAUDE)
        .await
        .map_err(|erro| format!("falha ao escrever pedido /saude: {erro}"))?;
    let mut bytes = Vec::new();
    conexao
        .read_to_end(&mut bytes)
        .await
        .map_err(|erro| format!("falha ao ler resposta /saude: {erro}"))?;
    Ok(bytes)
}

async fn aguardar_resposta_saude(porta: u16) -> (bool, String, Option<String>) {
    for _ in 0..120 {
        if let Ok(mut conexao) = tokio::net::TcpStream::connect(("127.0.0.1", porta)).await {
            return match consultar_saude(&mut conexao).await {
                Ok(bytes) => (true, String::from_utf8_lossy(&bytes).into_owned(), None),
                Err(erro) => (false, String::new(), Some(erro)),
            };
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    (false, String::new(), None)
}

fn comando_web(url: &str, porta: u16) -> tokio::process::Command {
    let mut comando = tokio::process::Command::new(env!("CARGO_BIN_EXE_web"));
    comando.env_clear();
    common::banco_apoio::preservar_perfil(&mut comando);
    comando
        .env("DATABASE_URL", url)
        .env("PHATI_PORTA", porta.to_string())
        .env("PHATI_CHAVE_CPF", common::banco_apoio::chave_cpf_teste());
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
            .await
            .expect("executa binário web");
        drop(ocupada);

        let mut comando = comando_web(&url, porta);
        comando.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut filho = comando.spawn().expect("sobe binário web");

        let (abriu, resposta, erro_verificacao) = aguardar_resposta_saude(porta).await;
        let _ = filho.kill().await;
        let saida = filho.wait_with_output().await.expect("aguarda binário web");
        if let Some(erro) = erro_verificacao {
            panic!("{erro}");
        }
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

struct FalhaIo {
    falha_escrita: bool,
}

impl AsyncWrite for FalhaIo {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        if self.falha_escrita {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "escrita sintetica",
            )));
        }
        std::task::Poll::Ready(Ok(buf.len()))
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Ok(()))
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Ok(()))
    }
}

impl AsyncRead for FalhaIo {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
        _buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "leitura sintetica",
        )))
    }
}

#[tokio::test]
async fn falhas_de_escrita_e_leitura_viram_erro_resultado_sem_panico() {
    let mut escrita = FalhaIo {
        falha_escrita: true,
    };
    let erro = consultar_saude(&mut escrita)
        .await
        .expect_err("falha de escrita deveria virar erro");
    assert!(erro.contains("escrever"), "{erro}");

    let mut leitura = FalhaIo {
        falha_escrita: false,
    };
    let erro = consultar_saude(&mut leitura)
        .await
        .expect_err("falha de leitura deveria virar erro");
    assert!(erro.contains("ler"), "{erro}");
}
