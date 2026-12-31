//! Escrita do cadastro de território (spec 022, Fases 1 e 2): criar fazenda e sub-área, renomear empresa, fazenda e
//! sub-área, pela função pública do crate `banco` (`banco::territorio`). Cobre caminho feliz e infeliz: acesso negado,
//! inexistente, nome inválido e duplicado, limite de nível, pai de outra fazenda, escopo arquivado e auditoria.
//! Ids próprios (9801 a 9899). Os nomes gravados levam um sufixo único por execução, porque o banco de teste é
//! compartilhado entre os testes e as funções de escrita fazem COMMIT.
mod common;

use banco::territorio::{
    ErroCadastro, criar_fazenda, criar_sub_area, renomear_empresa, renomear_fazenda,
    renomear_sub_area,
};
use dominio::territorio::ErroTerritorio;
use sqlx::PgPool;

const EMPRESA_A: i64 = 9801;
const EMPRESA_B: i64 = 9802;
const FAZENDA_A: i64 = 9811;
const FAZENDA_OUTRA: i64 = 9812;
const SUB_RAIZ_A: i64 = 9821;
const SUB_NIVEL_3: i64 = 9823;
const SUB_RAIZ_OUTRA: i64 = 9824;
const SUB_IRMA_A: i64 = 9825;
const PESSOA_VER: i64 = 9831;
const PESSOA_CRIA: i64 = 9832;
const PESSOA_RENOMEIA: i64 = 9833;
const PESSOA_SEM_CONCESSAO: i64 = 9834;
const PESSOA_CRIA_EM_B: i64 = 9835;
const PESSOA_CRIA_NA_SUB: i64 = 9836;
const CARGO_VER: i64 = 9841;
const CARGO_CRIA: i64 = 9842;
const CARGO_RENOMEIA: i64 = 9843;
const CARGO_CRIA_EM_B: i64 = 9844;
const CARGO_CRIA_NA_SUB: i64 = 9845;

/// Sufixo único por execução: nomes de território são únicos entre os ativos, e os testes compartilham o banco.
fn sufixo() -> String {
    let agora = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{agora}")
}

/// Dados sintéticos: duas empresas, duas fazendas em A, sub-áreas de nível 1, 2 e 3 em A e uma raiz na outra fazenda.
/// Pessoas: só ver em A; criar em A (fazenda e sub-área); renomear em A; criar em B; sem concessão nenhuma.
async fn semear(pool: &PgPool) {
    let comandos = [
        "INSERT INTO app.empresa (id,nome) VALUES (9801,'Escrita J022E Empresa A') ON CONFLICT DO NOTHING",
        "INSERT INTO app.empresa (id,nome) VALUES (9802,'Escrita J022E Empresa B') ON CONFLICT DO NOTHING",
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (9811,9801,'Escrita J022E Fazenda A') ON CONFLICT DO NOTHING",
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (9812,9801,'Escrita J022E Fazenda Outra') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel,caminho) VALUES (9821,9801,9811,NULL,'Escrita J022E Gleba',1,'/') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel,caminho) VALUES (9822,9801,9811,9821,'Escrita J022E Quadra',2,'/9821/') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel,caminho) VALUES (9823,9801,9811,9822,'Escrita J022E Lote',3,'/9821/9822/') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel,caminho) VALUES (9824,9801,9812,NULL,'Escrita J022E Gleba Outra',1,'/') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel,caminho) VALUES (9825,9801,9811,NULL,'Escrita J022E Gleba Irma',1,'/') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9841,9801,'Escrita J022E Ver') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9842,9801,'Escrita J022E Criar') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9843,9801,'Escrita J022E Renomear') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9844,9802,'Escrita J022E Criar B') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9845,9801,'Escrita J022E Criar na Sub') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9841,id FROM app.permissao WHERE chave='ver' ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9842,id FROM app.permissao WHERE chave IN ('ver','criar_fazenda','criar_sub_area') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9843,id FROM app.permissao WHERE chave IN ('ver','renomear') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9844,id FROM app.permissao WHERE chave IN ('ver','criar_fazenda','criar_sub_area') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9845,id FROM app.permissao WHERE chave IN ('ver','criar_sub_area') ON CONFLICT DO NOTHING",
    ];
    for comando in comandos {
        sqlx::query(comando).execute(pool).await.unwrap();
    }
    // Pessoa sem nenhuma concessão: existe para a auditoria da tentativa negada, que nunca chega a gravar.
    sqlx::query(
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES ($1,$2,'hash') ON CONFLICT DO NOTHING",
    )
    .bind(PESSOA_SEM_CONCESSAO)
    .bind(banco::valor_legado(PESSOA_SEM_CONCESSAO))
    .execute(pool)
    .await
    .unwrap();
    for (pessoa, cargo, empresa, concessao) in [
        (PESSOA_VER, CARGO_VER, EMPRESA_A, 9851),
        (PESSOA_CRIA, CARGO_CRIA, EMPRESA_A, 9852),
        (PESSOA_RENOMEIA, CARGO_RENOMEIA, EMPRESA_A, 9853),
        (PESSOA_CRIA_EM_B, CARGO_CRIA_EM_B, EMPRESA_B, 9854),
    ] {
        sqlx::query("INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES ($1,$2,'hash') ON CONFLICT DO NOTHING")
            .bind(pessoa)
            .bind(banco::valor_legado(pessoa))
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES ($1,$2,$3,NULL,$4) ON CONFLICT DO NOTHING")
            .bind(concessao)
            .bind(pessoa)
            .bind(empresa)
            .bind(cargo)
            .execute(pool)
            .await
            .unwrap();
    }
    semear_pessoa_na_sub_area(pool).await;
}

