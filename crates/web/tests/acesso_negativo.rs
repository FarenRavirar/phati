mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::{IntoResponse, Redirect},
};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use tower_sessions::{Expiry, Session};
use tower_sessions_sqlx_store::PostgresStore;
use web::roteador;

fn app_de(pool: &sqlx::PgPool) -> Router {
    roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    )
}

#[tokio::test]
async fn pagina_autenticada_sem_sessao_e_negada() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = app_de(&pool);
    let resposta = app
        .oneshot(
            Request::builder()
                .uri("/painel")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        resposta.headers()[header::LOCATION],
        "/entrar?aviso=sessao_expirada&proximo=/painel"
    );
    let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();
    assert_ne!(corpo.as_ref(), b"painel");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn post_sair_sem_csrf_e_negado_e_nao_encerra_sessao() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = app_de(&pool);
    let (cookie_inicial, token) = common::obter_sessao_inicial(&app).await;
    let login = common::enviar_login(&app, &cookie_inicial, &token, "%2Fpainel").await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    let cookie = common::cookie_da(login.headers());
    assert_eq!(common::status_painel(&app, &cookie).await, StatusCode::OK);

    for resposta in [
        common::enviar_sair(&app, &cookie, None).await,
        common::enviar_sair(&app, &cookie, Some("token-incorreto")).await,
        app.clone()
            .oneshot(common::pedido_sair(&cookie, Some(&token), None))
            .await
            .unwrap(),
    ] {
        assert_eq!(resposta.status(), StatusCode::FORBIDDEN);
    }
    assert_eq!(common::status_painel(&app, &cookie).await, StatusCode::OK);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn sessao_expirada_volta_ao_login_sem_painel() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = app_de(&pool);

    let cookie_ociosa = sessao_sintetica(&pool, OffsetDateTime::now_utc()).await;
    let id = cookie_ociosa
        .strip_prefix("phati_sessao=")
        .unwrap()
        .to_owned();
    sqlx::query(
        "UPDATE tower_sessions.session SET expiry_date = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, &cookie_ociosa)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        resposta.headers()[header::LOCATION],
        "/entrar?aviso=sessao_expirada&proximo=/painel"
    );

    let cookie_teto = sessao_sintetica(
        &pool,
        OffsetDateTime::now_utc() - Duration::hours(12) - Duration::seconds(1),
    )
    .await;
    assert_eq!(
        common::status_painel(&app, &cookie_teto).await,
        StatusCode::SEE_OTHER
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn conta_bloqueada_nao_autentica_nem_abre_sessao() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = app_de(&pool);
    sqlx::query(
        "UPDATE app.pessoa SET falhas_login = 5, bloqueado_ate = now() + interval '5 minutes' WHERE id = 7",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    let login = common::enviar_login(&app, &cookie, &token, "%2Fpainel").await;
    assert_eq!(login.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        common::status_painel(&app, &cookie).await,
        StatusCode::SEE_OTHER
    );
    if login.headers().contains_key(header::SET_COOKIE) {
        let cookie_do_login = common::cookie_da(login.headers());
        let resposta = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/painel")
                    .header(header::COOKIE, &cookie_do_login)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
        assert!(
            resposta.headers()[header::LOCATION]
                .to_str()
                .unwrap()
                .starts_with("/entrar"),
            "cookie do login recusado deveria redirecionar ao login: {:?}",
            resposta.headers()[header::LOCATION]
        );
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn url_direta_com_cookie_forjado_ou_metodo_errado_e_negada() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = app_de(&pool);
    let forjado = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, "phati_sessao=forjada")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(forjado.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        forjado.headers()[header::LOCATION],
        Redirect::to("/entrar?aviso=sessao_expirada&proximo=/painel")
            .into_response()
            .headers()[header::LOCATION]
    );

    let (cookie_inicial, token) = common::obter_sessao_inicial(&app).await;
    let login = common::enviar_login(&app, &cookie_inicial, &token, "%2Fpainel").await;
    let cookie = common::cookie_da(login.headers());
    let get_sair = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/sair")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(get_sair.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(common::status_painel(&app, &cookie).await, StatusCode::OK);

    let post_painel = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/painel")
                .header(header::CONTENT_LENGTH, "0")
                .header(header::ORIGIN, "https://exemplo.test")
                .header("x-csrf-token", &token)
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(post_painel.status(), StatusCode::METHOD_NOT_ALLOWED);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn contexto_de_acesso_ausente_no_banco_devolve_zero_linhas() {
    let (pool, base, nome) = common::banco_isolado().await;
    sqlx::query("INSERT INTO app.empresa (id, nome) VALUES (100, 'Empresa Sintetica')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (200, 100, 'Fazenda Sintetica')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.camada (id, empresa_id, fazenda_id, nome) VALUES (300, 100, 200, 'Camada Sintetica')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let consultas = [
        ("empresa", "SELECT count(*) FROM app.empresa"),
        ("fazenda", "SELECT count(*) FROM app.fazenda"),
        ("camada", "SELECT count(*) FROM app.camada"),
    ];
    for (tabela, sql) in consultas {
        let dono: i64 = sqlx::query_scalar(sql).fetch_one(&pool).await.unwrap();
        assert!(dono > 0, "controle positivo: dono vê linhas em {tabela}");
    }

    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    for (tabela, sql) in consultas {
        let total: i64 = sqlx::query_scalar(sql).fetch_one(&mut *tx).await.unwrap();
        assert_eq!(total, 0, "papel app sem contexto viu {tabela}");
    }
    let valido: bool = sqlx::query_scalar("SELECT app.contexto_valido()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(!valido);
    let permitido = banco::pode_na_transacao(&mut tx, 7, 100, 200, true)
        .await
        .unwrap();
    assert!(!permitido);
    tx.rollback().await.unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn sessao_sintetica(pool: &sqlx::PgPool, entrada_em: OffsetDateTime) -> String {
    let store = Arc::new(PostgresStore::new(pool.clone()));
    let session = Session::new(
        None,
        store,
        Some(Expiry::OnInactivity(Duration::minutes(30))),
    );
    session.insert("pessoa_id", 7_i64).await.unwrap();
    session.insert("entrada_em", entrada_em).await.unwrap();
    session.save().await.unwrap();
    format!("phati_sessao={}", session.id().unwrap())
}

async fn pedir_com_cookie(
    app: &Router,
    cookie: Option<&str>,
    metodo: &str,
    uri: &str,
) -> axum::response::Response {
    let mut pedido = Request::builder().method(metodo).uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    app.clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

// R5/R6/R10: camadas por URL direta, pessoa de outra empresa, pessoa sem `ver`, sem sessão e
// escrita. Mutações que reprovam: remover `pode_na_transacao`/RLS (`fazenda_autorizada` ou
// `SET LOCAL ROLE app`) faz o 404 virar 200; remover a checagem de sessão faz o 302 virar 200/404.
#[tokio::test]
async fn r5_r6_r10_camadas_negam_url_direta_outra_empresa_sem_ver_e_sem_sessao() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let rota = "/empresa/10/fazenda/20/camadas.geojson";
    let cookie_admin = common::sessao_para(&pool, 30).await;
    let inexistente = pedir_com_cookie(
        &app,
        Some(&cookie_admin),
        "GET",
        "/empresa/10/fazenda/999999/camadas.geojson",
    )
    .await;
    assert_eq!(inexistente.status(), StatusCode::NOT_FOUND);
    let corpo_inexistente = to_bytes(inexistente.into_body(), 1024).await.unwrap();
    for (pessoa, requisito) in [
        (36, "R10: pessoa de outra empresa por URL direta"),
        (37, "R10: pessoa sem permissão ver na fazenda"),
        (35, "R10: pessoa sem concessão"),
    ] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let negado = pedir_com_cookie(&app, Some(&cookie), "GET", rota).await;
        assert_eq!(negado.status(), StatusCode::NOT_FOUND, "{requisito}");
        let corpo = to_bytes(negado.into_body(), 1024).await.unwrap();
        assert_eq!(corpo, corpo_inexistente, "{requisito}");
        assert!(!String::from_utf8_lossy(&corpo).contains("FeatureCollection"));
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn r5_r6_r10_camadas_recusam_escrita_download_e_sessao_ausente() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let rota = "/empresa/10/fazenda/20/camadas.geojson";
    let cookie_admin = common::sessao_para(&pool, 30).await;
    let cookie_outra = common::sessao_para(&pool, 36).await;
    let propria = pedir_com_cookie(
        &app,
        Some(&cookie_outra),
        "GET",
        "/empresa/11/fazenda/22/camadas.geojson",
    )
    .await;
    assert_eq!(
        propria.status(),
        StatusCode::OK,
        "controle positivo da outra empresa"
    );
    let sem_sessao = pedir_com_cookie(&app, None, "GET", rota).await;
    assert_eq!(
        sem_sessao.status(),
        StatusCode::FOUND,
        "R6: sem sessão vai ao login"
    );
    assert_eq!(
        sem_sessao.headers()[header::LOCATION],
        "/entrar?aviso=sessao_expirada&proximo=/empresa/10/fazenda/20/camadas.geojson"
    );
    for metodo in ["POST", "PUT", "PATCH", "DELETE"] {
        let escrita = pedir_com_cookie(&app, Some(&cookie_admin), metodo, rota).await;
        assert_eq!(escrita.status(), StatusCode::METHOD_NOT_ALLOWED);
    }
    let download = pedir_com_cookie(
        &app,
        Some(&cookie_admin),
        "GET",
        "/empresa/10/fazenda/20/camadas.geojson/download",
    )
    .await;
    assert_eq!(
        download.status(),
        StatusCode::NOT_FOUND,
        "R6: 020 sem rota de download"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// R5/R6/R10: tabela de atributos e atributo restrito/oculto negados sem concessão ou categoria;
// oculto é igual a restrito (D200). Mutação que reprova: trocar `atributo_visivel` por `true`
// (ou ignorar a categoria) faz o usuário sem categoria receber `segredo-restrito`/`segredo-oculto`.
#[tokio::test]
async fn r5_r10_tabela_e_atributos_restrito_oculto_seguem_perfil_e_categoria() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let rota = "/empresa/10/fazenda/20/camadas.geojson";
    for (pessoa, esperado, requisito) in [
        (
            30,
            true,
            "R5/R10: Administrador sem categoria lê restrito e oculto",
        ),
        (
            31,
            true,
            "R5/R10: Curador sem categoria lê restrito e oculto",
        ),
        (
            32,
            true,
            "R5/R10: Técnico com categoria lê restrito e oculto",
        ),
        (
            34,
            true,
            "R5/R10: Usuário com categoria lê restrito e oculto",
        ),
        (
            33,
            false,
            "R5/R10: Usuário sem categoria não lê restrito nem oculto",
        ),
    ] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let resposta = pedir_com_cookie(&app, Some(&cookie), "GET", rota).await;
        assert_eq!(resposta.status(), StatusCode::OK, "{requisito}");
        let corpo = to_bytes(resposta.into_body(), 512 * 1024).await.unwrap();
        let texto = String::from_utf8(corpo.to_vec()).unwrap();
        assert!(texto.contains("argila"), "{requisito}: atributo comum");
        assert_eq!(
            texto.contains("segredo-restrito"),
            esperado,
            "{requisito}: restrito"
        );
        assert_eq!(
            texto.contains("segredo-oculto"),
            esperado,
            "{requisito}: oculto igual a restrito (D200)"
        );
    }
    let sem_concessao = common::sessao_para(&pool, 35).await;
    let negado = pedir_com_cookie(&app, Some(&sem_concessao), "GET", rota).await;
    assert_eq!(
        negado.status(),
        StatusCode::NOT_FOUND,
        "R5/R10: sem concessão não recebe a tabela"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// R14/R6: contexto de acesso ausente no banco (papel app sem contexto e segredo errado) devolve
// zero linhas nas tabelas novas e nega a rota com o mesmo 404. Mutação que reprova: retirar
// `SET LOCAL ROLE app`/`app.contexto_valido()` da transação deixa a rota/consulta abrir linhas.
#[tokio::test]
async fn r14_contexto_ausente_nega_camadas_e_devolve_zero_no_banco() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let cookie = common::sessao_para(&pool, 30).await;
    let rota = "/empresa/10/fazenda/20/camadas.geojson";
    let inexistente = pedir_com_cookie(
        &app_negado(&pool, &common::banco_apoio::segredo(&pool).await).await,
        Some(&cookie),
        "GET",
        "/empresa/10/fazenda/999999/camadas.geojson",
    )
    .await;
    let corpo_inexistente = to_bytes(inexistente.into_body(), 1024).await.unwrap();
    let mut segredo_errado = common::banco_apoio::segredo(&pool).await;
    segredo_errado[0] ^= 0xff;
    let app = app_negado(&pool, &segredo_errado).await;
    let negado = pedir_com_cookie(&app, Some(&cookie), "GET", rota).await;
    assert_eq!(
        negado.status(),
        StatusCode::NOT_FOUND,
        "R14: contexto inválido nega"
    );
    assert_eq!(
        to_bytes(negado.into_body(), 1024).await.unwrap(),
        corpo_inexistente
    );

    let consultas = [
        "SELECT count(*) FROM app.camada",
        "SELECT count(*) FROM app.feicao",
        "SELECT count(*) FROM app.valor_atributo",
        "SELECT count(*) FROM app.alerta_estudo",
    ];
    for sql in consultas {
        let dono: i64 = sqlx::query_scalar(sql).fetch_one(&pool).await.unwrap();
        assert!(dono > 0, "controle positivo do dono: {sql}");
    }
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    for sql in consultas {
        let total: i64 = sqlx::query_scalar(sql).fetch_one(&mut *tx).await.unwrap();
        assert_eq!(total, 0, "R14: papel app sem contexto viu {sql}");
    }
    let valido: bool = sqlx::query_scalar("SELECT app.contexto_valido()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(!valido);
    tx.rollback().await.unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn app_negado(pool: &sqlx::PgPool, segredo: &[u8]) -> Router {
    web::roteador_com_segredo(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
        segredo.to_vec(),
    )
}

// R6/R10, referência única 027 R13 (D156/D167): alerta de leitura aparece para todos com acesso;
// detalhe técnico só para quem enviou. Mutação que reprova: retirar `alerta_visivel` (ou ignorar
// `autor_envio_pessoa_id`) faz o Administrador/Curador ver `Detalhe tecnico sintetico`.
#[tokio::test]
async fn r6_r10_alerta_de_detalhe_tecnico_so_aparece_para_quem_enviou() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let rota = "/empresa/10/fazenda/20/camadas.geojson";
    let cookie_admin = common::sessao_para(&pool, 30).await;
    let cookie_curador = common::sessao_para(&pool, 31).await;
    let cookie_usuario = common::sessao_para(&pool, 33).await; // autora do detalhe técnico
    for (cookie, requisito) in [
        (
            &cookie_admin,
            "R10/027 R13: Administrador não vê detalhe técnico alheio",
        ),
        (
            &cookie_curador,
            "R10/027 R13: Curador não vê detalhe técnico alheio",
        ),
    ] {
        let resposta = pedir_com_cookie(&app, Some(cookie), "GET", rota).await;
        assert_eq!(resposta.status(), StatusCode::OK);
        let texto = String::from_utf8(
            to_bytes(resposta.into_body(), 512 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(texto.contains("Lacuna sintetica de leitura"), "{requisito}");
        assert!(!texto.contains("Detalhe tecnico sintetico"), "{requisito}");
    }
    let resposta = pedir_com_cookie(&app, Some(&cookie_usuario), "GET", rota).await;
    assert_eq!(resposta.status(), StatusCode::OK);
    let texto = String::from_utf8(
        to_bytes(resposta.into_body(), 512 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(texto.contains("Lacuna sintetica de leitura"));
    assert!(texto.contains("Detalhe tecnico sintetico"));
    common::limpar(&base, &nome).await;
    pool.close().await;
}
