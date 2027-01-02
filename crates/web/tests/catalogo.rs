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

/// Maior `nivel` entre os nós da árvore (0 para árvore vazia).
fn maior_nivel(nos: &serde_json::Value) -> i64 {
    nos.as_array().map_or(0, |lista| {
        lista
            .iter()
            .map(|no| {
                no["nivel"]
                    .as_i64()
                    .unwrap_or(0)
                    .max(maior_nivel(&no["filhos"]))
            })
            .max()
            .unwrap_or(0)
    })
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
    // Segunda sub-área de nível 1: sem ela, a contagem de nível 1 e a de nível 2 coincidem no cenário e o teste não distingue.
    sqlx::query("INSERT INTO app.sub_area (empresa_id, fazenda_id, nome, nivel) VALUES (10, 20, 'Talhao extra', 1)")
        .execute(&pool)
        .await
        .unwrap();

    let (status, corpo) =
        json_da(requisitar(&app, Some(&cookie), "GET", "/empresa/10/fazenda/20/arvore").await)
            .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(profundidade(&corpo["arvore"]), 3);
    assert_eq!(corpo["niveis_maximos"], 3);
    // Subtítulo da Divisão (Django fazenda.py:130): nome do nível 1 e quantas sub-áreas são de nível 1.
    let nivel_um = corpo["arvore"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|no| no["nivel"] == 1)
        .count();
    assert_eq!(nivel_um, 2);
    assert_eq!(corpo["quantidade_nivel_um"], nivel_um);
    assert!(
        corpo["nome_nivel_um"]
            .as_str()
            .is_some_and(|nome| !nome.is_empty())
    );
    let texto = serde_json::to_string(&corpo).unwrap();
    assert!(texto.contains("Subarea Sintetica Neta"));
    // O teto de 3 níveis: nenhum nó passa do nível 3 (a constraint do banco recusa o nível 4).
    assert_eq!(maior_nivel(&corpo["arvore"]), 3, "{texto}");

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

// Grupo do painel (Django `camadas_sinteticas`: o tema do estudo). Feliz: camada 70 ligada a um estudo com tema "Talhões"
// sai com esse grupo; infeliz: camada 71 sem estudo sai "Sem informação", sem chutar um grupo.
#[tokio::test]
async fn camada_de_estudo_leva_o_tema_como_grupo_e_sem_estudo_fica_sem_informacao() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let tema: i64 = sqlx::query_scalar(
        "INSERT INTO app.tema (empresa_id, nome) VALUES (10, 'Talhões') RETURNING id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let estudo: i64 = sqlx::query_scalar(
        "INSERT INTO app.estudo (empresa_id, fazenda_id, tema_id, nome)
         VALUES (10, 20, $1, 'Estudo sintetico') RETURNING id",
    )
    .bind(tema)
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query("UPDATE app.camada SET estudo_id = $1 WHERE id = 70")
        .bind(estudo)
        .execute(&pool)
        .await
        .unwrap();

    let (status, corpo) = json_da(
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/10/fazenda/20/catalogo",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let camadas = corpo["camadas"].as_array().unwrap();
    let com_estudo = camadas.iter().find(|c| c["id"] == 70).unwrap();
    let sem_estudo = camadas.iter().find(|c| c["id"] == 71).unwrap();
    assert_eq!(com_estudo["grupo"], "Talhões");
    assert_eq!(sem_estudo["grupo"], "Sem informação");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Data de atualização do cabeçalho (Django `listagem.py:228`): feliz, a fazenda 21 traz AAAA-MM-DD; infeliz, fazenda
// inexistente vira 404 sem corpo de catálogo (nada de data inventada).
#[tokio::test]
async fn catalogo_informa_data_de_atualizacao_e_inexistente_nao_traz_catalogo() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) = json_da(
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
    let atualizado = corpo["fazenda"]["atualizado"].as_str().unwrap();
    assert_eq!(
        atualizado.len(),
        10,
        "data no formato AAAA-MM-DD: {atualizado}"
    );
    assert!(atualizado.chars().enumerate().all(|(i, c)| match i {
        4 | 7 => c == '-',
        _ => c.is_ascii_digit(),
    }));

    let inexistente = requisitar(
        &app,
        Some(&cookie),
        "GET",
        "/empresa/10/fazenda/999999/catalogo",
    )
    .await;
    assert_eq!(inexistente.status(), StatusCode::NOT_FOUND);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Selo "Arquivada" (E1): o catálogo diz se a fazenda está arquivada. Feliz: fazenda 20 arquivada vira true;
// infeliz: fazenda 21, ativa, vira false (ausência de arquivamento não pode aparecer como arquivada).
#[tokio::test]
async fn catalogo_informa_arquivada_so_quando_a_fazenda_esta_arquivada() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, ativa) = json_da(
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
    assert_eq!(ativa["fazenda"]["arquivada"], false);

    arquivar_fazenda_20_com_sub_areas(&pool).await;
    let (status, arquivada) = json_da(
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/10/fazenda/20/catalogo",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(arquivada["fazenda"]["arquivada"], true);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Arquiva a fazenda 20 e as sub-áreas dela no mesmo ato (como o Django: arquivar fazenda arquiva as sub-áreas).
async fn arquivar_fazenda_20_com_sub_areas(pool: &sqlx::PgPool) {
    sqlx::raw_sql(
        "UPDATE app.fazenda SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid()
            WHERE id = 20;
         UPDATE app.sub_area SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid()
            WHERE fazenda_id = 20;",
    )
    .execute(pool)
    .await
    .unwrap();
}

// Regressão (Django fazenda.py:205-207, R11): fazenda arquivada devolve a árvore inteira, sub-áreas arquivadas incluídas.
// Sem o parâmetro `mostrar_arquivadas`, a raiz arquivada some e a árvore volta vazia.
#[tokio::test]
async fn arvore_de_fazenda_arquivada_mostra_sub_areas_arquivadas() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    arquivar_fazenda_20_com_sub_areas(&pool).await;

    let (status, corpo) =
        json_da(requisitar(&app, Some(&cookie), "GET", "/empresa/10/fazenda/20/arvore").await)
            .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        profundidade(&corpo["arvore"]),
        3,
        "árvore arquivada precisa ter os 3 níveis"
    );
    let texto = serde_json::to_string(&corpo).unwrap();
    assert!(texto.contains("Subarea Sintetica Raiz"));
    assert!(texto.contains("Subarea Sintetica Neta"));
    // Negativo: arquivar a fazenda 20 não dá acesso à fazenda 22, que continua negada.
    let negado = requisitar(&app, Some(&cookie), "GET", "/empresa/10/fazenda/22/arvore").await;
    assert_eq!(negado.status(), StatusCode::NOT_FOUND);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Fazenda ativa continua escondendo sub-área arquivada, e a descendente dela também (a recursão para no pai).
#[tokio::test]
async fn arvore_de_fazenda_ativa_esconde_sub_area_arquivada_e_descendentes() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    sqlx::raw_sql(
        "UPDATE app.sub_area SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid()
            WHERE id = 101;",
    )
    .execute(&pool)
    .await
    .unwrap();

    let (status, corpo) =
        json_da(requisitar(&app, Some(&cookie), "GET", "/empresa/10/fazenda/20/arvore").await)
            .await;
    assert_eq!(status, StatusCode::OK);
    let texto = serde_json::to_string(&corpo["arvore"]).unwrap();
    assert!(
        texto.contains("Subarea Sintetica Raiz"),
        "raiz ativa continua"
    );
    assert!(
        !texto.contains("Subarea Sintetica Filha"),
        "sub-área arquivada some numa fazenda ativa"
    );
    assert!(
        !texto.contains("Subarea Sintetica Neta"),
        "descendente de arquivada também some"
    );
    assert_eq!(
        corpo["arquivadas"][0]["id"], 101,
        "a arquivada vai para o painel Arquivadas"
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
    assert_eq!(camadas[0]["tipo"], "poligono");
    assert_eq!(camadas[1]["tipo"], "linha");
    for camada in camadas {
        for chave in ["cor", "preenchimento", "contorno", "transparencia"] {
            assert!(camada["estilo"].get(chave).is_some(), "estilo sem {chave}");
        }
    }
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

#[tokio::test]
async fn pessoa_inativa_nao_recebe_vinculos_nem_acesso_ao_catalogo() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let segredo = common::banco_apoio::segredo(&pool).await;
    assert_ne!(
        banco::escopo_da_pessoa(&pool, 30, &segredo).await.unwrap(),
        banco::EscopoPessoa::default()
    );
    sqlx::query("UPDATE app.pessoa SET ativo = false WHERE id = 30")
        .execute(&pool)
        .await
        .unwrap();
    let escopo = banco::escopo_da_pessoa(&pool, 30, &segredo).await.unwrap();
    assert_eq!(
        escopo,
        banco::EscopoPessoa::default(),
        "pessoa inativa não pode receber concessões de app.vinculos_com_base"
    );
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let resposta = requisitar(
        &app,
        Some(&cookie),
        "GET",
        "/empresa/10/fazenda/20/catalogo",
    )
    .await;
    assert_eq!(resposta.status(), StatusCode::NOT_FOUND);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn concessao_local_avalia_perfil_e_categoria_na_subarea_sem_propagar() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    common::inserir_concessao_local_e_restrito(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 33).await;
    let (status, corpo) = json_da(
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/10/fazenda/20/catalogo",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let atributos = |camada_id: i64| -> Vec<String> {
        corpo["camadas"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == camada_id)
            .unwrap()["atributos"]
            .as_array()
            .unwrap()
            .iter()
            .map(|valor| valor.as_str().unwrap().to_owned())
            .collect()
    };
    assert!(
        atributos(71).contains(&"restrito_local".to_owned()),
        "concessão local à subárea 101 autoriza o restrito da feição na subárea 101"
    );
    let fora_do_alcance = atributos(70);
    assert!(
        !fora_do_alcance.contains(&"restrito".to_owned())
            && !fora_do_alcance.contains(&"oculto".to_owned()),
        "concessão local à subárea 101 não pode valer para a subárea 100: {fora_do_alcance:?}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn catalogo_usa_snapshot_repetivel_entre_perfil_e_atributos() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 33).await;
    let mut trava = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE app.feicao IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *trava)
        .await
        .unwrap();
    let requisicao = tokio::spawn(async move {
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/10/fazenda/20/catalogo",
        )
        .await
    });
    common::esperar_bloqueio_de_trava(&pool).await;
    sqlx::query("UPDATE app.valor_atributo SET restrito = false WHERE id = 201")
        .execute(&pool)
        .await
        .unwrap();
    trava.rollback().await.unwrap();
    let (status, corpo) = json_da(requisicao.await.unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let atributos: Vec<&str> = corpo["camadas"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == 70)
        .unwrap()["atributos"]
        .as_array()
        .unwrap()
        .iter()
        .map(|valor| valor.as_str().unwrap())
        .collect();
    assert!(
        !atributos.contains(&"restrito"),
        "snapshot repetível mantém o restrito fora quando não havia categoria no início da transação: {atributos:?}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Só o status: a resposta negada não é JSON, e o corpo não entra na asserção.
async fn status_sem_corpo(app: &Router, cookie: &str, uri: &str) -> StatusCode {
    requisitar(app, Some(cookie), "GET", uri).await.status()
}

// Escopo de plataforma pela rota: o Administrador ativo vê empresa onde não tem concessão; a flag desligada ou a
// pessoa inativa não vê. A fazenda 22 é da empresa 11, onde a pessoa 37 não tem vínculo (fixture).
#[tokio::test]
async fn administrador_de_plataforma_sem_concessao_ve_a_empresa_pela_rota() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    sqlx::query("UPDATE app.pessoa SET administrador_plataforma = true WHERE id = 37")
        .execute(&pool)
        .await
        .unwrap();
    let cookie = common::sessao_para(&pool, 37).await;
    let (status, catalogo) = json_da(
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/11/fazenda/22/catalogo",
        )
        .await,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "administrador ativo deveria ver a empresa 11: {catalogo}"
    );
    assert_eq!(catalogo["fazenda"]["id"], 22);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn sem_a_flag_ou_inativo_o_administrador_nao_ve_a_empresa_pela_rota() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    // Infeliz 1: sem a flag, a pessoa 37 (sem vínculo com a empresa 11) recebe 404 idêntico ao de inexistente.
    let cookie = common::sessao_para(&pool, 37).await;
    let status = status_sem_corpo(&app, &cookie, "/empresa/11/fazenda/22/catalogo").await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "sem a flag não pode ver a empresa 11"
    );
    // Infeliz 2: flag ativa, mas pessoa inativa: 404 também.
    sqlx::query(
        "UPDATE app.pessoa SET administrador_plataforma = true, ativo = false WHERE id = 37",
    )
    .execute(&pool)
    .await
    .unwrap();
    let status = status_sem_corpo(&app, &cookie, "/empresa/11/fazenda/22/catalogo").await;
    assert_ne!(
        status,
        StatusCode::OK,
        "pessoa inativa não pode ver a empresa 11"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Concessão de empresa inteira (fazenda nula): alcança as duas fazendas da empresa 10 e não alcança a empresa 11.
#[tokio::test]
async fn concessao_de_empresa_inteira_aparece_nas_fazendas_da_empresa_pela_rota() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    sqlx::query("INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES (69, 37, 10, NULL, NULL, 40)")
        .execute(&pool)
        .await
        .unwrap();
    // Atributo restrito na fazenda 21 (feição 92, sub-área 104, categoria `pesquisa`): só o perfil efetivo do
    // vínculo de empresa inteira (Administrador, cargo 40) o lê. Sem a fazenda nula no perfil, ele some.
    sqlx::query("INSERT INTO app.valor_atributo (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem, unidade, fonte, data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria) VALUES (209, 10, 21, 104, 92, 'restrito_fazenda_b', '7', 'medicao', '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', true, false, 'pesquisa')")
        .execute(&pool)
        .await
        .unwrap();
    let cookie = common::sessao_para(&pool, 37).await;
    for uri in [
        "/empresa/10/fazenda/20/catalogo",
        "/empresa/10/fazenda/21/catalogo",
    ] {
        let (status, corpo) = json_da(requisitar(&app, Some(&cookie), "GET", uri).await).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {corpo}");
        if uri.ends_with("/21/catalogo") {
            let camada_c = corpo["camadas"]
                .as_array()
                .unwrap()
                .iter()
                .find(|c| c["id"] == 72)
                .expect("camada 72 da fazenda 21");
            let atributos: Vec<&str> = camada_c["atributos"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect();
            assert!(
                atributos.contains(&"restrito_fazenda_b"),
                "o perfil de empresa inteira deve ler o restrito da fazenda 21: {atributos:?}"
            );
        }
    }
    let status = status_sem_corpo(&app, &cookie, "/empresa/11/fazenda/22/catalogo").await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "empresa inteira não pode alcançar a empresa 11"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Arquivado sai da listagem, como no Django: fazenda 21 arquivada some de `/fazendas` (total e itens); a 20 segue.
#[tokio::test]
async fn fazenda_arquivada_sai_da_listagem() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    sqlx::query("UPDATE app.fazenda SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid() WHERE id = 21")
        .execute(&pool)
        .await
        .unwrap();
    let cookie = common::sessao_para(&pool, 30).await;
    let (status, corpo) = json_da(requisitar(&app, Some(&cookie), "GET", "/fazendas").await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["total"], 1, "arquivada não conta no total: {corpo}");
    let itens = corpo["itens"].as_array().unwrap();
    assert!(
        itens.iter().all(|item| item["id"] != 21),
        "arquivada apareceu na listagem"
    );
    assert!(
        itens.iter().any(|item| item["id"] == 20),
        "a fazenda ativa deveria continuar listada"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Administrador de plataforma lê restrito e oculto sem categoria, como o Django (atributos.py). Feliz: flag ativa
// na empresa 11, onde a pessoa 37 não tem concessão. Infeliz: a mesma pessoa sem a flag recebe 404 e nada vaza.
#[tokio::test]
async fn administrador_de_plataforma_le_restrito_e_oculto_pela_rota() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    sqlx::query(
        "INSERT INTO app.valor_atributo (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem, unidade, fonte, data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria) VALUES
         (211, 11, 22, NULL, 93, 'restrito_plataforma', 'segredo-plataforma', 'medicao', '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', true, false, 'pesquisa'),
         (212, 11, 22, NULL, 93, 'oculto_plataforma', 'segredo-oculto-plataforma', 'medicao', '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', false, true, 'pesquisa')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let rota = "/empresa/11/fazenda/22/catalogo";

    sqlx::query("UPDATE app.pessoa SET administrador_plataforma = true WHERE id = 37")
        .execute(&pool)
        .await
        .unwrap();
    let cookie = common::sessao_para(&pool, 37).await;
    let (status, corpo) = json_da(requisitar(&app, Some(&cookie), "GET", rota).await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let camada = corpo["camadas"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == 73)
        .expect("camada 73 da fazenda 22");
    let atributos: Vec<&str> = camada["atributos"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(
        atributos.contains(&"restrito_plataforma"),
        "administrador de plataforma deve ler o restrito: {atributos:?}"
    );
    assert!(
        atributos.contains(&"oculto_plataforma"),
        "administrador de plataforma deve ler o oculto: {atributos:?}"
    );

    sqlx::query("UPDATE app.pessoa SET administrador_plataforma = false WHERE id = 37")
        .execute(&pool)
        .await
        .unwrap();
    let status = status_sem_corpo(&app, &cookie, rota).await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "sem a flag a pessoa 37 não alcança a empresa 11"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Sub-área arquivada sai da árvore (filtro no nó arquivado e nas descendentes); a raiz ativa segue.
#[tokio::test]
async fn sub_area_arquivada_sai_da_arvore_com_as_descendentes() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    sqlx::query("UPDATE app.sub_area SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid() WHERE id = 101")
        .execute(&pool)
        .await
        .unwrap();
    let cookie = common::sessao_para(&pool, 30).await;
    let (status, corpo) =
        json_da(requisitar(&app, Some(&cookie), "GET", "/empresa/10/fazenda/20/arvore").await)
            .await;
    assert_eq!(status, StatusCode::OK);
    let texto = serde_json::to_string(&corpo["arvore"]).unwrap();
    assert!(texto.contains("Subarea Sintetica Raiz"), "{texto}");
    assert!(
        !texto.contains("Subarea Sintetica Filha"),
        "arquivada apareceu na árvore: {texto}"
    );
    assert!(
        !texto.contains("Subarea Sintetica Neta"),
        "descendente de arquivada apareceu na árvore: {texto}"
    );
    assert_eq!(
        corpo["arquivadas"][0]["id"], 101,
        "a arquivada vai para o painel Arquivadas"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Sub-área raiz arquivada: a árvore inteira some (filtro no nó raiz da consulta recursiva).
#[tokio::test]
async fn sub_area_raiz_arquivada_esvazia_a_arvore() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    sqlx::query("UPDATE app.sub_area SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid() WHERE id = 100")
        .execute(&pool)
        .await
        .unwrap();
    let cookie = common::sessao_para(&pool, 30).await;
    let (status, corpo) =
        json_da(requisitar(&app, Some(&cookie), "GET", "/empresa/10/fazenda/20/arvore").await)
            .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["arvore"], serde_json::json!([]), "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Pessoa 38 com concessão só na sub-área 101 da fazenda 20 (categoria `pesquisa`), sem concessão na fazenda 21.
async fn concessao_so_sub_area_101(pool: &sqlx::PgPool) {
    sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (38, 'removido:38', 'hash')")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (69, 38, 10, 20, 101, 43)",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao_categoria (concessao_id, categoria) VALUES (69, 'pesquisa')",
    )
    .execute(pool)
    .await
    .unwrap();
}

// Paridade com o Django (D223): quem tem só a sub-área 101 abre a fazenda 20 e recebe só as camadas com feição nela
// (`servidor/catalogo/alcance.py::_camadas`).
#[tokio::test]
async fn catalogo_de_quem_so_tem_sub_area_abre_a_fazenda_so_com_o_alcance() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_sub_area_101(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 38).await;
    let (status_da_sub_area, corpo_da_sub_area) = corpo_bruto(
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/10/fazenda/20/catalogo",
        )
        .await,
    )
    .await;
    assert_eq!(
        status_da_sub_area,
        StatusCode::OK,
        "fazenda 20 abre pela sub-área 101"
    );
    let json: serde_json::Value = serde_json::from_slice(&corpo_da_sub_area).unwrap();
    let ids: Vec<i64> = json["camadas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_i64().unwrap())
        .collect();
    assert_eq!(
        ids,
        vec![71],
        "só a camada com feição na 101 (Django `_camadas`)"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Paridade com o Django (D223; achado (b) da T5.5.4, de 2026-12-21, revisto em 2026-12-24): fora do alcance da
// sub-área, a fazenda 21 responde igual à inexistente (999).
#[tokio::test]
async fn catalogo_de_quem_so_tem_sub_area_responde_igual_ao_inexistente() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_sub_area_101(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 38).await;
    let (status, negado) = corpo_bruto(
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/10/fazenda/21/catalogo",
        )
        .await,
    )
    .await;
    let (status_inexistente, inexistente) = corpo_bruto(
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/10/fazenda/999/catalogo",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(status_inexistente, StatusCode::NOT_FOUND);
    assert_eq!(
        negado, inexistente,
        "fora do alcance responde igual ao inexistente"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn catalogo_informa_fundo_google_ativo_e_inativo_pela_rota() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let cookie = common::sessao_para(&pool, 30).await;
    let rota = "/empresa/10/fazenda/20/catalogo";
    let origem = "https://tile.googleapis.com";
    // Chave sintética montada em runtime: não parece segredo no código.
    let chave = format!("chave-{}-sintetica", "teste");
    let segredo = common::banco_apoio::segredo(&pool).await;

    // Fundo ligado com chave e origem válidas: a rota real devolve o bloco preenchido.
    let ativo = web::roteador_com_mapa(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
        segredo.clone(),
        None,
        4,
        None,
        web::ConfiguracaoCspMapa::nova_com_chave(true, Some(origem), &chave),
    );
    let (status, corpo) = json_da(requisitar(&ativo, Some(&cookie), "GET", rota).await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        corpo["fundo_google"],
        serde_json::json!({"ativo": true, "chave": chave, "origem": origem})
    );

    // Fundo desligado: mesma rota, chave e origem vazias (sem vazar a chave configurada).
    let inativo = web::roteador_com_mapa(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
        segredo,
        None,
        4,
        None,
        web::ConfiguracaoCspMapa::nova_com_chave(false, Some(origem), &chave),
    );
    let (status, corpo) = json_da(requisitar(&inativo, Some(&cookie), "GET", rota).await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        corpo["fundo_google"],
        serde_json::json!({"ativo": false, "chave": "", "origem": ""})
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn corpo_bruto(resposta: Response) -> (StatusCode, Vec<u8>) {
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 256 * 1024).await.unwrap();
    (status, corpo.to_vec())
}

#[tokio::test]
async fn catalogo_informa_fonte_e_data_da_area_so_quando_existem() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    // Fonte e data sintéticas só na fazenda 20; a 21 segue sem os dois (0009, "Sem informação" na tela).
    sqlx::query(
        "UPDATE app.fazenda SET area_fonte = 'Levantamento sintético', area_data = '2026-01-15' WHERE id = 20",
    )
    .execute(&pool)
    .await
    .unwrap();

    let (status, com) = json_da(
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/10/fazenda/20/catalogo",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(com["fazenda"]["area_fonte"], "Levantamento sintético");
    assert_eq!(com["fazenda"]["area_data"], "2026-01-15");

    let (status, sem) = json_da(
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
    assert!(
        sem["fazenda"]["area_fonte"].is_null(),
        "ausente precisa ser null"
    );
    assert!(
        sem["fazenda"]["area_data"].is_null(),
        "ausente precisa ser null"
    );

    // Caminho infeliz: fonte só com espaço é recusada pelo banco (CHECK da 0009).
    let recusada = sqlx::query("UPDATE app.fazenda SET area_fonte = '   ' WHERE id = 21")
        .execute(&pool)
        .await;
    assert!(recusada.is_err(), "fonte vazia precisa ser recusada");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn catalogo_lista_rasters_da_fazenda_e_nao_lista_o_de_fazenda_sem_acesso() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    // Raster sintético só na fazenda 20 (metadados R25 completos). O caminho fica no disco privado; a lista não o expõe.
    sqlx::query(
        "INSERT INTO app.raster_fonte
            (empresa_id, fazenda_id, nome, caminho_relativo, formato, srid, bandas, nodata,
             fonte, data_referencia, unidade, metodo, extensao)
         VALUES (10, 20, 'MDT sintetico', 'mdt_sintetico.tif', 'geotiff', 4326, 1, -9999,
                 'Levantamento sintetico', '2026-01-15', 'm', 'interpolacao',
                 ST_GeomFromText('POLYGON((0 0,1 0,1 1,0 1,0 0))', 4326))",
    )
    .execute(&pool)
    .await
    .unwrap();

    let (status, com) = json_da(
        requisitar(
            &app,
            Some(&cookie),
            "GET",
            "/empresa/10/fazenda/20/catalogo",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let rasters = com["rasters"].as_array().unwrap();
    assert_eq!(rasters.len(), 1);
    assert_eq!(rasters[0]["nome"], "MDT sintetico");
    assert_eq!(rasters[0]["fonte"], "Levantamento sintetico");
    assert_eq!(rasters[0]["data_referencia"], "2026-01-15");
    assert!(
        rasters[0].get("caminho_relativo").is_none(),
        "caminho do disco privado não sai na lista"
    );

    let (status, sem) = json_da(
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
    assert_eq!(sem["rasters"].as_array().unwrap().len(), 0);

    // Fazenda 22 não é visível a esta pessoa: 404 genérico, sem lista de raster.
    let status = status_sem_corpo(&app, &cookie, "/empresa/10/fazenda/22/catalogo").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Cabeçalhos das respostas de dado por pessoa (listagem, árvore e catálogo): `private, no-cache` e `Vary: Cookie`,
/// para que cache compartilhado não sirva a resposta a outra pessoa (mesmo padrão de busca e tile).
#[tokio::test]
async fn listagem_arvore_e_catalogo_respondem_privados_e_variam_por_cookie() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    for uri in [
        "/fazendas",
        "/empresa/10/fazenda/20/arvore",
        "/empresa/10/fazenda/21/catalogo",
    ] {
        let resposta = requisitar(&app, Some(&cookie), "GET", uri).await;
        assert_eq!(resposta.status(), StatusCode::OK, "{uri}");
        assert_eq!(
            resposta.headers()[header::CACHE_CONTROL],
            "private, no-cache",
            "{uri}"
        );
        assert_eq!(resposta.headers()[header::VARY], "Cookie", "{uri}");
    }

    drop(app);
    common::limpar(&base, &nome).await;
}
