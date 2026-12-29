// Listagem de pessoas com o papel app (não o superusuário de teste): `banco::pessoas::listar` precisa de
// `app.convida_na_empresa` (migração 0021), que o papel app só executa por GRANT, e do nome da empresa lido pela
// função SECURITY DEFINER do alcance (0021), porque a RLS de `app.empresa` depende de `ver`. Caso feliz do administrador
// (Lista) ao lado dos infelizes: técnico sem a ação (SemAlcance), pessoa sem vínculo e empresa inexistente (SemAcesso).
// Mutação: remover o `GRANT EXECUTE ON FUNCTION app.de_plataforma_de_quem(), app.convida_na_empresa(bigint) TO app` da
// 0021 faz o teste do administrador falhar (erro 42501 do papel app). Dados sintéticos (common::montar).
mod common;

use banco::pessoas::{Resposta, listar};
use common::{cargo_proprio, conceder, convidador, montar, nova_pessoa, segredo};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;

// Pool em que cada conexão faz `SET ROLE app`: o mesmo papel que o servidor usa nas consultas.
async fn pool_como_app() -> PgPool {
    let url = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    PgPoolOptions::new()
        .max_connections(2)
        .after_connect(|conexao, _| {
            Box::pin(async move {
                sqlx::query("SET ROLE app").execute(&mut *conexao).await?;
                Ok(())
            })
        })
        .connect(&url)
        .await
        .expect("conecta como papel app")
}

#[tokio::test]
async fn administrador_lista_pessoas_com_o_papel_app() {
    let (pool, e, _tec) = montar().await;
    let app = pool_como_app().await;
    let s = segredo(&pool).await;
    let resposta = listar(&app, e.admin, e.id, None, 1, 25, &s)
        .await
        .expect("listagem como app sem erro de banco (convida_na_empresa com GRANT)");
    match resposta {
        Resposta::Lista(lista) => assert!(
            lista.itens.iter().any(|item| item.id == e.admin),
            "o administrador aparece na própria lista"
        ),
        outra => panic!("esperava lista como app, veio {outra:?}"),
    }
}

#[tokio::test]
async fn tecnico_sem_acao_de_pessoas_recebe_sem_alcance_como_app() {
    let (pool, e, _tec) = montar().await;
    let app = pool_como_app().await;
    let s = segredo(&pool).await;
    let tecnico = convidador(&pool, &e, "tecnico").await;
    let resposta = listar(&app, tecnico, e.id, None, 1, 25, &s)
        .await
        .expect("listagem como app sem erro de banco");
    assert_eq!(resposta, Resposta::SemAlcance);
}

#[tokio::test]
async fn pessoa_sem_vinculo_e_empresa_inexistente_recebem_sem_acesso_como_app() {
    let (pool, e, _tec) = montar().await;
    let app = pool_como_app().await;
    let s = segredo(&pool).await;
    let sem_vinculo = nova_pessoa(&pool, false, None).await;
    let r1 = listar(&app, sem_vinculo, e.id, None, 1, 25, &s)
        .await
        .expect("listagem como app sem erro de banco");
    assert_eq!(r1, Resposta::SemAcesso);
    let r2 = listar(&app, e.admin, 987_654_321, None, 1, 25, &s)
        .await
        .expect("listagem de empresa inexistente como app sem erro de banco");
    assert_eq!(r2, Resposta::SemAcesso);
}

// Regressão (papel app, RLS ligada): convidante sem `ver`, com `convidar_pessoa` só numa sub-área, lista pessoas com o
// nome da empresa, em vez de 404 (`SemAcesso`) por a RLS de `app.empresa` esconder a linha.
#[tokio::test]
async fn convidante_de_sub_area_sem_ver_le_o_nome_da_empresa_como_app() {
    let (pool, e, _tec) = montar().await;
    let app = pool_como_app().await;
    let s = segredo(&pool).await;
    let nome_empresa: String = sqlx::query_scalar("SELECT nome FROM app.empresa WHERE id = $1")
        .bind(e.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let sub: i64 = sqlx::query_scalar(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, nome) VALUES ($1, $2, 'Sub-área Norte') RETURNING id",
    )
    .bind(e.id)
    .bind(e.fazenda_a)
    .fetch_one(&pool)
    .await
    .unwrap();
    let cargo = cargo_proprio(&pool, e.id, "curador", &["convidar_pessoa"]).await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    sqlx::query(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(pessoa)
    .bind(e.id)
    .bind(e.fazenda_a)
    .bind(sub)
    .bind(cargo)
    .execute(&pool)
    .await
    .unwrap();
    match listar(&app, pessoa, e.id, None, 1, 25, &s)
        .await
        .expect("listagem como app sem erro de banco")
    {
        Resposta::Lista(lista) => {
            assert_eq!(lista.empresa_nome, nome_empresa);
            assert!(lista.pode_convidar);
        }
        outra => panic!("esperava lista com o nome da empresa, veio {outra:?}"),
    }
}

// Regressão (papel app, RLS ligada): convidante sem `ver`, com `convidar_pessoa` numa fazenda, também recebe a lista e o
// nome da empresa (antes a leitura direta de `app.empresa` devolvia zero linha e virava 404).
#[tokio::test]
async fn convidante_sem_ver_le_o_nome_da_empresa_como_app() {
    let (pool, e, _tec) = montar().await;
    let app = pool_como_app().await;
    let s = segredo(&pool).await;
    let nome_empresa: String = sqlx::query_scalar("SELECT nome FROM app.empresa WHERE id = $1")
        .bind(e.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let cargo = cargo_proprio(&pool, e.id, "tecnico", &["convidar_pessoa"]).await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, cargo, e.id, Some(e.fazenda_a), &[]).await;
    match listar(&app, pessoa, e.id, None, 1, 25, &s)
        .await
        .expect("listagem como app sem erro de banco")
    {
        Resposta::Lista(lista) => {
            assert_eq!(lista.empresa_nome, nome_empresa);
            assert!(lista.pode_convidar);
        }
        outra => panic!("esperava lista com o nome da empresa, veio {outra:?}"),
    }
}
