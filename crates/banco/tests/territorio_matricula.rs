//! Cartório, matrícula, versão e vigência pela API de escrita (`banco::matricula`, spec 022 R15 e A14; D231). Caminho
//! feliz (cadastro com alias entre empresas, lançamento, ajuste que gera versão nova, vigência pelo Administrador) e
//! infeliz (CNS repetido, dado inválido, número repetido, cartório alheio, sem ação, Técnico sem vigência, troca
//! de vigente, histórico que não aceita UPDATE/DELETE, contexto ausente). Ids próprios (9781 a 9799); CNS único por execução.
mod common;

use banco::matricula::{
    DadosCartorio, DadosVersao, ajustar_perimetro, cadastrar_cartorio, lancar_matricula,
    tornar_vigente,
};
use banco::territorio::ErroCadastro;
use sqlx::PgPool;

const EMPRESA_A: i64 = 9901;
const EMPRESA_B: i64 = 9902;
const FAZENDA_A: i64 = 9911;
const TECNICO_A: i64 = 9781;
const APROVADOR_A: i64 = 9782;
const TECNICO_B: i64 = 9783;
const SO_VER_A: i64 = 9784;
const SEM_CONCESSAO: i64 = 9799;

fn unico() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos()
}

fn cns_novo() -> String {
    format!("{:06}", unico() % 1_000_000)
}

fn versao<'a>(perimetro: &'a str, motivo: Option<&'a str>) -> DadosVersao<'a> {
    DadosVersao {
        perimetro,
        area_ha: 120.5,
        titularidade: "Titular Sintetico",
        motivo,
    }
}

/// Seed próprio: empresa A (da semente) com Técnico (lança), Aprovador (lança e torna vigente) e só-ver; empresa B com
/// Técnico. A concessão é de empresa inteira (fazenda nula), como nas outras suítes de território.
async fn semear(pool: &PgPool) {
    common::semear_territorio_sintetico(pool).await;
    let comandos = [
        "INSERT INTO app.empresa (id,nome) VALUES (9902,'Matricula J022 Empresa B') ON CONFLICT DO NOTHING",
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (9913,9902,'Matricula J022 Fazenda B') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9781,9901,'Matricula J022 Tecnico A') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9782,9901,'Matricula J022 Aprovador A') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9783,9902,'Matricula J022 Tecnico B') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9784,9901,'Matricula J022 So Ver') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9781,id FROM app.permissao WHERE chave IN ('ver','lancar_matricula') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9782,id FROM app.permissao WHERE chave IN ('ver','lancar_matricula','tornar_revisao_vigente') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9783,id FROM app.permissao WHERE chave IN ('ver','lancar_matricula') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9784,id FROM app.permissao WHERE chave='ver' ON CONFLICT DO NOTHING",
    ];
    for comando in comandos {
        sqlx::query(comando).execute(pool).await.unwrap();
    }
    for (pessoa, empresa, cargo, concessao) in [
        (TECNICO_A, EMPRESA_A, 9781_i64, 9781_i64),
        (APROVADOR_A, EMPRESA_A, 9782, 9782),
        (TECNICO_B, EMPRESA_B, 9783, 9783),
        (SO_VER_A, EMPRESA_A, 9784, 9784),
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
}

async fn contar_versoes(pool: &PgPool, matricula: i64) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.matricula_versao WHERE matricula_id = $1")
        .bind(matricula)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn contar_vigencias(pool: &PgPool, matricula: i64) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.matricula_vigencia WHERE matricula_id = $1")
        .bind(matricula)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Cartório de A, cadastrado pelo Técnico de A; devolve o id.
async fn cartorio_de_a(pool: &PgPool, cns: &str) -> i64 {
    let segredo = common::segredo(pool).await;
    cadastrar_cartorio(
        &common::pool_app().await,
        TECNICO_A,
        &segredo,
        EMPRESA_A,
        &DadosCartorio {
            nome: "Cartorio J022 Matricula",
            comarca: "Comarca Sintetica",
            uf: "PR",
            cns,
        },
    )
    .await
    .expect("técnico de A cadastra cartório da própria empresa")
}

