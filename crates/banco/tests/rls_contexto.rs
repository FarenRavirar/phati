mod common;

use std::{
    fs,
    path::{Path, PathBuf},
};

// Contexto ausente: papel app sem nenhuma variável assinada não enxerga linha, apesar do dono enxergar.
#[tokio::test]
async fn contexto_ausente_da_zero() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let do_dono: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda WHERE id = 20")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(do_dono, 1, "controle positivo: o dono vê a fazenda 20");
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let valido: bool = sqlx::query_scalar("SELECT app.contexto_valido()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(!valido);
    for sql in [
        "SELECT count(*) FROM app.empresa",
        "SELECT count(*) FROM app.fazenda",
        "SELECT count(*) FROM app.camada",
    ] {
        let total: i64 = sqlx::query_scalar(sql).fetch_one(&mut *tx).await.unwrap();
        assert_eq!(total, 0, "papel app sem contexto viu linhas em {sql}");
    }
    tx.rollback().await.unwrap();
}

// Controle positivo primeiro (assinaturas válidas dão acesso); depois cada adulteração isolada nega.
#[tokio::test]
async fn contexto_forjado_ou_escopo_alterado_da_zero() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    common::contexto_bruto(&mut tx, &segredo, 30, "", "10", "10", "20").await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let controle: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        controle, 1,
        "controle positivo: assinaturas válidas deveriam ver a fazenda 20"
    );
    // Só a assinatura de escopo é adulterada; a de pessoa continua válida.
    sqlx::query("SELECT set_config('app.assinatura','forjada',true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let forjada: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        forjada, 0,
        "assinatura de escopo forjada não pode dar acesso"
    );
    // Escopo alterado com a assinatura antiga: a lista de fazendas mudou, a assinatura não acompanhou.
    let txid: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let assinatura = banco::assinatura(&segredo, txid, "", "10", "10", "20");
    sqlx::query(
        "SELECT set_config('app.assinatura',$1,true), set_config('app.fazendas','999',true)",
    )
    .bind(assinatura)
    .execute(&mut *tx)
    .await
    .unwrap();
    let escopo_alterado: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        escopo_alterado, 0,
        "lista de fazendas alterada com assinatura antiga não pode dar acesso"
    );
}

// Assinaturas de outra transação (já desfeita) não valem: cada uma é testada com a outra válida.
#[tokio::test]
async fn assinatura_de_outra_transacao_da_zero() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut primeira = pool.begin().await.unwrap();
    let txid_antigo: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *primeira)
        .await
        .unwrap();
    let escopo_antigo = banco::assinatura(&segredo, txid_antigo, "", "10", "10", "20");
    let pessoa_antiga = banco::assinatura_pessoa(&segredo, txid_antigo, 30);
    primeira.rollback().await.unwrap();

    let mut segunda = pool.begin().await.unwrap();
    common::contexto_bruto(&mut segunda, &segredo, 30, "", "10", "10", "20").await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *segunda)
        .await
        .unwrap();
    let controle: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *segunda)
        .await
        .unwrap();
    assert_eq!(
        controle, 1,
        "controle positivo: as duas assinaturas da transação atual dão acesso"
    );
    sqlx::query("SELECT set_config('app.assinatura',$1,true)")
        .bind(&escopo_antigo)
        .execute(&mut *segunda)
        .await
        .unwrap();
    let so_escopo_antigo: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *segunda)
        .await
        .unwrap();
    assert_eq!(
        so_escopo_antigo, 0,
        "assinatura de escopo de outra transação não pode dar acesso"
    );
    common::contexto_bruto(&mut segunda, &segredo, 30, "", "10", "10", "20").await;
    sqlx::query("SELECT set_config('app.assinatura_pessoa',$1,true)")
        .bind(&pessoa_antiga)
        .execute(&mut *segunda)
        .await
        .unwrap();
    let so_pessoa_antiga: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *segunda)
        .await
        .unwrap();
    assert_eq!(
        so_pessoa_antiga, 0,
        "assinatura de pessoa de outra transação não pode dar acesso"
    );
}

