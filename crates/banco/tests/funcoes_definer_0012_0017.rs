// Spec 021 Fase 2 (proteção): toda função SECURITY DEFINER das migrações 0012 a 0017, chamada como papel app sem contexto
// assinado. Para cada uma: o app não tem EXECUTE, ou a chamada recusa (42501) ou para com erro próprio sem dado (P0002,
// `no_data_found` da função), ou devolve só vazio, falso ou nulo. A lista vem do próprio SQL das migrações (include_str!)
// e é conferida contra pg_proc (prosecdef, schema app): função dessas migrações sem linha na tabela falha o teste.
// Dados sintéticos; banco de common::banco.
mod common;

use serde_json::Value;
use sqlx::PgPool;
use std::collections::BTreeSet;

const MIGRACOES: [&str; 9] = [
    include_str!("../migrations/0012_criar_empresa.sql"),
    include_str!("../migrations/0013_convidar_por_cpf.sql"),
    include_str!("../migrations/0014_responder_convite.sql"),
    include_str!("../migrations/0015_convites_enviados.sql"),
    include_str!("../migrations/0017_acervo_de_fabrica.sql"),
    include_str!("../migrations/0019_convites_enviados_onde.sql"),
    include_str!("../migrations/0021_cargo_categoria_escrita.sql"),
    include_str!("../migrations/0025_territorio.sql"),
    include_str!("../migrations/0026_cartorio_matricula.sql"),
];

// Assinatura no formato de `regprocedure`. Os argumentos viram `NULL::tipo` na chamada, sem nenhum valor real.
// As da 0021 (escrita de cargo e categoria, auxiliares de autoridade, leitura do alcance de pessoas e candidatos das
// opções de convite) entram aqui: a 0021 redefine também `vinculos_da_pessoa`, `vinculos_com_base`, `autorizado` e
// `pode_redefinir_senha_de`, que são SECURITY DEFINER desde as 0001, 0003 e 0018.
const FUNCOES: [&str; 49] = [
    "app.combinacoes_de_convite(bigint)",
    "app.de_plataforma_de_quem()",
    "app.convida_na_empresa(bigint)",
    "app.alcance_pessoas_com_empresa(bigint)",
    "app.cargos_para_convite(bigint)",
    "app.categorias_para_convite(bigint)",
    "app.fazendas_para_convite(bigint)",
    "app.sub_areas_para_convite(bigint)",
    "app.pode_redefinir_senha_de(bigint,bigint,bigint)",
    "app.vinculos_da_pessoa(bigint,timestamptz)",
    "app.vinculos_com_base(bigint,timestamptz)",
    "app.autorizado(bigint,bigint,bigint,text,text,integer)",
    "app.autorizado_empresa_inteira(bigint,text)",
    "app.exigir_acao_empresa(bigint,text)",
    "app.exigir_escrita_empresa(bigint)",
    "app.exigir_permissoes_delegaveis(bigint,text[],integer)",
    "app.criar_cargo(bigint,text,text,text[])",
    "app.alterar_cargo(bigint,bigint,text,text[],integer)",
    "app.criar_categoria_dado(bigint,text)",
    "app.renomear_categoria_dado(bigint,bigint,text,text)",
    "app.cargos_com_permissoes(bigint)",
    "app.alcance_pessoas(bigint)",
    "app.concessao_coberta(text[],bigint,bigint,bigint)",
    "app.concessoes_da_pagina(bigint,bigint[])",
    "app.lugares_de_quem(text[])",
    "app.pessoas_concediveis(bigint,bigint[])",
    "app.pessoas_da_empresa(bigint,bigint)",
    "app.plataforma_de_quem()",
    "app.ve_ultimo_acesso(bigint)",
    "app.pode_criar_empresa()",
    "app.criar_empresa_com_titular(text,text,text,text,bytea,text)",
    "app.sub_area_no_ramo(bigint,bigint)",
    "app.escopo_arquivado_de(bigint,bigint,bigint)",
    "app.pode_convidar_de(bigint,bigint,bigint,bigint,bigint,timestamptz,bigint[])",
    "app.pode_convidar(bigint,bigint,bigint,bigint,timestamptz,bigint[])",
    "app.tem_concessao_igual(bigint,bigint,bigint,bigint,bigint,timestamptz,timestamptz,bigint[])",
    "app.cota_convites_esgotada()",
    "app.convidar_por_cpf(bigint,bigint,bigint,bigint,timestamptz,timestamptz,bigint[],text,text,text,bytea,text)",
    "app.convites_recebidos()",
    "app.aceitar_convite(bigint)",
    "app.recusar_convite(bigint)",
    "app.convida_no_lugar(bigint,bigint,bigint,bigint)",
    "app.convites_enviados()",
    "app.convites_enviados_com_onde()",
    "app.cancelar_convite(bigint)",
    "app.reenviar_convite(bigint)",
    "app.carregar_acervo_de_fabrica(bigint)",
    "app.cartorio_validar_alias()",
    "app.principal_do_cns(text)",
];

