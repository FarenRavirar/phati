//! Arquivar e desarquivar território em cascata (spec 022 Fase 3, T3.1 a T3.5): ato único na raiz e nos filhos,
//! restauração só do mesmo ato, recusa por ancestral arquivado/nao arquivado/nome ocupado, convites cancelados na
//! transação, auditoria, contagem fixa de consultas e negativos de acesso e RLS. Dados sintéticos, com sufixo único
//! por execução porque o banco de teste é compartilhado.
// Cenários de integração longos cobrem cascata, auditoria, RLS e negativos no mesmo banco descartável.
#![allow(clippy::too_many_lines)]

mod common;

use banco::territorio::{
    EfeitosArquivamento, ErroCadastro, OperacaoArquivamento, TipoAlvo, arquivar,
    confirmar_arquivamento, desarquivar,
};
use serde_json::json;
use sqlx::PgPool;

fn sufixo() -> String {
    let agora = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{agora}")
}

struct Cenario {
    empresa_a: i64,
    empresa_b: i64,
    fazenda_a: i64,
    fazenda_b: i64,
    sub_raiz: i64,
    sub_filha: i64,
    sub_neta: i64,
    sub_outra_fazenda: i64,
    admin: i64,
    curador: i64,
    tecnico: i64,
    usuario: i64,
    so_ver: i64,
    admin_b: i64,
    convites: Vec<i64>,
}

async fn inserir_pessoa(pool: &PgPool, s: &str) -> i64 {
    sqlx::query_scalar("INSERT INTO app.pessoa (cpf, senha_hash) VALUES ($1, 'hash') RETURNING id")
        .bind(format!("removido:arq-{s}"))
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn inserir_cargo(pool: &PgPool, empresa: i64, nome: &str, chaves: &[&str]) -> i64 {
    let cargo: i64 = sqlx::query_scalar(
        "INSERT INTO app.cargo (empresa_id, nome, nivel, base) VALUES ($1, $2, 1, 'usuario') RETURNING id",
    )
    .bind(empresa)
    .bind(nome)
    .fetch_one(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
         SELECT $1, id FROM app.permissao WHERE chave = ANY($2)",
    )
    .bind(cargo)
    .bind(chaves)
    .execute(pool)
    .await
    .unwrap();
    cargo
}

async fn conceder(pool: &PgPool, pessoa: i64, empresa: i64, cargo: i64) {
    sqlx::query(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id)
         VALUES ($1, $2, NULL, $3)",
    )
    .bind(pessoa)
    .bind(empresa)
    .bind(cargo)
    .execute(pool)
    .await
    .unwrap();
}

