mod common;

// Fixtures com IDs altos e próprios para não colidirem com os outros testes que compartilham o banco descartável.
const OUTRA_EMPRESA: i64 = 2101;
const OUTRA_FAZENDA: i64 = 2102;
const OUTRA_PESSOA: i64 = 2103;
const OUTRO_CARGO: i64 = 2104;
const OUTRA_CONCESSAO: i64 = 2105;
const OUTRA_CAMADA: i64 = 2106;
const PESSOA_SEM_CONCESSAO: i64 = 2107;

async fn inserir_pessoa(pool: &sqlx::PgPool, id: i64) {
    sqlx::query(
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES ($1,$2,'hash') ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(banco::valor_legado(id))
    .execute(pool)
    .await
    .unwrap();
}

async fn inserir_outra_empresa_com_concessao(pool: &sqlx::PgPool) {
    sqlx::query("INSERT INTO app.empresa (id,nome) VALUES ($1,'Outra Empresa Sintetica') ON CONFLICT DO NOTHING")
        .bind(OUTRA_EMPRESA)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES ($1,$2,'Outra Fazenda Sintetica') ON CONFLICT DO NOTHING",
    )
    .bind(OUTRA_FAZENDA)
    .bind(OUTRA_EMPRESA)
    .execute(pool)
    .await
    .unwrap();
    inserir_pessoa(pool, OUTRA_PESSOA).await;
    sqlx::query(
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES ($1,$2,'Leitura') ON CONFLICT DO NOTHING",
    )
    .bind(OUTRO_CARGO)
    .bind(OUTRA_EMPRESA)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id)
         SELECT $1,id FROM app.permissao WHERE chave='ver' ON CONFLICT DO NOTHING",
    )
    .bind(OUTRO_CARGO)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    )
    .bind(OUTRA_CONCESSAO)
    .bind(OUTRA_PESSOA)
    .bind(OUTRA_EMPRESA)
    .bind(OUTRA_FAZENDA)
    .bind(OUTRO_CARGO)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.camada (id,empresa_id,fazenda_id,nome)
         VALUES ($1,$2,$3,'Camada da Outra Empresa') ON CONFLICT DO NOTHING",
    )
    .bind(OUTRA_CAMADA)
    .bind(OUTRA_EMPRESA)
    .bind(OUTRA_FAZENDA)
    .execute(pool)
    .await
    .unwrap();
}

async fn inserir_pessoa_sem_concessao(pool: &sqlx::PgPool) {
    inserir_pessoa(pool, PESSOA_SEM_CONCESSAO).await;
}

#[tokio::test]
async fn pessoa_de_outra_empresa_nao_ve_linhas_da_empresa_alheia() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_outra_empresa_com_concessao(&pool).await;
    let segredo = common::segredo(&pool).await;
    let do_dono: i64 = sqlx::query_scalar("SELECT count(*) FROM app.camada WHERE id IN (70, $1)")
        .bind(OUTRA_CAMADA)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(do_dono, 2, "controle positivo: o dono vê as duas camadas");

    let mut tx = banco::transacao_com_contexto(
        &pool,
        OUTRA_PESSOA,
        "",
        &OUTRA_EMPRESA.to_string(),
        &OUTRA_EMPRESA.to_string(),
        &OUTRA_FAZENDA.to_string(),
        &segredo,
    )
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let visiveis: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM app.camada WHERE id IN (70, $1) ORDER BY id")
            .bind(OUTRA_CAMADA)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    assert_eq!(
        visiveis,
        vec![OUTRA_CAMADA],
        "pessoa de outra empresa só pode ver a camada da própria concessão"
    );
    let alheia: bool = sqlx::query_scalar("SELECT app.autorizado(10, 20, NULL, 'ver')")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let propria: bool = sqlx::query_scalar("SELECT app.autorizado($1, $2, NULL, 'ver')")
        .bind(OUTRA_EMPRESA)
        .bind(OUTRA_FAZENDA)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(
        !alheia,
        "concessão de outra empresa não autoriza a empresa 10"
    );
    assert!(propria, "controle positivo: a concessão própria autoriza");
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn pessoa_sem_concessao_nao_ve_linhas() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_pessoa_sem_concessao(&pool).await;
    let segredo = common::segredo(&pool).await;

    let mut controle = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *controle)
        .await
        .unwrap();
    let visivel: i64 = sqlx::query_scalar("SELECT count(*) FROM app.camada WHERE id = 70")
        .fetch_one(&mut *controle)
        .await
        .unwrap();
    assert_eq!(visivel, 1, "controle positivo: pessoa 30 tem concessão");
    controle.rollback().await.unwrap();

    let mut tx =
        banco::transacao_com_contexto(&pool, PESSOA_SEM_CONCESSAO, "", "10", "10", "20", &segredo)
            .await
            .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM app.camada WHERE id = 70")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(total, 0, "pessoa sem concessão não pode ver a camada 70");
    let permitido: bool = sqlx::query_scalar("SELECT app.autorizado(10, 20, NULL, 'ver')")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(!permitido);
    tx.rollback().await.unwrap();
}