#[tokio::test]
async fn feliz_cns_de_outra_empresa_entra_como_alias_do_principal() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cns = cns_novo();
    let principal = cartorio_de_a(&pool, &cns).await;
    let alias = cadastrar_cartorio(
        &app,
        TECNICO_B,
        &segredo,
        EMPRESA_B,
        &DadosCartorio {
            nome: "Cartorio J022 Alias",
            comarca: "Comarca Sintetica",
            uf: "PR",
            cns: &cns,
        },
    )
    .await
    .expect("mesmo CNS em outra empresa entra como alias");
    let apontado: Option<i64> =
        sqlx::query_scalar("SELECT principal_id FROM app.cartorio WHERE id = $1")
            .bind(alias)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(apontado, Some(principal), "alias aponta para o principal");
}

#[tokio::test]
async fn infeliz_cns_repetido_na_mesma_empresa_e_recusado() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cns = cns_novo();
    cartorio_de_a(&pool, &cns).await;
    let erro = cadastrar_cartorio(
        &app,
        TECNICO_A,
        &segredo,
        EMPRESA_A,
        &DadosCartorio {
            nome: "Cartorio J022 Repetido",
            comarca: "Comarca Sintetica",
            uf: "PR",
            cns: &cns,
        },
    )
    .await
    .expect_err("a empresa já tem o principal desse CNS");
    assert!(matches!(erro, ErroCadastro::CartorioDuplicado), "{erro}");
}

#[tokio::test]
async fn infeliz_cns_ja_cadastrado_como_alias_na_empresa_e_recusado() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cns = cns_novo();
    cartorio_de_a(&pool, &cns).await;
    cadastrar_cartorio(
        &app,
        TECNICO_B,
        &segredo,
        EMPRESA_B,
        &DadosCartorio {
            nome: "Cartorio J022 Alias B",
            comarca: "Comarca Sintetica",
            uf: "PR",
            cns: &cns,
        },
    )
    .await
    .expect("primeiro cadastro da empresa B vira alias");
    let erro = cadastrar_cartorio(
        &app,
        TECNICO_B,
        &segredo,
        EMPRESA_B,
        &DadosCartorio {
            nome: "Cartorio J022 Alias B Repetido",
            comarca: "Comarca Sintetica",
            uf: "PR",
            cns: &cns,
        },
    )
    .await
    .expect_err("CNS que já é alias da empresa não pode ser cadastrado de novo");
    assert!(matches!(erro, ErroCadastro::CartorioDuplicado), "{erro}");
}

#[tokio::test]
async fn infeliz_dado_de_cartorio_fora_do_formato_e_recusado() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cns_bom = cns_novo();
    let uf = cadastrar_cartorio(
        &app,
        TECNICO_A,
        &segredo,
        EMPRESA_A,
        &DadosCartorio {
            nome: "C",
            comarca: "Comarca",
            uf: "pr",
            cns: &cns_bom,
        },
    )
    .await
    .expect_err("UF minúscula é recusada");
    assert!(matches!(uf, ErroCadastro::DadoInvalido("uf")), "{uf}");
    let cns = cadastrar_cartorio(
        &app,
        TECNICO_A,
        &segredo,
        EMPRESA_A,
        &DadosCartorio {
            nome: "C",
            comarca: "Comarca",
            uf: "PR",
            cns: "12ab56",
        },
    )
    .await
    .expect_err("CNS com letra é recusado");
    assert!(matches!(cns, ErroCadastro::DadoInvalido("cns")), "{cns}");
    let nome = cadastrar_cartorio(
        &app,
        TECNICO_A,
        &segredo,
        EMPRESA_A,
        &DadosCartorio {
            nome: "   ",
            comarca: "Comarca",
            uf: "PR",
            cns: &cns_novo(),
        },
    )
    .await
    .expect_err("nome vazio é recusado");
    assert!(matches!(nome, ErroCadastro::Dominio(_)), "{nome}");
}

