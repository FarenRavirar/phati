mod common;

use std::{
    ffi::OsStr,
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

// Palavra inteira (sem identificador colado) na posição `i` de `baixo`, já em minúsculas.
fn palavra_em(baixo: &[u8], i: usize, palavra: &[u8]) -> bool {
    let fim = i + palavra.len();
    fim <= baixo.len()
        && &baixo[i..fim] == palavra
        && (i == 0 || !e_identificador(baixo[i - 1]))
        && (fim == baixo.len() || !e_identificador(baixo[fim]))
}

fn pular_brancos(bytes: &[u8], mut j: usize) -> usize {
    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
        j += 1;
    }
    j
}

fn fim_de_identificador(bytes: &[u8], mut j: usize) -> usize {
    while j < bytes.len() && e_identificador(bytes[j]) {
        j += 1;
    }
    j
}

fn fim_de_token_entre_aspas(bytes: &[u8], inicio: usize) -> usize {
    let aspa = bytes[inicio];
    let mut k = inicio + 1;
    while k < bytes.len() {
        if bytes[k] == aspa {
            if bytes.get(k + 1) == Some(&aspa) {
                k += 2;
                continue;
            }
            return k + 1;
        }
        k += 1;
    }
    bytes.len()
}

// Fim da chamada aberta em `inicio - 1` e início do último argumento, contando parênteses e
// vírgulas só fora de literais/identificadores entre aspas.
fn fim_dos_parenteses(bytes: &[u8], inicio: usize) -> (usize, usize) {
    let mut nivel = 1usize;
    let mut k = inicio;
    let mut inicio_ultimo = inicio;
    while k < bytes.len() && nivel > 0 {
        match bytes[k] {
            b'\'' | b'"' => {
                k = fim_de_token_entre_aspas(bytes, k);
            }
            b'(' => {
                nivel += 1;
                k += 1;
            }
            b')' => {
                nivel -= 1;
                if nivel == 0 {
                    return (k, inicio_ultimo);
                }
                k += 1;
            }
            b',' if nivel == 1 => {
                inicio_ultimo = k + 1;
                k += 1;
            }
            _ => k += 1,
        }
    }
    (bytes.len(), inicio_ultimo)
}

// `set_config(...)` cujo último argumento não é `true` (escopo de transação) vira achado.
fn achado_set_config(texto: &str, apos_nome: usize) -> Option<String> {
    let bytes = texto.as_bytes();
    let j = pular_brancos(bytes, apos_nome);
    if bytes.get(j) != Some(&b'(') {
        return None;
    }
    let inicio = j + 1;
    let (fim, inicio_ultimo) = fim_dos_parenteses(bytes, inicio);
    let dentro = &texto[inicio..fim];
    let ultimo = texto[inicio_ultimo..fim].trim().to_ascii_lowercase();
    (ultimo != "true").then(|| format!("set_config({dentro})"))
}

fn achados_set_config(texto: &str) -> Vec<String> {
    let baixo = texto.to_ascii_lowercase();
    let baixo_bytes = baixo.as_bytes();
    (0..baixo_bytes.len())
        .filter(|&i| palavra_em(baixo_bytes, i, b"set_config"))
        .filter_map(|i| achado_set_config(texto, i + "set_config".len()))
        .collect()
}

fn inicio_da_linha(bytes: &[u8], i: usize) -> usize {
    bytes[..i]
        .iter()
        .rposition(|&b| b == b'\n')
        .map_or(0, |p| p + 1)
}

fn comentario_de_linha(linha: &[u8]) -> Option<usize> {
    linha
        .windows(2)
        .position(|par| par[0] == b'-' && par[1] == b'-')
}

fn pular_comentarios_e_brancos(bytes: &[u8], mut j: usize) -> usize {
    loop {
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j + 1 < bytes.len() && bytes[j] == b'-' && bytes[j + 1] == b'-' {
            j += 2;
            while j < bytes.len() && bytes[j] != b'\n' {
                j += 1;
            }
            continue;
        }
        if j + 1 < bytes.len() && bytes[j] == b'/' && bytes[j + 1] == b'*' {
            j += 2;
            let mut nivel = 1usize;
            while j < bytes.len() && nivel > 0 {
                if j + 1 < bytes.len() && bytes[j] == b'/' && bytes[j + 1] == b'*' {
                    nivel += 1;
                    j += 2;
                } else if j + 1 < bytes.len() && bytes[j] == b'*' && bytes[j + 1] == b'/' {
                    nivel -= 1;
                    j += 2;
                } else {
                    j += 1;
                }
            }
            continue;
        }
        return j;
    }
}

