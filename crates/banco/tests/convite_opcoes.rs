// Opções de convite de `banco::convite_opcoes` (spec 021 Fase 4): cargos, categorias e lugares que quem chama pode
// conceder. Decisão de `app.pode_convidar`. Cada regra tem o caso feliz ao lado do infeliz. Dados sintéticos (common).
mod common;

use banco::convite_opcoes::{Resposta, opcoes_de_convite};
use common::{
    cargo_base, cargo_proprio, conceder, convidador, montar, nova_pessoa, pool_como_app, segredo,
};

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

// Regressão: convidante com concessão temporária recebe opções (antes o `fim NULL` dava 403) e o limite de fim sai na
// combinação, para a tela exigir um prazo dentro do vínculo.
#[tokio::test]
async fn convidante_temporario_recebe_opcoes_com_limite_de_fim() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let cargo = cargo_proprio(&pool, e.id, "curador", &["ver"]).await;
    let usuario = cargo_proprio(&pool, e.id, "usuario", &[]).await;
    let convidante = nova_pessoa(&pool, false, None).await;
    sqlx::query(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, fim) \
         VALUES ($1, $2, $3, $4, '2999-06-01T00:00:00Z')",
    )
    .bind(convidante)
    .bind(e.id)
    .bind(e.fazenda_a)
    .bind(cargo)
    .execute(&pool)
    .await
    .unwrap();
    let Resposta::Opcoes(opcoes) = opcoes_de_convite(&pool, convidante, e.id, &s)
        .await
        .expect("opções do convidante temporário")
    else {
        panic!("convidante temporário devia ter opções");
    };
    assert!(
        nomes_dos_lugares(&opcoes).contains(&"Fazenda A".to_owned()),
        "{:?}",
        opcoes.lugares
    );
    let combinacao = opcoes
        .combinacoes
        .iter()
        .find(|c| {
            c.cargo_id == usuario && c.fazenda_id == Some(e.fazenda_a) && c.sub_area_id.is_none()
        })
        .expect("combinação usuário × Fazenda A");
    assert_eq!(
        combinacao.fim_limite.as_deref(),
        Some("2999-06-01T00:00:00Z"),
        "limite do vínculo temporário chega à tela"
    );
    assert!(
        opcoes
            .combinacoes
            .iter()
            .all(|c| c.fazenda_id == Some(e.fazenda_a)),
        "concessão só cobre a fazenda A: {:?}",
        opcoes.combinacoes
    );
}

// Categorias por combinação: o convidante técnico tem X na fazenda A e Y na fazenda B; X não aparece na fazenda B.
// Cargo que não aceita categoria (Curador) sai com grupo vazio, mesmo para o Administrador.
#[tokio::test]
async fn combinacoes_filtram_categorias_por_cargo_e_lugar() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let x: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, 'Categoria X') RETURNING id",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let y: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, 'Categoria Y') RETURNING id",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let cargo = cargo_proprio(&pool, e.id, "tecnico", &["convidar_pessoa"]).await;
    let alvo_usuario = cargo_proprio(&pool, e.id, "usuario", &[]).await;
    let convidador = nova_pessoa(&pool, false, None).await;
    conceder(&pool, convidador, cargo, e.id, Some(e.fazenda_a), &[x]).await;
    conceder(&pool, convidador, cargo, e.id, Some(e.fazenda_b), &[y]).await;
    let Resposta::Opcoes(opcoes) = opcoes_de_convite(&pool, convidador, e.id, &s)
        .await
        .expect("opções do técnico")
    else {
        panic!("técnico com convidar_pessoa devia ter opções");
    };
    let grupo = |cargo_id: i64, fazenda: i64| {
        opcoes
            .combinacoes
            .iter()
            .find(|c| {
                c.cargo_id == cargo_id && c.fazenda_id == Some(fazenda) && c.sub_area_id.is_none()
            })
            .unwrap_or_else(|| panic!("combinação cargo {cargo_id} × fazenda {fazenda}"))
    };
    assert_eq!(
        grupo(alvo_usuario, e.fazenda_a).categorias,
        vec![x],
        "fazenda A só aceita X"
    );
    assert_eq!(
        grupo(alvo_usuario, e.fazenda_b).categorias,
        vec![y],
        "fazenda B só aceita Y"
    );
}