#[tokio::test]
async fn escopo_arquivado_recusa_cadastrar_lancar_ajustar_e_tornar_vigente() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let fazenda: i64 =
        sqlx::query_scalar("INSERT INTO app.fazenda (empresa_id,nome) VALUES ($1,$2) RETURNING id")
            .bind(EMPRESA_A)
            .bind(format!("Fazenda de Arquivamento J022 {}", unico()))
            .fetch_one(&pool)
            .await
            .unwrap();
    let cartorio = cartorio_de_a(&pool, &cns_novo()).await;
    let (matricula, versao_id) = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        fazenda,
        cartorio,
        &format!("M{}", unico()),
        &versao("Perimetro arquivado", None),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE app.fazenda SET arquivada_em=now(), arquivada_por_id=$2, arquivamento=gen_random_uuid() WHERE id=$1")
        .bind(fazenda).bind(APROVADOR_A).execute(&pool).await.unwrap();

    let lancar = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        fazenda,
        cartorio,
        &format!("M{}", unico()),
        &versao("Tentativa", None),
    )
    .await
    .expect_err("fazenda arquivada impede lançamento");
    assert!(matches!(lancar, ErroCadastro::Arquivado), "{lancar}");
    let ajustar = ajustar_perimetro(
        &app,
        TECNICO_A,
        &segredo,
        matricula,
        &versao("Tentativa", None),
    )
    .await
    .expect_err("fazenda arquivada impede ajuste");
    assert!(matches!(ajustar, ErroCadastro::Arquivado), "{ajustar}");
    let vigente = tornar_vigente(
        &app,
        APROVADOR_A,
        &segredo,
        matricula,
        versao_id,
        "Aprovado",
    )
    .await
    .expect_err("fazenda arquivada impede vigência");
    assert!(matches!(vigente, ErroCadastro::Arquivado), "{vigente}");
}

#[tokio::test]
async fn escopo_empresa_arquivado_recusa_cadastrar_cartorio() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let empresa: i64 =
        sqlx::query_scalar("INSERT INTO app.empresa (nome) VALUES ($1) RETURNING id")
            .bind(format!("Empresa Arquivada J022 {}", unico()))
            .fetch_one(&pool)
            .await
            .unwrap();
    let cargo: i64 = sqlx::query_scalar(
        "INSERT INTO app.cargo (empresa_id,nome) VALUES ($1,'Cartorio J022') RETURNING id",
    )
    .bind(empresa)
    .fetch_one(&pool)
    .await
    .unwrap();
    let pessoa: i64 =
        sqlx::query_scalar("SELECT nextval(pg_get_serial_sequence('app.pessoa','id'))")
            .fetch_one(&pool)
            .await
            .unwrap();
    sqlx::query("INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES ($1,$2,'hash')")
        .bind(pessoa)
        .bind(banco::valor_legado(pessoa))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT $1,id FROM app.permissao WHERE chave IN ('ver','lancar_matricula')")
        .bind(cargo).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO app.concessao (pessoa_id,empresa_id,cargo_id) VALUES ($1,$2,$3)")
        .bind(pessoa)
        .bind(empresa)
        .bind(cargo)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE app.empresa SET arquivada_em=now(), arquivada_por_id=$2, arquivamento=gen_random_uuid() WHERE id=$1")
        .bind(empresa).bind(pessoa).execute(&pool).await.unwrap();
    let erro = cadastrar_cartorio(
        &app,
        pessoa,
        &segredo,
        empresa,
        &DadosCartorio {
            nome: "Cartorio J022 Arquivado",
            comarca: "Comarca Sintetica",
            uf: "PR",
            cns: &cns_novo(),
        },
    )
    .await
    .expect_err("empresa arquivada impede cadastro de cartório");
    assert!(matches!(erro, ErroCadastro::Arquivado), "{erro}");
}

#[tokio::test]
async fn feliz_empresas_distintas_usam_mesmo_numero_no_mesmo_cns() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cns = cns_novo();
    let cartorio_a = cartorio_de_a(&pool, &cns).await;
    let cartorio_b = cadastrar_cartorio(
        &app,
        TECNICO_B,
        &segredo,
        EMPRESA_B,
        &DadosCartorio {
            nome: "Cartorio J022 Alias Matricula",
            comarca: "Comarca Sintetica",
            uf: "PR",
            cns: &cns,
        },
    )
    .await
    .expect("mesmo CNS em outra empresa entra como alias");
    let numero = format!("M{}", unico());
    let (matricula, _versao) = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio_a,
        &numero,
        &versao("Perimetro sintetico", None),
    )
    .await
    .expect("técnico lança matrícula na fazenda da empresa");
    assert_eq!(contar_versoes(&pool, matricula).await, 1);
    lancar_matricula(
        &app,
        TECNICO_B,
        &segredo,
        9913,
        cartorio_b,
        &numero,
        &versao("Perimetro sintetico", None),
    )
    .await
    .expect("empresas distintas podem usar o mesmo número no mesmo CNS");
}

