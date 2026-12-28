// Spec 021 Fase 2 (proteção): toda função SECURITY DEFINER das migrações 0012 a 0017, chamada como papel app sem contexto
// assinado. Para cada uma: o app não tem EXECUTE, ou a chamada recusa (42501) ou para com erro próprio sem dado (P0002,
// `no_data_found` da função), ou devolve só vazio, falso ou nulo. A lista vem do próprio SQL das migrações (include_str!)
// e é conferida contra pg_proc (prosecdef, schema app): função dessas migrações sem linha na tabela falha o teste.
// Dados sintéticos; banco de common::banco.
mod common;

use serde_json::Value;
use sqlx::PgPool;
use std::collections::BTreeSet;

const MIGRACOES: [&str; 6] = [
    include_str!("../migrations/0012_criar_empresa.sql"),
    include_str!("../migrations/0013_convidar_por_cpf.sql"),
    include_str!("../migrations/0014_responder_convite.sql"),
    include_str!("../migrations/0015_convites_enviados.sql"),
    include_str!("../migrations/0017_acervo_de_fabrica.sql"),
    include_str!("../migrations/0019_convites_enviados_onde.sql"),
];

// Assinatura no formato de `regprocedure`. Os argumentos viram `NULL::tipo` na chamada, sem nenhum valor real.
const FUNCOES: [&str; 26] = [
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
    "app.plataforma_de_quem()",
    "app.lugares_de_quem(text[])",
    "app.concessao_coberta(text[],bigint,bigint,bigint)",
    "app.alcance_pessoas(bigint)",
    "app.ve_ultimo_acesso(bigint)",
    "app.pessoas_da_empresa(bigint,bigint)",
    "app.pessoas_concediveis(bigint,bigint[])",
    "app.concessoes_da_pagina(bigint,bigint[])",
    "app.cancelar_convite(bigint)",
    "app.reenviar_convite(bigint)",
    "app.carregar_acervo_de_fabrica(bigint)",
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
