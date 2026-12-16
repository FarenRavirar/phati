mod common;

use dominio::Acao;

// Decisão de acesso dentro da transação sob o papel app: passa pela função SECURITY DEFINER
// (app.autorizado), não por SELECT direto em cargo_permissao.
#[tokio::test]
async fn papel_app_recebe_permitido_no_proprio_escopo() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let ok = banco::pode_na_transacao_com_regra(&mut tx, 30, Acao::Ver, 10, 20, None, 0)
        .await
        .unwrap();
    assert!(
        ok,
        "pessoa 30 com permissão 'ver' na fazenda 20 deveria passar"
    );
}

#[tokio::test]
async fn papel_app_nega_acao_sem_permissao() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let ok = banco::pode_na_transacao_com_regra(&mut tx, 30, Acao::Editar, 10, 20, None, 0)
        .await
        .unwrap();
    assert!(!ok, "cargo só tem 'ver': editar deve ser negado");
}

#[tokio::test]
async fn papel_app_nega_empresa_alheia() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let ok = banco::pode_na_transacao_com_regra(&mut tx, 30, Acao::Ver, 999, 20, None, 0)
        .await
        .unwrap();
    assert!(!ok, "pessoa 30 não tem concessão na empresa 999");
}

#[tokio::test]
async fn papel_app_nega_pessoa_diferente_do_contexto() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let ok = banco::pode_na_transacao_com_regra(&mut tx, 31, Acao::Ver, 10, 20, None, 0)
        .await
        .unwrap();
    assert!(
        !ok,
        "contexto é da pessoa 30; a pessoa 31 não pode ser decidida nessa sessão"
    );
}
