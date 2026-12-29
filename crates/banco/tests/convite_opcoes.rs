// Opções de convite de `banco::convite_opcoes` (spec 021 Fase 4): cargos, categorias e lugares que quem chama pode
// conceder. Decisão de `app.pode_convidar`. Cada regra tem o caso feliz ao lado do infeliz. Dados sintéticos (common).
mod common;

use banco::convite_opcoes::{Resposta, opcoes_de_convite};
use common::{cargo_proprio, conceder, convidador, montar, nova_pessoa, pool_como_app, segredo};

fn nomes_dos_lugares(opcoes: &banco::convite_opcoes::Opcoes) -> Vec<String> {
    opcoes.lugares.iter().map(|l| l.onde.clone()).collect()
}

// Curador de fazenda A: convida Técnico e Usuário (nível abaixo), só na fazenda A. Não vê a empresa inteira nem a fazenda B.
#[tokio::test]
async fn curador_de_fazenda_ve_so_seus_lugares_e_cargos_abaixo() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let curador = convidador(&pool, &e, "curador").await;
    let Resposta::Opcoes(opcoes) = opcoes_de_convite(&pool, curador, e.id, &s)
        .await
        .expect("opções do curador")
    else {
        panic!("curador de fazenda devia ter opções");
    };
    assert_eq!(nomes_dos_lugares(&opcoes), vec!["Fazenda A".to_owned()]);
    assert!(
        opcoes
            .cargos
            .iter()
            .all(|c| c.base == "tecnico" || c.base == "usuario"),
        "só cargos de nível abaixo: {:?}",
        opcoes.cargos
    );
    assert!(
        !opcoes.cargos.is_empty(),
        "Técnico e Usuário devem aparecer"
    );
    assert!(
        opcoes
            .lugares
            .iter()
            .all(|l| l.fazenda_id == Some(e.fazenda_a)),
        "fazenda B fora"
    );
}

// Sub-área da fazenda A aparece como `Fazenda A › Sub-área Norte`, com a fazenda e a sub-área ids.
#[tokio::test]
async fn sub_area_da_fazenda_do_convidante_aparece_no_lugar() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let sub: i64 = sqlx::query_scalar(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, nome) VALUES ($1, $2, 'Sub-área Norte') RETURNING id",
    )
    .bind(e.id)
    .bind(e.fazenda_a)
    .fetch_one(&pool)
    .await
    .unwrap();
    let curador = convidador(&pool, &e, "curador").await;
    let Resposta::Opcoes(opcoes) = opcoes_de_convite(&pool, curador, e.id, &s).await.unwrap()
    else {
        panic!("curador devia ter opções");
    };
    assert!(opcoes.lugares.iter().any(|l| {
        l.sub_area_id == Some(sub)
            && l.fazenda_id == Some(e.fazenda_a)
            && l.onde == "Fazenda A › Sub-área Norte"
    }));
}

// Administrador da empresa: vê a empresa inteira e as duas fazendas, e todos os cargos.
#[tokio::test]
async fn administrador_ve_empresa_inteira_e_todas_as_fazendas() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let Resposta::Opcoes(opcoes) = opcoes_de_convite(&pool, e.admin, e.id, &s).await.unwrap()
    else {
        panic!("administrador devia ter opções");
    };
    let lugares = nomes_dos_lugares(&opcoes);
    assert!(
        lugares.contains(&"Empresa inteira".to_owned()),
        "{lugares:?}"
    );
    assert!(lugares.contains(&"Fazenda A".to_owned()), "{lugares:?}");
    assert!(lugares.contains(&"Fazenda B".to_owned()), "{lugares:?}");
}

// Administrador de plataforma ativo, sem concessão nesta empresa, recebe as opções (0021 `de_plataforma_de_quem`). Infeliz:
// pessoa comum sem concessão, mesma empresa, recebe `SemAcesso`.
#[tokio::test]
async fn administrador_de_plataforma_sem_concessao_recebe_opcoes() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let plataforma = nova_pessoa(&pool, true, None).await;
    let Resposta::Opcoes(opcoes) = opcoes_de_convite(&pool, plataforma, e.id, &s)
        .await
        .unwrap()
    else {
        panic!("administrador de plataforma devia ter opções sem concessão");
    };
    assert!(
        nomes_dos_lugares(&opcoes).contains(&"Empresa inteira".to_owned()),
        "plataforma convida na empresa inteira"
    );
    let comum = nova_pessoa(&pool, false, None).await;
    let sem = opcoes_de_convite(&pool, comum, e.id, &s).await.unwrap();
    assert_eq!(sem, Resposta::SemAcesso);
}

// Negativo: administrador de plataforma com empresa inexistente não ganha opções nem 403: `SemAcesso` (404), como
// o de fora do escopo. Sem o EXISTS no ramo de plataforma, a empresa inexistente cai em `SemAlcance`.
#[tokio::test]
async fn administrador_de_plataforma_com_empresa_inexistente_recebe_sem_acesso() {
    let (pool, _e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let plataforma = nova_pessoa(&pool, true, None).await;
    assert_eq!(
        opcoes_de_convite(&pool, plataforma, 999_999_999, &s)
            .await
            .unwrap(),
        Resposta::SemAcesso
    );
}

// Negativo: quem não convida (Técnico, sem `convidar_pessoa`) tem concessão mas nenhum lugar: 403 (`SemAlcance`).
#[tokio::test]
async fn tecnico_sem_convidar_recebe_sem_alcance() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let tecnico = convidador(&pool, &e, "tecnico").await;
    assert_eq!(
        opcoes_de_convite(&pool, tecnico, e.id, &s).await.unwrap(),
        Resposta::SemAlcance
    );
}

