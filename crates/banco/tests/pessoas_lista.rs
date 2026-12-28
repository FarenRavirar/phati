// Lista de pessoas da empresa no banco (`banco::pessoas::listar`, migração 0020): alcance, escopo por fazenda, outra empresa,
// paginação com recorte na última página, `?pessoa=`, último acesso oculto, quem pode conceder e situação. Cada regra tem o
// caso feliz ao lado do infeliz. Dados sintéticos (common::banco).
mod common;

use banco::pessoas::{Lista, PessoaLinha, Resposta, listar};
use common::{
    Empresa, cargo_base, conceder, convidador, empresa, exec, montar, nova_pessoa, segredo,
};
use sqlx::PgPool;

// Pessoa com nome e e-mail sintéticos e um cargo `base` na fazenda dada (sem origem de empresa).
async fn pessoa_na_fazenda(pool: &PgPool, e: &Empresa, base: &str, fazenda: i64, n: i64) -> i64 {
    let id = nova_pessoa(pool, false, None).await;
    exec(
        pool,
        format!(
            "UPDATE app.pessoa SET nome = 'Pessoa {n}', email = 'p{n}@exemplo.test' WHERE id = {id}"
        ),
    )
    .await;
    let cargo = cargo_base(pool, e.id, base).await;
    conceder(pool, id, cargo, e.id, Some(fazenda), &[]).await;
    id
}

async fn lista(
    pool: &PgPool,
    quem: i64,
    e: i64,
    pessoa: Option<i64>,
    pagina: i64,
    limite: i64,
) -> Resposta {
    let s = segredo(pool).await;
    listar(pool, quem, e, pessoa, pagina, limite, &s)
        .await
        .expect("listagem sem erro de banco")
}

fn lista_de(resposta: Resposta) -> Lista {
    match resposta {
        Resposta::Lista(lista) => lista,
        outra => panic!("esperava lista, veio {outra:?}"),
    }
}

fn ids(lista: &Lista) -> Vec<i64> {
    lista.itens.iter().map(|item| item.id).collect()
}

fn item(lista: &Lista, id: i64) -> Option<&PessoaLinha> {
    lista.itens.iter().find(|item| item.id == id)
}

// Administrador da empresa vê todas as pessoas dela, inclusive as de outra fazenda, com "Empresa inteira" na própria
// concessão e o último acesso (ele é o administrador da empresa).
#[tokio::test]
async fn administrador_da_empresa_ve_todas_as_pessoas_e_o_ultimo_acesso() {
    let (pool, e, _tec) = montar().await;
    let p_a = pessoa_na_fazenda(&pool, &e, "tecnico", e.fazenda_a, 701).await;
    let p_b = pessoa_na_fazenda(&pool, &e, "tecnico", e.fazenda_b, 702).await;
    let lista = lista_de(lista(&pool, e.admin, e.id, None, 1, 25).await);
    assert!(
        ids(&lista).contains(&p_a),
        "fazenda A aparece: {:?}",
        ids(&lista)
    );
    assert!(
        ids(&lista).contains(&p_b),
        "fazenda B aparece: {:?}",
        ids(&lista)
    );
    assert!(
        lista.ver_ultimo,
        "administrador da empresa vê o último acesso"
    );
    assert!(lista.redefinir, "administrador da empresa redefine senha");
    let dele = item(&lista, e.admin).expect("o administrador aparece na própria lista");
    assert_eq!(dele.concessoes[0].onde, "Empresa inteira");
    assert_eq!(dele.concessoes[0].cargo_base, "administrador");
    assert_eq!(dele.situacao, "Ativo");
}

// Escopo por fazenda: o curador da fazenda A não vê a pessoa da fazenda B nem o administrador da empresa inteira.
// Mutação: `app.concessao_coberta` com `SELECT true` faz este teste falhar.
#[tokio::test]
async fn curador_de_uma_fazenda_nao_ve_pessoas_de_outra_fazenda() {
    let (pool, e, _tec) = montar().await;
    let curador = convidador(&pool, &e, "curador").await;
    let p_a = pessoa_na_fazenda(&pool, &e, "tecnico", e.fazenda_a, 703).await;
    let p_b = pessoa_na_fazenda(&pool, &e, "tecnico", e.fazenda_b, 704).await;
    let lista = lista_de(lista(&pool, curador, e.id, None, 1, 25).await);
    assert!(
        ids(&lista).contains(&p_a),
        "vê a da própria fazenda: {:?}",
        ids(&lista)
    );
    assert!(
        !ids(&lista).contains(&p_b),
        "não vê a da fazenda B: {:?}",
        ids(&lista)
    );
    assert!(
        !ids(&lista).contains(&e.admin),
        "não vê o administrador da empresa inteira"
    );
    assert!(!lista.ver_ultimo, "curador não vê o último acesso");
    assert!(item(&lista, p_a).is_some_and(|i| i.ultimo_acesso.is_none()));
}

