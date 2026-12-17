use dominio::catalogo::{
    ErroOrigem, PerfilBase, alerta_visivel, atributo_visivel, rotulo_origem, validar_origem_metodo,
};
use sqlx::{AssertSqlSafe, PgPool};

mod common;

const CPF_SINTETICO: &str = "52998224725";

async fn verificar_pontos_e_atributos(pool: &PgPool) {
    let sobreposto: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.feicao f
         JOIN app.versao_camada v
           ON v.id = f.versao_id AND v.empresa_id = f.empresa_id AND v.fazenda_id = f.fazenda_id
         WHERE v.vigente AND ST_Intersects(f.geometria, ST_SetSRID(ST_MakePoint(-47, -15), 4326))",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(
        sobreposto >= 2,
        "ponto sobreposto deveria cair em >=2 feições: {sobreposto}"
    );
    let ausente: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.feicao f
         JOIN app.versao_camada v
           ON v.id = f.versao_id AND v.empresa_id = f.empresa_id AND v.fazenda_id = f.fazenda_id
         WHERE v.vigente AND ST_Intersects(f.geometria, ST_SetSRID(ST_MakePoint(-47.5, -15.5), 4326))",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(ausente, 0, "ponto ausente não pode cair em feição vigente");
    let sem_situacao_ou_ressalva: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.valor_atributo WHERE situacao IS NULL OR ressalva IS NULL",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(sem_situacao_ou_ressalva, 0);
    let linhas: Vec<(String, Option<String>, Option<String>)> =
        sqlx::query_as("SELECT origem, metodo, valor FROM app.valor_atributo ORDER BY id")
            .fetch_all(pool)
            .await
            .unwrap();
    let (mut medicao, mut estimativa, mut faltando, mut zero) = (false, false, false, false);
    for (origem, metodo, valor) in &linhas {
        let rotulo = validar_origem_metodo(origem, metodo.as_deref()).unwrap_or_else(|erro| {
            panic!("origem inválida no seed ({origem:?}, {metodo:?}): {erro:?}")
        });
        medicao |= rotulo == "Medição de campo";
        estimativa |= rotulo == "Estimativa";
        faltando |= valor.is_none();
        zero |= valor.as_deref() == Some("0");
    }
    assert!(medicao && estimativa && faltando && zero);
}

fn verificar_regras_puras() {
    assert_eq!(rotulo_origem("medicao"), Some("Medição de campo"));
    assert_eq!(rotulo_origem("estimativa"), Some("Estimativa"));
    assert_eq!(
        validar_origem_metodo("estimativa", None),
        Err(ErroOrigem::EstimativaSemMetodo),
        "estimativa sem método precisa ser recusada com erro explícito"
    );
    let categorias = vec!["pesquisa".to_owned()];
    assert!(atributo_visivel(
        PerfilBase::Administrador,
        &[],
        true,
        true,
        Some("pesquisa")
    ));
    assert!(atributo_visivel(
        PerfilBase::Tecnico,
        &categorias,
        true,
        false,
        Some("pesquisa")
    ));
    assert!(!atributo_visivel(
        PerfilBase::Usuario,
        &[],
        false,
        true,
        Some("pesquisa")
    ));
    assert!(alerta_visivel("leitura", 1, 2));
    assert!(!alerta_visivel("detalhe_tecnico", 1, 2));
}

async fn verificar_nomes_sinteticos(pool: &PgPool) {
    let nomes: Vec<String> = sqlx::query_scalar(
        "SELECT nome FROM app.empresa
         UNION ALL SELECT nome FROM app.fazenda
         UNION ALL SELECT nome FROM app.sub_area
         UNION ALL SELECT nome FROM app.camada
         UNION ALL SELECT nome FROM app.cargo
         UNION ALL SELECT nome FROM app.categoria_dado",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert!(!nomes.is_empty());
    for nome in nomes {
        assert!(
            nome.contains("Sintetic") || nome == "Leitura",
            "nome fora do padrão sintético: {nome}"
        );
    }
    assert!(
        !include_str!("../seed/sintetico.sql").contains(CPF_SINTETICO),
        "arquivo do seed não pode conter CPF em claro"
    );
}

async fn verificar_catalogo(url: String) {
    banco::executar_seed(
        Some("teste"),
        Some("sinteticos"),
        Some(&url),
        Some(common::CHAVE_CPF_TESTE),
    )
    .await
    .unwrap();
    banco::executar_seed(
        Some("teste"),
        Some("sinteticos"),
        Some(&url),
        Some(common::CHAVE_CPF_TESTE),
    )
    .await
    .unwrap();
    let pool = banco::conectar(&url).await.unwrap();
    verificar_pontos_e_atributos(&pool).await;
    verificar_regras_puras();
    verificar_nomes_sinteticos(&pool).await;
    pool.close().await;
}

#[tokio::test]
async fn seed_catalogo_tem_sobreposicao_ausencia_rotulos_e_metodo_obrigatorio() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let banco_teste = format!("phati020_seed_catalogo_{}", std::process::id());
    let admin_url = common::url_com_banco(&base, "postgres");
    common::criar_banco(&base, &banco_teste).await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(verificar_catalogo(url));
    let resultado = verificacao.await;

    let admin_pool = banco::conectar(&admin_url).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {banco_teste} WITH (FORCE)"
    )))
    .execute(&admin_pool)
    .await
    .unwrap();
    admin_pool.close().await;
    if let Err(falha) = resultado {
        match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação do seed cancelada: {cancelada}"),
        }
    }
}
