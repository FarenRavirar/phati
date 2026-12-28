//! `POST /entrar` não revela se o CPF existe: CPF inexistente e senha errada devolvem o mesmo status, corpo e cabeçalhos.
//! O tempo também precisa ser o mesmo, então o CPF inexistente roda o Argon2 contra o hash dummy (login.rs, `HASH_DUMMY`).

mod common;

use axum::Router;
use axum::body::to_bytes;
use axum::http::{HeaderMap, StatusCode, header};
use std::time::{Duration, Instant};
use tower::ServiceExt;
use web::roteador;

// CPF válido que não está na base sintética (o da pessoa 7 é `common::CPF_SINTETICO`).
const CPF_AUSENTE: &str = "935.411.347-80";

struct Resposta {
    status: StatusCode,
    cabecalhos: HeaderMap,
    corpo: Vec<u8>,
    duracao: Duration,
}

// Nonce da CSP e valor do cookie de sessão mudam a cada pedido; o resto (nomes, atributos, ordem) tem de ser igual.
fn cabecalhos_sem_valor_por_pedido(cabecalhos: &HeaderMap) -> Vec<(String, String)> {
    cabecalhos
        .iter()
        .map(|(nome, valor)| {
            let texto = valor.to_str().unwrap();
            let normal = if nome == header::SET_COOKIE {
                match texto.split_once('=') {
                    Some((chave, resto)) => {
                        let atributos = resto.split_once(';').map_or("", |(_, a)| a);
                        format!("{chave}=<valor>;{atributos}")
                    }
                    None => texto.to_owned(),
                }
            } else {
                texto
                    .split("nonce-")
                    .enumerate()
                    .map(|(i, parte)| {
                        if i == 0 {
                            parte.to_owned()
                        } else {
                            format!(
                                "nonce-<n>{}",
                                parte.trim_start_matches(|c: char| c.is_ascii_hexdigit())
                            )
                        }
                    })
                    .collect()
            };
            (nome.as_str().to_owned(), normal)
        })
        .collect()
}

async fn tentar(app: &Router, cpf: &str, senha: &str) -> Resposta {
    let (cookie, token, _) = common::abrir_entrar(app).await;
    let corpo = common::corpo_login_com_cpf(cpf, senha, "%2Fpainel");
    let inicio = Instant::now();
    let resposta = app
        .clone()
        .oneshot(common::pedido_login(&cookie, &token, &corpo))
        .await
        .unwrap();
    let duracao = inicio.elapsed();
    let status = resposta.status();
    let cabecalhos = resposta.headers().clone();
    let corpo = to_bytes(resposta.into_body(), 64 * 1024)
        .await
        .unwrap()
        .to_vec();
    Resposta {
        status,
        cabecalhos,
        corpo,
        duracao,
    }
}

#[tokio::test]
async fn cpf_inexistente_e_senha_errada_respondem_igual() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let senha_errada = tentar(&app, common::CPF_SINTETICO, common::SENHA_ERRADA_SINTETICA).await;
    let cpf_ausente = tentar(&app, CPF_AUSENTE, common::SENHA_ERRADA_SINTETICA).await;
    let cpf_ausente_senha_certa = tentar(&app, CPF_AUSENTE, common::SENHA_SINTETICA).await;

    for (rotulo, r) in [
        ("senha errada", &senha_errada),
        ("cpf ausente", &cpf_ausente),
        ("cpf ausente com senha certa", &cpf_ausente_senha_certa),
    ] {
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{rotulo}");
        assert_eq!(r.corpo, senha_errada.corpo, "{rotulo}: corpo");
        assert_eq!(
            cabecalhos_sem_valor_por_pedido(&r.cabecalhos),
            cabecalhos_sem_valor_por_pedido(&senha_errada.cabecalhos),
            "{rotulo}: cabeçalhos"
        );
    }
    // Comparação relativa, não relógio absoluto: o Argon2 do CPF ausente tem de custar a mesma ordem de grandeza do
    // da senha errada. Sem o dummy, o caminho ausente fica só com o banco (milissegundos), abaixo do terço.
    assert!(
        cpf_ausente.duracao * 3 >= senha_errada.duracao,
        "cpf ausente em {:?} contra senha errada em {:?}: o hash dummy foi pulado",
        cpf_ausente.duracao,
        senha_errada.duracao
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}