// Sem nenhuma das três ações na empresa (técnico), a lista é recusada com alcance negado (403).
#[tokio::test]
async fn tecnico_sem_acao_de_pessoas_recebe_sem_alcance() {
    let (pool, e, _tec) = montar().await;
    let tecnico = convidador(&pool, &e, "tecnico").await;
    let resposta = lista(&pool, tecnico, e.id, None, 1, 25).await;
    assert_eq!(resposta, Resposta::SemAlcance);
}

// Outra empresa: quem não tem concessão nela recebe "sem acesso" (404), e `?pessoa=` de pessoa de outra empresa
// não aparece na lista da empresa de quem chama.
#[tokio::test]
async fn outra_empresa_nao_aparece_nem_por_pessoa_pedida() {
    let (pool, e, _tec) = montar().await;
    let outra = empresa(&pool).await;
    let de_outra = pessoa_na_fazenda(&pool, &outra, "tecnico", outra.fazenda_a, 705).await;
    assert_eq!(
        lista(&pool, e.admin, outra.id, None, 1, 25).await,
        Resposta::SemAcesso
    );
    let lista = lista_de(lista(&pool, e.admin, e.id, Some(de_outra), 1, 25).await);
    assert_eq!(
        lista.total,
        0,
        "pessoa de outra empresa não aparece: {:?}",
        ids(&lista)
    );
}

// Pessoa sem nenhuma concessão na empresa (e sem contexto de quem ela é) recebe "sem acesso".
#[tokio::test]
async fn pessoa_sem_concessao_na_empresa_recebe_sem_acesso() {
    let (pool, e, _tec) = montar().await;
    let sem_vinculo = nova_pessoa(&pool, false, None).await;
    assert_eq!(
        lista(&pool, sem_vinculo, e.id, None, 1, 25).await,
        Resposta::SemAcesso
    );
}

// Paginação: 30 pessoas no escopo do administrador, 25 por página. Página 2 traz o resto; página acima da última
// vale a última (como `Paginator.get_page`).
#[tokio::test]
async fn paginacao_pagina_o_resto_e_recorta_a_pagina_alem_da_ultima() {
    let (pool, e, _tec) = montar().await;
    for n in 0..30 {
        pessoa_na_fazenda(&pool, &e, "tecnico", e.fazenda_a, 800 + n).await;
    }
    let primeira = lista_de(lista(&pool, e.admin, e.id, None, 1, 25).await);
    assert_eq!(primeira.itens.len(), 25);
    assert!(
        primeira.total >= 31,
        "total conta todas: {}",
        primeira.total
    );
    let ultima = (primeira.total + 24) / 25;
    let segunda = lista_de(lista(&pool, e.admin, e.id, None, 2, 25).await);
    assert_eq!(segunda.pagina, 2);
    assert_eq!(segunda.itens.len() as i64, primeira.total - 25);
    let alem = lista_de(lista(&pool, e.admin, e.id, None, 999, 25).await);
    assert_eq!(alem.pagina, ultima, "página acima da última vira a última");
    assert_eq!(
        ids(&alem),
        ids(&lista_de(
            lista(&pool, e.admin, e.id, None, ultima, 25).await
        ))
    );
}

// `?pessoa=` restringe a uma pessoa; id zero (que não existe) dá lista vazia, nunca erro.
#[tokio::test]
async fn pessoa_pedida_restringe_e_id_inexistente_da_lista_vazia() {
    let (pool, e, _tec) = montar().await;
    let p = pessoa_na_fazenda(&pool, &e, "tecnico", e.fazenda_a, 720).await;
    let so = lista_de(lista(&pool, e.admin, e.id, Some(p), 1, 25).await);
    assert_eq!(ids(&so), vec![p]);
    let vazia = lista_de(lista(&pool, e.admin, e.id, Some(0), 1, 25).await);
    assert_eq!(vazia.total, 0);
    assert!(vazia.itens.is_empty());
}

// Último acesso: o administrador vê o da pessoa; o curador recebe `None` (oculto, não zero).
#[tokio::test]
async fn ultimo_acesso_so_aparece_para_quem_pode_ver() {
    let (pool, e, _tec) = montar().await;
    let p = pessoa_na_fazenda(&pool, &e, "tecnico", e.fazenda_a, 730).await;
    exec(
        &pool,
        format!("UPDATE app.pessoa SET ultimo_acesso = '2026-01-02 03:04:05+00' WHERE id = {p}"),
    )
    .await;
    let curador = convidador(&pool, &e, "curador").await;
    let para_curador = lista_de(lista(&pool, curador, e.id, Some(p), 1, 25).await);
    assert_eq!(item(&para_curador, p).unwrap().ultimo_acesso, None);
    let para_admin = lista_de(lista(&pool, e.admin, e.id, Some(p), 1, 25).await);
    assert_eq!(
        item(&para_admin, p).unwrap().ultimo_acesso.as_deref(),
        Some("2026-01-02T03:04:05Z")
    );
}