#[tokio::test]
async fn versao_inexistente_ou_de_outra_matricula_retorna_nao_encontrado() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cartorio = cartorio_de_a(&pool, &cns_novo()).await;
    let (matricula, _) = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &format!("M{}", unico()),
        &versao("Perimetro um", None),
    )
    .await
    .unwrap();
    let erro = tornar_vigente(&app, APROVADOR_A, &segredo, matricula, i64::MAX, "Aprovado")
        .await
        .expect_err("versão inexistente não pode virar 500");
    assert!(matches!(erro, ErroCadastro::NaoEncontrado), "{erro}");
    let (_, outra_versao) = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &format!("M{}", unico()),
        &versao("Perimetro dois", None),
    )
    .await
    .unwrap();
    let erro = tornar_vigente(
        &app,
        APROVADOR_A,
        &segredo,
        matricula,
        outra_versao,
        "Aprovado",
    )
    .await
    .expect_err("versão de outra matrícula não pode virar 500");
    assert!(matches!(erro, ErroCadastro::NaoEncontrado), "{erro}");
}

#[tokio::test]
async fn infeliz_numero_repetido_na_mesma_empresa_em_outro_cartorio_e_recusado() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cns = cns_novo();
    let cartorio = cartorio_de_a(&pool, &cns).await;
    let outro_cartorio = cartorio_de_a(&pool, &cns_novo()).await;
    let numero = format!("M{}", unico());
    lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &numero,
        &versao("Perimetro sintetico", None),
    )
    .await
    .expect("primeira matrícula");
    let erro = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        outro_cartorio,
        &numero,
        &versao("Perimetro sintetico", None),
    )
    .await
    .expect_err("número repetido na mesma empresa é recusado mesmo em outro cartório");
    assert!(matches!(erro, ErroCadastro::NumeroDuplicado), "{erro}");
}

#[tokio::test]
async fn infeliz_cartorio_de_outra_empresa_e_sem_acao_ou_contexto_sao_negados() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cartorio_a = cartorio_de_a(&pool, &cns_novo()).await;
    let cartorio_b: i64 = sqlx::query_scalar(
        "INSERT INTO app.cartorio (empresa_id, nome, comarca, uf, cns) VALUES ($1,'Cartorio J022 B','Comarca','PR',$2) RETURNING id",
    )
    .bind(EMPRESA_B)
    .bind(cns_novo())
    .fetch_one(&pool)
    .await
    .unwrap();
    // Técnico de B não lança na fazenda de A.
    let alheio = lancar_matricula(
        &app,
        TECNICO_B,
        &segredo,
        FAZENDA_A,
        cartorio_a,
        &format!("M{}", unico()),
        &versao("Perimetro sintetico", None),
    )
    .await
    .expect_err("empresa B não lança na fazenda da empresa A");
    assert!(matches!(alheio, ErroCadastro::NaoEncontrado), "{alheio}");
    // Técnico de A não usa cartório de B: sai NaoEncontrado antes do INSERT.
    let cartorio_alheio = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio_b,
        &format!("M{}", unico()),
        &versao("Perimetro sintetico", None),
    )
    .await
    .expect_err("cartório de outra empresa não recebe matrícula desta empresa");
    assert!(
        matches!(cartorio_alheio, ErroCadastro::NaoEncontrado),
        "{cartorio_alheio}"
    );
}

