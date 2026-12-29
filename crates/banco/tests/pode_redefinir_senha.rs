// Autoridade de redefinir a senha de outra pessoa (spec 021 T3.2; `app.pode_redefinir_senha`, 0018, e
// `banco::redefinicao::pode_redefinir_senha`). Dados sintéticos em banco descartável (common::banco). Cada negativa
// tem o caso feliz ao lado: plataforma, Administrador da empresa de origem e colaborador externo com concessão ativa.
mod common;

use banco::redefinicao::pode_redefinir_senha;
use common::{cargo_base, cargo_proprio, conceder, conceder_base, empresa, nova_pessoa, segredo};
use sqlx::PgPool;

async fn pode(pool: &PgPool, quem: i64, empresa_id: i64, alvo: i64) -> bool {
    let chave = segredo(pool).await;
    pode_redefinir_senha(pool, quem, empresa_id, alvo, &chave)
        .await
        .expect("consulta de autoridade")
}

// Pessoa de origem numa empresa (ou sem origem), como a criada pelo convite ou pela empresa.
async fn pessoa_de_origem(pool: &PgPool, origem: Option<i64>) -> i64 {
    let id = nova_pessoa(pool, false, None).await;
    sqlx::query("UPDATE app.pessoa SET empresa_origem_id = $1 WHERE id = $2")
        .bind(origem)
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

#[tokio::test]
async fn administrador_da_empresa_de_origem_redefine_a_pessoa() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let alvo = pessoa_de_origem(&pool, Some(e.id)).await;
    assert!(
        pode(&pool, e.admin, e.id, alvo).await,
        "Administrador da origem pode"
    );
}

#[tokio::test]
async fn plataforma_redefine_com_vinculo_e_nao_sem_vinculo() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let plataforma = nova_pessoa(&pool, true, None).await;
    let com_vinculo = pessoa_de_origem(&pool, Some(e.id)).await;
    let sem_vinculo = pessoa_de_origem(&pool, None).await;
    assert!(
        pode(&pool, plataforma, e.id, com_vinculo).await,
        "plataforma com vínculo pode"
    );
    assert!(
        !pode(&pool, plataforma, e.id, sem_vinculo).await,
        "plataforma sem vínculo com a empresa não pode"
    );
}

#[tokio::test]
async fn administrador_da_empresa_com_concessao_ativa_redefine_colaborador_externo() {
    let pool = common::banco().await;
    let dona = empresa(&pool).await;
    let convidada = empresa(&pool).await;
    let colaborador = pessoa_de_origem(&pool, Some(dona.id)).await;
    let cargo = cargo_base(&pool, convidada.id, "tecnico").await;
    conceder(
        &pool,
        colaborador,
        cargo,
        convidada.id,
        Some(convidada.fazenda_a),
        &[],
    )
    .await;
    assert!(
        pode(&pool, convidada.admin, convidada.id, colaborador).await,
        "Administrador da empresa que dá a concessão ativa pode"
    );
}

#[tokio::test]
async fn tecnico_e_administrador_de_outra_empresa_ou_so_de_fazenda_nao_redefinem() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let outra = empresa(&pool).await;
    let alvo = pessoa_de_origem(&pool, Some(e.id)).await;
    let tecnico = nova_pessoa(&pool, false, None).await;
    conceder_base(&pool, tecnico, "tecnico", e.id, e.fazenda_a).await;
    assert!(
        !pode(&pool, tecnico, e.id, alvo).await,
        "Técnico não redefine"
    );
    assert!(
        !pode(&pool, outra.admin, e.id, alvo).await,
        "Administrador de outra empresa, sem vínculo, não redefine"
    );
    // Administrador só de uma fazenda não é Administrador da empresa inteira.
    let de_fazenda = nova_pessoa(&pool, false, None).await;
    conceder_base(&pool, de_fazenda, "administrador", e.id, e.fazenda_a).await;
    assert!(
        !pode(&pool, de_fazenda, e.id, alvo).await,
        "Administrador de fazenda não redefine"
    );
}

#[tokio::test]
async fn concessao_vencida_revogada_ou_quem_esta_inativo_nao_redefine() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let dona = empresa(&pool).await;
    // Colaborador cuja única concessão na empresa `e` já venceu: não tem vínculo vigente.
    let vencido = pessoa_de_origem(&pool, None).await;
    let cargo = cargo_base(&pool, e.id, "tecnico").await;
    conceder(&pool, vencido, cargo, e.id, Some(e.fazenda_a), &[]).await;
    sqlx::query("UPDATE app.concessao SET inicio = now() - interval '2 hours', fim = now() - interval '1 hour' WHERE pessoa_id = $1")
        .bind(vencido)
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        !pode(&pool, e.admin, e.id, vencido).await,
        "concessão vencida não dá vínculo"
    );

    // Administrador cuja concessão foi revogada perde a autoridade.
    let alvo = pessoa_de_origem(&pool, Some(dona.id)).await;
    sqlx::query(
        "UPDATE app.concessao SET revogada_em = now() WHERE pessoa_id = $1 AND fazenda_id IS NULL",
    )
    .bind(dona.admin)
    .execute(&pool)
    .await
    .unwrap();
    assert!(
        !pode(&pool, dona.admin, dona.id, alvo).await,
        "Administrador com concessão revogada não redefine"
    );

    // Plataforma inativa não redefine, mesmo com vínculo.
    let plataforma = nova_pessoa(&pool, true, None).await;
    sqlx::query("UPDATE app.pessoa SET ativo = false WHERE id = $1")
        .bind(plataforma)
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        !pode(
            &pool,
            plataforma,
            e.id,
            pessoa_de_origem(&pool, Some(e.id)).await
        )
        .await,
        "plataforma inativa não redefine"
    );
}