// `SET` é comando de sessão quando começa a instrução: no início do texto ou depois de `;`, aspa ou `$`.
// Quebra de linha entre tokens não basta (`UPDATE t\nSET x = 1` é cláusula do UPDATE); comentário de
// linha antes do `SET` é pulado, e `SET` dentro de comentário de linha não é comando.
fn comeca_instrucao(bytes: &[u8], i: usize) -> bool {
    if comentario_de_linha(&bytes[inicio_da_linha(bytes, i)..i]).is_some() {
        return false;
    }
    let mut fim = i;
    loop {
        let mut q = fim;
        while q > 0 && bytes[q - 1].is_ascii_whitespace() {
            q -= 1;
        }
        if q == 0 {
            return true;
        }
        if matches!(bytes[q - 1], b';' | b'\'' | b'"' | b'`' | b'$') {
            return true;
        }
        let inicio = inicio_da_linha(bytes, q);
        if let Some(pos) = comentario_de_linha(&bytes[inicio..q]) {
            fim = inicio + pos;
            continue;
        }
        return false;
    }
}

// Nome logo depois de `SET` (simples ou entre aspas); comentários de bloco e de linha são
// separadores e `LOCAL` não entre aspas é o único escopo permitido.
fn alvo_do_set(texto: &str, apos_set: usize) -> Option<String> {
    let bytes = texto.as_bytes();
    let inicio = pular_comentarios_e_brancos(bytes, apos_set);
    if bytes.get(inicio) == Some(&b'"') {
        let fim = fim_de_token_entre_aspas(bytes, inicio);
        return (fim > inicio).then(|| format!("SET {}", &texto[inicio..fim]));
    }
    let fim = fim_de_identificador(bytes, inicio);
    let palavra = texto[inicio..fim].to_ascii_lowercase();
    (!palavra.is_empty() && palavra != "local").then(|| format!("SET {palavra}"))
}

fn comandos_set_no_inicio_da_linha(texto: &str) -> Vec<String> {
    let baixo = texto.to_ascii_lowercase();
    let baixo_bytes = baixo.as_bytes();
    (0..baixo_bytes.len())
        .filter(|&i| palavra_em(baixo_bytes, i, b"set"))
        .filter(|&i| {
            let inicio = inicio_da_linha(baixo_bytes, i);
            baixo_bytes[inicio..i].iter().all(u8::is_ascii_whitespace)
        })
        .filter_map(|i| alvo_do_set(texto, i + "set".len()))
        .collect()
}

fn comandos_set(texto: &str) -> Vec<String> {
    let baixo = texto.to_ascii_lowercase();
    let baixo_bytes = baixo.as_bytes();
    (0..baixo_bytes.len())
        .filter(|&i| palavra_em(baixo_bytes, i, b"set") && comeca_instrucao(texto.as_bytes(), i))
        .filter_map(|i| alvo_do_set(texto, i + "set".len()))
        .collect()
}

// `ALTER ROLE|DATABASE|USER ... SET` até o fim da instrução (`;`), pulando identificadores e
// literais entre aspas para reconhecer alvos como `"app"` sem falso positivo de `"set"`.
fn alter_com_set(baixo: &[u8], apos_alter: usize, alvo: &str) -> Option<String> {
    let mut k = apos_alter;
    while k < baixo.len() {
        match baixo[k] {
            b';' => return None,
            b'\'' | b'"' | b'`' => k = fim_de_token_entre_aspas(baixo, k),
            _ => {
                if palavra_em(baixo, k, b"set") {
                    return Some(format!("ALTER {alvo} ... SET"));
                }
                k += 1;
            }
        }
    }
    None
}