// Variável local não sobrevive ao COMMIT na mesma conexão: o GUC some e a transação seguinte nega.
#[tokio::test]
async fn variavel_de_contexto_nao_sobrevive_ao_commit_na_mesma_conexao() {
    let setup = common::banco().await;
    common::inserir_catalogo(&setup).await;
    let url = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    setup.close().await;
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .unwrap();
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let antes: i64 = sqlx::query_scalar("SELECT count(*) FROM app.camada WHERE id = 70")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(antes, 1, "controle positivo: contexto assinado vê a camada");
    tx.commit().await.unwrap();

    let mut conn = pool.acquire().await.unwrap();
    for chave in [
        "app.pessoa",
        "app.plataforma",
        "app.empresas",
        "app.empresas_de_fazendas",
        "app.fazendas",
        "app.assinatura",
        "app.assinatura_pessoa",
    ] {
        let valor: Option<String> = sqlx::query_scalar("SELECT current_setting($1, true)")
            .bind(chave)
            .fetch_one(&mut *conn)
            .await
            .unwrap();
        assert!(
            valor.unwrap_or_default().is_empty(),
            "variável {chave} vazou para a conexão depois do COMMIT"
        );
    }
    sqlx::query("BEGIN").execute(&mut *conn).await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *conn)
        .await
        .unwrap();
    let depois: i64 = sqlx::query_scalar("SELECT count(*) FROM app.camada WHERE id = 70")
        .fetch_one(&mut *conn)
        .await
        .unwrap();
    sqlx::query("ROLLBACK").execute(&mut *conn).await.unwrap();
    assert_eq!(
        depois, 0,
        "transação seguinte na mesma conexão não pode herdar o escopo"
    );
    drop(conn);
    pool.close().await;
}

