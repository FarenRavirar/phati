mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use tower::ServiceExt;

async fn requisitar(app: &Router, cookie: Option<&str>, metodo: &str, uri: &str) -> Response {
    let mut pedido = Request::builder().method(metodo).uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    app.clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn json_da(resposta: Response) -> (StatusCode, serde_json::Value) {
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 256 * 1024).await.unwrap();
    (status, serde_json::from_slice(&corpo).unwrap())
}

fn profundidade(nos: &serde_json::Value) -> usize {
    let Some(lista) = nos.as_array() else {
        return 0;
    };
    if lista.is_empty() {
        return 0;
    }
    1 + lista
        .iter()
        .map(|no| profundidade(&no["filhos"]))
        .max()
        .unwrap_or(0)
}

#[tokio::test]
async fn listagem_de_fazendas_autorizadas_e_item_ausente_mostra_sem_dados() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) = json_da(requisitar(&app, Some(&cookie), "GET", "/fazendas").await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["total"], 2);
    assert_eq!(corpo["total_filtrado"], 2);
    let itens = corpo["itens"].as_array().unwrap();
    assert_eq!(itens.len(), 2);
    assert!(itens.iter().all(|item| item["id"] != 22));
    let ausente = itens.iter().find(|item| item["id"] == 21).unwrap();
    assert_eq!(ausente["area"], "Sem dados");
    assert!(
        ausente["area_ha"].is_null(),
        "ausente precisa continuar null"
    );
    let zero = itens.iter().find(|item| item["id"] == 20).unwrap();
    assert_ne!(zero["area"], "Sem dados");
    assert_eq!(zero["area"], "0 ha");

    let (status, catalogo) = json_da(
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/10/fazenda/21/catalogo",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(catalogo["fazenda"]["area"], "Sem dados");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn arvore_de_subareas_tem_ate_tres_niveis_e_e_somente_leitura() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) =
        json_da(requisitar(&app, Some(&cookie), "GET", "/empresa/10/fazenda/20/arvore").await)
            .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(profundidade(&corpo["arvore"]), 3);
    assert_eq!(corpo["niveis_maximos"], 3);
    let texto = serde_json::to_string(&corpo).unwrap();
    assert!(texto.contains("Subarea Sintetica Neta"));
    assert!(
        !texto.contains("Subarea Sintetica Quarta"),
        "quarto nível não deve aparecer na árvore"
    );

    let escrita = requisitar(&app, Some(&cookie), "POST", "/empresa/10/fazenda/20/arvore").await;
    assert_eq!(escrita.status(), StatusCode::METHOD_NOT_ALLOWED);

    let negado = requisitar(&app, Some(&cookie), "GET", "/empresa/10/fazenda/22/arvore").await;
    let inexistente = requisitar(
        &app,
        Some(&cookie),
        "GET",
        "/empresa/10/fazenda/999999/arvore",
    )
    .await;
    assert_eq!(negado.status(), StatusCode::NOT_FOUND);
    assert_eq!(negado.status(), inexistente.status());
    let corpo_negado = to_bytes(negado.into_body(), 1024).await.unwrap();
    let corpo_inexistente = to_bytes(inexistente.into_body(), 1024).await.unwrap();
    assert_eq!(corpo_negado, corpo_inexistente);

    let sem_sessao = requisitar(&app, None, "GET", "/empresa/10/fazenda/20/arvore").await;
    assert_eq!(sem_sessao.status(), StatusCode::FOUND);
    assert_eq!(
        sem_sessao.headers()[header::LOCATION],
        "/entrar?aviso=sessao_expirada&proximo=/empresa/10/fazenda/20/arvore"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn catalogo_minimo_filtra_atributos_por_perfil_e_categoria() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let rota = "/empresa/10/fazenda/20/catalogo";

    let cookie_admin = common::sessao_para(&pool, 30).await;
    let (status, corpo) = json_da(requisitar(&app, Some(&cookie_admin), "GET", rota).await).await;
    assert_eq!(status, StatusCode::OK);
    let camadas = corpo["camadas"].as_array().unwrap();
    assert_eq!(camadas.len(), 2);
    let camada_a = camadas.iter().find(|c| c["id"] == 70).unwrap();
    let atributos_admin: Vec<&str> = camada_a["atributos"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(atributos_admin.contains(&"argila"));
    assert!(atributos_admin.contains(&"restrito"));
    assert!(atributos_admin.contains(&"oculto"));

    let cookie_usuario = common::sessao_para(&pool, 33).await;
    let (status, corpo_usuario) =
        json_da(requisitar(&app, Some(&cookie_usuario), "GET", rota).await).await;
    assert_eq!(status, StatusCode::OK);
    let camada_a_usuario = corpo_usuario["camadas"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == 70)
        .unwrap();
    let atributos_usuario: Vec<&str> = camada_a_usuario["atributos"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(atributos_usuario.contains(&"argila"));
    assert!(!atributos_usuario.contains(&"restrito"));
    assert!(!atributos_usuario.contains(&"oculto"));
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn catalogo_minimo_nega_igual_inexistente_e_sem_rota_de_escrita() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie_admin = common::sessao_para(&pool, 30).await;
    let cookie_sem_concessao = common::sessao_para(&pool, 35).await;
    let cookie_outra_empresa = common::sessao_para(&pool, 36).await;
    let rota = "/empresa/10/fazenda/20/catalogo";

    let inexistente = requisitar(
        &app,
        Some(&cookie_admin),
        "GET",
        "/empresa/10/fazenda/999999/catalogo",
    )
    .await;
    assert_eq!(inexistente.status(), StatusCode::NOT_FOUND);
    let corpo_inexistente = to_bytes(inexistente.into_body(), 1024).await.unwrap();
    for cookie in [&cookie_sem_concessao, &cookie_outra_empresa] {
        let negado = requisitar(&app, Some(cookie), "GET", rota).await;
        assert_eq!(negado.status(), StatusCode::NOT_FOUND);
        let corpo = to_bytes(negado.into_body(), 1024).await.unwrap();
        assert_eq!(corpo, corpo_inexistente);
    }
    let sem_sessao = requisitar(&app, None, "GET", rota).await;
    assert_eq!(sem_sessao.status(), StatusCode::FOUND);
    assert!(
        sem_sessao.headers()[header::LOCATION]
            .to_str()
            .unwrap()
            .starts_with("/entrar?aviso=sessao_expirada&proximo=/empresa/10/fazenda/20/catalogo")
    );
    for metodo in ["POST", "PUT", "PATCH", "DELETE"] {
        let escrita = requisitar(&app, Some(&cookie_admin), metodo, rota).await;
        assert_eq!(
            escrita.status(),
            StatusCode::METHOD_NOT_ALLOWED,
            "método {metodo} deveria ser 405"
        );
    }
    let download = requisitar(
        &app,
        Some(&cookie_admin),
        "GET",
        "/empresa/10/fazenda/20/catalogo/download",
    )
    .await;
    assert_eq!(
        download.status(),
        StatusCode::NOT_FOUND,
        "a 020 não cria rota de download (pertence à 025)"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}