async fn inserir_fixtures_de_escopo(pool: &sqlx::PgPool) {
    for sql in [
        "INSERT INTO app.nivel_divisao (id,empresa_id,nivel,nome) VALUES (2110,10,1,'Nivel Sintetico') ON CONFLICT DO NOTHING",
        "INSERT INTO app.categoria_dado (id,empresa_id,nome) VALUES (2111,10,'Categoria Sintetica') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome) VALUES (2112,10,20,NULL,'Subarea Sintetica') ON CONFLICT DO NOTHING",
        "INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente) VALUES (2113,10,20,70,true) ON CONFLICT DO NOTHING",
        "INSERT INTO app.feicao (id,empresa_id,fazenda_id,sub_area_id,versao_id,geometria) VALUES (2114,10,20,2112,2113,ST_GeomFromText('POINT(-47 -15)',4326)) ON CONFLICT DO NOTHING",
        "INSERT INTO app.valor_atributo (id,empresa_id,fazenda_id,sub_area_id,feicao_id,chave,valor,origem,unidade,fonte,data_referencia,metodo) VALUES (2115,10,20,2112,2114,'area','1','medicao','ha','Fonte sintetica',CURRENT_DATE,'campo') ON CONFLICT DO NOTHING",
    ] {
        sqlx::query(sql).execute(pool).await.unwrap();
    }
}

// Consulta direta fora do helper de transação sob o papel app, sem contexto: todas as tabelas de escopo
// devolvem zero, apesar de o dono enxergar linhas em cada uma.
#[tokio::test]
async fn consulta_direta_fora_do_bloco_sem_contexto_devolve_zero_linhas() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_fixtures_de_escopo(&pool).await;

    let tabelas = [
        ("empresa", "SELECT count(*) FROM app.empresa"),
        ("nivel_divisao", "SELECT count(*) FROM app.nivel_divisao"),
        ("fazenda", "SELECT count(*) FROM app.fazenda"),
        ("sub_area", "SELECT count(*) FROM app.sub_area"),
        ("cargo", "SELECT count(*) FROM app.cargo"),
        ("categoria_dado", "SELECT count(*) FROM app.categoria_dado"),
        ("concessao", "SELECT count(*) FROM app.concessao"),
        ("camada", "SELECT count(*) FROM app.camada"),
        ("versao_camada", "SELECT count(*) FROM app.versao_camada"),
        ("feicao", "SELECT count(*) FROM app.feicao"),
        ("valor_atributo", "SELECT count(*) FROM app.valor_atributo"),
    ];
    for (tabela, sql_contagem) in &tabelas {
        let do_dono: i64 = sqlx::query_scalar(*sql_contagem)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert!(do_dono > 0, "controle positivo: dono vê {tabela}");
    }

    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    for (tabela, sql_contagem) in &tabelas {
        let total: i64 = sqlx::query_scalar(*sql_contagem)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert_eq!(total, 0, "papel app sem contexto viu linhas em {tabela}");
    }
    let valido: bool = sqlx::query_scalar("SELECT app.contexto_valido()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(!valido, "contexto ausente não pode ser válido");
    tx.rollback().await.unwrap();
}

#[test]
fn regra_pura_negar_por_padrao() {
    let autorizado = dominio::Autorizacao {
        pessoa_id: 30,
        empresa_id: 10,
        fazenda_id: Some(20),
        sub_area_id: None,
        pode_ver: true,
        pode_editar: false,
        pode_criar_fazenda: false,
        pode_criar_sub_area: false,
        pode_renomear: false,
        pode_lancar_matricula: false,
        pode_tornar_revisao_vigente: false,
        pode_arquivar: false,
        pode_desarquivar: false,
        revogada: false,
        inicio: true,
        fim: false,
    };
    assert!(!dominio::pode(
        30,
        dominio::Acao::Ver,
        dominio::Alvo::Fazenda {
            empresa_id: 10,
            fazenda_id: 21,
            arquivado: false,
        },
        &[autorizado]
    ));
    assert!(!dominio::pode(
        30,
        dominio::Acao::Editar,
        dominio::Alvo::Fazenda {
            empresa_id: 10,
            fazenda_id: 20,
            arquivado: false,
        },
        &[autorizado]
    ));
    assert!(!dominio::pode(
        999,
        dominio::Acao::Ver,
        dominio::Alvo::Fazenda {
            empresa_id: 10,
            fazenda_id: 20,
            arquivado: false,
        },
        &[autorizado]
    ));
    assert!(!dominio::pode(
        30,
        dominio::Acao::Ver,
        dominio::Alvo::Fazenda {
            empresa_id: 10,
            fazenda_id: 20,
            arquivado: false,
        },
        &[]
    ));
}
