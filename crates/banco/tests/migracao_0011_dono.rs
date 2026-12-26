//! Migração 0011 aplicada pelo papel dono (NOSUPERUSER NOBYPASSRLS, como `servidor/banco/papeis.sql`) sobre banco com
//! categorias e cargos anteriores. `app.categoria_dado` tem FORCE RLS: sem o papel phati_migracao (BYPASSRLS) o backfill
//! da categoria "Dado pessoal" alcança 0 linhas e a categoria não nasce. Os outros testes de banco rodam como
//! superusuário e não pegavam isto. Banco próprio (`mig0011_<pid>`), criado e removido aqui.
mod common;

use std::borrow::Cow;

use sqlx::PgPool;

const DONO: &str = "dono_migracao_0011_teste";

/// Semente anterior à 0011: empresa com "Dado pessoal" sem chave, empresa sem categoria pessoal, e cargos de cada base.
async fn semear_antes_da_0011(su: &PgPool) {
    let comandos = [
        "INSERT INTO app.empresa (id, nome) VALUES (9660, 'Empresa Sintetica Mig 0011'), (9661, 'Empresa Sintetica Mig 0011 Nova')",
        "INSERT INTO app.categoria_dado (id, empresa_id, nome, chave) VALUES (9660, 9660, 'Dado pessoal', NULL)",
        // Caso infeliz: empresa com duas "Dado pessoal" sem chave. Antes da correção, as duas recebiam 'pessoal' e a
        // unique (empresa_id, chave) recusava a migração inteira.
        "INSERT INTO app.empresa (id, nome) VALUES (9666, 'Empresa Sintetica Mig 0011 Duplicada')",
        "INSERT INTO app.categoria_dado (id, empresa_id, nome, chave) VALUES (9667, 9666, 'Dado pessoal', NULL), (9668, 9666, 'Dado pessoal', NULL)",
        "INSERT INTO app.cargo (id, empresa_id, nome, nivel, base, de_base) VALUES
            (9662, 9660, 'Cargo Sintetico Administrador', 0, 'administrador', true),
            (9663, 9660, 'Cargo Sintetico Curador de fabrica', 0, 'curador', true),
            (9664, 9660, 'Cargo Sintetico Tecnico', 0, 'tecnico', true),
            (9665, 9660, 'Cargo Sintetico Curador personalizado', 0, 'curador', false)",
    ];
    for comando in comandos {
        sqlx::query(comando).execute(su).await.unwrap();
    }
}

/// Aplica pelo dono só as migrações de versão menor que `limite` (o runner de produção, em ordem).
async fn aplicar_ate(conexao: &mut sqlx::PgConnection, limite: i64) {
    let migracoes = sqlx::migrate!();
    let mut ate = sqlx::migrate!();
    ate.migrations = Cow::Owned(
        migracoes
            .iter()
            .filter(|m| m.version < limite)
            .cloned()
            .collect(),
    );
    ate.run(conexao)
        .await
        .expect("migrações anteriores à 0011 aplicadas pelo dono");
}

/// Aplica só a 0011 pelo dono, sobre a semente anterior.
async fn aplicar_0011(conexao: &mut sqlx::PgConnection) -> Result<(), sqlx::migrate::MigrateError> {
    let migracoes = sqlx::migrate!();
    let mut so_0011 = sqlx::migrate!();
    so_0011.migrations = Cow::Owned(
        migracoes
            .iter()
            .filter(|m| m.version == 11)
            .cloned()
            .collect(),
    );
    so_0011.set_ignore_missing(true);
    so_0011.run(conexao).await
}

/// Faz a sessão ser o próprio dono (`session_user` e `current_user`), como o serviço `migracao` roda em produção
/// (`DATABASE_URL` com `dono`). Só `SET ROLE` deixaria o `session_user` no superusuário, e o RESET ROLE da 0009
/// devolveria a 0011 a ele: o teste passaria sem provar o dono.
async fn assumir_sessao_do_dono(conexao: &mut sqlx::PgConnection) {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "SET SESSION AUTHORIZATION {DONO}"
    )))
    .execute(&mut *conexao)
    .await
    .unwrap();
    let sessao: String = sqlx::query_scalar("SELECT session_user::text")
        .fetch_one(&mut *conexao)
        .await
        .unwrap();
    assert_eq!(sessao, DONO, "a sessão da migração precisa ser o dono");
}

/// O id 900 é fixo: a sequência de app.permissao tem de ter passado dele, senão a próxima inserção sem id colide com a
/// linha gravada pela 0011 (CodeRabbit, PR 217, 2026-12-26). Antes do setval da 0011, o próximo valor era 1.
async fn conferir_sequencia_da_permissao(su: &PgPool) {
    let proximo_id: i64 =
        sqlx::query_scalar("SELECT nextval(pg_get_serial_sequence('app.permissao', 'id'))")
            .fetch_one(su)
            .await
            .unwrap();
    assert!(
        proximo_id > 900,
        "a sequência de app.permissao entregaria {proximo_id}, e a próxima inserção sem id colide com o 900 fixo"
    );
}

