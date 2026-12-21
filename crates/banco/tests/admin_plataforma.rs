mod common;

use dominio::Acao;
use sqlx::{PgPool, Postgres, Transaction};

// Paridade com o Django (`servidor/permissao/pode.py:197`): o Administrador de plataforma decide tudo, sem
// vínculo. No banco, a cláusula fica em app.autorizado (0003) e vale só com contexto de plataforma assinado
// E a flag da pessoa ativa no banco.

// Ids próprios (9xxx): o banco de teste é compartilhado pelos testes do crate, rodando em paralelo.
const PESSOA_ADMIN: i64 = 9031;
const PESSOA_COMUM_FLAG_FALSA: i64 = 9032;
const PESSOA_INATIVA: i64 = 9033;
const EMPRESA_EXTRA: i64 = 9011;
const FAZENDA_EXTRA: i64 = 9021;

async fn inserir_pessoa(pool: &PgPool, id: i64, administrador: bool, ativo: bool) {
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, senha_hash, ativo, administrador_plataforma)
         VALUES ($1, $2, 'hash', $3, $4) ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(banco::valor_legado(id))
    .bind(ativo)
    .bind(administrador)
    .execute(pool)
    .await
    .unwrap();
}

async fn empresa_extra(pool: &PgPool) {
    sqlx::query("INSERT INTO app.empresa (id, nome) VALUES (9011, 'Empresa Sintetica Dois') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (9021, 9011, 'Fazenda Sintetica Dois') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
}

// Conta empresas que a sessão enxerga sob o papel app (RLS valendo).
async fn empresas_visiveis(tx: &mut Transaction<'_, Postgres>) -> i64 {
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut **tx)
        .await
        .unwrap();
    sqlx::query_scalar("SELECT count(*) FROM app.empresa WHERE id IN (10, 9011)")
        .fetch_one(&mut **tx)
        .await
        .unwrap()
}

#[tokio::test]
async fn administrador_de_plataforma_ve_todas_as_empresas_sem_concessao() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    empresa_extra(&pool).await;
    inserir_pessoa(&pool, PESSOA_ADMIN, true, true).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, PESSOA_ADMIN, "1", "", "", "", &segredo)
        .await
        .unwrap();
    assert_eq!(
        empresas_visiveis(&mut tx).await,
        2,
        "administrador de plataforma (flag ativa, contexto assinado) vê as 2 empresas"
    );
}

#[tokio::test]
async fn administrador_de_plataforma_decide_acao_do_catalogo_em_empresa_sem_concessao() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    empresa_extra(&pool).await;
    inserir_pessoa(&pool, PESSOA_ADMIN, true, true).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, PESSOA_ADMIN, "1", "", "", "", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    // Fazenda da própria empresa extra: a 0003 nega fazenda de outra empresa (a 20 é da empresa 10).
    let ok = banco::pode_na_transacao_com_regra(
        &mut tx,
        PESSOA_ADMIN,
        Acao::Ver,
        EMPRESA_EXTRA,
        FAZENDA_EXTRA,
        None,
        0,
    )
    .await
    .unwrap();
    assert!(
        ok,
        "administrador de plataforma decide 'ver' na empresa extra sem concessão"
    );
}

#[tokio::test]
async fn flag_falsa_com_contexto_de_plataforma_nao_ganha_nada() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    empresa_extra(&pool).await;
    inserir_pessoa(&pool, PESSOA_COMUM_FLAG_FALSA, false, true).await;
    let segredo = common::segredo(&pool).await;
    let mut tx =
        banco::transacao_com_contexto(&pool, PESSOA_COMUM_FLAG_FALSA, "1", "", "", "", &segredo)
            .await
            .unwrap();
    assert_eq!(
        empresas_visiveis(&mut tx).await,
        0,
        "contexto de plataforma sem a flag na pessoa não concede acesso"
    );
}

#[tokio::test]
async fn administrador_inativo_nao_ganha_nada() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    empresa_extra(&pool).await;
    inserir_pessoa(&pool, PESSOA_INATIVA, true, false).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, PESSOA_INATIVA, "1", "", "", "", &segredo)
        .await
        .unwrap();
    assert_eq!(
        empresas_visiveis(&mut tx).await,
        0,
        "pessoa inativa, mesmo com a flag, não acessa"
    );
}

#[tokio::test]
async fn administrador_sem_contexto_de_plataforma_nao_ganha_nada() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    empresa_extra(&pool).await;
    inserir_pessoa(&pool, PESSOA_ADMIN, true, true).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, PESSOA_ADMIN, "", "", "", "", &segredo)
        .await
        .unwrap();
    assert_eq!(
        empresas_visiveis(&mut tx).await,
        0,
        "a flag sozinha, sem contexto de plataforma assinado, não concede acesso"
    );
}

#[tokio::test]
async fn nao_administrador_continua_so_na_propria_empresa() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    empresa_extra(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    assert_eq!(
        empresas_visiveis(&mut tx).await,
        1,
        "pessoa 30 com concessão só na empresa 10 não enxerga a empresa extra"
    );
}

#[tokio::test]
async fn acao_fora_do_catalogo_nega_mesmo_para_administrador() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    empresa_extra(&pool).await;
    inserir_pessoa(&pool, PESSOA_ADMIN, true, true).await;
    let existe: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.permissao WHERE chave = 'editar'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        existe, 0,
        "precondição: 'editar' fora do catálogo deste banco de teste"
    );
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, PESSOA_ADMIN, "1", "", "", "", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let ok = banco::pode_na_transacao_com_regra(
        &mut tx,
        PESSOA_ADMIN,
        Acao::Editar,
        EMPRESA_EXTRA,
        FAZENDA_EXTRA,
        None,
        0,
    )
    .await
    .unwrap();
    assert!(
        !ok,
        "ação fora de app.permissao é negada também ao administrador"
    );
}
