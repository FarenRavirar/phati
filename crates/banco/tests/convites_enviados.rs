// Convites enviados no banco (`banco::convite`, migração 0015): listar, cancelar e reenviar. Só quem convidou, só onde ainda
// convida, intervalo de 30 dias, teto de 4 envios e 60 s, fim e prazo, respondido, inatividade, auditoria na mesma transação.
// Dados sintéticos (common::banco). Cada regra tem o caso feliz ao lado do infeliz.
mod common;

use banco::convite::{
    ErroResposta as E, Escopo, Situacao, cancelar, listar_enviados, recusar, reenviar,
};
use common::{Empresa, base_cpf, cargo_base, convidador, convidar, cpf_de};
use common::{empresa, nova_pessoa, segredo};
use sqlx::{AssertSqlSafe, PgPool, Postgres};

// Comando sem resultado. Só entram no SQL ids e números do próprio teste.
async fn exec<'c>(executor: impl sqlx::Executor<'c, Database = Postgres>, sql: String) {
    sqlx::raw_sql(AssertSqlSafe(sql))
        .execute(executor)
        .await
        .unwrap();
}

async fn um<T>(pool: &PgPool, sql: String) -> T
where
    T: for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> + Send + Unpin,
{
    sqlx::query_as(AssertSqlSafe(sql))
        .fetch_one(pool)
        .await
        .unwrap()
}

// CPF sintético: a base é sorteada por processo; `n` distingue as pessoas do teste.
fn cpf(n: u128) -> String {
    static BASE: std::sync::OnceLock<u128> = std::sync::OnceLock::new();
    cpf_de(*BASE.get_or_init(base_cpf), n)
}

async fn montar() -> (PgPool, Empresa, i64) {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    (pool, e, tec)
}

// Escopo da fazenda A, sem categoria, sem período (período aberto).
fn esc<'a>(cargo: i64, e: &Empresa, cats: &'a [i64]) -> Escopo<'a> {
    Escopo {
        cargo_id: cargo,
        empresa_id: e.id,
        fazenda_id: Some(e.fazenda_a),
        sub_area_id: None,
        inicio: None,
        fim: None,
        categorias: cats,
    }
}

// Pessoa nova (CPF `n`) com convite pendente de `quem` no escopo dado. Devolve (pessoa, convite).
async fn pessoa_com_convite(pool: &PgPool, quem: i64, escopo: Escopo<'_>, n: u128) -> (i64, i64) {
    let pessoa = nova_pessoa(pool, false, Some(&cpf(n))).await;
    match convidar(pool, quem, &escopo, &cpf(n))
        .await
        .expect("convite gravado")
        .situacao
    {
        Situacao::Convite { convite, .. } => (pessoa, convite),
        outra => panic!("devia gravar convite: {outra:?}"),
    }
}

async fn convite_de(pool: &PgPool, quem: i64, e: &Empresa, cargo: i64, n: u128) -> (i64, i64) {
    pessoa_com_convite(pool, quem, esc(cargo, e, &[]), n).await
}

// Ajusta datas e situação de um convite do teste (`sql` é a atribuição, só com literais do próprio teste).
async fn ajustar(pool: &PgPool, convite: i64, sql: &str) {
    exec(
        pool,
        format!("UPDATE app.convite SET {sql} WHERE id = {convite}"),
    )
    .await;
}

async fn cancelado(pool: &PgPool, convite: i64) -> bool {
    um::<(bool,)>(
        pool,
        format!("SELECT cancelado_em IS NOT NULL FROM app.convite WHERE id = {convite}"),
    )
    .await
    .0
}

async fn envios(pool: &PgPool, convite: i64) -> i64 {
    um::<(i64,)>(
        pool,
        format!("SELECT envios::bigint FROM app.convite WHERE id = {convite}"),
    )
    .await
    .0
}

// Quantas auditorias `acao` com alvo o convite e o autor dados.
async fn auditoria(pool: &PgPool, acao: &str, convite: i64, autor: i64) -> i64 {
    let sql = format!(
        "SELECT count(*) FROM app.evento_auditoria WHERE acao = '{acao}' AND alvo_tipo = 'Convite' \
         AND alvo_id = {convite} AND pessoa_id = {autor}"
    );
    um::<(i64,)>(pool, sql).await.0
}

