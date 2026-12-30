// Spec 021 Fase 4, T4.1 parcial (`GET /cargos` e `GET /categorias-dado`): contrato HTTP, 200 com `no-store` para quem pode,
// 404 para empresa ausente, zero ou não numérica, e sem sessão o redirecionamento de login. O 403 para quem não tem a ação
// e a regra de alcance estão no banco (`crates/banco/tests/cargos_listagem.rs`). Dados sintéticos (common::convite).
// Escrita (`POST /cargos`, `/cargos/{id}/alterar`, `/categorias-dado`, `/categorias-dado/{id}/renomear`): a autoridade
// vem antes do corpo (404 ou 403 antes de 400), CSRF e versão da alteração são barreiras.
mod common;

use axum::{
    body::Body,
    http::{HeaderMap, Request, StatusCode, header},
};
use common::banco_apoio;
use common::convite::{Cenario, ORIGEM, cenario, pedido_sem_corpo as pedido, resposta_de};

fn tem_no_store(cabecalhos: &HeaderMap) -> bool {
    cabecalhos
        .get(header::CACHE_CONTROL)
        .map(|v| v.to_str().unwrap())
        == Some("no-store")
}

// Escrita com corpo JSON, sessão de `c` e origem do próprio site; `token` é o CSRF (None não manda o cabeçalho).
fn escrita(c: &Cenario, uri: &str, corpo: &str, token: Option<&str>) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::COOKIE, c.cookie.as_str())
        .header(header::ORIGIN, ORIGEM)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, corpo.len().to_string());
    if let Some(valor) = token {
        pedido = pedido.header("x-csrf-token", valor);
    }
    pedido.body(Body::from(corpo.to_owned())).unwrap()
}

async fn total_de_cargos(c: &Cenario) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.cargo WHERE empresa_id = $1")
        .bind(c.empresa)
        .fetch_one(&c.superusuario)
        .await
        .unwrap()
}

async fn total_de_categorias(c: &Cenario) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.categoria_dado WHERE empresa_id = $1")
        .bind(c.empresa)
        .fetch_one(&c.superusuario)
        .await
        .unwrap()
}

async fn versao_do_cargo(c: &Cenario, cargo: i64) -> i32 {
    sqlx::query_scalar("SELECT versao FROM app.cargo WHERE id = $1")
        .bind(cargo)
        .fetch_one(&c.superusuario)
        .await
        .unwrap()
}

// A pessoa 7 passa a ter concessão sem permissão nenhuma na empresa: as escritas dão 403.
async fn tirar_acoes_da_pessoa(c: &Cenario) {
    let sem_acoes = banco_apoio::cargo_proprio(&c.superusuario, c.empresa, "tecnico", &[]).await;
    sqlx::query("UPDATE app.concessao SET cargo_id = $1 WHERE pessoa_id = 7 AND empresa_id = $2")
        .bind(sem_acoes)
        .bind(c.empresa)
        .execute(&c.superusuario)
        .await
        .unwrap();
}

// Administradora (pode gerenciar cargo e categoria): 200, `no-store`, cargos da empresa com os quatro de base.
#[tokio::test]
async fn cargos_da_empresa_com_no_store_e_forma_do_contrato() {
    let c: Cenario = cenario(0).await;
    let uri = format!("/cargos?empresa={}", c.empresa);
    let (status, cabecalhos, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(
        (status, tem_no_store(&cabecalhos)),
        (StatusCode::OK, true),
        "{corpo}"
    );
    let lista: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    let nomes: Vec<&str> = lista
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["nome"].as_str())
        .collect();
    assert!(nomes.len() >= 4, "{corpo}");
    let primeiro = &lista[0];
    assert!(
        primeiro.get("versao").is_some() && primeiro.get("nivel").is_some(),
        "{corpo}"
    );
    assert!(
        !corpo.contains("cpf") && !corpo.contains("senha_hash"),
        "{corpo}"
    );
}