// Quem pode conceder: o administrador concede a todos da lista; o curador só a quem está no alcance dele.
#[tokio::test]
async fn conceder_segue_o_alcance_de_convidar() {
    let (pool, e, _tec) = montar().await;
    let p = pessoa_na_fazenda(&pool, &e, "tecnico", e.fazenda_a, 740).await;
    let curador = convidador(&pool, &e, "curador").await;
    let admin = lista_de(lista(&pool, e.admin, e.id, Some(p), 1, 25).await);
    assert!(item(&admin, p).unwrap().conceder);
    let do_curador = lista_de(lista(&pool, curador, e.id, Some(p), 1, 25).await);
    assert!(item(&do_curador, p).unwrap().conceder);
}

// Situação: concessão que ainda não começou aparece como "Começa em" com o dia de São Paulo.
#[tokio::test]
async fn situacao_mostra_comeca_em_para_concessao_futura() {
    let (pool, e, _tec) = montar().await;
    let p = pessoa_na_fazenda(&pool, &e, "tecnico", e.fazenda_a, 750).await;
    exec(
        &pool,
        format!(
            "UPDATE app.concessao SET inicio = now() + interval '2 days' WHERE pessoa_id = {p}"
        ),
    )
    .await;
    let lista = lista_de(lista(&pool, e.admin, e.id, Some(p), 1, 25).await);
    let pessoa = item(&lista, p).unwrap();
    assert!(pessoa.concessoes[0].comeca);
    assert!(
        pessoa.situacao.starts_with("Começa em "),
        "{}",
        pessoa.situacao
    );
}

// Alcance dentro da própria função (`app.pessoas_da_empresa`, SECURITY DEFINER): chamada direta pelo papel app, sem ação
// de pessoas na empresa, não lista ninguém; com ela (Administrador da empresa), lista. Caso feliz ao lado do infeliz.
#[tokio::test]
async fn funcao_direta_so_lista_com_acao_de_pessoas_na_empresa() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let tecnico = pessoa_na_fazenda(&pool, &e, "tecnico", e.fazenda_a, 78).await;
    let s = segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(
        &pool,
        tecnico,
        "",
        &e.id.to_string(),
        &e.id.to_string(),
        &e.fazenda_a.to_string(),
        &s,
    )
    .await
    .unwrap();
    let sem: i64 = sqlx::query_scalar("SELECT count(*) FROM app.pessoas_da_empresa($1, NULL)")
        .bind(e.id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(sem, 0, "técnico sem ação de pessoas: a função não lista");
    tx.rollback().await.unwrap();

    let mut tx = banco::transacao_com_contexto(
        &pool,
        e.admin,
        "",
        &e.id.to_string(),
        &e.id.to_string(),
        &e.fazenda_a.to_string(),
        &s,
    )
    .await
    .unwrap();
    let com: i64 = sqlx::query_scalar("SELECT count(*) FROM app.pessoas_da_empresa($1, NULL)")
        .bind(e.id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(com >= 1, "Administrador da empresa lista as pessoas: {com}");
    tx.rollback().await.unwrap();
}

// A flag `redefinir` é da empresa (Django `permissoes_efetivas`: Administrador da empresa inteira ou plataforma), não
// de quem tem `redefinir_senha` numa fazenda: `app.autorizado(empresa, NULL, NULL, …)` aceita concessão só de fazenda.
#[tokio::test]
async fn administrador_so_de_fazenda_nao_recebe_o_botao_de_redefinir() {
    let (pool, e, _tec) = montar().await;
    let da_fazenda = convidador(&pool, &e, "administrador").await;
    let lista = lista_de(lista(&pool, da_fazenda, e.id, None, 1, 25).await);
    assert!(
        !lista.redefinir,
        "concessão só de fazenda não redefine na empresa"
    );
}

// Curador da empresa inteira com `redefinir_senha` no cargo: a rota o recusaria, então o botão não aparece.
#[tokio::test]
async fn curador_da_empresa_com_a_acao_nao_recebe_o_botao_de_redefinir() {
    let (pool, e, _tec) = montar().await;
    let cargo = cargo_base(&pool, e.id, "curador").await;
    exec(
        &pool,
        format!(
            "INSERT INTO app.cargo_permissao (cargo_id, permissao_id) SELECT {cargo}, id FROM app.permissao \
             WHERE chave = 'redefinir_senha' ON CONFLICT DO NOTHING"
        ),
    )
    .await;
    let curador = nova_pessoa(&pool, false, None).await;
    conceder(&pool, curador, cargo, e.id, None, &[]).await;
    let lista = lista_de(lista(&pool, curador, e.id, None, 1, 25).await);
    assert!(!lista.redefinir);
}