fn alteracoes_permanentes(texto: &str) -> Vec<String> {
    let baixo = texto.to_ascii_lowercase();
    let bytes = texto.as_bytes();
    let baixo_bytes = baixo.as_bytes();
    (0..baixo_bytes.len())
        .filter(|&i| palavra_em(baixo_bytes, i, b"alter"))
        .filter_map(|i| {
            let inicio = pular_brancos(bytes, i + "alter".len());
            let fim = fim_de_identificador(bytes, inicio);
            let alvo = &baixo[inicio..fim];
            matches!(alvo, "role" | "database" | "user")
                .then(|| alter_com_set(baixo_bytes, fim, alvo))
                .flatten()
        })
        .collect()
}

fn achados_em(texto: &str) -> Vec<String> {
    let mut achados = achados_set_config(texto);
    achados.extend(comandos_set(texto));
    achados.extend(alteracoes_permanentes(texto));
    achados
}

fn palavra_anterior(bytes: &[u8], mut i: usize) -> Option<&[u8]> {
    while i > 0 && bytes[i - 1].is_ascii_whitespace() {
        i -= 1;
    }
    let fim = i;
    while i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_') {
        i -= 1;
    }
    (i < fim).then_some(&bytes[i..fim])
}

fn fim_de_literal_simples(bytes: &[u8], inicio: usize) -> usize {
    let mut j = inicio + 1;
    while j < bytes.len() {
        if bytes[j] == b'\'' {
            if bytes.get(j + 1) == Some(&b'\'') {
                j += 2;
                continue;
            }
            return j + 1;
        }
        j += 1;
    }
    bytes.len()
}

// Fim do cabeçalho de função: posição do delimitador de abertura do corpo (`$$`, `$tag$` ou
// `'...'` depois de `AS`), em minúsculas. O fechamento correspondente usa a mesma tag e o corpo
// (inclusive com `SET search_path`) fica depois do cabeçalho.
fn fim_do_cabecalho(baixo: &[u8], apos: usize) -> usize {
    let mut i = apos;
    while i < baixo.len() {
        if baixo[i] == b'$' {
            let mut j = i + 1;
            if j < baixo.len() && (baixo[j].is_ascii_alphabetic() || baixo[j] == b'_') {
                j += 1;
                while j < baixo.len() && (baixo[j].is_ascii_alphanumeric() || baixo[j] == b'_') {
                    j += 1;
                }
            }
            if j < baixo.len() && baixo[j] == b'$' {
                return i;
            }
        }
        if baixo[i] == b'\'' {
            if palavra_anterior(baixo, i) == Some(b"as") {
                return i;
            }
            i = fim_de_literal_simples(baixo, i);
            continue;
        }
        i += 1;
    }
    baixo.len()
}

// Cabeçalho de função (`CREATE [OR REPLACE] FUNCTION ... ` até o delimitador de abertura do corpo),
// em bytes: é o único lugar onde `SET search_path` de função é permitido nas migrações.
fn cabecalhos_de_funcao(texto: &str) -> Vec<(usize, usize)> {
    let baixo = texto.to_ascii_lowercase();
    let bb = baixo.as_bytes();
    let mut cabecalhos = Vec::new();
    for p in (0..bb.len()).filter(|&i| palavra_em(bb, i, b"function")) {
        let inicio = baixo[..p].rfind(';').map_or(0, |i| i + 1);
        if !baixo[inicio..p].contains("create") {
            continue;
        }
        let fim = fim_do_cabecalho(bb, p);
        cabecalhos.push((inicio, fim));
    }
    cabecalhos
}

// Em SQL, `SET search_path` só passa no cabeçalho de função; no corpo e em instrução solta, barra.
fn achados_sql(texto: &str) -> Vec<String> {
    let mut achados = Vec::new();
    let mut mascara = texto.as_bytes().to_vec();
    for (inicio, fim) in cabecalhos_de_funcao(texto) {
        let cabecalho = &texto[inicio..fim];
        achados.extend(
            achados_em(cabecalho)
                .into_iter()
                .filter(|achado| achado != "SET search_path"),
        );
        achados.extend(
            comandos_set_no_inicio_da_linha(cabecalho)
                .into_iter()
                .filter(|achado| achado != "SET search_path"),
        );
        mascara[inicio..fim].fill(b' ');
    }
    achados.extend(achados_em(&String::from_utf8_lossy(&mascara)));
    achados
}