#[tokio::test]
async fn infeliz_so_ver_e_sem_concessao_nao_lancam() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cartorio_a = cartorio_de_a(&pool, &cns_novo()).await;
    // Quem só vê não lança.
    let so_ver = lancar_matricula(
        &app,
        SO_VER_A,
        &segredo,
        FAZENDA_A,
        cartorio_a,
        &format!("M{}", unico()),
        &versao("Perimetro sintetico", None),
    )
    .await
    .expect_err("quem só vê não lança matrícula");
    assert!(matches!(so_ver, ErroCadastro::NaoEncontrado), "{so_ver}");
    // Pessoa sem concessão nenhuma: contexto ausente.
    let sem_contexto = lancar_matricula(
        &app,
        SEM_CONCESSAO,
        &segredo,
        FAZENDA_A,
        cartorio_a,
        &format!("M{}", unico()),
        &versao("Perimetro sintetico", None),
    )
    .await
    .expect_err("pessoa sem concessão não lança");
    assert!(
        matches!(sem_contexto, ErroCadastro::NaoEncontrado),
        "{sem_contexto}"
    );
}

#[tokio::test]
async fn ajuste_de_perimetro_gera_versao_nova_e_preserva_a_anterior() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cartorio = cartorio_de_a(&pool, &cns_novo()).await;
    let (matricula, versao_1) = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &format!("M{}", unico()),
        &versao("Perimetro antigo", Some("Lançamento inicial")),
    )
    .await
    .unwrap();
    let versao_2 = ajustar_perimetro(
        &app,
        TECNICO_A,
        &segredo,
        matricula,
        &versao("Perimetro novo", Some("Ajuste de divisa")),
    )
    .await
    .expect("ajuste de perímetro grava versão nova");
    assert_ne!(versao_1, versao_2);
    assert_eq!(contar_versoes(&pool, matricula).await, 2);
    let antigo: String =
        sqlx::query_scalar("SELECT perimetro FROM app.matricula_versao WHERE id = $1")
            .bind(versao_1)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(antigo, "Perimetro antigo", "a versão anterior não muda");
}

#[tokio::test]
async fn historico_nao_aceita_update_nem_delete_pelo_papel_app() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cartorio = cartorio_de_a(&pool, &cns_novo()).await;
    let (_matricula, versao_1) = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &format!("M{}", unico()),
        &versao("Perimetro sintetico", None),
    )
    .await
    .unwrap();
    for comando in [
        "UPDATE app.matricula_versao SET perimetro = 'x' WHERE id = $1",
        "DELETE FROM app.matricula_versao WHERE id = $1",
        "UPDATE app.matricula_vigencia SET justificativa = 'x' WHERE versao_id = $1",
        "DELETE FROM app.matricula_vigencia WHERE versao_id = $1",
    ] {
        let mut tx =
            banco::transacao_com_contexto(&pool, TECNICO_A, "", "9901", "9901", "9911", &segredo)
                .await
                .unwrap();
        sqlx::query("SET LOCAL ROLE app")
            .execute(&mut *tx)
            .await
            .unwrap();
        let erro = sqlx::query(comando)
            .bind(versao_1)
            .execute(&mut *tx)
            .await
            .expect_err("histórico é só de inserção");
        let codigo = erro
            .as_database_error()
            .and_then(|e| e.code())
            .map(|c| c.to_string());
        assert_eq!(codigo.as_deref(), Some("42501"), "{comando}: {erro}");
        tx.rollback().await.unwrap();
    }
}

#[tokio::test]
async fn aprovador_torna_vigente_e_tecnico_e_segunda_vigencia_sao_recusados() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cartorio = cartorio_de_a(&pool, &cns_novo()).await;
    let (matricula, versao_1) = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &format!("M{}", unico()),
        &versao("Perimetro sintetico", None),
    )
    .await
    .unwrap();

    // Técnico lança, mas não torna vigente: negado, sem linha gravada.
    let tecnico = tornar_vigente(&app, TECNICO_A, &segredo, matricula, versao_1, "Conferido")
        .await
        .expect_err("técnico não torna vigente");
    assert!(matches!(tecnico, ErroCadastro::NaoEncontrado), "{tecnico}");
    assert_eq!(contar_vigencias(&pool, matricula).await, 0);

    // Administrador (aqui o perfil de aprovação) torna vigente.
    tornar_vigente(
        &app,
        APROVADOR_A,
        &segredo,
        matricula,
        versao_1,
        "Conferido em campo",
    )
    .await
    .expect("aprovador torna vigente");
    assert_eq!(contar_vigencias(&pool, matricula).await, 1);

    // Repetir a versão que já vale sai JaVigente.
    let repetida = tornar_vigente(&app, APROVADOR_A, &segredo, matricula, versao_1, "De novo")
        .await
        .expect_err("a mesma versão não entra duas vezes em seguida");
    assert!(matches!(repetida, ErroCadastro::JaVigente), "{repetida}");
}

