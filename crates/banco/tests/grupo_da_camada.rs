//! Função `app.grupo_da_camada` (migração 0010, spec 020 painel de camadas): o nome do tema só sai para quem vê a fazenda
//! inteira do estudo. Papel `app`, sem BYPASSRLS. Ids próprios deste arquivo (pessoas 9430 a 9432, empresa 9410, fazendas
//! 9421 e 9422, sub-área 9440, concessões 9450 e 9451, temas 9460 e 9461, estudos 9470 a 9472, camadas 9480 a 9483).
mod common;

use sqlx::PgPool;

const SEM_CONCESSAO: i64 = 9430;
const SO_SUB_AREA: i64 = 9431;
const FAZENDA_INTEIRA: i64 = 9432;

async fn semear(pool: &PgPool) {
    // Cargo 40 com a permissão 'ver' (e a concessão 60 da pessoa 30 da semente comum).
    common::inserir_catalogo(pool).await;
    let comandos = [
        "INSERT INTO app.empresa (id, nome) VALUES (9410, 'Empresa Sintetica Grupo Outra') ON CONFLICT DO NOTHING",
        "INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (9421, 10, 'Fazenda Sintetica Grupo Sem Acesso'), (9422, 9410, 'Fazenda Sintetica Grupo Outra') ON CONFLICT DO NOTHING",
        "INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (9430, 'removido:9430', 'hash'), (9431, 'removido:9431', 'hash'), (9432, 'removido:9432', 'hash') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES (9440, 10, 20, NULL, 'Raiz Grupo', 1) ON CONFLICT DO NOTHING",
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES (9450, 9431, 10, 20, 9440, 40) ON CONFLICT DO NOTHING",
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, cargo_id) VALUES (9451, 9432, 10, 20, 40) ON CONFLICT DO NOTHING",
        "INSERT INTO app.tema (id, empresa_id, nome) VALUES (9460, 10, 'Tema Sintetico Grupo'), (9461, 9410, 'Tema Sintetico Outra Empresa') ON CONFLICT DO NOTHING",
        "INSERT INTO app.estudo (id, empresa_id, fazenda_id, tema_id, nome) VALUES (9470, 10, 20, 9460, 'Estudo Sintetico'), (9471, 10, 9421, 9460, 'Estudo Outra Fazenda'), (9472, 9410, 9422, 9461, 'Estudo Outra Empresa') ON CONFLICT DO NOTHING",
        "INSERT INTO app.camada (id, empresa_id, fazenda_id, nome, estudo_id) VALUES (9480, 10, 20, 'Camada Grupo', 9470), (9481, 10, 9421, 'Camada Outra Fazenda', 9471), (9482, 9410, 9422, 'Camada Outra Empresa', 9472), (9483, 10, 20, 'Camada Sem Grupo', NULL) ON CONFLICT DO NOTHING",
    ];
    for comando in comandos {
        sqlx::query(comando).execute(pool).await.unwrap();
    }
}

async fn grupo_como_app(pool: &PgPool, pessoa: Option<i64>, camada: i64) -> Option<String> {
    let mut tx = match pessoa {
        Some(pessoa) => {
            let segredo = common::segredo(pool).await;
            banco::transacao_com_contexto(pool, pessoa, "", "10", "10", "20", &segredo)
                .await
                .unwrap()
        }
        None => pool.begin().await.unwrap(),
    };
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let grupo: Option<String> = sqlx::query_scalar("SELECT app.grupo_da_camada($1)")
        .bind(camada)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    grupo
}

#[tokio::test]
async fn grupo_da_camada_sai_com_o_tema_so_para_quem_ve_a_fazenda_inteira() {
    let pool = common::banco().await;
    semear(&pool).await;
    // Caminho feliz: quem tem a fazenda inteira recebe o nome do tema do estudo.
    assert_eq!(
        grupo_como_app(&pool, Some(FAZENDA_INTEIRA), 9480)
            .await
            .as_deref(),
        Some("Tema Sintetico Grupo")
    );
    // Camada sem estudo: nulo, mesmo para quem tem a fazenda inteira.
    assert_eq!(
        grupo_como_app(&pool, Some(FAZENDA_INTEIRA), 9483).await,
        None
    );
}

#[tokio::test]
async fn grupo_da_camada_e_nulo_sem_acesso_pela_fazenda_pela_empresa_ou_sem_contexto() {
    let pool = common::banco().await;
    semear(&pool).await;
    // Sem concessão nenhuma na fazenda do estudo.
    assert_eq!(grupo_como_app(&pool, Some(SEM_CONCESSAO), 9480).await, None);
    // Só sub-área: a fazenda inteira não se abre pelo nome do tema.
    assert_eq!(grupo_como_app(&pool, Some(SO_SUB_AREA), 9480).await, None);
    // Outra fazenda da mesma empresa, sem concessão nela.
    assert_eq!(
        grupo_como_app(&pool, Some(FAZENDA_INTEIRA), 9481).await,
        None
    );
    // Outra empresa, mesmo com acesso à fazenda 20 da empresa 10.
    assert_eq!(
        grupo_como_app(&pool, Some(FAZENDA_INTEIRA), 9482).await,
        None
    );
    // Sem contexto de pessoa.
    assert_eq!(grupo_como_app(&pool, None, 9480).await, None);
    // Camada inexistente.
    assert_eq!(
        grupo_como_app(&pool, Some(FAZENDA_INTEIRA), 999_999_999).await,
        None
    );
}

#[tokio::test]
async fn grupo_da_camada_roda_com_search_path_fixo_e_dona_de_migracao() {
    let pool = common::banco().await;
    // A função não pode depender do search_path do chamador: ele vem fixo na definição (pg_catalog primeiro).
    let configuracao: Option<Vec<String>> = sqlx::query_scalar(
        "SELECT proconfig FROM pg_proc WHERE proname = 'grupo_da_camada' AND pronamespace = 'app'::regnamespace",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let configuracao = configuracao.unwrap_or_default();
    assert!(
        configuracao
            .iter()
            .any(|item| item == "search_path=pg_catalog, app, pg_temp"),
        "proconfig sem search_path fixo: {configuracao:?}"
    );
}