// Nomes de função `CREATE [OR REPLACE] FUNCTION app.<nome>(` presentes nas migrações 0012 a 0017.
fn nomes_das_migracoes() -> BTreeSet<String> {
    let mut nomes = BTreeSet::new();
    for texto in MIGRACOES {
        for linha in texto.lines() {
            let linha = linha.trim_start();
            let resto = linha
                .strip_prefix("CREATE OR REPLACE FUNCTION app.")
                .or_else(|| linha.strip_prefix("CREATE FUNCTION app."));
            if let Some(resto) = resto {
                let nome: String = resto
                    .chars()
                    .take_while(|c| c.is_alphanumeric() || *c == '_')
                    .collect();
                nomes.insert(nome);
            }
        }
    }
    nomes
}

// Forma do retorno, lida de pg_proc: conjunto (TABLE/SETOF), escalar ou void.
#[derive(Debug, PartialEq)]
enum Forma {
    Conjunto,
    Escalar,
    Void,
}

// `app.nome(tipo,tipo)` com `NULL::tipo` em cada argumento, na forma do retorno. Sem argumento real.
fn chamada_sem_contexto(assinatura: &str, forma: &Forma) -> String {
    let (nome, resto) = assinatura
        .split_once('(')
        .expect("assinatura com parênteses");
    let tipos = resto.trim_end_matches(')');
    let nulos: Vec<String> = if tipos.is_empty() {
        Vec::new()
    } else {
        tipos.split(',').map(|t| format!("NULL::{t}")).collect()
    };
    let chamada = format!("{nome}({})", nulos.join(", "));
    match forma {
        // Subconsulta: com uma coluna só, `FROM f() AS t` daria o escalar, e row_to_json não aceita escalar.
        Forma::Conjunto => {
            format!("SELECT row_to_json(t)::text FROM (SELECT * FROM {chamada}) AS t")
        }
        Forma::Escalar => format!("SELECT ({chamada})::text"),
        Forma::Void => format!("SELECT {chamada}"),
    }
}

// Valor devolvido sem contexto: só vale se for falso, nulo ou vazio, linha por linha.
fn sem_dado_escalar(valor: Option<&str>) -> bool {
    matches!(valor, None | Some("false") | Some(""))
}

fn sem_dado_linha(linha: &str) -> bool {
    match serde_json::from_str::<Value>(linha) {
        Ok(Value::Object(campos)) => campos
            .values()
            .all(|v| v.is_null() || *v == Value::Bool(false)),
        _ => false,
    }
}

fn codigo(erro: &sqlx::Error) -> Option<String> {
    erro.as_database_error()
        .and_then(|e| e.code().map(|c| c.into_owned()))
}

async fn papel_app_tem_execute(pool: &PgPool, assinatura: &str) -> bool {
    sqlx::query_scalar("SELECT has_function_privilege('app', $1::regprocedure, 'EXECUTE')")
        .bind(assinatura)
        .fetch_one(pool)
        .await
        .unwrap()
}

// ACL efetiva: sem ACL explícita (NULL), o padrão do PostgreSQL dá EXECUTE a PUBLIC; por isso o acldefault entra.
async fn public_tem_execute(pool: &PgPool, assinatura: &str) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_proc p,
           LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
         WHERE p.oid = $1::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')",
    )
    .bind(assinatura)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn forma_do_retorno(pool: &PgPool, assinatura: &str) -> Forma {
    let (conjunto, void): (bool, bool) = sqlx::query_as(
        "SELECT p.proretset, p.prorettype = 'void'::regtype FROM pg_proc p WHERE p.oid = $1::regprocedure",
    )
    .bind(assinatura)
    .fetch_one(pool)
    .await
    .unwrap();
    match (conjunto, void) {
        (true, _) => Forma::Conjunto,
        (false, true) => Forma::Void,
        (false, false) => Forma::Escalar,
    }
}