// Categorias da empresa: 200 com `no-store` para quem gerencia categoria; a lista é um array de id e nome.
#[tokio::test]
async fn categorias_da_empresa_com_no_store() {
    let c = cenario(0).await;
    let uri = format!("/categorias-dado?empresa={}", c.empresa);
    let (status, cabecalhos, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(
        (status, tem_no_store(&cabecalhos)),
        (StatusCode::OK, true),
        "{corpo}"
    );
    let lista: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert!(lista.is_array(), "{corpo}");
}

// Empresa ausente, zero, não numérica ou de outra empresa dá 404 sem corpo, nas duas rotas.
#[tokio::test]
async fn empresa_ausente_invalida_ou_alheia_da_404_nas_duas_rotas() {
    let c = cenario(0).await;
    for rota in ["/cargos", "/categorias-dado"] {
        for uri in [
            rota.to_owned(),
            format!("{rota}?empresa=abc"),
            format!("{rota}?empresa=0"),
            format!("{rota}?empresa=999999999"),
        ] {
            let (status, _, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{uri}: {corpo}");
        }
    }
}

// Sem sessão, nenhuma das duas rotas responde a lista: redireciona para o login.
#[tokio::test]
async fn sem_sessao_nao_lista_cargos_nem_categorias() {
    let c = cenario(0).await;
    for rota in ["/cargos", "/categorias-dado"] {
        let uri = format!("{rota}?empresa={}", c.empresa);
        let sem_cookie = Request::builder()
            .method("GET")
            .uri(&uri)
            .body(Body::empty())
            .unwrap();
        let (status, _, corpo) = resposta_de(&c, sem_cookie).await;
        assert_ne!(status, StatusCode::OK, "{uri}: {corpo}");
        assert!(!corpo.contains("\"nome\""), "{uri}: {corpo}");
    }
}

// Autenticada com concessão na empresa, mas sem `gerenciar_cargo` nem `gerenciar_categoria_dado`: as duas listagens
// respondem 403 sem corpo (nada de dado parcial), com `no-store`.
#[tokio::test]
async fn sem_a_acao_listar_cargos_e_categorias_da_403_sem_corpo() {
    let c = cenario(0).await;
    tirar_acoes_da_pessoa(&c).await;
    for rota in ["/cargos", "/categorias-dado"] {
        let uri = format!("{rota}?empresa={}", c.empresa);
        let (status, cabecalhos, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}: {corpo}");
        assert!(corpo.is_empty(), "{uri}: {corpo}");
        assert!(tem_no_store(&cabecalhos), "{uri}");
    }
    c.fechar().await;
}

// Feliz: cria cargo, altera com a versão lida (vira 2), cria e renomeia categoria; 201 na criação, 200 na alteração.
#[tokio::test]
async fn escrita_feliz_cria_e_altera_cargo_e_categoria() {
    let c = cenario(0).await;
    let corpo = format!(
        r#"{{"empresa":{},"nome":"Cargo Sintetico","base":"tecnico","permissoes":[]}}"#,
        c.empresa
    );
    let (status, _, resp) = resposta_de(&c, escrita(&c, "/cargos", &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::CREATED, "{resp}");
    let id = serde_json::from_str::<serde_json::Value>(&resp).unwrap()["id"]
        .as_i64()
        .unwrap();
    let alterar = format!(
        r#"{{"empresa":{},"nome":"Cargo Renomeado","permissoes":[],"versao":1}}"#,
        c.empresa
    );
    let uri = format!("/cargos/{id}/alterar");
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, &alterar, Some(&c.token))).await;
    assert_eq!((status, resp.as_str()), (StatusCode::OK, r#"{"versao":2}"#));
    let categoria = format!(
        r#"{{"empresa":{},"nome":"Categoria Sintetica"}}"#,
        c.empresa
    );
    let (status, _, resp) = resposta_de(
        &c,
        escrita(&c, "/categorias-dado", &categoria, Some(&c.token)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{resp}");
    let cat_id = serde_json::from_str::<serde_json::Value>(&resp).unwrap()["id"]
        .as_i64()
        .unwrap();
    let renomear = format!(
        r#"{{"empresa":{},"nome":"Categoria Nova","nome_visto":"Categoria Sintetica"}}"#,
        c.empresa
    );
    let uri = format!("/categorias-dado/{cat_id}/renomear");
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, &renomear, Some(&c.token))).await;
    assert_eq!(
        (status, resp.as_str()),
        (StatusCode::OK, format!(r#"{{"id":{cat_id}}}"#).as_str())
    );
    // Edição concorrente: quem ainda vê o nome antigo recebe 409 com o código, e o nome gravado não muda.
    let velho = format!(
        r#"{{"empresa":{},"nome":"Categoria Tardia","nome_visto":"Categoria Sintetica"}}"#,
        c.empresa
    );
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, &velho, Some(&c.token))).await;
    assert_eq!(
        (status, resp.as_str()),
        (
            StatusCode::CONFLICT,
            r#"{"erro":"categoria_desatualizada"}"#
        )
    );
}

// Versão velha na alteração: 409 com o código, e o cargo fica como estava (mesma versão).
#[tokio::test]
async fn alteracao_com_versao_velha_responde_409_e_nao_grava() {
    let c = cenario(0).await;
    let tecnico = c.cargo_tecnico;
    let antes = versao_do_cargo(&c, tecnico).await;
    let corpo = format!(
        r#"{{"empresa":{},"nome":"Outro Nome","permissoes":[],"versao":{}}}"#,
        c.empresa,
        antes + 5
    );
    let uri = format!("/cargos/{tecnico}/alterar");
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert!(resp.contains("cargo_alterado_por_outra_pessoa"), "{resp}");
    assert_eq!(versao_do_cargo(&c, tecnico).await, antes);
}

// Hostil na alteração: nome com NUL ou acima de 100, permissão vazia ou lista acima do teto dão 400 e a versão não muda.
#[tokio::test]
async fn alteracao_hostil_da_400_e_nao_muda_a_versao() {
    let c = cenario(0).await;
    let tecnico = c.cargo_tecnico;
    let versao = versao_do_cargo(&c, tecnico).await;
    let empresa = c.empresa;
    let casos = [
        (
            serde_json::json!({"empresa": empresa, "nome": "Nome\u{0}Hostil", "permissoes": [], "versao": versao}),
            "nome_invalido",
        ),
        (
            serde_json::json!({"empresa": empresa, "nome": "a".repeat(101), "permissoes": [], "versao": versao}),
            "nome_invalido",
        ),
        (
            serde_json::json!({"empresa": empresa, "nome": "Cargo Novo", "permissoes": [""], "versao": versao}),
            "permissao_invalida",
        ),
        (
            serde_json::json!({"empresa": empresa, "nome": "Cargo Novo", "permissoes": vec!["ver"; 101], "versao": versao}),
            "entrada_invalida",
        ),
    ];
    let uri = format!("/cargos/{tecnico}/alterar");
    for (corpo, codigo) in casos {
        let (status, _, resp) =
            resposta_de(&c, escrita(&c, &uri, &corpo.to_string(), Some(&c.token))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{corpo}: {resp}");
        assert!(resp.contains(codigo), "{codigo}: {resp}");
        assert_eq!(
            versao_do_cargo(&c, tecnico).await,
            versao,
            "versão mudou em {corpo}"
        );
    }
}

// Cargo de base Administrador não se cria nem se altera: 400 `cargo_fixo` para quem tem a ação.
#[tokio::test]
async fn cargo_administrador_e_recusado_na_criacao_e_na_alteracao() {
    let c = cenario(0).await;
    let admin = banco_apoio::cargo_base(&c.superusuario, c.empresa, "administrador").await;
    let criar = format!(
        r#"{{"empresa":{},"nome":"Outro Admin","base":"administrador","permissoes":[]}}"#,
        c.empresa
    );
    let (status, _, resp) = resposta_de(&c, escrita(&c, "/cargos", &criar, Some(&c.token))).await;
    assert_eq!(
        (status, resp.contains("cargo_fixo")),
        (StatusCode::BAD_REQUEST, true),
        "{resp}"
    );
    let alterar = format!(
        r#"{{"empresa":{},"nome":"Admin","permissoes":[],"versao":1}}"#,
        c.empresa
    );
    let uri = format!("/cargos/{admin}/alterar");
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, &alterar, Some(&c.token))).await;
    assert_eq!(
        (status, resp.contains("cargo_fixo")),
        (StatusCode::BAD_REQUEST, true),
        "{resp}"
    );
}

// Sem CSRF nenhuma escrita passa: 403 e nada muda no banco, nas quatro rotas.
#[tokio::test]
async fn escrita_sem_csrf_responde_403_e_nao_grava() {
    let c = cenario(0).await;
    let (cargos, categorias) = (total_de_cargos(&c).await, total_de_categorias(&c).await);
    let cargo = format!(
        r#"{{"empresa":{},"nome":"Sem Token","base":"tecnico","permissoes":[]}}"#,
        c.empresa
    );
    let categoria = format!(r#"{{"empresa":{},"nome":"Sem Token"}}"#, c.empresa);
    let alterar = format!(
        r#"{{"empresa":{},"nome":"Sem Token","permissoes":[],"versao":1}}"#,
        c.empresa
    );
    let tecnico = c.cargo_tecnico;
    for (uri, corpo) in [
        ("/cargos".to_owned(), cargo.as_str()),
        (format!("/cargos/{tecnico}/alterar"), alterar.as_str()),
        ("/categorias-dado".to_owned(), categoria.as_str()),
        ("/categorias-dado/1/renomear".to_owned(), categoria.as_str()),
    ] {
        let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, corpo, None)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{uri}: {resp}");
    }
    assert_eq!(
        (total_de_cargos(&c).await, total_de_categorias(&c).await),
        (cargos, categorias)
    );
}

// Fora do escopo: empresa alheia (pessoa sem concessão nela) dá 404 mesmo com corpo inválido, nunca 400.
#[tokio::test]
async fn empresa_alheia_da_404_antes_do_corpo_invalido() {
    let c = cenario(0).await;
    let alheia = banco_apoio::empresa(&c.superusuario).await;
    let corpo = format!(r#"{{"empresa":{},"extra":1}}"#, alheia.id);
    for uri in ["/cargos", "/categorias-dado"] {
        let (status, _, resp) = resposta_de(&c, escrita(&c, uri, &corpo, Some(&c.token))).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}: {resp}");
    }
}

// Sem a ação (concessão sem permissão) dá 403 mesmo com corpo inválido, e nada grava.
#[tokio::test]
async fn sem_a_acao_da_403_antes_do_corpo_invalido_e_nada_grava() {
    let c = cenario(0).await;
    tirar_acoes_da_pessoa(&c).await;
    let cargos = total_de_cargos(&c).await;
    let corpo = format!(r#"{{"empresa":{},"extra":1}}"#, c.empresa);
    let (status, _, resp) = resposta_de(&c, escrita(&c, "/cargos", &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    let categoria = format!(r#"{{"empresa":{},"nome":"Nao Pode"}}"#, c.empresa);
    let (status, _, resp) = resposta_de(
        &c,
        escrita(&c, "/categorias-dado", &categoria, Some(&c.token)),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(total_de_cargos(&c).await, cargos);
}

// Autorizada com corpo inválido (campo extra): 400 `entrada_invalida`, só depois da autoridade.
#[tokio::test]
async fn corpo_invalido_com_autoridade_da_400() {
    let c = cenario(0).await;
    let corpo = format!(r#"{{"empresa":{},"extra":1}}"#, c.empresa);
    let (status, _, resp) = resposta_de(&c, escrita(&c, "/cargos", &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{resp}");
    assert!(resp.contains("entrada_invalida"), "{resp}");
}

// Renomear: campo extra recusa com 400 (`deny_unknown_fields`), e sem `nome_visto` também 400, sem gravar nada.
#[tokio::test]
async fn renomear_com_campo_extra_ou_sem_nome_visto_da_400() {
    let c = cenario(0).await;
    let antes = total_de_categorias(&c).await;
    for corpo in [
        format!(
            r#"{{"empresa":{},"nome":"Nome Novo","nome_visto":"Antigo","extra":1}}"#,
            c.empresa
        ),
        format!(r#"{{"empresa":{},"nome":"Nome Novo"}}"#, c.empresa),
    ] {
        let (status, _, resp) = resposta_de(
            &c,
            escrita(&c, "/categorias-dado/1/renomear", &corpo, Some(&c.token)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{resp}");
        assert!(resp.contains("entrada_invalida"), "{resp}");
    }
    assert_eq!(total_de_categorias(&c).await, antes);
}

// Sem `empresa` positiva no corpo (ausente, zero, texto ou não JSON): 404 para qualquer pessoa, sem gravar.
#[tokio::test]
async fn corpo_sem_empresa_valida_da_404() {
    let c = cenario(0).await;
    let cargos = total_de_cargos(&c).await;
    for corpo in [
        r#"{"nome":"Sem Empresa","base":"tecnico","permissoes":[]}"#,
        r#"{"empresa":0,"nome":"Zero","base":"tecnico","permissoes":[]}"#,
        r#"{"empresa":"abc","nome":"Texto","base":"tecnico","permissoes":[]}"#,
        "isso nao e json",
    ] {
        let (status, _, resp) =
            resposta_de(&c, escrita(&c, "/cargos", corpo, Some(&c.token))).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{corpo}: {resp}");
    }
    assert_eq!(total_de_cargos(&c).await, cargos);
}

// Hostil: NUL ou acima do limite no nome, base fora do catálogo, permissão vazia/com NUL/longa ou lista acima do teto dão
// 400 com o código, sem gravar nada; a validação fica na web antes do banco (NUL não chega ao PostgreSQL).
#[tokio::test]
async fn cargo_hostil_com_nul_ou_limite_da_400_sem_gravar() {
    let c = cenario(0).await;
    let cargos = total_de_cargos(&c).await;
    let empresa = c.empresa;
    let casos = [
        (
            serde_json::json!({"empresa": empresa, "nome": "ab\u{0}cd", "base": "tecnico", "permissoes": []}),
            "nome_invalido",
        ),
        (
            serde_json::json!({"empresa": empresa, "nome": "a".repeat(101), "base": "tecnico", "permissoes": []}),
            "nome_invalido",
        ),
        (
            serde_json::json!({"empresa": empresa, "nome": "Cargo", "base": "rei", "permissoes": []}),
            "base_invalida",
        ),
        (
            serde_json::json!({"empresa": empresa, "nome": "Cargo", "base": "tecnico\u{0}", "permissoes": []}),
            "base_invalida",
        ),
        (
            serde_json::json!({"empresa": empresa, "nome": "Cargo", "base": "tecnico", "permissoes": [""]}),
            "permissao_invalida",
        ),
        (
            serde_json::json!({"empresa": empresa, "nome": "Cargo", "base": "tecnico", "permissoes": ["ver\u{0}"]}),
            "permissao_invalida",
        ),
        (
            serde_json::json!({"empresa": empresa, "nome": "Cargo", "base": "tecnico", "permissoes": ["a".repeat(65)]}),
            "permissao_invalida",
        ),
        (
            serde_json::json!({"empresa": empresa, "nome": "Cargo", "base": "tecnico", "permissoes": vec!["ver"; 101]}),
            "entrada_invalida",
        ),
    ];
    for (corpo, codigo) in casos {
        let (status, _, resp) = resposta_de(
            &c,
            escrita(&c, "/cargos", &corpo.to_string(), Some(&c.token)),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{corpo}: {resp}");
        assert!(resp.contains(codigo), "{codigo}: {resp}");
    }
    assert_eq!(total_de_cargos(&c).await, cargos);
}

// Hostil: nome de categoria com NUL ou acima de 100 e `nome_visto` com NUL dão 400, sem gravar nem chegar ao PostgreSQL.
#[tokio::test]
async fn categoria_hostil_com_nul_ou_limite_da_400_sem_gravar() {
    let c = cenario(0).await;
    let categorias = total_de_categorias(&c).await;
    let empresa = c.empresa;
    let casos = [
        (
            "/categorias-dado",
            serde_json::json!({"empresa": empresa, "nome": "Cat\u{0}Hostil"}),
            "nome_invalido",
        ),
        (
            "/categorias-dado",
            serde_json::json!({"empresa": empresa, "nome": "a".repeat(101)}),
            "nome_invalido",
        ),
        (
            "/categorias-dado/1/renomear",
            serde_json::json!({"empresa": empresa, "nome": "Nova\u{0}", "nome_visto": "Geral"}),
            "nome_invalido",
        ),
        (
            "/categorias-dado/1/renomear",
            serde_json::json!({"empresa": empresa, "nome": "Nova", "nome_visto": "Geral\u{0}"}),
            "entrada_invalida",
        ),
    ];
    for (uri, corpo, codigo) in casos {
        let (status, _, resp) =
            resposta_de(&c, escrita(&c, uri, &corpo.to_string(), Some(&c.token))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{uri} {corpo}: {resp}");
        assert!(resp.contains(codigo), "{uri} {codigo}: {resp}");
    }
    assert_eq!(total_de_categorias(&c).await, categorias);
}

// Corpo acima do teto de 64 KiB é recusado pelo limite da pilha antes de qualquer leitura JSON.
#[tokio::test]
async fn corpo_acima_do_teto_recusa_413_nos_cargos() {
    let c = cenario(0).await;
    let cargos = total_de_cargos(&c).await;
    let grande = format!(
        r#"{{"empresa":{},"nome":"Cargo Grande","base":"tecnico","permissoes":[],"lixo":"{}"}}"#,
        c.empresa,
        "a".repeat(64 * 1024)
    );
    let (status, _, resp) = resposta_de(&c, escrita(&c, "/cargos", &grande, Some(&c.token))).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{resp}");
    assert_eq!(total_de_cargos(&c).await, cargos);
}

// Sem sessão, a escrita não passa: não cria, e a resposta não é de sucesso.
#[tokio::test]
async fn escrita_sem_sessao_nao_grava() {
    let c = cenario(0).await;
    let cargos = total_de_cargos(&c).await;
    let corpo = format!(
        r#"{{"empresa":{},"nome":"Anonimo","base":"tecnico","permissoes":[]}}"#,
        c.empresa
    );
    let sem_cookie = Request::builder()
        .method("POST")
        .uri("/cargos")
        .header(header::ORIGIN, ORIGEM)
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-csrf-token", c.token.as_str())
        .body(Body::from(corpo))
        .unwrap();
    let (status, _, resp) = resposta_de(&c, sem_cookie).await;
    assert_ne!(status, StatusCode::CREATED, "{resp}");
    assert_eq!(total_de_cargos(&c).await, cargos);
}