// Cargo que não aceita categoria sai com grupo vazio, mesmo para o Administrador; Usuário recebe todas as ativas.
#[tokio::test]
async fn combinacao_de_cargo_sem_categoria_sai_vazia_e_usuario_recebe_as_ativas() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let x: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, 'Categoria X') RETURNING id",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let y: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, 'Categoria Y') RETURNING id",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let alvo_usuario = cargo_proprio(&pool, e.id, "usuario", &[]).await;
    let Resposta::Opcoes(do_admin) = opcoes_de_convite(&pool, e.admin, e.id, &s)
        .await
        .expect("opções do administrador")
    else {
        panic!("administrador devia ter opções");
    };
    let curador = cargo_base(&pool, e.id, "curador").await;
    let combinacao = do_admin
        .combinacoes
        .iter()
        .find(|c| c.cargo_id == curador && c.fazenda_id.is_none() && c.sub_area_id.is_none())
        .expect("combinação curador × empresa inteira");
    assert!(
        combinacao.categorias.is_empty(),
        "cargo Curador não aceita categoria: {:?}",
        combinacao.categorias
    );
    let usuario = do_admin
        .combinacoes
        .iter()
        .find(|c| c.cargo_id == alvo_usuario && c.fazenda_id.is_none() && c.sub_area_id.is_none())
        .expect("combinação usuário × empresa inteira");
    assert!(
        usuario.categorias.contains(&x) && usuario.categorias.contains(&y),
        "administrador concede qualquer categoria ativa a Usuário: {:?}",
        usuario.categorias
    );
}

// A decisão das opções é uma consulta só: com `app.pode_convidar` sabotada (qualquer chamada levanta erro) num banco
// isolado, `opcoes_de_convite` continua respondendo. Antes, o laço chamava `app.pode_convidar` e o teste falhava.
#[tokio::test]
async fn opcoes_nao_chamam_pode_convidar_por_combinacao() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!(
        "phati_opcoes_qtd_{}_{}",
        std::process::id(),
        common::nanos()
    );
    common::criar_banco(&base, &nome).await;
    let pool = banco::conectar(&common::url_com_banco(&base, &nome))
        .await
        .unwrap();
    banco::migrar(&pool).await.unwrap();
    common::avancar_sequencias_de_teste(&pool).await;
    sqlx::query(
        "INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING",
    )
    .execute(&pool)
    .await
    .unwrap();
    let e = common::empresa(&pool).await;
    let s = segredo(&pool).await;
    let cargo = cargo_proprio(&pool, e.id, "tecnico", &["convidar_pessoa"]).await;
    let _alvo = cargo_proprio(&pool, e.id, "usuario", &[]).await;
    let convidante = nova_pessoa(&pool, false, None).await;
    conceder(&pool, convidante, cargo, e.id, Some(e.fazenda_a), &[]).await;
    conceder(&pool, convidante, cargo, e.id, Some(e.fazenda_b), &[]).await;
    sqlx::raw_sql(
        "ALTER FUNCTION app.pode_convidar(bigint,bigint,bigint,bigint,timestamptz,bigint[]) \
             RENAME TO pode_convidar_original_opcoes_teste; \
         CREATE FUNCTION app.pode_convidar(bigint,bigint,bigint,bigint,timestamptz,bigint[]) \
         RETURNS boolean LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'pode_convidar_chamado'; END $$;",
    )
    .execute(&pool)
    .await
    .unwrap();
    let resultado = opcoes_de_convite(&pool, convidante, e.id, &s).await;
    assert!(
        matches!(resultado, Ok(Resposta::Opcoes(_))),
        "opções não podem depender de app.pode_convidar por combinação: {resultado:?}"
    );
    pool.close().await;
    common::limpar_banco(&base, &nome).await;
}

