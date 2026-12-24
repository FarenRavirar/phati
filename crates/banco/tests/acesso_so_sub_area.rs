//! Políticas de leitura para quem tem concessão SÓ de sub-área (paridade com o Django, spec 020 Fase 6).
//! Migração 0009 (fase 6, unificada): `fazenda_visivel_por_sub_area`, `versao_com_feicao_visivel` e `camada_com_feicao_visivel` (só SELECT).
//! A escrita continua na fazenda inteira: o teste negativo de UPDATE abaixo prova que a política nova não abre escrita.
//!
//! Ids próprios deste arquivo (pessoa 331, sub-áreas 1100/1101, concessão 6161, feições 9090/9091, versão 1080). A base
//! de teste é compartilhada entre os testes do nextest e o `ON CONFLICT DO NOTHING` mantém a linha de quem gravou antes:
//! com os ids 31, 100 e 101, `d121.rs` (concessão 161 da pessoa 31 no nó 100, committed) dava acesso à feição da raiz
//! e o teste falhava conforme a ordem (medido: `d121` antes de `acesso_so_sub_area` → rc 100, `left` com `feicao-raiz`).
mod common;

async fn preparar_sub_area(pool: &sqlx::PgPool) {
    common::inserir_catalogo(pool).await;
    sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (331, 'removido:331', 'hash') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES
            (1100, 10, 20, NULL, 'Raiz', 1), (1101, 10, 20, 1100, 'Filha', 2)
         ON CONFLICT DO NOTHING",
    )
    .execute(pool)
    .await
    .unwrap();
    // Concessão só na filha (1101): a raiz (1100) não é alcançada.
    sqlx::query("INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES (6161, 331, 10, 20, 1101, 40) ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    // Camada 70 com versão e duas feições: uma na filha (alcançada) e uma na raiz (fora do alcance).
    sqlx::query("INSERT INTO app.versao_camada (id, empresa_id, fazenda_id, camada_id, vigente, autor_envio_pessoa_id) VALUES (1080, 10, 20, 70, true, 30) ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.feicao (id, empresa_id, fazenda_id, sub_area_id, versao_id, geometria, chave) VALUES
            (9090, 10, 20, 1100, 1080, ST_GeomFromText('POINT(-47 -15)', 4326), 'feicao-raiz'),
            (9091, 10, 20, 1101, 1080, ST_GeomFromText('POINT(-47.1 -15.1)', 4326), 'feicao-filha')
         ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    // Camada 71 sem feição em lugar nenhum: a pessoa não a vê.
    sqlx::query("INSERT INTO app.camada (id, empresa_id, fazenda_id, nome) VALUES (71, 10, 20, 'Sem feicao') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn so_sub_area_ve_a_fazenda_a_camada_a_versao_e_a_feicao_do_alcance() {
    let pool = common::banco().await;
    preparar_sub_area(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 331, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let fazendas: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda WHERE id = 20")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(fazendas, 1, "a fazenda abre pela sub-área concedida");
    let feicoes: Vec<String> = sqlx::query_scalar("SELECT chave FROM app.feicao ORDER BY id")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        feicoes,
        vec!["feicao-filha".to_owned()],
        "a feição da raiz fica de fora"
    );
    let camadas: Vec<String> = sqlx::query_scalar("SELECT nome FROM app.camada ORDER BY id")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        camadas,
        vec!["Camada Sintetica".to_owned()],
        "camada sem feição no alcance não aparece"
    );
    let versoes: i64 = sqlx::query_scalar("SELECT count(*) FROM app.versao_camada")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(versoes, 1);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn so_sub_area_nao_altera_a_fazenda_inteira() {
    let pool = common::banco().await;
    preparar_sub_area(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 331, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    // Negativo: o papel app não tem UPDATE em app.fazenda (42501). Não se dá GRANT aqui: o banco de teste é
    // compartilhado entre os processos do nextest, e o privilégio ficaria para os outros testes.
    let erro = sqlx::query("UPDATE app.fazenda SET nome = 'Trocado pela sub-area' WHERE id = 20")
        .execute(&mut *tx)
        .await
        .expect_err("sub-área não pode alterar a fazenda");
    let codigo = erro
        .as_database_error()
        .and_then(|e| e.code().map(|c| c.to_string()));
    assert_eq!(
        codigo.as_deref(),
        Some("42501"),
        "permissão negada na escrita: {erro}"
    );
    tx.rollback().await.unwrap();
}