// Quantas auditorias de reenvio (`reenvio: true`) o convite tem.
async fn auditoria_de_reenvio(pool: &PgPool, convite: i64) -> i64 {
    let sql = format!(
        "SELECT count(*) FROM app.evento_auditoria WHERE acao = 'convite_criado' AND alvo_id = {convite} \
         AND detalhe->>'reenvio' = 'true'"
    );
    um::<(i64,)>(pool, sql).await.0
}

// --- Listagem: só o próprio, sem resposta, no prazo, nos lugares onde ainda convida -----------------------------------

// Convite de CPF novo não vira convite pendente: a pessoa recebe o link de criar senha, e a lista de quem convidou fica vazia.
#[tokio::test]
async fn cpf_novo_nao_grava_convite_nem_aparece_na_lista() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let situacao = convidar(&pool, e.admin, &esc(tec, &e, &[]), &cpf(508))
        .await
        .expect("CPF novo")
        .situacao;
    let Situacao::Nova { pessoa, .. } = situacao else {
        panic!("CPF novo devia criar pessoa: {situacao:?}");
    };
    let convites_da_nova = um::<(i64,)>(
        &pool,
        format!("SELECT count(*) FROM app.convite WHERE pessoa_id = {pessoa}"),
    )
    .await
    .0;
    assert_eq!(convites_da_nova, 0, "CPF novo não grava convite pendente");

    assert!(
        listar_enviados(&pool, e.admin, &s)
            .await
            .unwrap()
            .is_empty()
    );
}

// Só os convites de quem chama: sem resposta, com fim no futuro ou aberto, vencidos há menos de 30 dias (`vencido` marca
// o prazo passado). Convite alheio, respondido, de fim passado, vencido há 40 dias e CPF novo ficam de fora.
#[tokio::test]
async fn lista_so_os_enviados_de_quem_chama_sem_resposta_e_no_prazo() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let curador = convidador(&pool, &e, "curador").await;
    let (_, meu) = convite_de(&pool, e.admin, &e, tec, 501).await;
    let (_, de_outro) = convite_de(&pool, curador, &e, tec, 502).await;
    let (_, vencido_recente) = convite_de(&pool, e.admin, &e, tec, 503).await;
    ajustar(
        &pool,
        vencido_recente,
        "expira_em = now() - interval '10 days'",
    )
    .await;
    let (_, vencido_antigo) = convite_de(&pool, e.admin, &e, tec, 504).await;
    ajustar(
        &pool,
        vencido_antigo,
        "expira_em = now() - interval '40 days'",
    )
    .await;
    let (p_recusado, recusado) = convite_de(&pool, e.admin, &e, tec, 505).await;
    recusar(&pool, p_recusado, recusado, &s).await.unwrap();
    let (_, fim_passado) = convite_de(&pool, e.admin, &e, tec, 506).await;
    ajustar(&pool, fim_passado, "fim = now() - interval '1 day'").await;
    let (_, aberto) = pessoa_com_convite(
        &pool,
        e.admin,
        Escopo {
            fim: Some("2999-01-01T00:00:00Z"),
            ..esc(tec, &e, &[])
        },
        507,
    )
    .await;
    let lista = listar_enviados(&pool, e.admin, &s).await.unwrap();
    let ids: Vec<(i64, bool)> = lista.iter().map(|c| (c.id, c.vencido)).collect();
    assert_eq!(
        ids,
        vec![(meu, false), (vencido_recente, true), (aberto, false)],
        "só o próprio, sem resposta, no prazo, ordenado"
    );
    assert!(lista[0].criado_em.ends_with('Z') && lista[0].expira_em.ends_with('Z'));
    assert!(
        !lista
            .iter()
            .any(|c| c.id == de_outro || c.id == vencido_antigo)
    );

    let do_curador = listar_enviados(&pool, curador, &s).await.unwrap();
    assert_eq!(
        do_curador.iter().map(|c| c.id).collect::<Vec<_>>(),
        vec![de_outro],
        "o curador vê só o que enviou"
    );
    let sem_convites = nova_pessoa(&pool, false, None).await;
    assert!(
        listar_enviados(&pool, sem_convites, &s)
            .await
            .unwrap()
            .is_empty()
    );
}