// Negativo: sem concessão vigente na empresa, `SemAcesso` (404) e nenhum dado.
#[tokio::test]
async fn sem_concessao_na_empresa_recebe_sem_acesso() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let sem_nada = nova_pessoa(&pool, false, None).await;
    assert_eq!(
        opcoes_de_convite(&pool, sem_nada, e.id, &s).await.unwrap(),
        Resposta::SemAcesso
    );
}

// Negativo: pessoa inexistente (id zero) não recebe nada.
#[tokio::test]
async fn pessoa_inexistente_recebe_sem_acesso() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    assert_eq!(
        opcoes_de_convite(&pool, 999_999_999, e.id, &s)
            .await
            .unwrap(),
        Resposta::SemAcesso
    );
}

// Categoria aparece como pedível só se algum cargo do convidante a alcança: técnico com `convidar_pessoa` e a categoria X
// concedida vê X e não vê Y (sem categoria concedida). Sem o `pode` de `categorias_pedidas`, X some e o teste falha.
#[tokio::test]
async fn categoria_so_aparece_se_o_convidante_a_tem() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let x: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, 'Categoria X') RETURNING id",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, 'Categoria Y')")
        .bind(e.id)
        .execute(&pool)
        .await
        .unwrap();
    let cargo = cargo_proprio(&pool, e.id, "tecnico", &["convidar_pessoa"]).await;
    // Cargo alvo sem permissão: o técnico do teste só concede o que tem (`convidar_pessoa`).
    cargo_proprio(&pool, e.id, "usuario", &[]).await;
    let convidador = nova_pessoa(&pool, false, None).await;
    conceder(&pool, convidador, cargo, e.id, Some(e.fazenda_a), &[x]).await;
    let Resposta::Opcoes(opcoes) = opcoes_de_convite(&pool, convidador, e.id, &s)
        .await
        .expect("opções do técnico com categoria")
    else {
        panic!("técnico com convidar_pessoa devia ter opções");
    };
    let nomes: Vec<String> = opcoes.categorias.iter().map(|c| c.nome.clone()).collect();
    assert!(nomes.contains(&"Categoria X".to_owned()), "{nomes:?}");
    assert!(!nomes.contains(&"Categoria Y".to_owned()), "{nomes:?}");
}

// Regressão (papel app, RLS ligada): categoria arquivada não entra nas opções de convite, e a ativa continua entrando.
// Sem `arquivada_em IS NULL`, a arquivada volta na lista e o teste falha.
#[tokio::test]
async fn categoria_arquivada_nao_aparece_nas_opcoes_como_app() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let ativa: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, 'Categoria Ativa') RETURNING id",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let arquivada: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome, arquivada_em, arquivada_por_id, arquivamento)
         VALUES ($1, 'Categoria Arquivada', now(), $2, gen_random_uuid()) RETURNING id",
    )
    .bind(e.id)
    .bind(e.admin)
    .fetch_one(&pool)
    .await
    .unwrap();
    let app = pool_como_app().await;
    let Resposta::Opcoes(opcoes) = opcoes_de_convite(&app, e.admin, e.id, &s)
        .await
        .expect("opções do administrador como papel app")
    else {
        panic!("administrador devia ter opções");
    };
    let ids: Vec<i64> = opcoes.categorias.iter().map(|c| c.id).collect();
    assert!(ids.contains(&ativa), "categoria ativa aparece: {ids:?}");
    assert!(
        !ids.contains(&arquivada),
        "categoria arquivada fica fora: {ids:?}"
    );
}

// Regressão (papel app, RLS ligada): convidante sem `ver`, só com `convidar_pessoa` numa fazenda, recebe as opções que
// `app.pode_convidar` aceita — cargos, categorias e lugar — em vez de 403 (`SemAlcance`) por leitura vazia da RLS.
#[tokio::test]
async fn convidante_sem_ver_recebe_opcoes_como_app() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let cat: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, 'Categoria do convite') RETURNING id",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let cargo = cargo_proprio(&pool, e.id, "tecnico", &["convidar_pessoa"]).await;
    cargo_proprio(&pool, e.id, "usuario", &[]).await;
    let convidante = nova_pessoa(&pool, false, None).await;
    conceder(&pool, convidante, cargo, e.id, Some(e.fazenda_a), &[cat]).await;
    let app = pool_como_app().await;
    let Resposta::Opcoes(opcoes) = opcoes_de_convite(&app, convidante, e.id, &s)
        .await
        .expect("opções do convidante sem ver como papel app")
    else {
        panic!("convidante sem ver devia ter opções");
    };
    assert!(
        nomes_dos_lugares(&opcoes).contains(&"Fazenda A".to_owned()),
        "{:?}",
        opcoes.lugares
    );
    assert!(
        !opcoes.cargos.is_empty(),
        "cargos visíveis: {:?}",
        opcoes.cargos
    );
    assert!(
        opcoes.categorias.iter().any(|c| c.id == cat),
        "categoria do convite visível: {:?}",
        opcoes.categorias
    );
}