/// Arranjo comum: matrícula lançada em A com a primeira versão já vigente. Devolve (matrícula, versão).
async fn matricula_vigente(pool: &PgPool, app: &PgPool) -> (i64, i64) {
    semear(pool).await;
    let segredo = common::segredo(pool).await;
    let cartorio = cartorio_de_a(pool, &cns_novo()).await;
    let (matricula, versao_1) = lancar_matricula(
        app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &format!("M{}", unico()),
        &versao("Perimetro sintetico", None),
    )
    .await
    .unwrap();
    tornar_vigente(app, APROVADOR_A, &segredo, matricula, versao_1, "Conferido")
        .await
        .unwrap();
    (matricula, versao_1)
}

#[tokio::test]
async fn ajuste_so_troca_a_vigente_pelo_aprovador_e_guarda_o_historico() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    let (matricula, versao_1) = matricula_vigente(&pool, &app).await;
    let segredo = common::segredo(&pool).await;

    // Ajuste de perímetro: a versão nova em análise não substitui a vigente.
    let versao_2 = ajustar_perimetro(
        &app,
        TECNICO_A,
        &segredo,
        matricula,
        &versao("Perimetro ajustado", Some("Ajuste de divisa")),
    )
    .await
    .unwrap();
    assert_eq!(vigente(&pool, matricula).await.0, versao_1);
    tornar_vigente(&app, TECNICO_A, &segredo, matricula, versao_2, "x")
        .await
        .expect_err("técnico não troca a vigente");
    assert_eq!(vigente(&pool, matricula).await.0, versao_1);

    tornar_vigente(
        &app,
        APROVADOR_A,
        &segredo,
        matricula,
        versao_2,
        "Novo levantamento",
    )
    .await
    .expect("aprovador troca a vigente");
    assert_eq!(
        vigente(&pool, matricula).await,
        (versao_2, APROVADOR_A, "Novo levantamento".to_owned())
    );
    assert_eq!(
        contar_vigencias(&pool, matricula).await,
        2,
        "a vigência anterior fica no histórico"
    );
}

/// (versão, aprovador, justificativa) da vigente: a linha mais nova da matrícula.
async fn vigente(pool: &PgPool, matricula: i64) -> (i64, i64, String) {
    sqlx::query_as(
        "SELECT versao_id, aprovador_id, justificativa FROM app.matricula_vigencia
          WHERE matricula_id = $1 ORDER BY id DESC LIMIT 1",
    )
    .bind(matricula)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Pelo papel `app`, sem passar pela API: outra empresa, sem ação e sem contexto não leem nem escrevem matrícula,
/// versão nem vigência; quem tem só `lancar_matricula` não insere vigência.
#[tokio::test]
async fn rls_do_papel_app_nega_leitura_de_matricula_e_historico_alheios() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    let (matricula, _) = matricula_vigente(&pool, &app).await;
    let segredo = common::segredo(&pool).await;

    let leituras = [
        "SELECT count(*) FROM app.matricula WHERE id = $1",
        "SELECT count(*) FROM app.matricula_versao WHERE matricula_id = $1",
        "SELECT count(*) FROM app.matricula_vigencia WHERE matricula_id = $1",
    ];
    for (pessoa, empresa, fazenda, ve) in [
        (TECNICO_A, "9901", "9911", 1_i64),
        (TECNICO_B, "9902", "9913", 0),
    ] {
        for leitura in leituras {
            let mut tx = banco::transacao_com_contexto(
                &app, pessoa, "", empresa, empresa, fazenda, &segredo,
            )
            .await
            .unwrap();
            let achadas: i64 = sqlx::query_scalar(leitura)
                .bind(matricula)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            assert_eq!(achadas, ve, "pessoa {pessoa}: {leitura}");
        }
    }
    for leitura in leituras {
        let achadas: i64 = sqlx::query_scalar(leitura)
            .bind(matricula)
            .fetch_one(&app)
            .await
            .unwrap();
        assert_eq!(achadas, 0, "sem contexto: {leitura}");
    }
}