/// Concessão só na sub-área raiz (9821): cria filha ali, não raiz da fazenda nem filha da irmã (9825).
async fn semear_pessoa_na_sub_area(pool: &PgPool) {
    sqlx::query(
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES ($1,$2,'hash') ON CONFLICT DO NOTHING",
    )
    .bind(PESSOA_CRIA_NA_SUB)
    .bind(banco::valor_legado(PESSOA_CRIA_NA_SUB))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,sub_area_id,cargo_id) VALUES (9855,$1,$2,$3,$4,$5) ON CONFLICT DO NOTHING")
        .bind(PESSOA_CRIA_NA_SUB)
        .bind(EMPRESA_A)
        .bind(FAZENDA_A)
        .bind(SUB_RAIZ_A)
        .bind(CARGO_CRIA_NA_SUB)
        .execute(pool)
        .await
        .unwrap();
}

async fn contar(pool: &PgPool, sql: &'static str, nome: &str) -> i64 {
    sqlx::query_scalar(sql)
        .bind(nome)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Nome gravado de empresa, fazenda ou sub-área, com SQL fixo por tabela (sem SQL montado com texto).
async fn nome_de(pool: &PgPool, tabela: &'static str, id: i64) -> String {
    let sql: &'static str = match tabela {
        "empresa" => "SELECT nome FROM app.empresa WHERE id=$1",
        "fazenda" => "SELECT nome FROM app.fazenda WHERE id=$1",
        _ => "SELECT nome FROM app.sub_area WHERE id=$1",
    };
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn eventos(pool: &PgPool, acao: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.evento_auditoria WHERE acao=$1")
        .bind(acao)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn criar_fazenda_grava_e_audita_com_quem_tem_criar_fazenda() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let nome = format!("Fazenda J022E Nova {}", sufixo());
    let antes = eventos(&pool, "fazenda_criada").await;
    let id = criar_fazenda(
        &app,
        PESSOA_CRIA,
        &segredo,
        EMPRESA_A,
        &nome,
        "Ponta Grossa",
    )
    .await
    .expect("quem tem criar_fazenda cria");
    assert_eq!(nome_de(&pool, "fazenda", id).await, nome);
    let (empresa, municipio): (i64, Option<String>) =
        sqlx::query_as("SELECT empresa_id, municipio FROM app.fazenda WHERE id=$1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(empresa, EMPRESA_A);
    assert_eq!(municipio.as_deref(), Some("Ponta Grossa"));
    assert_eq!(
        eventos(&pool, "fazenda_criada").await,
        antes + 1,
        "auditoria da criação na mesma transação"
    );
    let lugar: (Option<i64>, Option<i64>) = sqlx::query_as(
        "SELECT fazenda_id, sub_area_id FROM app.evento_auditoria
          WHERE acao='fazenda_criada' AND alvo_id=$1 ORDER BY id DESC LIMIT 1",
    )
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        lugar,
        (Some(id), None),
        "auditoria da fazenda grava o lugar da fazenda"
    );
}

// Regressão (paridade com servidor/territorio/testes/test_api.py:143): quem tem criar_sub_area só numa sub-área
// cria a filha dela, e a raiz e a irmã saem com o mesmo erro do inexistente. O teste roda como papel app (RLS).
#[tokio::test]
async fn quem_tem_criar_sub_area_so_numa_sub_area_cria_filha_e_nega_raiz_e_irma() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let nome_filha = format!("Filha J022E {}", sufixo());
    let filha = criar_sub_area(
        &app,
        PESSOA_CRIA_NA_SUB,
        &segredo,
        FAZENDA_A,
        Some(SUB_RAIZ_A),
        &nome_filha,
    )
    .await
    .expect("concessão na sub-área cria filha dela");
    let (pai, caminho): (Option<i64>, String) =
        sqlx::query_as("SELECT pai_id, caminho FROM app.sub_area WHERE id=$1")
            .bind(filha)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(pai, Some(SUB_RAIZ_A));
    assert_eq!(caminho, format!("/{SUB_RAIZ_A}/"));

    let raiz = criar_sub_area(
        &app,
        PESSOA_CRIA_NA_SUB,
        &segredo,
        FAZENDA_A,
        None,
        &format!("Raiz J022E {}", sufixo()),
    )
    .await
    .expect_err("sem criar_sub_area na fazenda não cria raiz");
    assert!(matches!(raiz, ErroCadastro::NaoEncontrado), "{raiz:?}");

    let irma = criar_sub_area(
        &app,
        PESSOA_CRIA_NA_SUB,
        &segredo,
        FAZENDA_A,
        Some(SUB_IRMA_A),
        &format!("Sob Irma J022E {}", sufixo()),
    )
    .await
    .expect_err("sem criar_sub_area na sub-área irmã não cria filha dela");
    assert!(matches!(irma, ErroCadastro::NaoEncontrado), "{irma:?}");
}