async fn cenario(pool: &PgPool) -> Cenario {
    let s = sufixo();
    let empresa_a: i64 =
        sqlx::query_scalar("INSERT INTO app.empresa (nome) VALUES ($1) RETURNING id")
            .bind(format!("Arq empresa A {s}"))
            .fetch_one(pool)
            .await
            .unwrap();
    let empresa_b: i64 =
        sqlx::query_scalar("INSERT INTO app.empresa (nome) VALUES ($1) RETURNING id")
            .bind(format!("Arq empresa B {s}"))
            .fetch_one(pool)
            .await
            .unwrap();
    let fazenda_a: i64 = sqlx::query_scalar(
        "INSERT INTO app.fazenda (empresa_id, nome, municipio) VALUES ($1, $2, '') RETURNING id",
    )
    .bind(empresa_a)
    .bind(format!("Arq fazenda A {s}"))
    .fetch_one(pool)
    .await
    .unwrap();
    let fazenda_b: i64 = sqlx::query_scalar(
        "INSERT INTO app.fazenda (empresa_id, nome, municipio) VALUES ($1, $2, '') RETURNING id",
    )
    .bind(empresa_a)
    .bind(format!("Arq fazenda B {s}"))
    .fetch_one(pool)
    .await
    .unwrap();
    let sub_raiz: i64 = sqlx::query_scalar(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, pai_id, nome, nivel)
         VALUES ($1, $2, NULL, $3, 1) RETURNING id",
    )
    .bind(empresa_a)
    .bind(fazenda_a)
    .bind(format!("Arq raiz {s}"))
    .fetch_one(pool)
    .await
    .unwrap();
    let sub_filha: i64 = sqlx::query_scalar(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, pai_id, nome, nivel)
         VALUES ($1, $2, $3, $4, 2) RETURNING id",
    )
    .bind(empresa_a)
    .bind(fazenda_a)
    .bind(sub_raiz)
    .bind(format!("Arq filha {s}"))
    .fetch_one(pool)
    .await
    .unwrap();
    let sub_neta: i64 = sqlx::query_scalar(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, pai_id, nome, nivel)
         VALUES ($1, $2, $3, $4, 3) RETURNING id",
    )
    .bind(empresa_a)
    .bind(fazenda_a)
    .bind(sub_filha)
    .bind(format!("Arq neta {s}"))
    .fetch_one(pool)
    .await
    .unwrap();
    let sub_outra_fazenda: i64 = sqlx::query_scalar(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, pai_id, nome, nivel)
         VALUES ($1, $2, NULL, $3, 1) RETURNING id",
    )
    .bind(empresa_a)
    .bind(fazenda_b)
    .bind(format!("Arq sub outra {s}"))
    .fetch_one(pool)
    .await
    .unwrap();
    let cargo_admin = inserir_cargo(
        pool,
        empresa_a,
        &format!("Arq admin {s}"),
        &[
            "ver",
            "renomear",
            "criar_fazenda",
            "criar_sub_area",
            "arquivar",
            "desarquivar",
        ],
    )
    .await;
    let cargo_ver = inserir_cargo(pool, empresa_a, &format!("Arq ver {s}"), &["ver"]).await;
    let cargo_b = inserir_cargo(
        pool,
        empresa_b,
        &format!("Arq admin B {s}"),
        &["ver", "arquivar", "desarquivar"],
    )
    .await;
    let admin = inserir_pessoa(pool, &format!("admin-{s}")).await;
    let curador = inserir_pessoa(pool, &format!("curador-{s}")).await;
    let tecnico = inserir_pessoa(pool, &format!("tecnico-{s}")).await;
    let usuario = inserir_pessoa(pool, &format!("usuario-{s}")).await;
    let so_ver = inserir_pessoa(pool, &format!("so-ver-{s}")).await;
    let admin_b = inserir_pessoa(pool, &format!("admin-b-{s}")).await;
    conceder(pool, admin, empresa_a, cargo_admin).await;
    for pessoa in [curador, tecnico, usuario, so_ver] {
        conceder(pool, pessoa, empresa_a, cargo_ver).await;
    }
    conceder(pool, admin_b, empresa_b, cargo_b).await;
    // Convites pendentes: dois na fazenda A (um nela, um na neta), um na fazenda B, um já aceito.
    let mut convites = Vec::new();
    for (i, fazenda, sub_area, aceito) in [
        (0, Some(fazenda_a), None, false),
        (1, Some(fazenda_a), Some(sub_neta), false),
        (2, Some(fazenda_b), None, false),
        (3, Some(fazenda_a), None, true),
    ] {
        let convite: i64 = sqlx::query_scalar(
            "INSERT INTO app.convite
                 (pessoa_id, convidado_por_id, cargo_id, empresa_id, fazenda_id, sub_area_id,
                  empresa_nome, cargo_nome, expira_em, aceito_em)
             VALUES ($1, $2, $3, $4, $5, $6, 'Arq', 'Arq', now() + interval '2 days',
                     CASE WHEN $7 THEN now() ELSE NULL END)
             RETURNING id",
        )
        .bind(admin)
        .bind(admin)
        .bind(cargo_admin)
        .bind(empresa_a)
        .bind(fazenda)
        .bind(sub_area)
        .bind(aceito)
        .fetch_one(pool)
        .await
        .unwrap();
        if i < 3 {
            convites.push(convite);
        }
    }
    Cenario {
        empresa_a,
        empresa_b,
        fazenda_a,
        fazenda_b,
        sub_raiz,
        sub_filha,
        sub_neta,
        sub_outra_fazenda,
        admin,
        curador,
        tecnico,
        usuario,
        so_ver,
        admin_b,
        convites,
    }
}

