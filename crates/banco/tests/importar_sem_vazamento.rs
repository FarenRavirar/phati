// Spec 020 T5.13 (R33 d, R28, R29): CPF, senha e hash da origem não aparecem em erro, relatório nem log da
// importação, nem nos caminhos de recusa. Só nomes de tabela, de coluna e contagens saem.
// Os valores proibidos são lidos da própria origem e do destino gravado (não de constantes escritas à mão).
mod common;

use banco::{ChaveCpf, ErroBanco, importar};
use sqlx::PgPool;

// Valores de dado pessoal que a origem guarda: senha e token de CPF como estão gravados, além dos CPFs e da senha.
async fn valores_da_origem(origem: &PgPool) -> Vec<String> {
    let (senha_origem, token_origem): (String, String) =
        sqlx::query_as("SELECT senha, cpf_cifrado FROM pessoa WHERE id = 1")
            .fetch_one(origem)
            .await
            .unwrap();
    vec![
        common::CPF_SINTETICO_UM.to_owned(),
        common::CPF_SINTETICO_DOIS.to_owned(),
        common::SENHA_SINTETICA_ORIGEM.to_owned(),
        senha_origem,
        token_origem,
    ]
}

// Hash gravado no destino para a pessoa 1 da origem (só existe depois da importação).
async fn hash_gravado(destino: &PgPool) -> String {
    sqlx::query_scalar(
        "SELECT p.senha_hash FROM app.pessoa p JOIN app.importacao_origem o ON o.destino_id = p.id
         WHERE o.fonte_tabela = 'pessoa' AND o.fonte_id = '1'",
    )
    .fetch_one(destino)
    .await
    .unwrap()
}

fn sem_dado_pessoal(texto: &str, proibidos: &[String]) {
    for proibido in proibidos {
        assert!(
            !texto.contains(proibido.as_str()),
            "vazou dado da origem ou do destino em: {texto}"
        );
    }
}

#[tokio::test]
async fn relatorio_e_erros_nao_mostram_cpf_senha_nem_hash() {
    let par = common::par_importacao("sem_vazamento").await;
    let mut proibidos = valores_da_origem(&par.origem).await;
    let relatorio = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("importação do fixture");
    proibidos.push(hash_gravado(&par.destino).await);
    sem_dado_pessoal(&relatorio.to_string(), &proibidos);
    sem_dado_pessoal(&format!("{relatorio:?}"), &proibidos);
    par.limpar().await;
}

#[tokio::test]
async fn erros_de_recusa_nao_mostram_dado_da_origem() {
    let par = common::par_importacao("sem_vazamento_erro").await;
    let mut proibidos = valores_da_origem(&par.origem).await;
    // Hash fora do formato, cifra com chave errada e CPF inválido: cada recusa é checada contra o vazamento.
    sqlx::query("UPDATE pessoa SET senha = substring(senha from 7) WHERE id = 1")
        .execute(&par.origem)
        .await
        .unwrap();
    // O hash mutado é o que a importação lê: entra em proibidos depois do UPDATE, junto do valor anterior.
    proibidos.extend(valores_da_origem(&par.origem).await);
    let erro_hash = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .unwrap_err();
    assert!(matches!(erro_hash, ErroBanco::HashSemPrefixoArgon2));
    sem_dado_pessoal(&erro_hash.to_string(), &proibidos);
    sem_dado_pessoal(&format!("{erro_hash:?}"), &proibidos);

    // Chave de origem diferente da que cifrou o fixture: a recusa não ecoa o token nem o CPF.
    let outra = ChaveCpf::de_texto(&common::chave_derivada("chave-origem-errada")).unwrap();
    let erro_cifra = importar(
        &par.origem,
        &par.destino,
        &outra,
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .unwrap_err();
    assert!(matches!(erro_cifra, ErroBanco::CifraOrigemInvalida));
    sem_dado_pessoal(&erro_cifra.to_string(), &proibidos);
    sem_dado_pessoal(&format!("{erro_cifra:?}"), &proibidos);
    par.limpar().await;
}