#[tokio::test]
async fn criar_sub_area_raiz_e_filha_gravam_nivel_e_caminho() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let raiz = criar_sub_area(
        &app,
        PESSOA_CRIA,
        &segredo,
        FAZENDA_A,
        None,
        &format!("Gleba J022E {}", sufixo()),
    )
    .await
    .expect("raiz criada");
    let (nivel_raiz, caminho_raiz): (i32, String) =
        sqlx::query_as("SELECT nivel, caminho FROM app.sub_area WHERE id=$1")
            .bind(raiz)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((nivel_raiz, caminho_raiz.as_str()), (1, "/"));

    let filha = criar_sub_area(
        &app,
        PESSOA_CRIA,
        &segredo,
        FAZENDA_A,
        Some(raiz),
        &format!("Quadra J022E {}", sufixo()),
    )
    .await
    .expect("filha criada sob a raiz");
    let (nivel_filha, caminho_filha): (i32, String) =
        sqlx::query_as("SELECT nivel, caminho FROM app.sub_area WHERE id=$1")
            .bind(filha)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(nivel_filha, 2);
    assert_eq!(caminho_filha, format!("/{raiz}/"));
    for sub in [raiz, filha] {
        let lugar: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT fazenda_id, sub_area_id FROM app.evento_auditoria
              WHERE acao='sub_area_criada' AND alvo_id=$1 ORDER BY id DESC LIMIT 1",
        )
        .bind(sub)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            lugar,
            (Some(FAZENDA_A), Some(sub)),
            "auditoria da sub-área grava fazenda e sub-área"
        );
    }
}

