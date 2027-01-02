// Empresa inexistente na escrita e na leitura de cargo, categoria e pessoas, para o administrador de plataforma: 404
// (`SemAcesso`), nunca lista vazia nem gravação. A regra vem de `app.autorizado_empresa_inteira` (migração 0021), que só
// passa o administrador de plataforma quando a empresa existe. Caso feliz: o mesmo administrador com empresa real.
// Mutação: remover o `AND EXISTS (SELECT 1 FROM app.empresa em WHERE em.id = empresa_ref)` da 0021 faz estes testes
// falharem (cargo ou categoria gravados contra empresa inexistente, ou lista no lugar de SemAcesso).
mod common;

use banco::cargos::{
    ErroEscrita, Recusa, Resposta, criar_cargo, criar_categoria, listar_cargos, listar_categorias,
};
use banco::pessoas::{Resposta as RespostaPessoas, listar};
use common::{montar, nova_pessoa, segredo};

const EMPRESA_INEXISTENTE: i64 = 987_654_321;

fn chaves(lista: &[&str]) -> Vec<String> {
    lista.iter().map(|c| (*c).to_owned()).collect()
}

#[tokio::test]
async fn administrador_de_plataforma_cria_cargo_e_categoria_na_empresa_existente() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let plataforma = nova_pessoa(&pool, true, None).await;
    criar_cargo(
        &pool,
        plataforma,
        e.id,
        "Cargo de plataforma",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .expect("administrador de plataforma cria cargo na empresa existente");
    criar_categoria(&pool, plataforma, e.id, "Categoria de plataforma", &s)
        .await
        .expect("administrador de plataforma cria categoria na empresa existente");
    assert!(matches!(
        listar_cargos(&pool, plataforma, e.id, &s)
            .await
            .expect("lista de cargos sem erro de banco"),
        Resposta::Lista(_)
    ));
}

#[tokio::test]
async fn empresa_inexistente_recusa_criar_cargo_e_categoria_com_404_sem_gravar() {
    let (pool, _e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let plataforma = nova_pessoa(&pool, true, None).await;
    let cargo = criar_cargo(
        &pool,
        plataforma,
        EMPRESA_INEXISTENTE,
        "Fantasma",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert!(
        matches!(cargo, Err(ErroEscrita::Recusado(Recusa::SemAcesso))),
        "cargo em empresa inexistente: {cargo:?}"
    );
    let categoria = criar_categoria(&pool, plataforma, EMPRESA_INEXISTENTE, "Fantasma", &s).await;
    assert!(
        matches!(categoria, Err(ErroEscrita::Recusado(Recusa::SemAcesso))),
        "categoria em empresa inexistente: {categoria:?}"
    );
    let gravados: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM app.cargo WHERE empresa_id = $1) + \
         (SELECT count(*) FROM app.categoria_dado WHERE empresa_id = $1)",
    )
    .bind(EMPRESA_INEXISTENTE)
    .fetch_one(&pool)
    .await
    .expect("conta gravações sem erro");
    assert_eq!(gravados, 0, "nada gravado contra empresa inexistente");
}

#[tokio::test]
async fn empresa_inexistente_da_404_nas_listagens_de_cargo_categoria_e_pessoas() {
    let (pool, _e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let plataforma = nova_pessoa(&pool, true, None).await;
    let cargos = listar_cargos(&pool, plataforma, EMPRESA_INEXISTENTE, &s)
        .await
        .expect("lista de cargos sem erro de banco");
    assert!(matches!(cargos, Resposta::SemAcesso), "cargos: {cargos:?}");
    let categorias = listar_categorias(&pool, plataforma, EMPRESA_INEXISTENTE, &s)
        .await
        .expect("lista de categorias sem erro de banco");
    assert!(
        matches!(categorias, Resposta::SemAcesso),
        "categorias: {categorias:?}"
    );
    let pessoas = listar(&pool, plataforma, EMPRESA_INEXISTENTE, None, 1, 25, &s)
        .await
        .expect("lista de pessoas sem erro de banco");
    assert_eq!(pessoas, RespostaPessoas::SemAcesso);
}
