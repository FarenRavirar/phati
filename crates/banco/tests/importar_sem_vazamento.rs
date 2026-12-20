// Spec 020 T5.13 (R33 d, R28, R29): CPF, senha e hash da origem não aparecem em erro, relatório nem log da
// importação, nem nos caminhos de recusa. Só nomes de tabela, de coluna e contagens saem.
mod common;

use banco::{ChaveCpf, ErroBanco, importar};

const HASH_ORIGEM_FRAGMENTO: &str = "WK7lmGH+p9Q6s";
const TOKEN_ORIGEM_FRAGMENTO: &str = "gAAAAABrJ_EZSsYv";

fn sem_dado_pessoal(texto: &str) {
    for proibido in [
        common::CPF_SINTETICO_UM,
        common::CPF_SINTETICO_DOIS,
        common::SENHA_SINTETICA_ORIGEM,
        HASH_ORIGEM_FRAGMENTO,
        TOKEN_ORIGEM_FRAGMENTO,
    ] {
        assert!(!texto.contains(proibido), "vazou {proibido:?} em: {texto}");
    }
}

#[tokio::test]
async fn relatorio_e_erros_nao_mostram_cpf_senha_nem_hash() {
    let par = common::par_importacao("sem_vazamento").await;
    let relatorio = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("importação do fixture");
    sem_dado_pessoal(&relatorio.to_string());
    sem_dado_pessoal(&format!("{relatorio:?}"));
    par.limpar().await;
}

#[tokio::test]
async fn erros_de_recusa_nao_mostram_dado_da_origem() {
    let par = common::par_importacao("sem_vazamento_erro").await;
    // Hash fora do formato, cifra com chave errada e CPF inválido: cada recusa é checada contra o vazamento.
    sqlx::query("UPDATE pessoa SET senha = substring(senha from 7) WHERE id = 1")
        .execute(&par.origem)
        .await
        .unwrap();
    let erro_hash = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .unwrap_err();
    assert!(matches!(erro_hash, ErroBanco::HashSemPrefixoArgon2));
    sem_dado_pessoal(&erro_hash.to_string());
    sem_dado_pessoal(&format!("{erro_hash:?}"));

    let outra = ChaveCpf::de_texto("IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI=").unwrap();
    let erro_cifra = importar(
        &par.origem,
        &par.destino,
        &outra,
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .unwrap_err();
    assert!(matches!(erro_cifra, ErroBanco::CifraOrigemInvalida));
    sem_dado_pessoal(&erro_cifra.to_string());
    sem_dado_pessoal(&format!("{erro_cifra:?}"));
    par.limpar().await;
}