#[tokio::test]
async fn renomear_empresa_fazenda_e_sub_area_gravam_e_auditam_antigo_e_novo() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let nova_empresa = format!("Empresa J022E Renomeada {}", sufixo());
    renomear_empresa(&app, PESSOA_RENOMEIA, &segredo, EMPRESA_A, &nova_empresa)
        .await
        .expect("renomear empresa");
    assert_eq!(nome_de(&pool, "empresa", EMPRESA_A).await, nova_empresa);
    let detalhe: serde_json::Value = sqlx::query_scalar(
        "SELECT detalhe FROM app.evento_auditoria WHERE acao='empresa_renomeada' AND alvo_id=$1 ORDER BY id DESC LIMIT 1",
    )
    .bind(EMPRESA_A)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(detalhe["nome_novo"], nova_empresa.as_str());
    assert!(
        detalhe["nome_antigo"].is_string(),
        "nome antigo auditado: {detalhe}"
    );

    // Município único por execução: a auditoria só traz município quando muda, e o banco de teste é reaproveitado.
    let municipio = format!("Municipio J022E {}", sufixo());
    let nova_fazenda = format!("Fazenda J022E Renomeada {}", sufixo());
    renomear_fazenda(
        &app,
        PESSOA_RENOMEIA,
        &segredo,
        FAZENDA_A,
        &nova_fazenda,
        &municipio,
    )
    .await
    .expect("renomear fazenda com município");
    assert_eq!(nome_de(&pool, "fazenda", FAZENDA_A).await, nova_fazenda);
    let municipio_novo: Option<String> =
        sqlx::query_scalar("SELECT municipio FROM app.fazenda WHERE id=$1")
            .bind(FAZENDA_A)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(municipio_novo.as_deref(), Some(municipio.as_str()));
    let detalhe_fazenda: serde_json::Value = sqlx::query_scalar(
        "SELECT detalhe FROM app.evento_auditoria WHERE acao='fazenda_renomeada' AND alvo_id=$1 ORDER BY id DESC LIMIT 1",
    )
    .bind(FAZENDA_A)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(detalhe_fazenda["municipio_novo"], municipio.as_str());

    let novo_nome_sub = format!("Gleba J022E Renomeada {}", sufixo());
    renomear_sub_area(&app, PESSOA_RENOMEIA, &segredo, SUB_RAIZ_A, &novo_nome_sub)
        .await
        .expect("renomear sub-área");
    assert_eq!(nome_de(&pool, "sub_area", SUB_RAIZ_A).await, novo_nome_sub);
    conferir_lugar_das_renomeacoes(&pool).await;
}

async fn conferir_lugar_das_renomeacoes(pool: &PgPool) {
    for (acao, alvo, esperado) in [
        ("empresa_renomeada", EMPRESA_A, (None, None)),
        ("fazenda_renomeada", FAZENDA_A, (Some(FAZENDA_A), None)),
        (
            "sub_area_renomeada",
            SUB_RAIZ_A,
            (Some(FAZENDA_A), Some(SUB_RAIZ_A)),
        ),
    ] {
        let lugar: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT fazenda_id, sub_area_id FROM app.evento_auditoria
              WHERE acao=$1 AND alvo_id=$2 ORDER BY id DESC LIMIT 1",
        )
        .bind(acao)
        .bind(alvo)
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(lugar, esperado, "lugar da auditoria de {acao}");
    }
}

#[tokio::test]
async fn sem_criar_fazenda_responde_nao_encontrado_e_nao_grava() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let nome = format!("Fazenda J022E Negada {}", sufixo());
    let erro = criar_fazenda(&app, PESSOA_VER, &segredo, EMPRESA_A, &nome, "")
        .await
        .expect_err("só ver não cria fazenda");
    assert!(matches!(erro, ErroCadastro::NaoEncontrado), "{erro:?}");
    let gravadas = contar(
        &pool,
        "SELECT count(*) FROM app.fazenda WHERE nome=$1",
        &nome,
    )
    .await;
    assert_eq!(gravadas, 0);
}

#[tokio::test]
async fn sem_concessao_nao_cria_nem_renomeia_e_a_resposta_e_a_mesma() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let sem_acesso = criar_sub_area(
        &app,
        PESSOA_SEM_CONCESSAO,
        &segredo,
        FAZENDA_A,
        None,
        "Gleba J022E Sem Acesso",
    )
    .await
    .expect_err("sem concessão não cria sub-área");
    // Inexistente: mesmo erro, sem revelar o que a pessoa não alcança.
    let inexistente = renomear_sub_area(
        &app,
        PESSOA_SEM_CONCESSAO,
        &segredo,
        9999999,
        "Gleba J022E Inexistente",
    )
    .await
    .expect_err("id inexistente");
    assert!(
        matches!(sem_acesso, ErroCadastro::NaoEncontrado),
        "{sem_acesso:?}"
    );
    assert!(
        matches!(inexistente, ErroCadastro::NaoEncontrado),
        "{inexistente:?}"
    );
    assert_eq!(format!("{sem_acesso}"), format!("{inexistente}"));
}

