// Listagem de cargos e categorias no banco (`banco::cargos`, T4.1 parcial): feliz para quem gerencia cargo e categoria
// na empresa; negativo para técnico sem a ação (403), para quem é de outra empresa (404) e para a ordem do id. Dados
// sintéticos (common::banco). Cada regra tem o caso feliz ao lado do infeliz.
mod common;

use banco::cargos::{Resposta, listar_cargos, listar_categorias};
use common::{
    cargo_proprio, conceder, convidador, empresa, montar, nova_pessoa, pool_como_app, segredo,
};

// Administrador da empresa inteira lista os cargos da própria empresa, com os de base e a ordem do id.
#[tokio::test]
async fn administrador_lista_cargos_da_propria_empresa() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let Resposta::Lista(lista) = listar_cargos(&pool, e.admin, e.id, &s).await.unwrap() else {
        panic!("administrador pode gerenciar cargo");
    };
    assert!(lista.len() >= 4, "{lista:?}");
    assert!(
        lista.windows(2).all(|par| par[0].id < par[1].id),
        "ordem do id: {lista:?}"
    );
    assert!(lista.iter().any(|cargo| cargo.de_base), "{lista:?}");
}

// Regressão: cargo importado do Django guarda `nivel = 0`, e o Django mostra o nível pela base (`NOMES[c['base']]` em
// `cargos_paginas.py`). A listagem devolve o nível efetivo pela base, como a hierarquia já faz; sem isso a tela diz
// "Sem informação" para todo cargo importado.
#[tokio::test]
async fn cargo_importado_com_nivel_zero_sai_com_nivel_efetivo_da_base() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let importado = cargo_proprio(&pool, e.id, "curador", &["ver"]).await;
    let gravado: i32 = sqlx::query_scalar("SELECT nivel FROM app.cargo WHERE id = $1")
        .bind(importado)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(gravado, 0, "simula o cargo importado do Django");
    let Resposta::Lista(lista) = listar_cargos(&pool, e.admin, e.id, &s).await.unwrap() else {
        panic!("administrador pode gerenciar cargo");
    };
    let linha = lista
        .iter()
        .find(|cargo| cargo.id == importado)
        .expect("cargo importado na lista");
    assert_eq!(
        linha.nivel, 3,
        "Curador importado (nivel 0) mostra o nível efetivo pela base"
    );
}

// Técnico tem concessão na empresa, mas não a ação de cargo nem de categoria: `SemAlcance` (a web dá 403).
#[tokio::test]
async fn tecnico_com_concessao_sem_acao_recebe_sem_alcance() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let tecnico = convidador(&pool, &e, "tecnico").await;
    assert_eq!(
        listar_cargos(&pool, tecnico, e.id, &s).await.unwrap(),
        Resposta::SemAlcance
    );
    assert_eq!(
        listar_categorias(&pool, tecnico, e.id, &s).await.unwrap(),
        Resposta::SemAlcance
    );
}

// Administrador de outra empresa, sem concessão nesta: `SemAcesso` (404 na web), nunca a lista alheia.
#[tokio::test]
async fn administrador_de_outra_empresa_recebe_sem_acesso() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let outra = empresa(&pool).await;
    assert_eq!(
        listar_cargos(&pool, outra.admin, e.id, &s).await.unwrap(),
        Resposta::SemAcesso
    );
    assert_eq!(
        listar_categorias(&pool, outra.admin, e.id, &s)
            .await
            .unwrap(),
        Resposta::SemAcesso
    );
}

// Categorias da empresa: o administrador recebe a lista (pode ser vazia), sem linha de outra empresa.
#[tokio::test]
async fn administrador_lista_categorias_so_da_propria_empresa() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let Resposta::Lista(lista) = listar_categorias(&pool, e.admin, e.id, &s).await.unwrap() else {
        panic!("administrador pode gerenciar categoria");
    };
    let outra = empresa(&pool).await;
    let ids_da_outra: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM app.categoria_dado WHERE empresa_id = $1")
            .bind(outra.id)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert!(
        lista
            .iter()
            .all(|categoria| !ids_da_outra.contains(&categoria.id)),
        "{lista:?}"
    );
}

// Regressão (papel app, RLS ligada): quem gerencia categoria de dado na empresa inteira, sem `ver`, vê as categorias.
// A RLS de `categoria_dado` só tinha o escopo `ver`; sem a política de gestão, a lista vinha vazia.
#[tokio::test]
async fn gestor_de_categoria_sem_ver_lista_categorias_como_app() {
    let (pool, e, _tec) = montar().await;
    let app = pool_como_app().await;
    let s = segredo(&pool).await;
    let cargo = cargo_proprio(&pool, e.id, "tecnico", &["gerenciar_categoria_dado"]).await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, cargo, e.id, None, &[]).await;
    let Resposta::Lista(lista) = listar_categorias(&app, pessoa, e.id, &s)
        .await
        .expect("listagem de categorias como papel app")
    else {
        panic!("gestor de categoria devia listar categorias");
    };
    assert!(
        lista.iter().any(|categoria| categoria.nome == "Geral"),
        "categoria de fábrica visível: {lista:?}"
    );
}