async fn conceder_sub_area(
    pool: &sqlx::PgPool,
    pessoa: i64,
    cargo: i64,
    empresa: i64,
    fazenda: i64,
    sub_area: i64,
) {
    sqlx::query("INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES ($1,$2,$3,$4,$5)")
        .bind(pessoa).bind(empresa).bind(fazenda).bind(sub_area).bind(cargo)
        .execute(pool).await.unwrap();
}

// Comparação diferencial no papel app: para todo cargo e lugar candidato, as combinações da lista devem equivaler à
// decisão de `app.pode_convidar`; também testa os falsos (cargos/lugares sem par permitido).
#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn combinacoes_de_convite_equivalem_a_pode_convidar_para_admin_e_convidantes_restritos() {
    use banco::convite::{Escopo, pode_convidar};
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let app = pool_como_app().await;
    // O caso restrito precisa produzir falsos: técnico com poucas permissões, só na fazenda A.
    let convidar_limitado = cargo_proprio(
        &pool,
        e.id,
        "tecnico",
        &["convidar_pessoa", "aprovar_geometria"],
    )
    .await;
    let alvo_sem_delegacao = cargo_proprio(&pool, e.id, "curador", &["ver"]).await;
    let alvo_usuario = cargo_proprio(&pool, e.id, "usuario", &[]).await;
    let alvo_nao_delegavel = cargo_proprio(&pool, e.id, "usuario", &["aprovar_geometria"]).await;
    let restrito = nova_pessoa(&pool, false, None).await;
    let sub_area: i64 = sqlx::query_scalar(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, nome) VALUES ($1, $2, 'Sub-área restrita') RETURNING id",
    )
    .bind(e.id)
    .bind(e.fazenda_a)
    .fetch_one(&pool)
    .await
    .unwrap();
    let sub_area_irma: i64 = sqlx::query_scalar(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, nome) VALUES ($1, $2, 'Sub-área irmã') RETURNING id",
    )
    .bind(e.id)
    .bind(e.fazenda_a)
    .fetch_one(&pool)
    .await
    .unwrap();
    conceder_sub_area(
        &pool,
        restrito,
        convidar_limitado,
        e.id,
        e.fazenda_a,
        sub_area,
    )
    .await;
    let revogado = nova_pessoa(&pool, false, None).await;
    let misto = nova_pessoa(&pool, false, None).await;
    conceder_sub_area(&pool, misto, convidar_limitado, e.id, e.fazenda_a, sub_area).await;
    sqlx::query("INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, revogada_em) VALUES ($1,$2,$3,$4,now())")
        .bind(misto).bind(e.id).bind(e.fazenda_a).bind(convidar_limitado).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, inicio, fim) VALUES ($1,$2,$3,$4,now()-interval '2 days',now()-interval '1 day'), ($1,$2,$3,$4,now()+interval '1 day',now()+interval '2 days')")
        .bind(misto).bind(e.id).bind(e.fazenda_a).bind(convidar_limitado).execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, revogada_em) \
         VALUES ($1, $2, $3, $4, now())",
    )
    .bind(revogado)
    .bind(e.id)
    .bind(e.fazenda_a)
    .bind(convidar_limitado)
    .execute(&pool)
    .await
    .unwrap();
    let vencido = nova_pessoa(&pool, false, None).await;
    sqlx::query("INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, inicio, fim) VALUES ($1,$2,$3,$4,now()-interval '2 days',now()-interval '1 day')")
        .bind(vencido).bind(e.id).bind(e.fazenda_a).bind(convidar_limitado).execute(&pool).await.unwrap();
    let futuro = nova_pessoa(&pool, false, None).await;
    sqlx::query("INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, inicio, fim) VALUES ($1,$2,$3,$4,now()+interval '1 day',now()+interval '2 days')")
        .bind(futuro).bind(e.id).bind(e.fazenda_a).bind(convidar_limitado).execute(&pool).await.unwrap();
    let permissao_revogada = nova_pessoa(&pool, false, None).await;
    let cargo_permissao_revogada =
        cargo_proprio(&pool, e.id, "tecnico", &["convidar_pessoa"]).await;
    conceder(
        &pool,
        permissao_revogada,
        cargo_permissao_revogada,
        e.id,
        Some(e.fazenda_a),
        &[],
    )
    .await;
    sqlx::query("UPDATE app.cargo_permissao cp SET revogada_em = now() FROM app.permissao p WHERE cp.cargo_id = $1 AND cp.permissao_id = p.id AND p.chave = 'convidar_pessoa'")
        .bind(cargo_permissao_revogada).execute(&pool).await.unwrap();
    let convidados = [
        e.admin,
        restrito,
        revogado,
        vencido,
        futuro,
        permissao_revogada,
        misto,
    ];
    sqlx::query("UPDATE app.fazenda SET arquivada_em = now(), arquivada_por_id = $1, arquivamento = gen_random_uuid() WHERE id = $2")
        .bind(e.admin)
        .bind(e.fazenda_b)
        .execute(&pool)
        .await
        .unwrap();
    let cargos: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM app.cargo WHERE empresa_id = $1 ORDER BY id")
            .bind(e.id)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert!(
        cargos.contains(&alvo_sem_delegacao),
        "cargo alvo sem permissão delegável precisa estar entre candidatos"
    );
    assert!(
        cargos.contains(&alvo_usuario),
        "cargo Usuário sem permissão precisa ser candidato"
    );
    assert!(
        cargos.contains(&alvo_nao_delegavel),
        "cargo alvo com permissão não delegável precisa ser candidato"
    );
    let lugares: Vec<(Option<i64>, Option<i64>)> = sqlx::query_as(
        "SELECT NULL::bigint, NULL::bigint UNION ALL SELECT id, NULL::bigint FROM app.fazenda WHERE empresa_id = $1 \
         UNION ALL SELECT fazenda_id, id FROM app.sub_area WHERE empresa_id = $1 ORDER BY 1 NULLS FIRST, 2 NULLS FIRST"
    ).bind(e.id).fetch_all(&pool).await.unwrap();
    let mut falsos_restritos = 0;
    for quem in convidados {
        let opcoes_de_quem = match opcoes_de_convite(&app, quem, e.id, &s).await.unwrap() {
            Resposta::Opcoes(op) => Some(op),
            Resposta::SemAcesso | Resposta::SemAlcance => None,
        };
        for &cargo_id in &cargos {
            for (fazenda_id, sub_area_id) in &lugares {
                let esperado = opcoes_de_quem.as_ref().is_some_and(|op| {
                    op.combinacoes.iter().any(|c| {
                        c.cargo_id == cargo_id
                            && c.fazenda_id == *fazenda_id
                            && c.sub_area_id == *sub_area_id
                    })
                });
                let escopo = Escopo {
                    cargo_id,
                    empresa_id: e.id,
                    fazenda_id: *fazenda_id,
                    sub_area_id: *sub_area_id,
                    inicio: None,
                    fim: None,
                    categorias: &[],
                };
                let real = pode_convidar(&pool, quem, &escopo, &s).await.unwrap();
                assert_eq!(
                    real, esperado,
                    "convidante {quem}, cargo {cargo_id}, fazenda {fazenda_id:?}, sub-área {sub_area_id:?}"
                );
                if quem == restrito
                    && cargo_id == alvo_usuario
                    && *fazenda_id == Some(e.fazenda_a)
                    && *sub_area_id == Some(sub_area)
                {
                    assert!(real, "concedente restrito deve ter um par permitido");
                }
                if quem == restrito && *sub_area_id == Some(sub_area_irma) {
                    assert!(!real, "sub-área irmã não está coberta pela concessão");
                }
                if quem == restrito && cargo_id == alvo_nao_delegavel {
                    assert!(!real, "permissão não delegável não pode ser concedida");
                }
                falsos_restritos += usize::from(quem != e.admin && !real);
            }
        }
    }
    assert!(
        falsos_restritos > 0,
        "a comparação precisa cobrir combinações negadas"
    );
}