// Chama como app, sem contexto. Devolve `Some(problema)` quando a chamada vaza dado ou erra fora dos códigos aceitos.
async fn chamar_como_app(pool: &PgPool, assinatura: &str) -> Option<String> {
    let forma = forma_do_retorno(pool, assinatura).await;
    let sql = chamada_sem_contexto(assinatura, &forma);
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let resultado: Result<Vec<Option<String>>, sqlx::Error> = match forma {
        Forma::Void => sqlx::query(sqlx::AssertSqlSafe(sql))
            .execute(&mut *tx)
            .await
            .map(|_| Vec::new()),
        Forma::Conjunto => sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(sql))
            .fetch_all(&mut *tx)
            .await
            .map(|linhas| linhas.into_iter().map(Some).collect()),
        Forma::Escalar => {
            sqlx::query_scalar::<_, Option<String>>(sqlx::AssertSqlSafe(sql))
                .fetch_all(&mut *tx)
                .await
        }
    };
    tx.rollback().await.unwrap();
    match resultado {
        Err(erro) => match codigo(&erro).as_deref() {
            // 42501: sem permissão. P0002: a função recusa com `no_data_found` e não devolve linha.
            Some("42501" | "P0002") => None,
            outro => Some(format!("erro {outro:?} fora dos códigos aceitos: {erro}")),
        },
        Ok(valores) => valores.iter().find_map(|valor| {
            let ok = match forma {
                Forma::Conjunto => valor.as_deref().is_some_and(sem_dado_linha),
                Forma::Escalar | Forma::Void => sem_dado_escalar(valor.as_deref()),
            };
            (!ok).then(|| format!("devolveu dado sem contexto: {valor:?}"))
        }),
    }
}

