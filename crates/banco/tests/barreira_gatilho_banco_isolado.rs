// Barreira: teste que cria TRIGGER (DDL) precisa de banco próprio (`banco_isolado`, `par_importacao` ou `cenario`,
// que passa por `banco_isolado`). CREATE/DROP TRIGGER no banco compartilhado toma trava exclusiva na tabela e
// interfere nos testes paralelos do crate.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

// Trecho montado em tempo de execução para a varredura não casar com o próprio código.
const GATILHO: &str = concat!("create ", "trigger");

// Auxiliares que entregam um banco descartável próprio (nunca o compartilhado de `common::banco`).
const ISOLADOS: [&str; 4] = [
    "banco_isolado(",
    "par_importacao(",
    "cenario(",
    "cenario_com_build(",
];

struct Funcao {
    linha: usize,
    nome: String,
    corpo: String,
}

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

fn nome_da_assinatura(linha: &str) -> Option<String> {
    let t = linha.trim_start();
    let declara = t.starts_with("fn ")
        || t.starts_with("async fn ")
        || t.starts_with("pub fn ")
        || t.starts_with("pub async fn ")
        || t.starts_with("pub(crate) fn ")
        || t.starts_with("pub(crate) async fn ");
    if !declara {
        return None;
    }
    let resto = t.split_once("fn ")?.1;
    let nome: String = resto
        .chars()
        .take_while(|c| c.is_alphanumeric() || *c == '_')
        .collect();
    (!nome.is_empty()).then_some(nome)
}

fn funcoes(fonte: &str) -> Vec<Funcao> {
    let linhas: Vec<&str> = fonte.lines().collect();
    let mut inicios = Vec::new();
    for (i, linha) in linhas.iter().enumerate() {
        let t = linha.trim_start();
        let indentacao = linha.len() - t.len();
        if let Some(nome) = nome_da_assinatura(linha) {
            inicios.push((i, indentacao, nome));
        }
    }
    let mut saida = Vec::new();
    for (pos, (inicio, indentacao, nome)) in inicios.iter().enumerate() {
        let fim = inicios[pos + 1..]
            .iter()
            .find(|(_, indent, _)| indent <= indentacao)
            .map_or(linhas.len(), |(i, _, _)| *i);
        saida.push(Funcao {
            linha: inicio + 1,
            nome: nome.clone(),
            corpo: linhas[*inicio..fim].join("\n"),
        });
    }
    saida
}

fn corpo_com_gatilho(corpo: &str) -> bool {
    corpo.lines().any(|linha| {
        let codigo = linha.split("//").next().unwrap_or("");
        codigo.to_ascii_lowercase().contains(GATILHO)
    })
}

fn chama(corpo: &str, nome: &str) -> bool {
    corpo.contains(&format!("{nome}("))
}

fn violacoes_fonte(nome: &str, fonte: &str) -> Vec<String> {
    let funcoes = funcoes(fonte);
    let por_nome: HashMap<&str, &Funcao> = funcoes.iter().map(|f| (f.nome.as_str(), f)).collect();
    let mut chamadas: HashMap<&str, Vec<&str>> = HashMap::new();
    for f in &funcoes {
        let alvos: Vec<&str> = funcoes
            .iter()
            .filter(|alvo| alvo.nome != f.nome && chama(&f.corpo, &alvo.nome))
            .map(|alvo| alvo.nome.as_str())
            .collect();
        chamadas.insert(f.nome.as_str(), alvos);
    }
    let chamados: HashSet<&str> = chamadas.values().flatten().copied().collect();
    let mut achados = Vec::new();
    for raiz in &funcoes {
        if chamados.contains(raiz.nome.as_str()) {
            continue;
        }
        let mut vistos = HashSet::new();
        let mut pilha = vec![raiz.nome.as_str()];
        let mut corpos = Vec::new();
        while let Some(nome_funcao) = pilha.pop() {
            if !vistos.insert(nome_funcao) {
                continue;
            }
            if let Some(funcao) = por_nome.get(nome_funcao) {
                corpos.push(&funcao.corpo);
            }
            if let Some(filhos) = chamadas.get(nome_funcao) {
                pilha.extend(filhos);
            }
        }
        let tem_gatilho = corpos.iter().any(|corpo| corpo_com_gatilho(corpo));
        let tem_isolado = corpos
            .iter()
            .any(|corpo| ISOLADOS.iter().any(|h| corpo.contains(h)));
        if tem_gatilho && !tem_isolado {
            achados.push(format!(
                "{nome}:{}: {} cria TRIGGER sem banco isolado",
                raiz.linha, raiz.nome
            ));
        }
    }
    achados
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
        "teste cria TRIGGER sem banco isolado: {achados:#?}"
    );
}

#[test]
fn barreira_pega_teste_com_gatilho_no_banco_compartilhado() {
    let mau = "mod common;\n#[tokio::test]\nasync fn mau() {\n    let pool = common::banco().await;\n    sqlx::query(\"CREATE TRIGGER t BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION f()\").execute(&pool).await.unwrap();\n}\n";
    assert_eq!(violacoes_fonte("mau.rs", mau).len(), 1);

    let bom = "mod common;\n#[tokio::test]\nasync fn bom() {\n    let (pool, base, nome) = common::banco_isolado(\"x\").await;\n    sqlx::query(\"CREATE TRIGGER t BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION f()\").execute(&pool).await.unwrap();\n    common::limpar_banco(&base, &nome).await;\n}\n";
    assert!(violacoes_fonte("bom.rs", bom).is_empty());
}