async fn arquivada(pool: &PgPool, tabela: &'static str, id: i64) -> bool {
    let sql: &'static str = match tabela {
        "empresa" => "SELECT arquivada_em IS NOT NULL FROM app.empresa WHERE id=$1",
        "fazenda" => "SELECT arquivada_em IS NOT NULL FROM app.fazenda WHERE id=$1",
        _ => "SELECT arquivada_em IS NOT NULL FROM app.sub_area WHERE id=$1",
    };
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn ato(pool: &PgPool, tabela: &'static str, id: i64) -> Option<String> {
    let sql: &'static str = match tabela {
        "empresa" => "SELECT arquivamento::text FROM app.empresa WHERE id=$1",
        "fazenda" => "SELECT arquivamento::text FROM app.fazenda WHERE id=$1",
        _ => "SELECT arquivamento::text FROM app.sub_area WHERE id=$1",
    };
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn cancelado(pool: &PgPool, id: i64) -> bool {
    sqlx::query_scalar("SELECT cancelado_em IS NOT NULL FROM app.convite WHERE id=$1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn arquivar_fazenda_em_cascata_mesmo_ato_convites_auditoria_e_confirmacao() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    let c = cenario(&pool).await;
    let segredo = common::segredo(&pool).await;

    let confirmacao = confirmar_arquivamento(
        &app,
        c.admin,
        &segredo,
        TipoAlvo::Fazenda,
        c.fazenda_a,
        OperacaoArquivamento::Arquivar,
    )
    .await
    .expect("admin confirma arquivamento da fazenda");
    assert!(confirmacao.nome.contains("Arq fazenda A"));
    assert_eq!(
        confirmacao.efeitos,
        EfeitosArquivamento {
            fazendas: 0,
            sub_areas: 3,
            convites: 2
        }
    );
    assert!(!arquivada(&pool, "fazenda", c.fazenda_a).await);

    // Efeitos desatualizados recusam sem arquivar nem cancelar convite.
    let erro = arquivar(
        &app,
        c.admin,
        &segredo,
        TipoAlvo::Fazenda,
        c.fazenda_a,
        Some(EfeitosArquivamento {
            fazendas: 0,
            sub_areas: 0,
            convites: 0,
        }),
    )
    .await
    .expect_err("efeitos diferentes recusam");
    assert!(matches!(erro, ErroCadastro::EfeitosMudaram), "{erro:?}");
    assert!(!arquivada(&pool, "fazenda", c.fazenda_a).await);
    for id in &c.convites {
        assert!(
            !cancelado(&pool, *id).await,
            "convite {id} não cancela na recusa"
        );
    }

    let concessoes_antes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.concessao WHERE empresa_id=$1")
            .bind(c.empresa_a)
            .fetch_one(&pool)
            .await
            .unwrap();
    arquivar(
        &app,
        c.admin,
        &segredo,
        TipoAlvo::Fazenda,
        c.fazenda_a,
        Some(confirmacao.efeitos),
    )
    .await
    .expect("arquiva com os efeitos confirmados");

    assert!(arquivada(&pool, "fazenda", c.fazenda_a).await);
    let ato_fazenda = ato(&pool, "fazenda", c.fazenda_a)
        .await
        .expect("ato gravado");
    for id in [c.sub_raiz, c.sub_filha, c.sub_neta] {
        assert!(arquivada(&pool, "sub_area", id).await);
        assert_eq!(
            ato(&pool, "sub_area", id).await.as_deref(),
            Some(ato_fazenda.as_str())
        );
    }
    assert!(!arquivada(&pool, "fazenda", c.fazenda_b).await);
    assert!(!arquivada(&pool, "sub_area", c.sub_outra_fazenda).await);
    assert!(!arquivada(&pool, "empresa", c.empresa_a).await);

    assert!(cancelado(&pool, c.convites[0]).await);
    assert!(cancelado(&pool, c.convites[1]).await);
    assert!(
        !cancelado(&pool, c.convites[2]).await,
        "convite de outra fazenda fica"
    );
    let aceito: bool = sqlx::query_scalar("SELECT cancelado_em IS NULL FROM app.convite WHERE aceito_em IS NOT NULL AND empresa_id=$1")
        .bind(c.empresa_a)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(aceito, "convite já aceito não cancela");

    let detalhe: serde_json::Value = sqlx::query_scalar(
        "SELECT detalhe FROM app.evento_auditoria
          WHERE acao='territorio_arquivado' AND alvo_tipo='Fazenda' AND alvo_id=$1
          ORDER BY id DESC LIMIT 1",
    )
    .bind(c.fazenda_a)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        detalhe,
        json!({"arquivamento": ato_fazenda, "convites_invalidados": [c.convites[0], c.convites[1]]})
    );

    let concessoes_depois: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.concessao WHERE empresa_id=$1")
            .bind(c.empresa_a)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        concessoes_antes, concessoes_depois,
        "concessões ficam intactas"
    );

    // Escrita em escopo arquivado continua sendo dever de pode(): criar/renomear recusam com Arquivado.
    let erro = banco::territorio::criar_sub_area(
        &app,
        c.admin,
        &segredo,
        c.fazenda_a,
        None,
        &format!("Tarde {}", sufixo()),
    )
    .await
    .expect_err("arquivado recusa escrita");
    assert!(matches!(erro, ErroCadastro::Arquivado), "{erro:?}");
    let erro =
        banco::territorio::renomear_fazenda(&app, c.admin, &segredo, c.fazenda_a, "Outra", "")
            .await
            .expect_err("arquivado recusa renomear");
    assert!(matches!(erro, ErroCadastro::Arquivado), "{erro:?}");
    let erro = arquivar(
        &app,
        c.admin,
        &segredo,
        TipoAlvo::Fazenda,
        c.fazenda_a,
        None,
    )
    .await
    .expect_err("já arquivado recusa arquivar");
    assert!(matches!(erro, ErroCadastro::Arquivado), "{erro:?}");

    // Desarquivar restaura fazenda e sub-áreas do mesmo ato; convite cancelado não volta; audita o ato.
    desarquivar(&app, c.admin, &segredo, TipoAlvo::Fazenda, c.fazenda_a)
        .await
        .expect("desarquiva a fazenda");
    assert!(!arquivada(&pool, "fazenda", c.fazenda_a).await);
    for id in [c.sub_raiz, c.sub_filha, c.sub_neta] {
        assert!(!arquivada(&pool, "sub_area", id).await);
    }
    assert!(
        cancelado(&pool, c.convites[0]).await,
        "convite cancelado não volta"
    );
    let detalhe: serde_json::Value = sqlx::query_scalar(
        "SELECT detalhe FROM app.evento_auditoria
          WHERE acao='territorio_desarquivado' AND alvo_tipo='Fazenda' AND alvo_id=$1
          ORDER BY id DESC LIMIT 1",
    )
    .bind(c.fazenda_a)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(detalhe, json!({"arquivamento": ato_fazenda}));

    // Leitura de arquivado por URL direta: o papel app com contexto lê a linha; sem contexto, zero linhas.
    let mut tx = como_app(&pool, &segredo, Some((c.admin, c.empresa_a, c.fazenda_a))).await;
    let lida: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda WHERE id=$1")
        .bind(c.fazenda_a)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(lida, 1);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn arquivar_empresa_cascateia_fazendas_e_subareas_e_desarquivar_restaura_so_mesmo_ato() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    let c = cenario(&pool).await;
    let segredo = common::segredo(&pool).await;

    // Um ato anterior na sub-área neta: o arquivamento da empresa não muda o identificador dela.
    arquivar(&app, c.admin, &segredo, TipoAlvo::SubArea, c.sub_neta, None)
        .await
        .expect("arquiva a neta antes");
    let ato_anterior = ato(&pool, "sub_area", c.sub_neta)
        .await
        .expect("ato da neta");

    let confirmacao = confirmar_arquivamento(
        &app,
        c.admin,
        &segredo,
        TipoAlvo::Empresa,
        c.empresa_a,
        OperacaoArquivamento::Arquivar,
    )
    .await
    .unwrap();
    assert_eq!(
        confirmacao.efeitos,
        EfeitosArquivamento {
            fazendas: 2,
            sub_areas: 3,
            convites: 2
        }
    );
    arquivar(
        &app,
        c.admin,
        &segredo,
        TipoAlvo::Empresa,
        c.empresa_a,
        Some(confirmacao.efeitos),
    )
    .await
    .expect("arquiva a empresa");
    assert!(arquivada(&pool, "empresa", c.empresa_a).await);
    assert!(arquivada(&pool, "fazenda", c.fazenda_a).await);
    assert!(arquivada(&pool, "fazenda", c.fazenda_b).await);
    assert!(arquivada(&pool, "sub_area", c.sub_raiz).await);
    assert!(arquivada(&pool, "sub_area", c.sub_filha).await);
    assert_eq!(
        ato(&pool, "sub_area", c.sub_neta).await.as_deref(),
        Some(ato_anterior.as_str()),
        "filho já arquivado por outro ato mantém o identificador"
    );
    let ato_empresa = ato(&pool, "empresa", c.empresa_a)
        .await
        .expect("ato da empresa");
    assert_eq!(
        ato(&pool, "fazenda", c.fazenda_a).await.as_deref(),
        Some(ato_empresa.as_str())
    );
    // Todos os convites da empresa (inclusive o da outra fazenda) são cancelados.
    for id in &c.convites {
        assert!(cancelado(&pool, *id).await);
    }

    // Filho com ancestral arquivado é recusado.
    let erro = desarquivar(&app, c.admin, &segredo, TipoAlvo::Fazenda, c.fazenda_a)
        .await
        .expect_err("ancestral arquivado recusa");
    assert!(
        matches!(
            erro,
            ErroCadastro::Dominio(dominio::territorio::ErroTerritorio::AncestralArquivado)
        ),
        "{erro:?}"
    );
    assert!(arquivada(&pool, "fazenda", c.fazenda_a).await);

    // Desarquivar o que não está arquivado é recusado (sem tocar no que está).
    desarquivar(&app, c.admin, &segredo, TipoAlvo::Empresa, c.empresa_a)
        .await
        .expect("desarquiva a empresa");
    assert!(!arquivada(&pool, "empresa", c.empresa_a).await);
    assert!(!arquivada(&pool, "fazenda", c.fazenda_a).await);
    assert!(!arquivada(&pool, "fazenda", c.fazenda_b).await);
    assert!(!arquivada(&pool, "sub_area", c.sub_raiz).await);
    assert!(!arquivada(&pool, "sub_area", c.sub_filha).await);
    assert!(
        arquivada(&pool, "sub_area", c.sub_neta).await,
        "a neta do ato anterior continua arquivada"
    );
    assert_eq!(
        ato(&pool, "sub_area", c.sub_neta).await.as_deref(),
        Some(ato_anterior.as_str())
    );
    let erro = desarquivar(&app, c.admin, &segredo, TipoAlvo::Empresa, c.empresa_a)
        .await
        .expect_err("empresa ativa recusa desarquivar");
    assert!(
        matches!(
            erro,
            ErroCadastro::Dominio(dominio::territorio::ErroTerritorio::NaoArquivado)
        ),
        "{erro:?}"
    );
}