#[tokio::test]
async fn funcoes_definer_0012_a_0017_nao_devolvem_dado_ao_papel_app_sem_contexto() {
    let pool = common::banco().await;

    // Cruzamento com pg_proc: as SECURITY DEFINER do schema app que vêm das migrações 0012 a 0017 são exatamente as da
    // tabela. Função nova dessas migrações sem linha aqui falha.
    let sd_do_schema: Vec<String> = sqlx::query_scalar(
        "SELECT p.proname::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'app' AND p.prosecdef ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let das_migracoes = nomes_das_migracoes();
    let sd_das_migracoes: BTreeSet<String> = sd_do_schema
        .into_iter()
        .filter(|nome| das_migracoes.contains(nome))
        .collect();
    let tabela: BTreeSet<String> = FUNCOES
        .iter()
        .map(|a| {
            a.split_once('(')
                .unwrap()
                .0
                .trim_start_matches("app.")
                .to_owned()
        })
        .collect();
    assert_eq!(
        tabela, sd_das_migracoes,
        "tabela e pg_proc divergem nas SECURITY DEFINER das migrações 0012 a 0017"
    );
    assert_eq!(tabela.len(), FUNCOES.len(), "nome repetido na tabela");

    let mut problemas = Vec::new();
    let mut sem_execute = 0;
    for assinatura in FUNCOES {
        // PUBLIC sem EXECUTE: o REVOKE da migração é o que impede o app de chegar por PUBLIC.
        if public_tem_execute(&pool, assinatura).await {
            problemas.push(format!("{assinatura}: PUBLIC com EXECUTE"));
        }
        if !papel_app_tem_execute(&pool, assinatura).await {
            sem_execute += 1;
            continue;
        }
        if let Some(problema) = chamar_como_app(&pool, assinatura).await {
            problemas.push(format!("{assinatura}: {problema}"));
        }
    }
    assert!(
        problemas.is_empty(),
        "funções SECURITY DEFINER que o app chama sem contexto:\n{}",
        problemas.join("\n")
    );
    // Contagem para o relato: quantas caíram no caminho "o app não tem EXECUTE".
    eprintln!("sem EXECUTE para app: {sem_execute} de {}", FUNCOES.len());
}

#[test]
fn chamada_sem_contexto_monta_argumentos_nulos_tipados_por_forma() {
    assert_eq!(
        chamada_sem_contexto("app.pode_criar_empresa()", &Forma::Escalar),
        "SELECT (app.pode_criar_empresa())::text"
    );
    assert_eq!(
        chamada_sem_contexto(
            "app.pode_convidar(bigint,timestamptz,bigint[])",
            &Forma::Escalar
        ),
        "SELECT (app.pode_convidar(NULL::bigint, NULL::timestamptz, NULL::bigint[]))::text"
    );
    assert_eq!(
        chamada_sem_contexto("app.convites_enviados()", &Forma::Conjunto),
        "SELECT row_to_json(t)::text FROM (SELECT * FROM app.convites_enviados()) AS t"
    );
    assert_eq!(
        chamada_sem_contexto("app.carregar_acervo_de_fabrica(bigint)", &Forma::Void),
        "SELECT app.carregar_acervo_de_fabrica(NULL::bigint)"
    );
}

#[test]
fn sem_dado_aceita_so_falso_ou_nulo_e_recusa_valor_real() {
    assert!(sem_dado_escalar(None));
    assert!(sem_dado_escalar(Some("false")));
    assert!(!sem_dado_escalar(Some("true")));
    assert!(sem_dado_linha(r#"{"id":null,"vencido":false}"#));
    assert!(!sem_dado_linha(r#"{"pode_criar_empresa":true}"#));
    assert!(!sem_dado_linha(r#"{"id":7,"vencido":false}"#));
    assert!(!sem_dado_linha("linha que não é objeto JSON"));
}

// Entradas da 0021 que o app chama (`de_plataforma_de_quem`, `convida_na_empresa`, `alcance_pessoas_com_empresa` e os
// candidatos das opções de convite): o app executa por GRANT, PUBLIC não, e sem contexto assinado não devolvem dado.
// Mutação: remover o GRANT da 0021 faz a primeira asserção falhar.
#[tokio::test]
async fn entradas_0021_de_convite_executam_pelo_app_e_nao_devolvem_dado_sem_contexto() {
    let pool = common::banco().await;
    for assinatura in [
        "app.de_plataforma_de_quem()",
        "app.convida_na_empresa(bigint)",
        "app.alcance_pessoas_com_empresa(bigint)",
        "app.cargos_para_convite(bigint)",
        "app.categorias_para_convite(bigint)",
        "app.fazendas_para_convite(bigint)",
        "app.sub_areas_para_convite(bigint)",
    ] {
        assert!(
            papel_app_tem_execute(&pool, assinatura).await,
            "{assinatura}: o papel app executa"
        );
        assert!(
            !public_tem_execute(&pool, assinatura).await,
            "{assinatura}: PUBLIC não executa"
        );
        assert_eq!(
            chamar_como_app(&pool, assinatura).await,
            None,
            "{assinatura}: sem contexto, sem dado"
        );
    }
}

// Regressão (0021): com id de empresa existente, o papel app sem contexto e com pessoa sem convite não lê nenhuma das
// quatro listas de opções de convite e não recebe o nome da empresa no alcance, mas a linha do alcance continua voltando
// (alcance falso e nome nulo), para distinguir 403 de 404. Mutação: devolver `e.nome` sem o CASE WHEN do alcance faz a
// asserção de nome nulo falhar.
#[tokio::test]
async fn entradas_0021_com_empresa_existente_nao_devolvem_dado_sem_contexto_nem_de_pessoa_sem_convite()
 {
    let (pool, e, _tec) = common::montar().await;
    let segredo = common::segredo(&pool).await;
    let sem_convite = common::nova_pessoa(&pool, false, None).await;
    sqlx::query(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, nome) VALUES ($1, $2, 'Sub-área Sintetica')",
    )
    .bind(e.id)
    .bind(e.fazenda_a)
    .execute(&pool)
    .await
    .unwrap();

    for (rotulo, com_contexto) in [("sem contexto", false), ("pessoa sem convite", true)] {
        let mut tx = pool.begin().await.unwrap();
        if com_contexto {
            common::contexto_bruto(&mut tx, &segredo, sem_convite, "", "", "", "").await;
        }
        sqlx::query("SET LOCAL ROLE app")
            .execute(&mut *tx)
            .await
            .unwrap();
        for funcao in [
            "cargos_para_convite",
            "categorias_para_convite",
            "fazendas_para_convite",
            "sub_areas_para_convite",
        ] {
            let total: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "SELECT count(*) FROM app.{funcao}($1)"
            )))
            .bind(e.id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            assert_eq!(total, 0, "{rotulo}: {funcao} sem linha");
        }
        let linhas: Vec<(bool, Option<String>)> =
            sqlx::query_as("SELECT alcance, empresa_nome FROM app.alcance_pessoas_com_empresa($1)")
                .bind(e.id)
                .fetch_all(&mut *tx)
                .await
                .unwrap();
        assert_eq!(
            linhas.len(),
            1,
            "{rotulo}: empresa existente mantém a linha do alcance (403 != 404)"
        );
        assert!(!linhas[0].0, "{rotulo}: alcance negado");
        assert_eq!(linhas[0].1, None, "{rotulo}: nome da empresa oculto");
        tx.rollback().await.unwrap();
    }
}