/// Quem não lança não insere versão; quem não torna vigente não insere vigência.
#[tokio::test]
async fn rls_do_papel_app_nega_escrita_de_versao_e_vigencia() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    let (matricula, versao_1) = matricula_vigente(&pool, &app).await;
    let segredo = common::segredo(&pool).await;

    let versao_direta = "INSERT INTO app.matricula_versao (empresa_id, matricula_id, perimetro, area_informada_ha, titularidade, autor_id) VALUES (9901, $1, 'x', 1, 'x', $2)";
    let vigencia_direta = "INSERT INTO app.matricula_vigencia (empresa_id, matricula_id, versao_id, aprovador_id, justificativa) VALUES (9901, $1, $3, $2, 'x')";
    for (pessoa, empresa, fazenda, comando) in [
        (TECNICO_B, "9902", "9913", versao_direta),
        (TECNICO_B, "9902", "9913", vigencia_direta),
        (SO_VER_A, "9901", "9911", versao_direta),
        (SO_VER_A, "9901", "9911", vigencia_direta),
        (TECNICO_A, "9901", "9911", vigencia_direta),
    ] {
        let mut tx =
            banco::transacao_com_contexto(&app, pessoa, "", empresa, empresa, fazenda, &segredo)
                .await
                .unwrap();
        let mut consulta = sqlx::query(comando).bind(matricula).bind(pessoa);
        if comando == vigencia_direta {
            consulta = consulta.bind(versao_1);
        }
        let erro = consulta
            .execute(&mut *tx)
            .await
            .expect_err("a RLS recusa a escrita");
        let codigo = erro.as_database_error().and_then(|e| e.code());
        assert_eq!(codigo.as_deref(), Some("42501"), "pessoa {pessoa}: {erro}");
    }
    assert_eq!(contar_versoes(&pool, matricula).await, 1);
    assert_eq!(contar_vigencias(&pool, matricula).await, 1);
}

fn codigo_sql(erro: &sqlx::Error) -> Option<String> {
    erro.as_database_error()
        .and_then(|e| e.code())
        .map(|c| c.to_string())
}

// Regressão (0026): quem lança não grava versão com `autor_id` de outra pessoa; o próprio id passa.
#[tokio::test]
async fn rls_do_papel_app_amarra_autor_a_pessoa_do_contexto() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    let (matricula, _) = matricula_vigente(&pool, &app).await;
    let segredo = common::segredo(&pool).await;
    let inserir = "INSERT INTO app.matricula_versao (empresa_id, matricula_id, perimetro, area_informada_ha, titularidade, autor_id) VALUES (9901, $1, 'x', 1, 'x', $2)";

    let mut tx =
        banco::transacao_com_contexto(&app, TECNICO_A, "", "9901", "9901", "9911", &segredo)
            .await
            .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let forjado = sqlx::query(inserir)
        .bind(matricula)
        .bind(APROVADOR_A)
        .execute(&mut *tx)
        .await
        .expect_err("autor_id de outra pessoa é recusado pela RLS");
    assert_eq!(codigo_sql(&forjado).as_deref(), Some("42501"), "{forjado}");
    tx.rollback().await.unwrap();

    let mut tx =
        banco::transacao_com_contexto(&app, TECNICO_A, "", "9901", "9901", "9911", &segredo)
            .await
            .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let propria = sqlx::query(inserir)
        .bind(matricula)
        .bind(TECNICO_A)
        .execute(&mut *tx)
        .await
        .expect("autor_id da própria pessoa passa");
    assert_eq!(propria.rows_affected(), 1);
    tx.rollback().await.unwrap();
}