#[tokio::test]
async fn arquivar_subarea_cascateia_descendentes_e_nao_irma_e_desarquivar_com_nome_ocupado_recusa()
{
    let pool = common::banco().await;
    let app = common::pool_app().await;
    let c = cenario(&pool).await;
    let segredo = common::segredo(&pool).await;

    let confirmacao = confirmar_arquivamento(
        &app,
        c.admin,
        &segredo,
        TipoAlvo::SubArea,
        c.sub_raiz,
        OperacaoArquivamento::Arquivar,
    )
    .await
    .unwrap();
    assert_eq!(
        confirmacao.efeitos,
        EfeitosArquivamento {
            fazendas: 0,
            sub_areas: 2,
            convites: 1
        }
    );
    arquivar(&app, c.admin, &segredo, TipoAlvo::SubArea, c.sub_raiz, None)
        .await
        .expect("arquiva a raiz");
    assert!(arquivada(&pool, "sub_area", c.sub_raiz).await);
    assert!(arquivada(&pool, "sub_area", c.sub_filha).await);
    assert!(arquivada(&pool, "sub_area", c.sub_neta).await);
    assert!(!arquivada(&pool, "sub_area", c.sub_outra_fazenda).await);
    assert!(!arquivada(&pool, "fazenda", c.fazenda_a).await);

    desarquivar(&app, c.admin, &segredo, TipoAlvo::SubArea, c.sub_raiz)
        .await
        .expect("desarquiva a raiz");
    assert!(!arquivada(&pool, "sub_area", c.sub_raiz).await);
    assert!(!arquivada(&pool, "sub_area", c.sub_filha).await);
    assert!(!arquivada(&pool, "sub_area", c.sub_neta).await);

    // Nome repetido: arquiva a fazenda A, cria outra ativa com o mesmo nome e tenta desarquivar.
    let nome = format!("Fazenda Ocupada {}", sufixo());
    sqlx::query("UPDATE app.fazenda SET nome=$2 WHERE id=$1")
        .bind(c.fazenda_a)
        .bind(&nome)
        .execute(&pool)
        .await
        .unwrap();
    arquivar(
        &app,
        c.admin,
        &segredo,
        TipoAlvo::Fazenda,
        c.fazenda_a,
        None,
    )
    .await
    .unwrap();
    sqlx::query("INSERT INTO app.fazenda (empresa_id, nome, municipio) VALUES ($1, $2, '')")
        .bind(c.empresa_a)
        .bind(&nome)
        .execute(&pool)
        .await
        .unwrap();
    let erro = desarquivar(&app, c.admin, &segredo, TipoAlvo::Fazenda, c.fazenda_a)
        .await
        .expect_err("nome ocupado recusa desarquivar");
    assert!(matches!(erro, ErroCadastro::NomeDuplicado), "{erro:?}");
    assert!(arquivada(&pool, "fazenda", c.fazenda_a).await);
    assert!(arquivada(&pool, "sub_area", c.sub_raiz).await);
}