#[tokio::test]
async fn empresa_arquivada_continua_valendo_para_redefinir() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let alvo = pessoa_de_origem(&pool, Some(e.id)).await;
    sqlx::query("UPDATE app.empresa SET arquivada_em = now(), arquivada_por_id = $2, arquivamento = gen_random_uuid() WHERE id = $1")
        .bind(e.id)
        .bind(e.admin)
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        pode(&pool, e.admin, e.id, alvo).await,
        "arquivamento não entra na autoridade"
    );
}

#[tokio::test]
async fn alvo_ou_empresa_inexistente_e_quem_nulo_negam() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let alvo = pessoa_de_origem(&pool, Some(e.id)).await;
    let inexistente = 999_999_999_i64;
    assert!(
        !pode(&pool, e.admin, e.id, inexistente).await,
        "alvo inexistente nega"
    );
    assert!(
        !pode(&pool, e.admin, inexistente, alvo).await,
        "empresa inexistente nega"
    );
    assert!(
        !pode(&pool, inexistente, e.id, alvo).await,
        "quem inexistente nega"
    );
}

#[tokio::test]
async fn sem_contexto_no_papel_app_nega_e_nao_le_a_decisao() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let alvo = pessoa_de_origem(&pool, Some(e.id)).await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let pode_sem_contexto: bool = sqlx::query_scalar("SELECT app.pode_redefinir_senha($1, $2)")
        .bind(e.id)
        .bind(alvo)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert!(!pode_sem_contexto, "sem contexto assinado a decisão nega");
}

// Como `pode_iniciar_redefinicao` (R5): a própria pessoa inicia a sua redefinição, sem ser Administrador.
#[tokio::test]
async fn a_propria_pessoa_inicia_a_sua_redefinicao() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let alvo = pessoa_de_origem(&pool, Some(e.id)).await;
    assert!(pode(&pool, alvo, e.id, alvo).await, "a própria pessoa pode");
}

// Administrador de empresa inteira só redefine com a permissão `redefinir_senha` no cargo (pode.py:212-219).
#[tokio::test]
async fn administrador_sem_redefinir_senha_no_cargo_nao_redefine_e_com_ela_redefine() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let alvo = pessoa_de_origem(&pool, Some(e.id)).await;
    let sem = nova_pessoa(&pool, false, None).await;
    let cargo_sem = cargo_proprio(&pool, e.id, "administrador", &["ver"]).await;
    conceder(&pool, sem, cargo_sem, e.id, None, &[]).await;
    assert!(
        !pode(&pool, sem, e.id, alvo).await,
        "cargo sem redefinir_senha não pode"
    );
    let com = nova_pessoa(&pool, false, None).await;
    let cargo_com = cargo_proprio(&pool, e.id, "administrador", &["ver", "redefinir_senha"]).await;
    conceder(&pool, com, cargo_com, e.id, None, &[]).await;
    assert!(
        pode(&pool, com, e.id, alvo).await,
        "cargo com redefinir_senha pode"
    );
}

// Regressão (papel app, RLS ligada): permissão `redefinir_senha` retirada do cargo (`revogada_em`) deixa de autorizar
// (`app.pode_redefinir_senha_de` na 0021 filtra a linha revogada). Sem o filtro, a pessoa continua redefinindo.
#[tokio::test]
async fn permissao_redefinir_senha_revogada_nao_autoriza_como_app() {
    let pool = common::banco().await;
    let app = common::pool_como_app().await;
    let e = empresa(&pool).await;
    let alvo = pessoa_de_origem(&pool, Some(e.id)).await;
    let chave = segredo(&pool).await;
    let cargo = cargo_proprio(&pool, e.id, "administrador", &["ver", "redefinir_senha"]).await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, cargo, e.id, None, &[]).await;
    assert!(
        pode_redefinir_senha(&app, pessoa, e.id, alvo, &chave)
            .await
            .expect("consulta de autoridade como app"),
        "com a permissão vigente, redefine"
    );
    sqlx::query(
        "UPDATE app.cargo_permissao cp SET revogada_em = now()
           FROM app.permissao p
          WHERE cp.cargo_id = $1 AND p.id = cp.permissao_id AND p.chave = 'redefinir_senha'",
    )
    .bind(cargo)
    .execute(&pool)
    .await
    .unwrap();
    assert!(
        !pode_redefinir_senha(&app, pessoa, e.id, alvo, &chave)
            .await
            .expect("consulta de autoridade como app"),
        "permissão revogada não redefine"
    );
}