#[tokio::test]
async fn criar_em_outra_empresa_e_renomear_empresa_alheia_nao_encontram() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    // Quem cria em B não cria fazenda em A.
    let criar = criar_fazenda(
        &app,
        PESSOA_CRIA_EM_B,
        &segredo,
        EMPRESA_A,
        "Fazenda J022E Alheia",
        "",
    )
    .await
    .expect_err("criar em empresa alheia");
    assert!(matches!(criar, ErroCadastro::NaoEncontrado), "{criar:?}");
    // Quem renomeia em A não renomeia B.
    let antes = nome_de(&pool, "empresa", EMPRESA_B).await;
    let renomear = renomear_empresa(
        &app,
        PESSOA_RENOMEIA,
        &segredo,
        EMPRESA_B,
        "Empresa J022E Tentativa",
    )
    .await
    .expect_err("renomear empresa alheia");
    assert!(
        matches!(renomear, ErroCadastro::NaoEncontrado),
        "{renomear:?}"
    );
    assert_eq!(
        nome_de(&pool, "empresa", EMPRESA_B).await,
        antes,
        "nome da empresa alheia intacto"
    );
}

#[tokio::test]
async fn quem_so_cria_nao_renomeia_fazenda() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let antes = nome_de(&pool, "fazenda", FAZENDA_A).await;
    let erro = renomear_fazenda(
        &app,
        PESSOA_CRIA,
        &segredo,
        FAZENDA_A,
        "Fazenda J022E Tentativa",
        "",
    )
    .await
    .expect_err("criar não renomeia");
    assert!(matches!(erro, ErroCadastro::NaoEncontrado), "{erro:?}");
    assert_eq!(nome_de(&pool, "fazenda", FAZENDA_A).await, antes);
}

#[tokio::test]
async fn nome_vazio_nul_ou_longo_e_recusado_pela_funcao() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    for nome in ["", "   ", "ab\0cd", &"a".repeat(201)] {
        let erro = criar_fazenda(&app, PESSOA_CRIA, &segredo, EMPRESA_A, nome, "")
            .await
            .expect_err("nome inválido");
        assert!(
            matches!(erro, ErroCadastro::Dominio(ErroTerritorio::NomeInvalido)),
            "{nome:?}: {erro:?}"
        );
    }
    let erro = renomear_empresa(&app, PESSOA_RENOMEIA, &segredo, EMPRESA_A, "   ")
        .await
        .expect_err("renomear com nome vazio");
    assert!(
        matches!(erro, ErroCadastro::Dominio(ErroTerritorio::NomeInvalido)),
        "{erro:?}"
    );
    let erro = criar_fazenda(
        &app,
        PESSOA_CRIA,
        &segredo,
        EMPRESA_A,
        "Fazenda <b>Boa</b>",
        "",
    )
    .await
    .expect_err("tag HTML recusada");
    assert!(
        matches!(erro, ErroCadastro::Dominio(ErroTerritorio::NomeComMarcacao)),
        "{erro:?}"
    );
    let legitimo = format!("Área < 5 ha {}", sufixo());
    let id = criar_fazenda(&app, PESSOA_CRIA, &segredo, EMPRESA_A, &legitimo, "")
        .await
        .expect("menor e maior legítimos passam");
    assert_eq!(nome_de(&pool, "fazenda", id).await, legitimo);
}

#[tokio::test]
async fn todo_caminho_de_escrita_recusa_nome_acima_de_200_com_erro_do_dominio() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let longo = "x".repeat(201);
    let erros = [
        renomear_empresa(&app, PESSOA_RENOMEIA, &segredo, EMPRESA_A, &longo).await,
        criar_fazenda(&app, PESSOA_CRIA, &segredo, EMPRESA_A, &longo, "")
            .await
            .map(|_| ()),
        renomear_fazenda(&app, PESSOA_RENOMEIA, &segredo, FAZENDA_A, &longo, "").await,
        criar_sub_area(&app, PESSOA_CRIA, &segredo, FAZENDA_A, None, &longo)
            .await
            .map(|_| ()),
        renomear_sub_area(&app, PESSOA_RENOMEIA, &segredo, SUB_RAIZ_A, &longo).await,
    ];
    for erro in erros {
        let erro = erro.expect_err("nome com 201 caracteres recusado");
        assert!(
            matches!(erro, ErroCadastro::Dominio(ErroTerritorio::NomeInvalido)),
            "{erro:?}"
        );
    }
}