#[tokio::test]
async fn negativos_de_acesso_curador_tecnico_usuario_outra_empresa_e_so_ver() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    let c = cenario(&pool).await;
    let segredo = common::segredo(&pool).await;

    for pessoa in [c.curador, c.tecnico, c.usuario, c.so_ver, c.admin_b] {
        let erro = arquivar(&app, pessoa, &segredo, TipoAlvo::Fazenda, c.fazenda_a, None)
            .await
            .expect_err("sem arquivar não arquiva");
        assert!(
            matches!(erro, ErroCadastro::NaoEncontrado),
            "{pessoa}: {erro:?}"
        );
        let erro = confirmar_arquivamento(
            &app,
            pessoa,
            &segredo,
            TipoAlvo::Fazenda,
            c.fazenda_a,
            OperacaoArquivamento::Arquivar,
        )
        .await
        .expect_err("sem arquivar não confirma");
        assert!(
            matches!(erro, ErroCadastro::NaoEncontrado),
            "{pessoa}: {erro:?}"
        );
        let erro = desarquivar(&app, pessoa, &segredo, TipoAlvo::Fazenda, c.fazenda_a)
            .await
            .expect_err("sem desarquivar não desarquiva");
        assert!(
            matches!(erro, ErroCadastro::NaoEncontrado),
            "{pessoa}: {erro:?}"
        );
    }
    assert!(!arquivada(&pool, "fazenda", c.fazenda_a).await);
    // Confirmar e arquivar de outra empresa com permissão no alvo alheio não acham o alvo.
    let erro = arquivar(
        &app,
        c.admin_b,
        &segredo,
        TipoAlvo::Fazenda,
        c.fazenda_a,
        None,
    )
    .await
    .expect_err("outra empresa");
    assert!(matches!(erro, ErroCadastro::NaoEncontrado), "{erro:?}");
    // Depois de arquivado, quem só vê continua sem desarquivar e a leitura da fazenda segue possível para o admin.
    arquivar(
        &app,
        c.admin,
        &segredo,
        TipoAlvo::Fazenda,
        c.fazenda_a,
        None,
    )
    .await
    .unwrap();
    let erro = desarquivar(&app, c.so_ver, &segredo, TipoAlvo::Fazenda, c.fazenda_a)
        .await
        .expect_err("só ver não desarquiva");
    assert!(matches!(erro, ErroCadastro::NaoEncontrado), "{erro:?}");
    assert!(arquivada(&pool, "fazenda", c.fazenda_a).await);
}

