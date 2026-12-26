//! Migração 0009 aplicada pelo papel dono (NOSUPERUSER NOBYPASSRLS, como `servidor/banco/papeis.sql`) sobre semente antiga.
//! O reparo de nível (`UPDATE app.sub_area`, com FORCE RLS e sem BYPASSRLS no dono) precisa alcançar todas as linhas, senão
//! a constraint `sub_area_raiz_sem_pai` falha. Os outros testes de banco rodam como superusuário e não pegavam isto.
//! Banco próprio (`mig0009_<pid>`), criado e removido aqui; o papel dono é só deste teste.
mod common;

use std::borrow::Cow;

use sqlx::PgPool;

const DONO: &str = "dono_migracao_teste";

/// Troca o nome do banco da URL. O nome é o último segmento do caminho antes da query (`?host=/var/run/...`), que pode ter `/`.
fn url_do_banco(base: &str, nome: &str) -> String {
    let (caminho, query) = match base.split_once('?') {
        Some((caminho, query)) => (caminho, Some(query)),
        None => (base, None),
    };
    let (prefixo, _) = caminho.rsplit_once('/').expect("URL com nome de banco");
    match query {
        Some(query) => format!("{prefixo}/{nome}?{query}"),
        None => format!("{prefixo}/{nome}"),
    }
}

#[test]
fn url_do_banco_troca_so_o_nome_mesmo_com_barra_na_query() {
    assert_eq!(
        url_do_banco(
            "postgres://usuario@host:5432/base?host=/var/run/postgresql",
            "mig"
        ),
        "postgres://usuario@host:5432/mig?host=/var/run/postgresql"
    );
    assert_eq!(
        url_do_banco("postgres://usuario@host:5432/base", "mig"),
        "postgres://usuario@host:5432/mig"
    );
    // Barra no caminho do certificado (sslrootcert) não pode virar o nome do banco.
    assert_eq!(
        url_do_banco(
            "postgres://usuario@localhost/phati?sslrootcert=/tmp/ca-sintetica.pem",
            "postgres"
        ),
        "postgres://usuario@localhost/postgres?sslrootcert=/tmp/ca-sintetica.pem"
    );
}

/// Semente antiga: filhas e netas gravadas com nível 1 (coluna omitida), como o seed anterior à 0009.
async fn semear_legado(su: &PgPool) {
    sqlx::query("INSERT INTO app.empresa (id, nome) VALUES (10, 'Empresa Sintetica Migracao')")
        .execute(su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (20, 10, 'Fazenda Sintetica Migracao')",
    )
    .execute(su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES
            (9301, 10, 20, NULL, 'Raiz legada', 1),
            (9302, 10, 20, 9301, 'Filha legada', 1),
            (9303, 10, 20, 9302, 'Neta legada', 1)",
    )
    .execute(su)
    .await
    .unwrap();
}

/// Aplica as migrações 0001 a 0008 pelo dono (o runner de produção).
async fn aplicar_ate_0008(dono: &mut sqlx::PgConnection) {
    let migracoes = sqlx::migrate!();
    let mut ate_0008 = sqlx::migrate!();
    ate_0008.migrations = Cow::Owned(
        migracoes
            .iter()
            .filter(|m| m.version < 9)
            .cloned()
            .collect(),
    );
    ate_0008
        .run(&mut *dono)
        .await
        .expect("0001 a 0008 aplicadas pelo dono");
}

/// Aplica só a 0009 pelo dono, sobre a semente antiga.
async fn rodar_0009(dono: &mut sqlx::PgConnection) -> Result<(), sqlx::migrate::MigrateError> {
    // A 0009 do disco termina com RESET ROLE: o papel volta à sessão. Reafirma o dono antes de rodar, para o teste
    // provar o recurso da 0009 como dono (sem isso passa como superusuário).
    common::reafirmar_dono(&mut *dono, DONO).await;
    let migracoes = sqlx::migrate!();
    let mut so_0009 = sqlx::migrate!();
    so_0009.migrations = Cow::Owned(
        migracoes
            .iter()
            .filter(|m| m.version == 9)
            .cloned()
            .collect(),
    );
    so_0009.set_ignore_missing(true);
    so_0009.run(&mut *dono).await
}

async fn aplicar_0009(dono: &mut sqlx::PgConnection) {
    rodar_0009(&mut *dono)
        .await
        .expect("0009 aplicada pelo dono repara o nível da semente antiga");
}

async fn descartar(admin: &PgPool, nome: &str) {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "DROP DATABASE \"{nome}\" WITH (FORCE)"
    )))
    .execute(admin)
    .await
    .unwrap();
}

#[tokio::test]
async fn migracao_0009_pelo_dono_repara_nivel_de_semente_antiga() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0009_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;
    let mut conexao = common::conexao_do_dono(&dono, DONO).await;

    aplicar_ate_0008(&mut conexao).await;

    semear_legado(&su).await;

    aplicar_0009(&mut conexao).await;

    let niveis: Vec<(i64, i32)> = sqlx::query_as(
        "SELECT id, nivel FROM app.sub_area WHERE id IN (9301, 9302, 9303) ORDER BY id",
    )
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(niveis, vec![(9301, 1), (9302, 2), (9303, 3)]);

    drop(conexao);
    dono.close().await;
    su.close().await;
    descartar(&admin, &nome).await;
}

#[tokio::test]
async fn ciclo_em_pai_id_recusa_a_0009_sem_laco_infinito() {
    // Caminho infeliz: pai_id em ciclo (A pai de B e B pai de A). Sem o limite, o reparo de nível nunca terminaria.
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0009c_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;
    let mut conexao = common::conexao_do_dono(&dono, DONO).await;

    aplicar_ate_0008(&mut conexao).await;
    sqlx::query("INSERT INTO app.empresa (id, nome) VALUES (10, 'Empresa Sintetica Ciclo')")
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (20, 10, 'Fazenda Sintetica Ciclo')",
    )
    .execute(&su)
    .await
    .unwrap();
    // Um INSERT só: A e B referenciam uma à outra na mesma instrução (a FK de pai é checada no fim dela).
    sqlx::query(
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES
            (9310, 10, 20, 9311, 'Ciclo A', 1), (9311, 10, 20, 9310, 'Ciclo B', 1)",
    )
    .execute(&su)
    .await
    .expect("semente com ciclo gravada");

    let erro = rodar_0009(&mut conexao)
        .await
        .expect_err("ciclo em pai_id precisa recusar a 0009");
    assert!(
        erro.to_string().contains("pai_id em ciclo"),
        "mensagem: {erro}"
    );

    drop(conexao);
    dono.close().await;
    su.close().await;
    descartar(&admin, &nome).await;
}