#[tokio::test]
async fn limite_de_200_no_nome_e_no_municipio() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let base = format!("J022E Limite {}", sufixo());
    let no_limite = format!("{base}{}", "a".repeat(200 - base.chars().count()));
    assert_eq!(no_limite.chars().count(), 200);
    let id = criar_fazenda(
        &app,
        PESSOA_CRIA,
        &segredo,
        EMPRESA_A,
        &no_limite,
        &"m".repeat(200),
    )
    .await
    .expect("200 caracteres no nome e no município são aceitos");
    assert_eq!(nome_de(&pool, "fazenda", id).await.chars().count(), 200);
    let muni = criar_fazenda(
        &app,
        PESSOA_CRIA,
        &segredo,
        EMPRESA_A,
        &format!("Fazenda J022E Muni {}", sufixo()),
        &"m".repeat(201),
    )
    .await
    .expect_err("município de 201 caracteres");
    assert!(
        matches!(
            muni,
            ErroCadastro::Dominio(ErroTerritorio::MunicipioInvalido)
        ),
        "{muni:?}"
    );
}

#[tokio::test]
async fn nome_duplicado_ativo_e_recusado_sem_auditar() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let nome = format!("Fazenda J022E Dup {}", sufixo());
    let primeira = criar_fazenda(&app, PESSOA_CRIA, &segredo, EMPRESA_A, &nome, "")
        .await
        .expect("primeira criação");
    let erro = criar_fazenda(
        &app,
        PESSOA_CRIA,
        &segredo,
        EMPRESA_A,
        &nome.to_uppercase(),
        "",
    )
    .await
    .expect_err("mesmo nome sem diferenciar maiúscula");
    assert!(matches!(erro, ErroCadastro::NomeDuplicado), "{erro:?}");
    // Contagem global é frágil (outros testes criam fazendas em paralelo): olha só o alvo da criação e os órfãos.
    let eventos_da_primeira: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria WHERE acao='fazenda_criada' AND alvo_id=$1",
    )
    .bind(primeira)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(eventos_da_primeira, 1, "a criação aceita tem um evento");
    let orfaos: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria WHERE acao='fazenda_criada' AND alvo_id NOT IN (SELECT id FROM app.fazenda)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        orfaos, 0,
        "a falha não deixa evento de fazenda sem fazenda gravada"
    );
}

#[tokio::test]
async fn sub_area_de_outra_fazenda_e_nivel_4_sao_recusados() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let outra = criar_sub_area(
        &app,
        PESSOA_CRIA,
        &segredo,
        FAZENDA_A,
        Some(SUB_RAIZ_OUTRA),
        "Lote J022E Outra",
    )
    .await
    .expect_err("pai de outra fazenda");
    assert!(
        matches!(
            outra,
            ErroCadastro::Dominio(ErroTerritorio::PaiDeOutraFazenda)
        ),
        "{outra:?}"
    );
    // O pai de nível 3 não gera filha: a filha seria o nível 4.
    let quarto = criar_sub_area(
        &app,
        PESSOA_CRIA,
        &segredo,
        FAZENDA_A,
        Some(SUB_NIVEL_3),
        "Lote J022E Quarto",
    )
    .await
    .expect_err("nível acima de 3");
    assert!(
        matches!(quarto, ErroCadastro::Dominio(ErroTerritorio::NivelMaximo)),
        "{quarto:?}"
    );
    let pai_inexistente = criar_sub_area(
        &app,
        PESSOA_CRIA,
        &segredo,
        FAZENDA_A,
        Some(9999999),
        "Lote J022E Fantasma",
    )
    .await
    .expect_err("pai inexistente");
    assert!(
        matches!(pai_inexistente, ErroCadastro::NaoEncontrado),
        "{pai_inexistente:?}"
    );
}

#[tokio::test]
async fn fazenda_arquivada_recusa_escrita_com_arquivado() {
    let pool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    // Arquivamento direto pelo dono (fase 3 ainda não existe): a escrita no escopo arquivado tem de dar Arquivado.
    sqlx::query("UPDATE app.fazenda SET arquivada_em=now(), arquivada_por_id=$2, arquivamento=gen_random_uuid() WHERE id=$1")
        .bind(FAZENDA_OUTRA)
        .bind(PESSOA_CRIA)
        .execute(&pool)
        .await
        .unwrap();
    let erro = criar_sub_area(
        &app,
        PESSOA_CRIA,
        &segredo,
        FAZENDA_OUTRA,
        None,
        &format!("Gleba J022E Arq {}", sufixo()),
    )
    .await
    .expect_err("escrita em fazenda arquivada");
    assert!(matches!(erro, ErroCadastro::Arquivado), "{erro:?}");
}