fn coletar_arquivos(dir: &Path, raiz: &Path, saida: &mut Vec<PathBuf>) {
    for entrada in fs::read_dir(dir).unwrap() {
        let caminho = entrada.unwrap().path();
        let nome = caminho.file_name().and_then(OsStr::to_str).unwrap_or("");
        if caminho.is_dir() {
            if matches!(nome, "tests" | "target" | ".git") {
                continue;
            }
            coletar_arquivos(&caminho, raiz, saida);
            continue;
        }
        let extensao = caminho.extension().and_then(OsStr::to_str).unwrap_or("");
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
        let eh_sql = arquivo.extension().and_then(OsStr::to_str) == Some("sql");
        let do_arquivo = if eh_sql {
            achados_sql(&texto)
        } else {
            achados_em(&texto)
        };
        achados.extend(
            do_arquivo
                .into_iter()
                .map(|achado| format!("{relativo}: {achado}")),
        );
    }
    assert!(
        achados.is_empty(),
        "código usa variável de RLS não local: {achados:?}"
    );
}

#[test]
fn sql_so_permite_set_search_path_no_cabecalho_de_funcao() {
    let cabecalho = "CREATE FUNCTION f()\nRETURNS trigger\nLANGUAGE plpgsql\nSET search_path = app\nAS $$ BEGIN END $$;\n";
    assert!(
        achados_sql(cabecalho).is_empty(),
        "{:?}",
        achados_sql(cabecalho)
    );
    let cabecalho_com_tag = "CREATE FUNCTION f()\nRETURNS trigger\nLANGUAGE plpgsql\nSET search_path = app\nAS $corpo$ BEGIN END $corpo$;\n";
    assert!(
        achados_sql(cabecalho_com_tag).is_empty(),
        "{:?}",
        achados_sql(cabecalho_com_tag)
    );
    let cabecalho_com_aspas =
        "CREATE FUNCTION f()\nRETURNS int\nLANGUAGE sql\nSET search_path = app\nAS 'SELECT 1';\n";
    assert!(
        achados_sql(cabecalho_com_aspas).is_empty(),
        "{:?}",
        achados_sql(cabecalho_com_aspas)
    );
    let corpo_com_aspas_e_set =
        "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1';\nSET search_path = app;\n";
    assert!(
        !achados_sql(corpo_com_aspas_e_set).is_empty(),
        "SET search_path depois do corpo com aspas simples foi descartado"
    );
    let atributo_com_aspas = "CREATE FUNCTION f(a text DEFAULT 'x')\nRETURNS int\nLANGUAGE sql\nSET search_path = app\nAS $$ SELECT 1 $$;\n";
    assert!(
        achados_sql(atributo_com_aspas).is_empty(),
        "{:?}",
        achados_sql(atributo_com_aspas)
    );
    let no_corpo = "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$\nSET search_path = app;\nSELECT 1 $$;\n";
    assert!(!achados_sql(no_corpo).is_empty(), "corpo de função passou");
    let no_corpo_com_tag = "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $corpo_1$\nSET search_path = app;\nSELECT 1 $corpo_1$;\n";
    assert!(
        !achados_sql(no_corpo_com_tag).is_empty(),
        "corpo de função com dollar-quote com tag passou"
    );
    let solto = "SET search_path = app;\n";
    assert!(!achados_sql(solto).is_empty(), "SET solto passou");
    let outro_atributo =
        "CREATE FUNCTION f()\nRETURNS int\nSET work_mem = '64MB'\nAS $$ SELECT 1 $$;\n";
    assert!(
        !achados_sql(outro_atributo).is_empty(),
        "atributo diferente de search_path passou"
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
fn set_config_reconhece_literais_antes_de_contar_parenteses_e_virgulas() {
    assert!(
        !achados_set_config("SELECT set_config('app.teste', 'x,true)', false)").is_empty(),
        "terceiro argumento false dentro de literal com vírgula e parêntese passou"
    );
    assert!(
        achados_set_config("SELECT set_config('app.teste', ')', true)").is_empty(),
        "literal contendo ')' com terceiro argumento true gerou achado falso"
    );
    assert!(
        !achados_set_config("SELECT set_config('app.teste', '1', false)").is_empty(),
        "false fora de literal deixou de ser recusado"
    );
    assert!(
        achados_set_config("SELECT set_config('app.teste', '1', true)").is_empty(),
        "true fora de literal deixou de ser aceito"
    );
}

#[test]
fn set_e_alter_com_identificador_entre_aspas_geram_achado() {
    for texto in [
        r#"SET "app"."empresas" = '1'"#,
        r#"SET "app"."empresas" TO '1'"#,
        r#"execute('SET "app"."empresas" = 1')"#,
    ] {
        assert!(
            !comandos_set(texto).is_empty(),
            "SET entre aspas passou: {texto}"
        );
    }
    for texto in [
        r#"ALTER ROLE "app" SET "app"."pessoa" = '1'"#,
        r#"ALTER DATABASE "phati" SET "app"."pessoa" TO '1'"#,
        r#"ALTER USER "app" SET "app"."pessoa" = '1'"#,
        "ALTER ROLE app SET app.pessoa = '1'",
    ] {
        assert!(
            !alteracoes_permanentes(texto).is_empty(),
            "ALTER ... SET entre aspas passou: {texto}"
        );
    }
    assert!(
        comandos_set(r#"SET LOCAL "app"."empresas" = '1'"#).is_empty(),
        "SET LOCAL entre aspas deve continuar permitido"
    );
    assert!(
        comandos_set("SET LOCAL app.empresas = '1'").is_empty(),
        "SET LOCAL sem aspas deve continuar permitido"
    );
}

#[test]
fn definir_sem_local_e_barrado() {
    for texto in [
        "SET app.empresas = '1'",
        "execute('SET SESSION app.empresas = 1')",
        "a; SET app.fazendas TO '1'",
        "SET/* comentario */ app.empresas = 10;",
        "SET -- comentario\napp.empresas = 10;",
        "-- comentario\nSET app.empresas = '1'",
    ] {
        assert!(!comandos_set(texto).is_empty(), "deveria barrar: {texto}");
    }
}

#[test]
fn definir_local_passa() {
    assert!(comandos_set("SET LOCAL app.empresas = '1'").is_empty());
    assert!(comandos_set("SET LOCAL /* comentario */ app.empresas = '1'").is_empty());
    assert!(comandos_set("SET /* comentario */ LOCAL app.empresas = '1'").is_empty());
}

#[test]
fn atributo_de_funcao_e_update_no_meio_da_linha_passam() {
    assert!(
        comandos_set("CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$ $$")
            .is_empty()
    );
    assert!(comandos_set("UPDATE fazenda SET nome = 'x'").is_empty());
    assert!(comandos_set("UPDATE t\nSET x = 1").is_empty());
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

// A política empresa_gestao deixa o gestor de cargos ver apenas a empresa onde tem concessão; outra empresa continua oculta.
#[tokio::test]
async fn empresa_gestao_exige_gerenciar_cargo_e_limita_a_segunda_empresa() {
    let pool = common::banco().await;
    let primeira = common::empresa(&pool).await;
    let segunda = common::empresa(&pool).await;
    let gerente = common::cargo_proprio(&pool, primeira.id, "curador", &["gerenciar_cargo"]).await;
    let pessoa = common::nova_pessoa(&pool, false, None).await;
    common::conceder(&pool, pessoa, gerente, primeira.id, None, &[]).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(
        &pool,
        pessoa,
        "",
        &primeira.id.to_string(),
        "",
        "",
        &segredo,
    )
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let empresas: Vec<i64> = sqlx::query_scalar("SELECT id FROM app.empresa ORDER BY id")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        empresas,
        vec![primeira.id],
        "gerenciar_cargo abre a empresa própria, não a segunda"
    );
    tx.rollback().await.unwrap();

    let sem_permissao = common::cargo_proprio(&pool, primeira.id, "curador", &[]).await;
    let outra_pessoa = common::nova_pessoa(&pool, false, None).await;
    common::conceder(&pool, outra_pessoa, sem_permissao, primeira.id, None, &[]).await;
    let mut tx = banco::transacao_com_contexto(
        &pool,
        outra_pessoa,
        "",
        &format!("{},{}", primeira.id, segunda.id),
        "",
        "",
        &segredo,
    )
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let empresas: Vec<i64> = sqlx::query_scalar("SELECT id FROM app.empresa ORDER BY id")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert!(
        empresas.is_empty(),
        "sem gerenciar_cargo não vê empresas de gestão: {empresas:?}"
    );
    tx.rollback().await.unwrap();
}