/// Cargo gravado depois da migração (o caso da importação em instalação nova): a função da concessão o alcança, e o
/// técnico não recebe. A importação chama esta mesma função (importar.rs); sem a chamada, o importado ficaria sem a ação.
async fn conferir_funcao_da_importacao(su: &PgPool) {
    sqlx::query(
        "INSERT INTO app.cargo (id, empresa_id, nome, nivel, base, de_base) VALUES
            (9669, 9666, 'Cargo Sintetico Administrador importado', 0, 'administrador', true),
            (9670, 9666, 'Cargo Sintetico Tecnico importado', 0, 'tecnico', true)",
    )
    .execute(su)
    .await
    .unwrap();
    sqlx::query("SELECT app.conceder_ver_tabela_atributos()")
        .execute(su)
        .await
        .unwrap();
    let depois: Vec<i64> = sqlx::query_scalar(
        "SELECT cargo_id FROM app.cargo_permissao WHERE permissao_id = 900 AND cargo_id IN (9669, 9670) ORDER BY cargo_id",
    )
    .fetch_all(su)
    .await
    .unwrap();
    assert_eq!(
        depois,
        vec![9669],
        "só o Administrador importado recebe a ação, e a função é idempotente"
    );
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
async fn migracao_0011_pelo_dono_da_chave_pessoal_e_cria_onde_falta() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0011_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    assumir_sessao_do_dono(&mut conexao).await;
    aplicar_ate(&mut conexao, 11).await;
    // A 0009 termina com RESET ROLE, que devolve o papel à sessão (postgres, com BYPASSRLS). Sem reafirmar o dono aqui,
    // a 0011 rodaria como superusuário e o teste passaria com o SET LOCAL ROLE retirado (mutação medida).
    common::reafirmar_dono(&mut conexao, DONO).await;
    semear_antes_da_0011(&su).await;

    aplicar_0011(&mut conexao)
        .await
        .expect("0011 aplicada inteira pelo dono");
    drop(conexao);

    // Caminho feliz: a categoria sem chave ganha a chave; a empresa sem categoria pessoal ganha uma nova.
    let pessoais: Vec<(i64, String, Option<String>)> = sqlx::query_as(
        "SELECT empresa_id, nome, chave FROM app.categoria_dado
          WHERE chave = 'pessoal' OR nome = 'Dado pessoal' ORDER BY empresa_id, chave NULLS LAST, id",
    )
    .fetch_all(&su)
    .await
    .unwrap();
    // Empresa 9666 tem duas sem chave: só a de menor id (9667) ganha 'pessoal'; a 9668 continua sem chave.
    assert_eq!(
        pessoais,
        vec![
            (9660, "Dado pessoal".to_owned(), Some("pessoal".to_owned())),
            (9661, "Dado pessoal".to_owned(), Some("pessoal".to_owned())),
            (9666, "Dado pessoal".to_owned(), Some("pessoal".to_owned())),
            (9666, "Dado pessoal".to_owned(), None),
        ],
        "backfill da categoria pessoal alcançou 0 linhas sob o dono, ou duplicou a chave"
    );
    let chave_da_9667: Option<String> =
        sqlx::query_scalar("SELECT chave FROM app.categoria_dado WHERE id = 9667")
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        chave_da_9667.as_deref(),
        Some("pessoal"),
        "a de menor id da empresa duplicada ganha a chave"
    );

    // Concessão de ver_tabela_atributos: administrador e curador de fábrica sim; técnico e curador personalizado não.
    let com_acao: Vec<i64> = sqlx::query_scalar(
        "SELECT cargo_id FROM app.cargo_permissao WHERE permissao_id = 900 AND cargo_id IN (9662, 9663, 9664, 9665) ORDER BY cargo_id",
    )
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(com_acao, vec![9662, 9663]);

    conferir_sequencia_da_permissao(&su).await;
    conferir_funcao_da_importacao(&su).await;
    conferir_revoke_da_concessao(&su).await;

    dono.close().await;
    su.close().await;
    descartar(&admin, &nome).await;
}

/// A função da concessão não pode ser executada pelo papel do app (REVOKE FROM PUBLIC na 0011). O dono e o
/// phati_migracao executam. Sem o REVOKE, o PUBLIC herda EXECUTE e o `app` passa a ter a função: esta conferência reprova.
async fn conferir_revoke_da_concessao(su: &PgPool) {
    let app: bool = sqlx::query_scalar(
        "SELECT has_function_privilege('app', 'app.conceder_ver_tabela_atributos()', 'EXECUTE')",
    )
    .fetch_one(su)
    .await
    .unwrap();
    assert!(!app, "o papel app não pode executar a concessão");
    let migracao: bool = sqlx::query_scalar(
        "SELECT has_function_privilege('phati_migracao', 'app.conceder_ver_tabela_atributos()', 'EXECUTE')",
    )
    .fetch_one(su)
    .await
    .unwrap();
    assert!(
        migracao,
        "o phati_migracao (dono da função) tem de executar"
    );
}
