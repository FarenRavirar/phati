// Barreira: arquivo que cria TRIGGER (DDL) precisa de banco próprio (`banco_isolado`, `par_importacao` ou `cenario`,
// que passam por `banco_isolado`) e não pode usar o banco compartilhado em lugar nenhum. CREATE/DROP TRIGGER no banco
// compartilhado toma trava exclusiva na tabela e interfere nos testes paralelos do crate.

use std::fs;
use std::path::{Path, PathBuf};

fn arquivos_rust(raiz: &Path) -> Vec<PathBuf> {
    let mut saida = Vec::new();
    let mut pilha = vec![raiz.join("crates")];
    while let Some(dir) = pilha.pop() {
        let Ok(entradas) = fs::read_dir(&dir) else {
            continue;
        };
        for entrada in entradas.flatten() {
            let caminho = entrada.path();
            if caminho.is_dir() {
                let nome = entrada.file_name();
                let nome = nome.to_string_lossy();
                if nome != "migrations" && nome != "target" && nome != "node_modules" {
                    pilha.push(caminho);
                }
            } else if caminho.extension().is_some_and(|ext| ext == "rs")
                && caminho
                    .file_name()
                    .is_some_and(|n| n != "barreira_gatilho_banco_isolado.rs")
            {
                saida.push(caminho);
            }
        }
    }
    saida
}

// Sem comentário de linha e com todo espaço ou quebra virando um espaço.
fn normalizar(fonte: &str) -> String {
    fonte
        .lines()
        .map(|linha| linha.split("//").next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join(" ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn eh_ident(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn contem_frase(codigo: &str, agulha: &str) -> bool {
    codigo.match_indices(agulha).any(|(i, _)| {
        let antes = codigo[..i].chars().next_back().is_none_or(|c| !eh_ident(c));
        let depois = codigo[i + agulha.len()..]
            .chars()
            .next()
            .is_none_or(|c| !eh_ident(c));
        antes && depois
    })
}

fn cria_gatilho(codigo: &str) -> bool {
    let minusculo = codigo.to_ascii_lowercase();
    [
        "create trigger",
        "create or replace trigger",
        "create constraint trigger",
        "create or replace constraint trigger",
    ]
    .iter()
    .any(|forma| contem_frase(&minusculo, forma))
}

// Chamada sem `::` antes: não casa variante de enum (`E::Banco`) nem função homônima de outro módulo.
fn contem_chamada_direta(codigo: &str, nome: &str) -> bool {
    let agulha = format!("{nome}(");
    codigo.match_indices(&agulha).any(|(i, _)| {
        codigo[..i]
            .chars()
            .next_back()
            .is_none_or(|c| !eh_ident(c) && c != ':')
    })
}

fn contem_chamada_qualificada(codigo: &str, caminho: &str) -> bool {
    let agulha = format!("{caminho}(");
    codigo.match_indices(&agulha).any(|(i, _)| {
        codigo[..i]
            .chars()
            .next_back()
            .is_none_or(|c| !eh_ident(c) && c != ':')
    })
}

fn usa_banco_compartilhado(codigo: &str) -> bool {
    let nomes = ["banco", "montar", "pool_app", "pool_como_app"];
    nomes.iter().any(|nome| {
        contem_chamada_direta(codigo, nome)
            || contem_chamada_qualificada(codigo, &format!("common::{nome}"))
            || (*nome == "banco"
                && contem_chamada_qualificada(codigo, "common::banco_apoio::banco"))
    })
}

fn violacoes_fonte(nome: &str, fonte: &str) -> Vec<String> {
    let codigo = normalizar(fonte);
    if cria_gatilho(&codigo) && usa_banco_compartilhado(&codigo) {
        vec![format!(
            "{nome}: cria TRIGGER e usa banco compartilhado no mesmo arquivo"
        )]
    } else {
        Vec::new()
    }
}

fn violacoes(raiz: &Path) -> Vec<String> {
    let mut achados = Vec::new();
    for arquivo in arquivos_rust(raiz) {
        let Ok(fonte) = fs::read_to_string(&arquivo) else {
            continue;
        };
        let nome = arquivo
            .strip_prefix(raiz)
            .unwrap_or(&arquivo)
            .display()
            .to_string();
        achados.extend(violacoes_fonte(&nome, &fonte));
    }
    achados
}

#[test]
fn repositorio_nao_cria_gatilho_em_banco_compartilhado() {
    let raiz = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let achados = violacoes(&raiz);
    assert!(
        achados.is_empty(),
        "teste cria TRIGGER usando banco compartilhado: {achados:#?}"
    );
}

#[test]
fn barreira_pega_teste_com_gatilho_no_banco_compartilhado() {
    let mau = "mod common;\n#[tokio::test]\nasync fn mau() {\n    let pool = common::banco().await;\n    sqlx::query(\"CREATE TRIGGER t BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION f()\").execute(&pool).await.unwrap();\n}\n";
    assert_eq!(violacoes_fonte("mau.rs", mau).len(), 1);

    let bom = "mod common;\n#[tokio::test]\nasync fn bom() {\n    let (pool, base, nome) = common::banco_isolado(\"x\").await;\n    sqlx::query(\"CREATE TRIGGER t BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION f()\").execute(&pool).await.unwrap();\n    common::limpar_banco(&base, &nome).await;\n}\n";
    assert!(violacoes_fonte("bom.rs", bom).is_empty());

    let misto = "mod common;\nasync fn a() { let pool = common::banco().await; }\nasync fn b() { let pool = common::banco_isolado(\"x\").await; sqlx::query(\"CREATE TRIGGER t BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION f()\"); }\n";
    assert_eq!(violacoes_fonte("misto.rs", misto).len(), 1);
}

#[test]
fn barreira_reconhece_cada_forma_com_caixa_e_quebras_de_linha() {
    let formas = [
        "CREATE TRIGGER t BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION f()",
        "create\n  or\treplace   trigger t BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION f()",
        "Create Constraint Trigger t BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION f()",
        "CREATE\nOR REPLACE\nCONSTRAINT\nTRIGGER t BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION f()",
    ];
    for forma in formas {
        let com_compartilhado = format!(
            "mod common;\nasync fn teste() {{ let pool = common::banco().await; sqlx::query(\"{forma}\"); }}"
        );
        assert_eq!(
            violacoes_fonte("compartilhado.rs", &com_compartilhado).len(),
            1,
            "{forma}"
        );
        let isolado = format!(
            "mod common;\nasync fn teste() {{ let (pool, base, nome) = common::banco_isolado(\"x\").await; sqlx::query(\"{forma}\"); }}"
        );
        assert!(
            violacoes_fonte("isolado.rs", &isolado).is_empty(),
            "{forma}"
        );
    }
}

#[test]
fn barreira_ignora_gatilho_em_comentario() {
    let fonte = "// CREATE TRIGGER t BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION f()\nasync fn teste() { let pool = common::banco().await; }\n";
    assert!(violacoes_fonte("comentado.rs", fonte).is_empty());
}
