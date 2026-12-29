// Permissão retirada de cargo (spec 021 Fase 4, migração 0021): `alterar_cargo` tira a permissão com `revogada_em`, sem
// DELETE; a leitura de autoridade filtra a linha revogada, e reconceder a mesma permissão reativa a linha. Cobre o escopo
// da empresa inteira (`app.autorizado_empresa_inteira`, via listar_cargos) e o da fazenda (`app.pode_convidar_de`, via
// opcoes_de_convite). Cada regra tem o caso feliz ao lado do infeliz. Dados sintéticos (common).
mod common;

use banco::cargos::{
    AlteracaoCargo, Resposta as RespostaCargos, alterar_cargo, criar_cargo, listar_cargos,
};
use banco::convite_opcoes::{Resposta as RespostaOpcoes, opcoes_de_convite};
use common::{cargo_proprio, conceder, empresa, montar, nova_pessoa, segredo};

fn chaves(lista: &[&str]) -> Vec<String> {
    lista.iter().map(|c| (*c).to_owned()).collect()
}

fn alteracao<'a>(
    empresa: i64,
    cargo: i64,
    nome: &'a str,
    permissoes: &'a [String],
    versao_lida: i32,
) -> AlteracaoCargo<'a> {
    AlteracaoCargo {
        empresa,
        cargo,
        nome,
        permissoes,
        versao_lida,
    }
}

// Escopo da empresa: gestor de cargo (curador com `gerenciar_cargo` na empresa inteira) lista cargos enquanto tem a
// permissão; retirada, recebe `SemAlcance`; reconcedida, volta a listar. Sem o filtro `revogada_em` na autoridade, a
// retirada não teria efeito e o caso infeliz falha.
#[tokio::test]
async fn permissao_retirada_da_empresa_nao_autoriza_e_reconceder_volta() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let cargo = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Gestor de cargo",
        "curador",
        &chaves(&["gerenciar_cargo", "ver"]),
        &s,
    )
    .await
    .expect("administrador cria cargo com gerenciar_cargo");
    let gestor = nova_pessoa(&pool, false, None).await;
    conceder(&pool, gestor, cargo, e.id, None, &[]).await;

    assert!(
        lista_ok(&pool, gestor, e.id, &s).await,
        "gestor com a permissão lista cargos"
    );

    let sem_gerenciar = chaves(&["ver"]);
    let nova = alterar_cargo(
        &pool,
        e.admin,
        alteracao(e.id, cargo, "Gestor de cargo", &sem_gerenciar, 1),
        &s,
    )
    .await
    .expect("administrador retira gerenciar_cargo");
    assert_eq!(nova, 2);
    let revogadas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.cargo_permissao cp JOIN app.permissao p ON p.id = cp.permissao_id
         WHERE cp.cargo_id = $1 AND p.chave = 'gerenciar_cargo' AND cp.revogada_em IS NOT NULL",
    )
    .bind(cargo)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(revogadas, 1, "a linha fica com revogada_em, sem DELETE");
    assert_eq!(
        listar_cargos(&pool, gestor, e.id, &s).await.unwrap(),
        RespostaCargos::SemAlcance,
        "permissão retirada não autoriza"
    );

    let com_gerenciar = chaves(&["gerenciar_cargo", "ver"]);
    let volta = alterar_cargo(
        &pool,
        e.admin,
        alteracao(e.id, cargo, "Gestor de cargo", &com_gerenciar, 2),
        &s,
    )
    .await
    .expect("administrador reconcede gerenciar_cargo");
    assert_eq!(volta, 3);
    assert!(
        lista_ok(&pool, gestor, e.id, &s).await,
        "reconcedida, volta a autorizar"
    );
}

// Verdadeiro quando a listagem de cargos responde lista (autorizado).
async fn lista_ok(pool: &sqlx::PgPool, quem: i64, empresa: i64, s: &[u8]) -> bool {
    matches!(
        listar_cargos(pool, quem, empresa, s).await.unwrap(),
        RespostaCargos::Lista(_)
    )
}

// Verdadeiro quando há opções de convite (autorizado a convidar em algum lugar).
async fn convida_ok(pool: &sqlx::PgPool, quem: i64, empresa: i64, s: &[u8]) -> bool {
    matches!(
        opcoes_de_convite(pool, quem, empresa, s).await.unwrap(),
        RespostaOpcoes::Opcoes(_)
    )
}

// Escopo da fazenda: técnico com `convidar_pessoa` na fazenda A vê o lugar; retirada a permissão, o lugar some e a
// resposta é `SemAlcance`; reconcedida, volta. Usa `app.pode_convidar_de`, que também filtra `revogada_em`.
#[tokio::test]
async fn permissao_retirada_da_fazenda_nao_convida_e_reconceder_volta() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let cargo = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Convidador de campo",
        "tecnico",
        &chaves(&["convidar_pessoa"]),
        &s,
    )
    .await
    .expect("administrador cria técnico com convidar_pessoa");
    // Cargo alvo sem permissão: o técnico concede só o que tem.
    cargo_proprio(&pool, e.id, "usuario", &[]).await;
    let convidador = nova_pessoa(&pool, false, None).await;
    conceder(&pool, convidador, cargo, e.id, Some(e.fazenda_a), &[]).await;

    assert!(
        convida_ok(&pool, convidador, e.id, &s).await,
        "convidador com a permissão vê o lugar da fazenda"
    );

    let sem_convidar: Vec<String> = Vec::new();
    alterar_cargo(
        &pool,
        e.admin,
        alteracao(e.id, cargo, "Convidador de campo", &sem_convidar, 1),
        &s,
    )
    .await
    .expect("administrador retira convidar_pessoa");
    assert_eq!(
        opcoes_de_convite(&pool, convidador, e.id, &s)
            .await
            .unwrap(),
        RespostaOpcoes::SemAlcance,
        "permissão retirada não convida na fazenda"
    );

    alterar_cargo(
        &pool,
        e.admin,
        alteracao(
            e.id,
            cargo,
            "Convidador de campo",
            &chaves(&["convidar_pessoa"]),
            2,
        ),
        &s,
    )
    .await
    .expect("administrador reconcede convidar_pessoa");
    assert!(
        convida_ok(&pool, convidador, e.id, &s).await,
        "reconcedida, volta a convidar na fazenda"
    );
}

// Negativo sem concessão: pessoa sem vínculo na empresa continua sem acesso, com ou sem permissão no cargo de outra pessoa.
#[tokio::test]
async fn sem_concessao_continua_sem_acesso_apos_retirada() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let de_fora = empresa(&pool).await;
    let outro = nova_pessoa(&pool, false, None).await;
    assert_eq!(
        opcoes_de_convite(&pool, outro, de_fora.id, &s)
            .await
            .unwrap(),
        RespostaOpcoes::SemAcesso
    );
    assert_eq!(
        opcoes_de_convite(&pool, outro, e.id, &s).await.unwrap(),
        RespostaOpcoes::SemAcesso
    );
}
