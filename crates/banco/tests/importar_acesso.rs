// Spec 020 T5.14 (R33 f, R3, R10, R14): a importação exige contexto de plataforma assinado (sem ele grava zero);
// depois da importação, a pessoa comum só enxerga a própria empresa e o papel app sem contexto não vê nada.
mod common;

use banco::{ErroBanco, escopo_da_pessoa, importar_com_plataforma, transacao_com_contexto};
use sqlx::PgPool;

async fn id_pessoa(pool: &PgPool, cpf: &str) -> i64 {
    sqlx::query_scalar("SELECT id FROM app.pessoa WHERE cpf_busca = $1")
        .bind(common::chave_teste().busca(cpf))
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn nomes_de_empresas_como_app(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>) -> Vec<String> {
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut **tx)
        .await
        .unwrap();
    sqlx::query_scalar("SELECT nome FROM app.empresa ORDER BY id")
        .fetch_all(&mut **tx)
        .await
        .unwrap()
}

#[tokio::test]
async fn sem_contexto_de_plataforma_grava_zero() {
    let par = common::par_importacao("sem_plataforma").await;
    for plataforma in ["", "0"] {
        let erro = importar_com_plataforma(
            &par.origem,
            &par.destino,
            &par.chave_origem(),
            &common::chave_teste(),
            &common::SEGREDO_RLS_TESTE,
            plataforma,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(erro, ErroBanco::ImportacaoContextoAusente),
            "plataforma {plataforma:?}: {erro}"
        );
    }
    let linhas: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM app.pessoa) + (SELECT count(*) FROM app.empresa) + (SELECT count(*) FROM app.importacao_origem)",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert_eq!(linhas, 0, "sem contexto de plataforma, nada gravado");
    par.limpar().await;
}

#[tokio::test]
async fn pessoa_comum_ve_so_a_propria_empresa_depois_da_importacao() {
    let par = common::par_importacao("pessoa_comum").await;
    banco::importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("importação do fixture");
    let dois = id_pessoa(&par.destino, common::CPF_SINTETICO_DOIS).await;
    let escopo = escopo_da_pessoa(&par.destino, dois, &common::SEGREDO_RLS_TESTE)
        .await
        .expect("escopo da pessoa comum");
    let mut tx = transacao_com_contexto(
        &par.destino,
        dois,
        "",
        &escopo.empresas,
        &escopo.empresas_de_fazendas,
        &escopo.fazendas,
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("contexto da pessoa comum");
    let visiveis = nomes_de_empresas_como_app(&mut tx).await;
    assert_eq!(
        visiveis,
        vec!["Empresa Sintetica Dois".to_owned()],
        "só a própria empresa"
    );
    tx.rollback().await.unwrap();
    par.limpar().await;
}

#[tokio::test]
async fn administrador_de_plataforma_ve_todas_as_empresas_importadas() {
    // Paridade com o Django (T5.14, R33 f): o Administrador de plataforma vê todas as empresas, com ou sem
    // concessão própria. A cláusula está em `app.autorizado` (0003), com contexto assinado e flag ativa.
    let par = common::par_importacao("admin_plataforma").await;
    banco::importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("importação do fixture");
    let admin = id_pessoa(&par.destino, common::CPF_SINTETICO_UM).await;
    let mut tx = transacao_com_contexto(
        &par.destino,
        admin,
        "1",
        "",
        "",
        "",
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("contexto de plataforma assinado");
    let visiveis = nomes_de_empresas_como_app(&mut tx).await;
    assert_eq!(
        visiveis,
        vec![
            "Empresa Sintetica Um".to_owned(),
            "Empresa Sintetica Dois".to_owned()
        ]
    );
    tx.rollback().await.unwrap();
    par.limpar().await;
}

#[tokio::test]
async fn papel_app_sem_contexto_ve_zero_empresas() {
    let par = common::par_importacao("app_sem_contexto").await;
    banco::importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("importação do fixture");
    let mut conexao = par.destino.acquire().await.unwrap();
    sqlx::query("SET ROLE app")
        .execute(&mut *conexao)
        .await
        .unwrap();
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM app.empresa")
        .fetch_one(&mut *conexao)
        .await
        .unwrap();
    assert_eq!(total, 0, "sem contexto assinado a RLS devolve zero linhas");
    drop(conexao);
    par.limpar().await;
}