// Plataforma vê o que enviou em qualquer empresa. Quem perdeu o poder no lugar não vê mais o convite dali.
#[tokio::test]
async fn plataforma_ve_o_proprio_e_quem_perde_o_poder_deixa_de_listar() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let plataforma = nova_pessoa(&pool, true, None).await;
    let (_, da_plataforma) = convite_de(&pool, plataforma, &e, tec, 511).await;
    let ids: Vec<i64> = listar_enviados(&pool, plataforma, &s)
        .await
        .unwrap()
        .iter()
        .map(|c| c.id)
        .collect();
    assert_eq!(ids, vec![da_plataforma]);

    let curador = convidador(&pool, &e, "curador").await;
    let (p, c) = convite_de(&pool, curador, &e, tec, 512).await;
    assert_eq!(listar_enviados(&pool, curador, &s).await.unwrap().len(), 1);
    exec(
        &pool,
        format!("UPDATE app.concessao SET revogada_em = now() WHERE pessoa_id = {curador}"),
    )
    .await;
    assert!(
        listar_enviados(&pool, curador, &s)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(matches!(
        cancelar(&pool, curador, c, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert!(matches!(
        reenviar(&pool, curador, c, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert!(!cancelado(&pool, c).await, "nada mudou no convite de {p}");
}

// --- Cancelar (rota DELETE): 204 ou 404 ou 400 `convite_encerrado`, com auditoria ------------------------------------

#[tokio::test]
async fn cancelar_so_o_proprio_convite_em_aberto_e_audita() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let curador = convidador(&pool, &e, "curador").await;
    let (_, meu) = convite_de(&pool, e.admin, &e, tec, 521).await;
    let (_, de_outro) = convite_de(&pool, curador, &e, tec, 522).await;
    let (p_resp, respondido) = convite_de(&pool, e.admin, &e, tec, 523).await;
    recusar(&pool, p_resp, respondido, &s).await.unwrap();

    cancelar(&pool, e.admin, meu, &s)
        .await
        .expect("cancela o próprio convite em aberto");
    assert!(cancelado(&pool, meu).await);
    assert_eq!(auditoria(&pool, "convite_cancelado", meu, e.admin).await, 1);

    assert!(matches!(
        cancelar(&pool, e.admin, de_outro, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert!(matches!(
        cancelar(&pool, e.admin, 999_999_999, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert!(!cancelado(&pool, de_outro).await, "convite alheio intacto");
    assert_eq!(
        auditoria(&pool, "convite_cancelado", de_outro, e.admin).await,
        0
    );

    assert!(matches!(
        cancelar(&pool, e.admin, respondido, &s).await,
        Err(E::Encerrado)
    ));
    assert!(matches!(
        cancelar(&pool, e.admin, meu, &s).await,
        Err(E::Encerrado)
    ));
    assert_eq!(
        auditoria(&pool, "convite_cancelado", meu, e.admin).await,
        1,
        "uma vez só"
    );
}

// --- Reenviar (rota POST): renova, conta o envio, audita; recusas na ordem do Django ----------------------------------

// Reenvio do convite em aberto: renova 7 dias, `enviado_em` agora e `envios` + 1; auditoria com `reenvio: true`. Devolve
// o que o e-mail precisa. Vale também para o convite vencido por prazo (sem fim passado).
#[tokio::test]
async fn reenviar_renova_conta_o_envio_e_audita_com_reenvio() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (p, c) = convite_de(&pool, e.admin, &e, tec, 531).await;
    ajustar(&pool, c, "enviado_em = now() - interval '2 minutes'").await;
    let r = reenviar(&pool, e.admin, c, &s).await.expect("reenvia");
    assert_eq!(r.pessoa_id, p);
    assert!(r.destino_email.is_some());
    assert_eq!(r.validade.len(), 10, "DD/MM/AAAA: {}", r.validade);
    let (envios_novos, renovou, enviado_agora): (i64, bool, bool) = um(
        &pool,
        format!(
            "SELECT envios::bigint, expira_em > now() + interval '6 days', enviado_em > now() - interval '1 minute' \
             FROM app.convite WHERE id = {c}"
        ),
    )
    .await;
    assert_eq!((envios_novos, renovou, enviado_agora), (2, true, true));
    assert_eq!(auditoria_de_reenvio(&pool, c).await, 1);

    ajustar(
        &pool,
        c,
        "expira_em = now() - interval '1 day', enviado_em = now() - interval '2 minutes'",
    )
    .await;
    reenviar(&pool, e.admin, c, &s)
        .await
        .expect("vencido por prazo também renova");
    assert_eq!(envios(&pool, c).await, 3);
}

// Recusas: cedo (60 s), teto de 4 envios, período encerrado (`convite_vencido`), respondido, de outro e inexistente.
#[tokio::test]
async fn reenviar_recusa_cedo_teto_periodo_encerrado_respondido_e_alheio() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let curador = convidador(&pool, &e, "curador").await;
    let (_, cedo) = convite_de(&pool, e.admin, &e, tec, 541).await;
    assert!(matches!(
        reenviar(&pool, e.admin, cedo, &s).await,
        Err(E::ReenvioCedo)
    ));
    assert_eq!(envios(&pool, cedo).await, 1, "recusa não gasta envio");

    let (_, teto) = convite_de(&pool, e.admin, &e, tec, 542).await;
    ajustar(
        &pool,
        teto,
        "envios = 3, enviado_em = now() - interval '2 minutes'",
    )
    .await;
    reenviar(&pool, e.admin, teto, &s)
        .await
        .expect("o 4º envio ainda passa");
    assert_eq!(envios(&pool, teto).await, 4);
    ajustar(&pool, teto, "enviado_em = now() - interval '2 minutes'").await;
    assert!(matches!(
        reenviar(&pool, e.admin, teto, &s).await,
        Err(E::ReenvioEsgotado)
    ));
    assert_eq!(envios(&pool, teto).await, 4, "teto de 4 envios");

    let (_, fim) = convite_de(&pool, e.admin, &e, tec, 543).await;
    ajustar(
        &pool,
        fim,
        "fim = now() - interval '1 day', enviado_em = now() - interval '2 minutes'",
    )
    .await;
    assert!(matches!(
        reenviar(&pool, e.admin, fim, &s).await,
        Err(E::Vencido)
    ));

    let (p_resp, resp) = convite_de(&pool, e.admin, &e, tec, 544).await;
    recusar(&pool, p_resp, resp, &s).await.unwrap();
    ajustar(&pool, resp, "enviado_em = now() - interval '2 minutes'").await;
    assert!(matches!(
        reenviar(&pool, e.admin, resp, &s).await,
        Err(E::Encerrado)
    ));

    let (_, alheio) = convite_de(&pool, curador, &e, tec, 545).await;
    ajustar(&pool, alheio, "enviado_em = now() - interval '2 minutes'").await;
    assert!(matches!(
        reenviar(&pool, e.admin, alheio, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert!(matches!(
        reenviar(&pool, e.admin, 999_999_999, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert_eq!(envios(&pool, alheio).await, 1, "convite alheio intacto");
    assert_eq!(auditoria_de_reenvio(&pool, alheio).await, 0);
}

// --- Pessoa inativa: lista vazia e 404 nas ações ----------------------------------------------------------------------

#[tokio::test]
async fn pessoa_inativa_nao_lista_nem_mexe() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let inativo = nova_pessoa(&pool, false, None).await;
    let curador = convidador(&pool, &e, "curador").await;
    let (_, c) = convite_de(&pool, curador, &e, tec, 551).await;
    exec(
        &pool,
        format!("UPDATE app.pessoa SET ativo = false WHERE id = {curador}"),
    )
    .await;
    assert!(
        listar_enviados(&pool, curador, &s)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(matches!(
        cancelar(&pool, curador, c, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert!(matches!(
        reenviar(&pool, curador, c, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert!(!cancelado(&pool, c).await);
    assert!(
        listar_enviados(&pool, inativo, &s)
            .await
            .unwrap()
            .is_empty()
    );
}

// --- Autoridade de listar, cancelar e reenviar: só o convidar_pessoa no lugar, sem nível, fim nem categoria ----------

// Autor rebaixado de Administrador a Curador: o convite de Curador (que ele não conseguiria mais convidar) segue na lista,
// cancelável e reenviável. A regra é a de `convida_no_lugar` (Django `convidar_pessoa` com D073), não a de convidar de novo.
#[tokio::test]
async fn autor_rebaixado_a_curador_ainda_lista_cancela_e_reenvia_convite_de_curador() {
    let (pool, e, _tec) = montar().await;
    let s = segredo(&pool).await;
    let autor = convidador(&pool, &e, "administrador").await;
    let curador = cargo_base(&pool, e.id, "curador").await;
    let (_, convite) = pessoa_com_convite(&pool, autor, esc(curador, &e, &[]), 561).await;
    exec(
        &pool,
        format!("UPDATE app.concessao SET cargo_id = {curador} WHERE pessoa_id = {autor}"),
    )
    .await;

    let ids: Vec<i64> = listar_enviados(&pool, autor, &s)
        .await
        .unwrap()
        .iter()
        .map(|c| c.id)
        .collect();
    assert_eq!(ids, vec![convite], "rebaixado ainda vê o próprio convite");

    ajustar(&pool, convite, "enviado_em = now() - interval '2 minutes'").await;
    reenviar(&pool, autor, convite, &s)
        .await
        .expect("rebaixado reenvia convite de curador");
    assert_eq!(envios(&pool, convite).await, 2);
    cancelar(&pool, autor, convite, &s)
        .await
        .expect("rebaixado cancela convite de curador");
    assert!(cancelado(&pool, convite).await);
}

// Autor com concessão que acaba antes do convite: o convite segue na lista, reenviável e cancelável. O fim do convite
// não limita quem convidou; só o período do próprio convite conta (`convite_vencido`, coberto em outro teste).
#[tokio::test]
async fn autor_com_fim_menor_que_o_do_convite_ainda_lista_cancela_e_reenvia() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let autor = convidador(&pool, &e, "curador").await;
    let (_, convite) = convite_de(&pool, autor, &e, tec, 571).await;
    ajustar(&pool, convite, "fim = now() + interval '30 days'").await;
    exec(
        &pool,
        format!(
            "UPDATE app.concessao SET fim = now() + interval '1 day' WHERE pessoa_id = {autor}"
        ),
    )
    .await;

    let ids: Vec<i64> = listar_enviados(&pool, autor, &s)
        .await
        .unwrap()
        .iter()
        .map(|c| c.id)
        .collect();
    assert_eq!(
        ids,
        vec![convite],
        "fim menor do autor não esconde o convite"
    );

    ajustar(&pool, convite, "enviado_em = now() - interval '2 minutes'").await;
    reenviar(&pool, autor, convite, &s)
        .await
        .expect("reenvia com fim menor do autor");
    cancelar(&pool, autor, convite, &s)
        .await
        .expect("cancela com fim menor do autor");
    assert!(cancelado(&pool, convite).await);
}

// Escopo arquivado: o convite aparece na lista (é dado do próprio autor), mas cancelar e reenviar dão 404 e nada muda.
#[tokio::test]
async fn escopo_arquivado_lista_mas_cancelar_e_reenviar_dao_nao_encontrado() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (_, convite) = convite_de(&pool, e.admin, &e, tec, 581).await;
    exec(
        &pool,
        format!(
            "UPDATE app.fazenda SET arquivada_em = now(), arquivada_por_id = {}, arquivamento = gen_random_uuid() \
             WHERE id = {}",
            e.admin, e.fazenda_a
        ),
    )
    .await;

    let ids: Vec<i64> = listar_enviados(&pool, e.admin, &s)
        .await
        .unwrap()
        .iter()
        .map(|c| c.id)
        .collect();
    assert_eq!(ids, vec![convite], "arquivado ainda aparece na lista");

    assert!(matches!(
        cancelar(&pool, e.admin, convite, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert!(
        !cancelado(&pool, convite).await,
        "cancelar negado não muda o convite"
    );
    ajustar(&pool, convite, "enviado_em = now() - interval '2 minutes'").await;
    assert!(matches!(
        reenviar(&pool, e.admin, convite, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert_eq!(
        envios(&pool, convite).await,
        1,
        "reenvio negado não gasta envio"
    );
}
