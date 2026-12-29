// Listagem com permissões por cargo e categoria arquivada (spec 021 Fase 4, T4.1): cada cargo sai com as chaves vigentes
// em ordem de código, sem a permissão revogada; cada categoria sai com `arquivada`. Feliz e negativo lado a lado: quem não
// gerencia cargo recebe `SemAlcance`. Dados sintéticos (common::montar).
mod common;

use banco::cargos::{
    AlteracaoCargo, Resposta, alterar_cargo, criar_cargo, criar_categoria, listar_cargos,
    listar_categorias,
};
use common::{convidador, montar, segredo};

fn chaves(lista: &[&str]) -> Vec<String> {
    lista.iter().map(|c| (*c).to_owned()).collect()
}

// Feliz: o cargo criado com duas permissões sai com as duas, em ordem de código; sem a revogada, sai só a vigente.
#[tokio::test]
async fn cargo_listado_traz_so_permissoes_vigentes_em_ordem() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let id = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Campo com permissões",
        "usuario",
        &chaves(&["ver", "convidar_pessoa"]),
        &s,
    )
    .await
    .expect("administrador cria cargo");
    let Resposta::Lista(antes) = listar_cargos(&pool, e.admin, e.id, &s).await.unwrap() else {
        panic!("administrador lista cargos");
    };
    let criado = antes
        .iter()
        .find(|c| c.id == id)
        .expect("cargo criado na lista");
    assert_eq!(criado.permissoes, chaves(&["convidar_pessoa", "ver"]));

    let so_ver = chaves(&["ver"]);
    alterar_cargo(
        &pool,
        e.admin,
        AlteracaoCargo {
            empresa: e.id,
            cargo: id,
            nome: "Campo com permissões",
            permissoes: &so_ver,
            versao_lida: 1,
        },
        &s,
    )
    .await
    .expect("administrador retira convidar_pessoa");
    let Resposta::Lista(depois) = listar_cargos(&pool, e.admin, e.id, &s).await.unwrap() else {
        panic!("administrador lista cargos");
    };
    let alterado = depois
        .iter()
        .find(|c| c.id == id)
        .expect("cargo alterado na lista");
    assert_eq!(
        alterado.permissoes,
        chaves(&["ver"]),
        "revogada não aparece"
    );
}

// Negativo: técnico sem a ação recebe `SemAlcance` na listagem de cargos, e a lista de permissões não vaza.
#[tokio::test]
async fn tecnico_sem_acao_nao_ve_permissoes_de_cargo() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let tecnico = convidador(&pool, &e, "tecnico").await;
    assert_eq!(
        listar_cargos(&pool, tecnico, e.id, &s).await.unwrap(),
        Resposta::SemAlcance
    );
}

// Feliz: categoria arquivada segue na lista com `arquivada: true`; a ativa sai com `false`.
#[tokio::test]
async fn categoria_arquivada_sai_marcada_na_lista() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let ativa = criar_categoria(&pool, e.admin, e.id, "Categoria ativa", &s)
        .await
        .expect("cria categoria ativa");
    let antiga = criar_categoria(&pool, e.admin, e.id, "Categoria antiga", &s)
        .await
        .expect("cria categoria para arquivar");
    sqlx::query(
        "UPDATE app.categoria_dado SET arquivada_em = now(), arquivada_por_id = $2, arquivamento = gen_random_uuid()
         WHERE id = $1",
    )
    .bind(antiga)
    .bind(e.admin)
    .execute(&pool)
    .await
    .expect("arquiva categoria");
    let Resposta::Lista(lista) = listar_categorias(&pool, e.admin, e.id, &s).await.unwrap() else {
        panic!("administrador lista categorias");
    };
    let marca = |id: i64| lista.iter().find(|c| c.id == id).map(|c| c.arquivada);
    assert_eq!(marca(ativa), Some(false));
    assert_eq!(marca(antiga), Some(true));
}

// Negativo: quem não gerencia categoria recebe `SemAlcance` (sem lista, arquivada ou não).
#[tokio::test]
async fn sem_acao_nao_lista_categorias_arquivadas() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let tecnico = convidador(&pool, &e, "tecnico").await;
    assert_eq!(
        listar_categorias(&pool, tecnico, e.id, &s).await.unwrap(),
        Resposta::SemAlcance
    );
}