// Regressão (0026): quem torna vigente não grava `aprovador_id` de outra pessoa; o próprio id passa.
#[tokio::test]
async fn rls_do_papel_app_amarra_aprovador_a_pessoa_do_contexto() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    let (matricula, _) = matricula_vigente(&pool, &app).await;
    let segredo = common::segredo(&pool).await;
    let versao_2 = ajustar_perimetro(
        &app,
        TECNICO_A,
        &segredo,
        matricula,
        &versao("Perimetro novo", Some("Ajuste de divisa")),
    )
    .await
    .unwrap();
    let inserir = "INSERT INTO app.matricula_vigencia (empresa_id, matricula_id, versao_id, aprovador_id, justificativa) VALUES (9901, $1, $2, $3, 'x')";

    let mut tx =
        banco::transacao_com_contexto(&app, APROVADOR_A, "", "9901", "9901", "9911", &segredo)
            .await
            .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let forjado = sqlx::query(inserir)
        .bind(matricula)
        .bind(versao_2)
        .bind(TECNICO_A)
        .execute(&mut *tx)
        .await
        .expect_err("aprovador_id de outra pessoa é recusado pela RLS");
    assert_eq!(codigo_sql(&forjado).as_deref(), Some("42501"), "{forjado}");
    tx.rollback().await.unwrap();

    let mut tx =
        banco::transacao_com_contexto(&app, APROVADOR_A, "", "9901", "9901", "9911", &segredo)
            .await
            .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let propria = sqlx::query(inserir)
        .bind(matricula)
        .bind(versao_2)
        .bind(APROVADOR_A)
        .execute(&mut *tx)
        .await
        .expect("aprovador_id da própria pessoa passa");
    assert_eq!(propria.rows_affected(), 1);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn vigencia_com_versao_de_outra_matricula_retorna_nao_encontrado() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cartorio = cartorio_de_a(&pool, &cns_novo()).await;
    let (matricula_1, _) = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &format!("M{}", unico()),
        &versao("Perimetro um", None),
    )
    .await
    .unwrap();
    let (_matricula_2, versao_de_2) = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &format!("M{}", unico()),
        &versao("Perimetro dois", None),
    )
    .await
    .unwrap();
    let erro = tornar_vigente(&app, APROVADOR_A, &segredo, matricula_1, versao_de_2, "x")
        .await
        .expect_err("versão de outra matrícula não vira vigente desta");
    assert!(matches!(erro, ErroCadastro::NaoEncontrado), "{erro}");
}

// Valor que o f64 aceita (< 1e10), mas que o Postgres converteria para 9999999999.99995 e estouraria numeric(14,4):
// o mesmo arredondamento escala 4 no Rust deixa em 9999999999.9999, dentro do limite, e grava sem 500.
#[tokio::test]
async fn area_9999999999_999949_arredonda_na_escala_4_e_grava_sem_estourar() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cartorio = cartorio_de_a(&pool, &cns_novo()).await;
    let dados = DadosVersao {
        perimetro: "Perimetro sintetico",
        area_ha: 9999999999.999949,
        titularidade: "Titular Sintetico",
        motivo: None,
    };
    let (_matricula, versao) = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &format!("M{}", unico()),
        &dados,
    )
    .await
    .expect("área no limite do numeric(14,4) depois do arredondamento escala 4");
    let gravada: String = sqlx::query_scalar(
        "SELECT area_informada_ha::text FROM app.matricula_versao WHERE id = $1",
    )
    .bind(versao)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(gravada, "9999999999.9999");
}

// Área que o f64 aceita (< 1e10) mas que arredonda para 10000000000.0000 em numeric(14,4): sai dado inválido (400),
// nunca erro de banco (500). O limite é o do numeric(14,4) depois do arredondamento (10^14 - 1 em escala 10^4).
#[tokio::test]
async fn infeliz_area_que_estoura_numeric_14_4_e_dado_invalido_antes_do_banco() {
    let pool: PgPool = common::banco().await;
    let app = common::pool_app().await;
    semear(&pool).await;
    let segredo = common::segredo(&pool).await;
    let cartorio = cartorio_de_a(&pool, &cns_novo()).await;
    let dados = DadosVersao {
        perimetro: "Perimetro sintetico",
        area_ha: 9999999999.999999,
        titularidade: "Titular Sintetico",
        motivo: None,
    };
    let erro = lancar_matricula(
        &app,
        TECNICO_A,
        &segredo,
        FAZENDA_A,
        cartorio,
        &format!("M{}", unico()),
        &dados,
    )
    .await
    .expect_err("área acima do numeric(14,4) é recusada antes do banco");
    assert!(matches!(erro, ErroCadastro::DadoInvalido("area")), "{erro}");
}