fn e_identificador(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn achados_set_config(texto: &str) -> Vec<String> {
    let baixo = texto.to_ascii_lowercase();
    let bytes = texto.as_bytes();
    let baixo_bytes = baixo.as_bytes();
    let mut achados = Vec::new();
    let mut i = 0;
    while i + 10 <= baixo_bytes.len() {
        let palavra = &baixo_bytes[i..i + 10];
        let inicio_ok = i == 0 || !e_identificador(baixo_bytes[i - 1]);
        let fim_ok = i + 10 == baixo_bytes.len() || !e_identificador(baixo_bytes[i + 10]);
        if palavra == b"set_config" && inicio_ok && fim_ok {
            let mut j = i + 10;
            while j < baixo_bytes.len() && baixo_bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < baixo_bytes.len() && baixo_bytes[j] == b'(' {
                let inicio = j + 1;
                let mut nivel = 1usize;
                let mut k = inicio;
                while k < bytes.len() && nivel > 0 {
                    match bytes[k] {
                        b'(' => nivel += 1,
                        b')' => nivel -= 1,
                        _ => {}
                    }
                    k += 1;
                }
                let fim = if nivel == 0 { k - 1 } else { bytes.len() };
                let dentro = &texto[inicio..fim];
                let ultimo = dentro
                    .rsplit(',')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase();
                if ultimo != "true" {
                    achados.push(format!("set_config({dentro})"));
                }
            }
        }
        i += 1;
    }
    achados
}

fn comandos_set(texto: &str) -> Vec<String> {
    let baixo = texto.to_ascii_lowercase();
    let bytes = texto.as_bytes();
    let baixo_bytes = baixo.as_bytes();
    let mut achados = Vec::new();
    let mut i = 0;
    while i + 3 <= baixo_bytes.len() {
        if &baixo_bytes[i..i + 3] == b"set"
            && (i == 0 || !e_identificador(baixo_bytes[i - 1]))
            && (i + 3 == baixo_bytes.len() || !e_identificador(baixo_bytes[i + 3]))
        {
            let mut p = i;
            while p > 0 && bytes[p - 1].is_ascii_whitespace() && bytes[p - 1] != b'\n' {
                p -= 1;
            }
            let inicio_de_linha = p == 0 || bytes[p - 1] == b'\n';
            let separador = if inicio_de_linha {
                true
            } else {
                let mut q = i;
                while q > 0 && bytes[q - 1].is_ascii_whitespace() {
                    q -= 1;
                }
                q > 0 && matches!(bytes[q - 1], b';' | b'\'' | b'"' | b'`')
            };
            if separador {
                let mut j = i + 3;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                let inicio_palavra = j;
                while j < bytes.len() && e_identificador(bytes[j]) {
                    j += 1;
                }
                let palavra = &baixo[inicio_palavra..j];
                if !palavra.is_empty() && palavra != "local" {
                    achados.push(format!("SET {palavra}"));
                }
            }
        }
        i += 1;
    }
    achados
}

fn alteracoes_permanentes(texto: &str) -> Vec<String> {
    let baixo = texto.to_ascii_lowercase();
    let bytes = texto.as_bytes();
    let baixo_bytes = baixo.as_bytes();
    let mut achados = Vec::new();
    let mut i = 0;
    while i + 5 <= baixo_bytes.len() {
        if &baixo_bytes[i..i + 5] == b"alter"
            && (i == 0 || !e_identificador(baixo_bytes[i - 1]))
            && (i + 5 == bytes.len() || !e_identificador(baixo_bytes[i + 5]))
        {
            let mut j = i + 5;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            let inicio_alvo = j;
            while j < bytes.len() && e_identificador(bytes[j]) {
                j += 1;
            }
            let alvo = &baixo[inicio_alvo..j];
            if matches!(alvo, "role" | "database" | "user") {
                let mut k = j;
                while k < bytes.len() && !matches!(bytes[k], b';' | b'\'' | b'"' | b'`') {
                    if k + 3 <= bytes.len()
                        && &baixo_bytes[k..k + 3] == b"set"
                        && (k == 0 || !e_identificador(baixo_bytes[k - 1]))
                        && (k + 3 == bytes.len() || !e_identificador(baixo_bytes[k + 3]))
                    {
                        achados.push(format!("ALTER {alvo} ... SET"));
                        break;
                    }
                    k += 1;
                }
            }
        }
        i += 1;
    }
    achados
}

fn achados_em(texto: &str) -> Vec<String> {
    let mut achados = achados_set_config(texto);
    achados.extend(comandos_set(texto));
    achados.extend(alteracoes_permanentes(texto));
    achados
}

fn coletar_arquivos(dir: &Path, raiz: &Path, saida: &mut Vec<PathBuf>) {
    for entrada in fs::read_dir(dir).unwrap() {
        let caminho = entrada.unwrap().path();
        let nome = caminho.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if caminho.is_dir() {
            if matches!(nome, "tests" | "target" | ".git") {
                continue;
            }
            coletar_arquivos(&caminho, raiz, saida);
            continue;
        }
        let extensao = caminho.extension().and_then(|e| e.to_str()).unwrap_or("");
        let relativo = caminho.strip_prefix(raiz).unwrap();
        let migracao_sql = extensao == "sql" && relativo.starts_with("crates/banco/migrations");
        if extensao == "rs" || migracao_sql {
            saida.push(caminho);
        }
    }
}

#[test]
fn codigo_do_rust_so_usa_set_config_local() {
    let raiz = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .canonicalize()
        .unwrap();
    let mut arquivos = Vec::new();
    coletar_arquivos(&raiz.join("crates"), &raiz, &mut arquivos);
    let relativos: Vec<String> = arquivos
        .iter()
        .map(|arquivo| {
            arquivo
                .strip_prefix(&raiz)
                .unwrap()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    for esperado in [
        "crates/banco/src/lib.rs",
        "crates/web/src/login.rs",
        "crates/banco/migrations/0001_base.sql",
    ] {
        assert!(
            relativos.iter().any(|arquivo| arquivo == esperado),
            "varredura precisa enxergar {esperado}"
        );
    }
    let mut achados = Vec::new();
    for arquivo in arquivos {
        let relativo = arquivo
            .strip_prefix(&raiz)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let texto = fs::read_to_string(&arquivo).unwrap();
        let eh_sql = arquivo.extension().and_then(|e| e.to_str()) == Some("sql");
        for achado in achados_em(&texto) {
            // Atributo `SET search_path` de função nas migrações não é GUC de sessão; o resto de SET é barrado.
            if eh_sql && achado == "SET search_path" {
                continue;
            }
            achados.push(format!("{relativo}: {achado}"));
        }
    }
    assert!(
        achados.is_empty(),
        "código usa variável de RLS não local: {achados:?}"
    );
}

#[test]
fn definir_variavel_com_false_ou_ultimo_argumento_calculado_e_barrado() {
    assert!(!achados_set_config("SELECT set_config('app.empresas', '1', false)").is_empty());
    assert!(
        !achados_set_config("cursor.execute('SELECT set_config(%s, %s, false)', [a, b])")
            .is_empty()
    );
    assert!(!achados_set_config("SELECT set_config('app.empresas', '1', is_local)").is_empty());
}

#[test]
fn definir_variavel_local_passa() {
    assert!(achados_set_config("SELECT set_config('app.empresas', '1', true)").is_empty());
    assert!(achados_set_config("SELECT set_config(%s, %s, TRUE)").is_empty());
}

#[test]
fn definir_sem_local_e_barrado() {
    for texto in [
        "SET app.empresas = '1'",
        "execute('SET SESSION app.empresas = 1')",
        "a; SET app.fazendas TO '1'",
    ] {
        assert!(!comandos_set(texto).is_empty(), "deveria barrar: {texto}");
    }
}

#[test]
fn definir_local_passa() {
    assert!(comandos_set("SET LOCAL app.empresas = '1'").is_empty());
}

#[test]
fn atributo_de_funcao_e_update_no_meio_da_linha_passam() {
    assert!(
        comandos_set("CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$ $$")
            .is_empty()
    );
    assert!(comandos_set("UPDATE fazenda SET nome = 'x'").is_empty());
}

#[test]
fn alterar_papel_ou_banco_com_definicao_e_barrado() {
    assert!(!alteracoes_permanentes("ALTER ROLE app SET app.plataforma = '1'").is_empty());
    assert!(!alteracoes_permanentes("ALTER DATABASE phati SET app.plataforma TO '1'").is_empty());
}

#[tokio::test]
async fn app_tem_funcao_de_autorizacao_restrita() {
    let pool = common::banco().await;
    let (dono, executa): (String, bool) = sqlx::query_as(
        "SELECT pg_get_userbyid(p.proowner), has_function_privilege('app', 'app.autorizado(bigint,bigint,bigint,text,text,integer)', 'EXECUTE') FROM pg_proc p WHERE p.oid = 'app.autorizado(bigint,bigint,bigint,text,text,integer)'::regprocedure",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(dono, "phati_migracao");
    assert!(executa);
}

// Sem privilégio, o banco nega com SQLSTATE 42501 (insufficient_privilege), não por qualquer erro.
#[tokio::test]
async fn app_nao_le_nem_grava_segredo() {
    let pool = common::banco().await;
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("SET ROLE app")
        .execute(&mut *conn)
        .await
        .unwrap();
    for comando in [
        "SELECT segredo FROM app.rls_segredo",
        "INSERT INTO app.rls_segredo (segredo) VALUES ('x')",
        "UPDATE app.rls_segredo SET segredo = segredo",
        "DELETE FROM app.rls_segredo",
    ] {
        let resultado = sqlx::query(comando).execute(&mut *conn).await;
        assert_eq!(
            codigo_sql(&resultado),
            Some("42501".to_owned()),
            "app não pode executar `{comando}`: {resultado:?}"
        );
    }
    for privilegio in ["SELECT", "INSERT", "UPDATE", "DELETE"] {
        let possui: bool =
            sqlx::query_scalar("SELECT has_table_privilege('app', 'app.rls_segredo', $1)")
                .bind(privilegio)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(!possui, "app tem {privilegio} em rls_segredo");
    }
}

fn codigo_sql<T>(resultado: &Result<T, sqlx::Error>) -> Option<String> {
    match resultado {
        Err(sqlx::Error::Database(erro)) => erro.code().map(|c| c.to_string()),
        _ => None,
    }
}

// Lista vazia de IDs não é malformada, mas o papel app sem contexto continua sem linhas.
#[tokio::test]
async fn pessoa_vazia_ou_malformada_nao_quebra_a_consulta() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    for pessoa in ["", "abc"] {
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.pessoa',$1,true)")
            .bind(pessoa)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SET LOCAL ROLE app")
            .execute(&mut *tx)
            .await
            .unwrap();
        let vinculos: i64 =
            sqlx::query_scalar("SELECT count(*) FROM app.vinculos_da_pessoa(30, now())")
                .fetch_one(&mut *tx)
                .await
                .expect("vinculos_da_pessoa não pode falhar com app.pessoa malformada");
        assert_eq!(vinculos, 0, "app.pessoa={pessoa:?}");
        let concessoes: i64 = sqlx::query_scalar("SELECT count(*) FROM app.concessao")
            .fetch_one(&mut *tx)
            .await
            .expect("a política de concessão não pode falhar com app.pessoa malformada");
        assert_eq!(concessoes, 0, "app.pessoa={pessoa:?}");
        tx.rollback().await.unwrap();
    }
}