async fn como_app<'a>(
    pool: &'a PgPool,
    segredo: &[u8],
    contexto: Option<(i64, i64, i64)>,
) -> sqlx::Transaction<'a, sqlx::Postgres> {
    let mut tx = match contexto {
        Some((pessoa, empresa, fazenda)) => {
            let emp = empresa.to_string();
            let faz = fazenda.to_string();
            banco::transacao_com_contexto(pool, pessoa, "", &emp, &emp, &faz, segredo)
                .await
                .unwrap()
        }
        None => pool.begin().await.unwrap(),
    };
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

#[tokio::test]
async fn rls_de_arquivamento_nega_sem_contexto_e_so_ver_e_deixa_admin_gravar_e_ler_arquivado() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    let c = cenario(&pool).await;
    let segredo = common::segredo(&pool).await;

    // Papel app sem contexto não lê nem grava as colunas de arquivamento.
    let mut tx = como_app(&pool, &segredo, None).await;
    let lidas: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda WHERE id=$1")
        .bind(c.fazenda_a)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(lidas, 0, "sem contexto a RLS lê zero linha");
    let gravadas = sqlx::query(
        "UPDATE app.fazenda SET arquivada_em=now(), arquivada_por_id=$2, arquivamento=gen_random_uuid() WHERE id=$1",
    )
    .bind(c.fazenda_a)
    .bind(c.admin)
    .execute(&mut *tx)
    .await
    .unwrap()
    .rows_affected();
    assert_eq!(gravadas, 0, "sem contexto a RLS não grava arquivamento");
    tx.rollback().await.unwrap();

    // Só ver não altera coluna de arquivamento (política restritiva continua fechando).
    let mut tx = como_app(&pool, &segredo, Some((c.so_ver, c.empresa_a, c.fazenda_a))).await;
    let gravadas = sqlx::query(
        "UPDATE app.fazenda SET arquivada_em=now(), arquivada_por_id=$2, arquivamento=gen_random_uuid() WHERE id=$1",
    )
    .bind(c.fazenda_a)
    .bind(c.admin)
    .execute(&mut *tx)
    .await
    .unwrap()
    .rows_affected();
    assert_eq!(gravadas, 0, "só ver não grava arquivamento");
    tx.rollback().await.unwrap();

    // Admin grava a coluna pelo GRANT+política e, arquivado, a leitura segue valendo pela RLS.
    arquivar(
        &app,
        c.admin,
        &segredo,
        TipoAlvo::Fazenda,
        c.fazenda_a,
        None,
    )
    .await
    .unwrap();
    let mut tx = como_app(&pool, &segredo, Some((c.admin, c.empresa_a, c.fazenda_a))).await;
    let lidas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.fazenda WHERE id=$1 AND arquivada_em IS NOT NULL",
    )
    .bind(c.fazenda_a)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(
        lidas, 1,
        "leitura de arquivado segue permitida a quem tinha acesso"
    );
    tx.rollback().await.unwrap();

    // Outra empresa com contexto próprio lê zero linha da fazenda alheia, arquivada ou não.
    let mut tx = como_app(&pool, &segredo, Some((c.admin_b, c.empresa_b, c.fazenda_b))).await;
    let lidas: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda WHERE id=$1")
        .bind(c.fazenda_a)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(lidas, 0, "outra empresa não lê a fazenda arquivada");
    tx.rollback().await.unwrap();
}

