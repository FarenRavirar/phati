//! Paridade com o Django (spec 020 Fase 6): raiz sem pai e nível coerente com o pai (migração 0009, fase 6).
//! Caminho feliz: raiz e filha aceitas, também no mesmo INSERT. Caminhos infelizes: raiz de nível 2 sem pai, filho de
//! nível 1 com pai, nível que pula o do pai, pai de outra fazenda (já barrado pela FK composta da 0001) e UPDATE que
//! tira o pai. Cada recusa é provada pelo nome da regra: constraint `sub_area_raiz_sem_pai`, gatilho
//! `sub_area_validar_nivel_pai` (mensagem própria) ou a FK composta.
mod common;

async fn preparar() -> sqlx::PgPool {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    sqlx::query("INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (21, 10, 'Fazenda Sintetica 2') ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    // Raiz 9401 na fazenda 20 e raiz 9402 na fazenda 21 (para o caso de pai de outra fazenda).
    sqlx::query(
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES
        (9401, 10, 20, NULL, 'Raiz nivel pai', 1), (9402, 10, 21, NULL, 'Raiz outra fazenda', 1)
        ON CONFLICT DO NOTHING",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool
}

// Tenta inserir e devolve a mensagem do erro do banco (código 23514, check_violation); panica se aceitar.
async fn recusa(pool: &sqlx::PgPool, sql: &'static str) -> String {
    let erro = sqlx::query(sql)
        .execute(pool)
        .await
        .expect_err("o banco deveria recusar a sub-área incoerente");
    let banco = erro.as_database_error().expect("erro vem do banco");
    assert_eq!(
        banco.code().as_deref(),
        Some("23514"),
        "código inesperado: {banco}"
    );
    banco.message().to_string()
}

#[tokio::test]
async fn raiz_sem_pai_nivel_1_e_filha_com_pai_do_nivel_acima_sao_aceitas() {
    let pool = preparar().await;
    sqlx::query("INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES (9403, 10, 20, 9401, 'Filha', 2) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .expect("filha de nível 2 sob raiz de nível 1 deve ser aceita");
}

#[tokio::test]
async fn raiz_e_filha_no_mesmo_insert_sao_aceitas() {
    // Caminho do seed (sintetico.sql): a filha referencia a raiz gravada pela própria instrução.
    let pool = preparar().await;
    sqlx::query("INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES
        (9420, 10, 20, NULL, 'Raiz multipla', 1), (9421, 10, 20, 9420, 'Filha multipla', 2) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .expect("INSERT de várias linhas com pai na mesma instrução deve ser aceito");
}

#[tokio::test]
async fn raiz_com_nivel_2_sem_pai_e_recusada_pela_constraint() {
    let pool = preparar().await;
    let msg = recusa(&pool, "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES (9410, 10, 20, NULL, 'Orfa', 2)").await;
    assert!(msg.contains("sub_area_raiz_sem_pai"), "mensagem: {msg}");
}

#[tokio::test]
async fn filho_de_nivel_1_com_pai_e_recusado_pela_constraint() {
    let pool = preparar().await;
    let msg = recusa(&pool, "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES (9411, 10, 20, 9401, 'Raiz com pai', 1)").await;
    assert!(msg.contains("sub_area_raiz_sem_pai"), "mensagem: {msg}");
}

#[tokio::test]
async fn nivel_que_pula_o_do_pai_e_recusado_pelo_gatilho() {
    let pool = preparar().await;
    // Nível 3 sob raiz de nível 1: a constraint aceita (não é raiz nem sem pai), só o gatilho pega.
    let msg = recusa(&pool, "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES (9412, 10, 20, 9401, 'Pulou', 3)").await;
    assert!(msg.contains("nivel incoerente"), "mensagem: {msg}");
}

#[tokio::test]
async fn pai_de_outra_fazenda_e_recusado_pela_fk_composta_antes_do_gatilho() {
    // A FK composta (empresa, fazenda, pai) da 0001 já recusa o pai de outra fazenda (23503), antes do gatilho.
    let pool = preparar().await;
    let erro = sqlx::query("INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES (9413, 10, 20, 9402, 'Filha alheia', 2)")
        .execute(&pool)
        .await
        .expect_err("pai de outra fazenda deve ser recusado");
    let banco = erro.as_database_error().expect("erro vem do banco");
    assert_eq!(
        banco.code().as_deref(),
        Some("23503"),
        "código inesperado: {banco}"
    );
    assert!(
        banco
            .message()
            .contains("sub_area_empresa_id_fazenda_id_pai_id_fkey"),
        "mensagem: {}",
        banco.message()
    );
}

#[tokio::test]
async fn update_que_tira_o_pai_de_filho_e_recusado() {
    let pool = preparar().await;
    sqlx::query("INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES (9404, 10, 20, 9401, 'Filha para editar', 2) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    let erro = sqlx::query("UPDATE app.sub_area SET pai_id = NULL WHERE id = 9404")
        .execute(&pool)
        .await
        .expect_err("filho de nível 2 sem pai deve ser recusado no UPDATE");
    let banco = erro.as_database_error().expect("erro vem do banco");
    assert_eq!(banco.code().as_deref(), Some("23514"));
    assert!(
        banco.message().contains("sub_area_raiz_sem_pai"),
        "mensagem: {}",
        banco.message()
    );
}

#[tokio::test]
async fn pai_que_vira_raiz_com_neta_de_nivel_incoerente_e_recusado_pelo_gatilho() {
    // Caminho infeliz (achado do CodeRabbit): o pai 9405 (nível 2) passa a raiz (nível 1) e a neta 9406 continua no nível 3.
    // A constraint aceita o pai (raiz de nível 1 sem pai); só o gatilho, no UPDATE do pai, pega a filha incoerente.
    let pool = preparar().await;
    sqlx::query("INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES (9405, 10, 20, 9401, 'Pai a promover', 2), (9406, 10, 20, 9405, 'Neta', 3) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    let msg = recusa(
        &pool,
        "UPDATE app.sub_area SET pai_id = NULL, nivel = 1 WHERE id = 9405",
    )
    .await;
    assert!(msg.contains("nivel incoerente"), "mensagem: {msg}");
}

#[tokio::test]
async fn renomear_pai_com_filha_coerente_e_aceito() {
    // Caminho feliz: UPDATE sem mudar nível nem pai não dispara a checagem das filhas.
    let pool = preparar().await;
    sqlx::query("INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES (9407, 10, 20, 9401, 'Filha estavel', 2) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE app.sub_area SET nome = 'Raiz renomeada' WHERE id = 9401")
        .execute(&pool)
        .await
        .expect("renomear o pai com filha coerente deve ser aceito");
}
