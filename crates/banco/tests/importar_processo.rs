// Spec 020 T5.13 (R33): o comando `banco importar` sai com rc 0 e `importar_ok` no caminho feliz; nas recusas sai
// com rc diferente de 0 e o stderr traz só o nome da variante, sem CPF, senha nem hash da origem. Dados sintéticos.
mod common;

use base64::{Engine as _, engine::general_purpose::URL_SAFE};

async fn rodar_importar(
    url_origem: Option<&str>,
    url_destino: &str,
    chave_origem: Option<&str>,
) -> std::process::Output {
    let mut comando = tokio::process::Command::new(env!("CARGO_BIN_EXE_banco"));
    comando.arg("importar").env_clear();
    common::preservar_perfil(&mut comando);
    common::aplicar_dono(&mut comando, url_destino);
    comando
        .env(banco::VARIAVEL_CHAVE_CPF, common::chave_cpf_teste())
        .env(
            "PHATI_SEGREDO_RLS",
            URL_SAFE.encode(common::segredo_teste()),
        );
    if let Some(url) = url_origem {
        comando.env(banco::importar::VARIAVEL_URL_ORIGEM, url);
    }
    if let Some(chave) = chave_origem {
        comando.env(banco::importar::VARIAVEL_CHAVE_CPF_ORIGEM, chave);
    }
    comando.output().await.expect("executa o binário banco")
}

fn sem_dado_pessoal(texto: &[u8]) {
    let texto = String::from_utf8_lossy(texto);
    for proibido in [
        common::CPF_SINTETICO_UM,
        common::CPF_SINTETICO_DOIS,
        common::SENHA_SINTETICA_ORIGEM,
    ] {
        assert!(!texto.contains(proibido), "vazou {proibido:?} em: {texto}");
    }
}

#[tokio::test]
async fn importar_com_ambiente_completo_sai_zero_com_importar_ok() {
    let par = common::par_importacao("processo_ok").await;
    let url_origem = common::url_com_banco(&par.base, &par.origem_nome);
    let url_destino = common::url_com_banco(&par.base, &par.destino_nome);
    let chave = common::chave_cpf_origem_teste();
    let saida = rodar_importar(Some(&url_origem), &url_destino, Some(&chave)).await;
    sem_dado_pessoal(&saida.stderr);
    assert!(
        saida.status.success(),
        "rc {:?}: {}",
        saida.status.code(),
        String::from_utf8_lossy(&saida.stderr)
    );
    assert!(String::from_utf8_lossy(&saida.stdout).contains("importar_ok"));
    par.limpar().await;
}

#[tokio::test]
async fn importar_sem_url_da_origem_sai_com_rc_diferente_de_zero() {
    let par = common::par_importacao("processo_sem_url").await;
    let url_destino = common::url_com_banco(&par.base, &par.destino_nome);
    let chave = common::chave_cpf_origem_teste();
    let saida = rodar_importar(None, &url_destino, Some(&chave)).await;
    assert!(
        !saida.status.success(),
        "sem URL da origem não pode dar certo"
    );
    let erro = String::from_utf8_lossy(&saida.stderr);
    assert!(erro.contains("ImportacaoVariavelAusente"), "stderr: {erro}");
    sem_dado_pessoal(&saida.stderr);
    par.limpar().await;
}

#[tokio::test]
async fn importar_sobre_destino_com_semente_sai_com_rc_diferente_de_zero() {
    let par = common::par_importacao("processo_destino").await;
    sqlx::query("INSERT INTO app.pessoa (cpf, cpf_busca, senha_hash) VALUES ('semente', 'semente-busca', 'hash')")
        .execute(&par.destino)
        .await
        .unwrap();
    let url_origem = common::url_com_banco(&par.base, &par.origem_nome);
    let url_destino = common::url_com_banco(&par.base, &par.destino_nome);
    let chave = common::chave_cpf_origem_teste();
    let saida = rodar_importar(Some(&url_origem), &url_destino, Some(&chave)).await;
    assert!(
        !saida.status.success(),
        "destino não vazio não pode importar"
    );
    let erro = String::from_utf8_lossy(&saida.stderr);
    assert!(erro.contains("DestinoNaoVazio"), "stderr: {erro}");
    sem_dado_pessoal(&saida.stderr);
    par.limpar().await;
}