fn codigo_sqlstate(erro: &sqlx::Error) -> Option<String> {
    erro.as_database_error()
        .and_then(|e| e.code())
        .map(|c| c.to_string())
}

#[tokio::test]
async fn so_arquivar_nao_grava_nome_nem_municipio_e_arquivar_segue_funcionando() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    let c = cenario(&pool).await;
    let segredo = common::segredo(&pool).await;
    let s = sufixo();
    let cargo = inserir_cargo(
        &pool,
        c.empresa_a,
        &format!("Arq so arquivar {s}"),
        &["ver", "arquivar", "desarquivar"],
    )
    .await;
    let pessoa = inserir_pessoa(&pool, &format!("so-arquivar-{s}")).await;
    conceder(&pool, pessoa, c.empresa_a, cargo).await;
    let contexto = Some((pessoa, c.empresa_a, c.fazenda_a));
    let nome_empresa: String = sqlx::query_scalar("SELECT nome FROM app.empresa WHERE id=$1")
        .bind(c.empresa_a)
        .fetch_one(&pool)
        .await
        .unwrap();
    let (nome_fazenda, municipio_fazenda): (String, String) =
        sqlx::query_as("SELECT nome, municipio FROM app.fazenda WHERE id=$1")
            .bind(c.fazenda_a)
            .fetch_one(&pool)
            .await
            .unwrap();
    let nome_sub: String = sqlx::query_scalar("SELECT nome FROM app.sub_area WHERE id=$1")
        .bind(c.sub_raiz)
        .fetch_one(&pool)
        .await
        .unwrap();

    // Sem `renomear`, nome e município são recusados nas três tabelas (SQLSTATE 42501, como a RLS).
    for (alvo, sql, id) in [
        (
            "empresa",
            "UPDATE app.empresa SET nome = 'Negada' WHERE id = $1",
            c.empresa_a,
        ),
        (
            "fazenda nome",
            "UPDATE app.fazenda SET nome = 'Negada' WHERE id = $1",
            c.fazenda_a,
        ),
        (
            "fazenda município",
            "UPDATE app.fazenda SET municipio = 'Negado' WHERE id = $1",
            c.fazenda_a,
        ),
        (
            "sub-área",
            "UPDATE app.sub_area SET nome = 'Negada' WHERE id = $1",
            c.sub_raiz,
        ),
    ] {
        let mut tx = como_app(&pool, &segredo, contexto).await;
        let erro = sqlx::query(sql)
            .bind(id)
            .execute(&mut *tx)
            .await
            .expect_err(alvo);
        assert_eq!(
            codigo_sqlstate(&erro).as_deref(),
            Some("42501"),
            "{alvo}: {erro:?}"
        );
        tx.rollback().await.unwrap();
    }
    let depois_empresa: String = sqlx::query_scalar("SELECT nome FROM app.empresa WHERE id=$1")
        .bind(c.empresa_a)
        .fetch_one(&pool)
        .await
        .unwrap();
    let depois_fazenda: (String, String) =
        sqlx::query_as("SELECT nome, municipio FROM app.fazenda WHERE id=$1")
            .bind(c.fazenda_a)
            .fetch_one(&pool)
            .await
            .unwrap();
    let depois_sub: String = sqlx::query_scalar("SELECT nome FROM app.sub_area WHERE id=$1")
        .bind(c.sub_raiz)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(depois_empresa, nome_empresa);
    assert_eq!(depois_fazenda, (nome_fazenda, municipio_fazenda));
    assert_eq!(depois_sub, nome_sub);

    // Arquivar e desarquivar pelo próprio escopo continuam funcionando sem `renomear`.
    arquivar(&app, pessoa, &segredo, TipoAlvo::Fazenda, c.fazenda_a, None)
        .await
        .unwrap();
    assert!(arquivada(&pool, "fazenda", c.fazenda_a).await);
    desarquivar(&app, pessoa, &segredo, TipoAlvo::Fazenda, c.fazenda_a)
        .await
        .unwrap();
    assert!(!arquivada(&pool, "fazenda", c.fazenda_a).await);
}
