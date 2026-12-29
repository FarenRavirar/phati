// Convites enviados no banco (`banco::convite`, migração 0015): listar, cancelar e reenviar. Só quem convidou, só onde ainda
// convida, intervalo de 30 dias, teto de 4 envios e 60 s, fim e prazo, respondido, inatividade, auditoria na mesma transação.
// Dados sintéticos (common::banco). Cada regra tem o caso feliz ao lado do infeliz.
mod common;

use banco::convite::{
    ErroResposta as E, Escopo, Situacao, cancelar, listar_enviados_pagina, recusar, reenviar,
};
use common::{Empresa, cargo_base, convidador, convidar};
use common::{cpf, esc, exec, montar, nova_pessoa, pessoa_com_convite, segredo, um};
use sqlx::PgPool;

async fn convite_de(pool: &PgPool, quem: i64, e: &Empresa, cargo: i64, n: u128) -> (i64, i64) {
    pessoa_com_convite(pool, quem, esc(cargo, e, &[]), n).await
}

// Itens da primeira página de convites enviados (`listar_enviados_pagina`), para os testes de regra da lista.
async fn enviados(pool: &PgPool, quem: i64, s: &[u8]) -> Vec<banco::convite::ConviteEnviado> {
    listar_enviados_pagina(pool, quem, 1, s)
        .await
        .unwrap()
        .itens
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
        listar_enviados_pagina(&pool, e.admin, 1, &s)
            .await
            .unwrap()
            .itens
            .is_empty()
    );
}

// Paginação dos convites enviados (Django `ITENS_POR_PAGINA = 25`): 26 convites dão 25 na página 1 e 1 na 2; página
// acima da última vira a última; zero vira a primeira; quem não convidou tem total 0. Sem o `LIMIT` do banco, a página 1
// traria os 26 (mutação que reprova).
#[tokio::test]
async fn pagina_de_convites_enviados_tem_25_e_recorta_a_ultima() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    for n in 800..826 {
        convite_de(&pool, e.admin, &e, tec, n).await;
    }
    let primeira = listar_enviados_pagina(&pool, e.admin, 1, &s).await.unwrap();
    assert_eq!(
        (primeira.total, primeira.pagina, primeira.limite),
        (26, 1, 25)
    );
    assert_eq!(primeira.itens.len(), 25);
    let ultima = listar_enviados_pagina(&pool, e.admin, 2, &s).await.unwrap();
    assert_eq!((ultima.pagina, ultima.itens.len()), (2, 1));
    let alem = listar_enviados_pagina(&pool, e.admin, 99, &s)
        .await
        .unwrap();
    assert_eq!((alem.pagina, alem.itens.len()), (2, 1));
    let zero = listar_enviados_pagina(&pool, e.admin, 0, &s).await.unwrap();
    assert_eq!((zero.pagina, zero.itens.len()), (1, 25));
    let sem_envio = convidador(&pool, &e, "usuario").await;
    let vazia = listar_enviados_pagina(&pool, sem_envio, 1, &s)
        .await
        .unwrap();
    assert_eq!((vazia.total, vazia.pagina, vazia.itens.len()), (0, 1, 0));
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
    let lista = enviados(&pool, e.admin, &s).await;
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

    let do_curador = enviados(&pool, curador, &s).await;
    assert_eq!(
        do_curador.iter().map(|c| c.id).collect::<Vec<_>>(),
        vec![de_outro],
        "o curador vê só o que enviou"
    );
    let sem_convites = nova_pessoa(&pool, false, None).await;
    assert!(enviados(&pool, sem_convites, &s).await.is_empty());
}

// Fatia 1 da Fase 4 (paridade Django `_onde`): `onde` nos três formatos (empresa inteira, fazenda, fazenda › sub-área) e
// `empresa_id`. Quem não convidou não vê o convite de outro, nem no `onde`.
#[tokio::test]
async fn onde_tem_tres_formatos_e_empresa_id_e_nao_mostra_convite_alheio() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let sub: i64 = sqlx::query_scalar(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, nome) VALUES ($1, $2, 'Sub-área Norte') RETURNING id",
    )
    .bind(e.id)
    .bind(e.fazenda_a)
    .fetch_one(&pool)
    .await
    .unwrap();
    let (_, da_empresa) = pessoa_com_convite(
        &pool,
        e.admin,
        Escopo {
            fazenda_id: None,
            ..esc(tec, &e, &[])
        },
        521,
    )
    .await;
    let (_, da_fazenda) = convite_de(&pool, e.admin, &e, tec, 522).await;
    let (_, da_sub) = pessoa_com_convite(
        &pool,
        e.admin,
        Escopo {
            sub_area_id: Some(sub),
            ..esc(tec, &e, &[])
        },
        523,
    )
    .await;
    let lista = listar_enviados_pagina(&pool, e.admin, 1, &s)
        .await
        .unwrap()
        .itens;
    let onde_de = |id: i64| {
        lista
            .iter()
            .find(|c| c.id == id)
            .map(|c| (c.onde.clone(), c.empresa_id))
    };
    assert_eq!(
        onde_de(da_empresa),
        Some(("Empresa inteira".to_owned(), e.id))
    );
    assert_eq!(onde_de(da_fazenda), Some(("Fazenda A".to_owned(), e.id)));
    assert_eq!(
        onde_de(da_sub),
        Some(("Fazenda A › Sub-área Norte".to_owned(), e.id))
    );
}

// Negativo do `onde`: o convite do curador (outro convidador) não aparece na lista do admin, nem com `onde`.
#[tokio::test]
async fn convite_alheio_nao_aparece_no_onde_do_admin() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let admin_lista = listar_enviados_pagina(&pool, e.admin, 1, &s)
        .await
        .unwrap()
        .itens;
    let curador = convidador(&pool, &e, "curador").await;
    let (_, do_curador) = convite_de(&pool, curador, &e, tec, 524).await;
    let onde_admin = listar_enviados_pagina(&pool, e.admin, 1, &s)
        .await
        .unwrap()
        .itens;
    assert!(
        onde_admin.iter().all(|c| c.id != do_curador),
        "convite alheio fora da lista"
    );
    assert_eq!(admin_lista.len(), onde_admin.len());
    let do_curador_lista = listar_enviados_pagina(&pool, curador, 1, &s)
        .await
        .unwrap()
        .itens;
    assert_eq!(
        do_curador_lista
            .iter()
            .map(|c| (c.id, c.onde.as_str()))
            .collect::<Vec<_>>(),
        vec![(do_curador, "Fazenda A")],
        "o curador vê só o próprio, com o lugar dele"
    );
}

// Plataforma vê o que enviou em qualquer empresa. Quem perdeu o poder no lugar não vê mais o convite dali.
#[tokio::test]
async fn plataforma_ve_o_proprio_e_quem_perde_o_poder_deixa_de_listar() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let plataforma = nova_pessoa(&pool, true, None).await;
    let (_, da_plataforma) = convite_de(&pool, plataforma, &e, tec, 511).await;
    let ids: Vec<i64> = listar_enviados_pagina(&pool, plataforma, 1, &s)
        .await
        .unwrap()
        .itens
        .iter()
        .map(|c| c.id)
        .collect();
    assert_eq!(ids, vec![da_plataforma]);

    let curador = convidador(&pool, &e, "curador").await;
    let (p, c) = convite_de(&pool, curador, &e, tec, 512).await;
    assert_eq!(
        listar_enviados_pagina(&pool, curador, 1, &s)
            .await
            .unwrap()
            .itens
            .len(),
        1
    );
    exec(
        &pool,
        format!("UPDATE app.concessao SET revogada_em = now() WHERE pessoa_id = {curador}"),
    )
    .await;
    assert!(
        listar_enviados_pagina(&pool, curador, 1, &s)
            .await
            .unwrap()
            .itens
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

// Nome nulo do destinatário (`app.pessoa.nome` aceita NULL) não quebra o reenvio: sai com destino vazio, como na criação.
#[tokio::test]
async fn reenviar_com_destinatario_sem_nome_devolve_nome_vazio() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (p, c) = convite_de(&pool, e.admin, &e, tec, 533).await;
    exec(
        &pool,
        format!("UPDATE app.pessoa SET nome = NULL WHERE id = {p}"),
    )
    .await;
    ajustar(&pool, c, "enviado_em = now() - interval '2 minutes'").await;
    let r = reenviar(&pool, e.admin, c, &s)
        .await
        .expect("reenvia sem nome");
    assert_eq!(r.destino_nome, "");
    assert_eq!(envios(&pool, c).await, 2);
}

// Trava de envio: o reenvio espera a trava consultiva de `convidar_por_cpf` (5301, quem) e só depois conta o envio.
#[tokio::test]
async fn reenviar_espera_a_trava_de_envio_do_convidador() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (_, c) = convite_de(&pool, e.admin, &e, tec, 534).await;
    ajustar(&pool, c, "enviado_em = now() - interval '2 minutes'").await;
    let mut segurando = pool.begin().await.unwrap();
    exec(
        &mut *segurando,
        format!("SELECT pg_advisory_xact_lock(5301, {}::integer)", e.admin),
    )
    .await;
    let pid = pid_da_conexao(&mut segurando).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { reenviar(&pool2, admin, c, &s2).await });
    espera_trava(&pool, pid, &tarefa).await;
    assert!(!tarefa.is_finished(), "o reenvio tem de esperar a trava");
    segurando.commit().await.unwrap();
    tarefa.await.unwrap().expect("reenvia depois da trava");
    assert_eq!(envios(&pool, c).await, 2);
}

// Pid da sessão que segura a transação (para ver quem espera por ela).
async fn pid_da_conexao(conexao: &mut sqlx::PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(conexao)
        .await
        .unwrap()
}

// Espera até alguma sessão ficar presa na trava de `pid`, ou até `tarefa` acabar (aí o teste reprova pelo resultado).
// Limite de 20 s: se ninguém espera nunca, o teste falha em vez de travar.
async fn espera_trava<T>(pool: &PgPool, pid: i32, tarefa: &tokio::task::JoinHandle<T>) {
    let limite = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let sql =
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)))";
    loop {
        let preso: bool = sqlx::query_scalar(sql)
            .bind(pid)
            .fetch_one(pool)
            .await
            .unwrap();
        if preso || tarefa.is_finished() {
            return;
        }
        assert!(
            std::time::Instant::now() < limite,
            "nenhuma sessão esperou a trava do pid {pid}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

// Mesma corrida no cancelar: arquivamento em curso segura a empresa; o cancelar espera o commit e nega como inexistente,
// sem marcar o convite como cancelado. Sem as travas da 0016, o cancelar terminaria antes do commit.
#[tokio::test]
async fn cancelar_espera_arquivamento_em_curso_e_nega_depois() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (_, c) = convite_de(&pool, e.admin, &e, tec, 545).await;
    let mut arquivando = pool.begin().await.unwrap();
    exec(
        &mut *arquivando,
        format!(
            "UPDATE app.empresa SET arquivada_em = now(), arquivada_por_id = {}, \
             arquivamento = gen_random_uuid() WHERE id = {}",
            e.admin, e.id
        ),
    )
    .await;
    let pid = pid_da_conexao(&mut arquivando).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { cancelar(&pool2, admin, c, &s2).await });
    espera_trava(&pool, pid, &tarefa).await;
    assert!(
        !tarefa.is_finished(),
        "o cancelar tem de esperar o arquivamento"
    );
    arquivando.commit().await.unwrap();
    assert!(matches!(tarefa.await.unwrap(), Err(E::NaoEncontrado)));
    assert!(!cancelado(&pool, c).await, "escopo arquivado não cancela");
}

// Arquivamento de empresa em curso segura a linha da empresa: o reenvio espera o commit e, depois, nega como
// inexistente (escopo arquivado), sem gravar envio. Sem a trava da 0016, o reenvio terminaria antes do commit.
#[tokio::test]
async fn reenviar_espera_arquivamento_em_curso_e_nega_depois() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (_, c) = convite_de(&pool, e.admin, &e, tec, 544).await;
    ajustar(&pool, c, "enviado_em = now() - interval '2 minutes'").await;
    let mut arquivando = pool.begin().await.unwrap();
    exec(
        &mut *arquivando,
        format!(
            "UPDATE app.empresa SET arquivada_em = now(), arquivada_por_id = {}, \
             arquivamento = gen_random_uuid() WHERE id = {}",
            e.admin, e.id
        ),
    )
    .await;
    let pid = pid_da_conexao(&mut arquivando).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { reenviar(&pool2, admin, c, &s2).await });
    espera_trava(&pool, pid, &tarefa).await;
    assert!(
        !tarefa.is_finished(),
        "o reenvio tem de esperar o arquivamento"
    );
    arquivando.commit().await.unwrap();
    assert!(matches!(tarefa.await.unwrap(), Err(E::NaoEncontrado)));
    assert_eq!(
        envios(&pool, c).await,
        1,
        "escopo arquivado não grava envio"
    );
}

// Relógio depois da trava: o convite vence enquanto o reenvio espera a trava do convidador. As checagens usam o relógio
// de depois da espera (clock_timestamp após travar o convite), então recusam como `convite_vencido` e não gravam envio.
// Com `now()` (início da transação), o reenvio veria o fim ainda no futuro e gravaria o envio.
#[tokio::test]
async fn reenviar_recusa_fim_que_venceu_enquanto_espera_a_trava() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (_, c) = convite_de(&pool, e.admin, &e, tec, 546).await;
    ajustar(
        &pool,
        c,
        "enviado_em = now() - interval '2 minutes', fim = now() + interval '2 seconds'",
    )
    .await;
    let mut segurando = pool.begin().await.unwrap();
    exec(
        &mut *segurando,
        format!("SELECT pg_advisory_xact_lock(5301, {}::integer)", e.admin),
    )
    .await;
    let pid = pid_da_conexao(&mut segurando).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { reenviar(&pool2, admin, c, &s2).await });
    espera_trava(&pool, pid, &tarefa).await;
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    segurando.commit().await.unwrap();
    assert!(matches!(tarefa.await.unwrap(), Err(E::Vencido)));
    assert_eq!(
        envios(&pool, c).await,
        1,
        "período vencido na espera não grava envio"
    );
}

// Relógio do cancelamento: `cancelado_em` é a hora da gravação, não a do início da transação. O cancelar espera a
// trava da pessoa 2 s; com `now()` a data ficaria 2 s antes da gravação real.
#[tokio::test]
async fn cancelar_grava_cancelado_em_na_hora_da_gravacao_e_nao_no_inicio() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (_, c) = convite_de(&pool, e.admin, &e, tec, 547).await;
    let mut segurando = pool.begin().await.unwrap();
    exec(
        &mut *segurando,
        format!(
            "SELECT 1 FROM app.pessoa WHERE id = {} FOR NO KEY UPDATE",
            e.admin
        ),
    )
    .await;
    let pid = pid_da_conexao(&mut segurando).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { cancelar(&pool2, admin, c, &s2).await });
    espera_trava(&pool, pid, &tarefa).await;
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    segurando.commit().await.unwrap();
    tarefa.await.unwrap().expect("cancela depois da trava");
    let na_hora = um::<(bool,)>(
        &pool,
        format!(
            "SELECT cancelado_em > now() - interval '1 second' FROM app.convite WHERE id = {c}"
        ),
    )
    .await
    .0;
    assert!(na_hora, "cancelado_em tem de ser a hora da gravação");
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

    let (p_resp, resp) = convite_de(&pool, e.admin, &e, tec, 548).await;
    recusar(&pool, p_resp, resp, &s).await.unwrap();
    ajustar(&pool, resp, "enviado_em = now() - interval '2 minutes'").await;
    assert!(matches!(
        reenviar(&pool, e.admin, resp, &s).await,
        Err(E::Encerrado)
    ));

    let (_, alheio) = convite_de(&pool, curador, &e, tec, 549).await;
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
        listar_enviados_pagina(&pool, curador, 1, &s)
            .await
            .unwrap()
            .itens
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
        listar_enviados_pagina(&pool, inativo, 1, &s)
            .await
            .unwrap()
            .itens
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

    let ids: Vec<i64> = listar_enviados_pagina(&pool, autor, 1, &s)
        .await
        .unwrap()
        .itens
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

    let ids: Vec<i64> = listar_enviados_pagina(&pool, autor, 1, &s)
        .await
        .unwrap()
        .itens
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

    let ids: Vec<i64> = listar_enviados_pagina(&pool, e.admin, 1, &s)
        .await
        .unwrap()
        .itens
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

// Sub-área sem pai na fazenda A (como `responder_convite`).
async fn sub_area_da_fazenda(pool: &PgPool, e: &Empresa) -> i64 {
    um::<(i64,)>(
        pool,
        format!(
            "INSERT INTO app.sub_area (empresa_id, fazenda_id, pai_id, nome, nivel) \
             VALUES ({}, {}, NULL, 'Talhão', 1) RETURNING id",
            e.id, e.fazenda_a
        ),
    )
    .await
    .0
}

// Segura a linha do escopo (fazenda A) numa transação aberta, como `convidar_por_cpf` (0013) faz antes da trava consultiva.
async fn segurar_fazenda(
    e: &Empresa,
    pool: &PgPool,
) -> (sqlx::Transaction<'static, sqlx::Postgres>, i32) {
    let mut segurando = pool.begin().await.unwrap();
    exec(
        &mut *segurando,
        format!(
            "SELECT 1 FROM app.fazenda WHERE id = {} FOR NO KEY UPDATE",
            e.fazenda_a
        ),
    )
    .await;
    let pid = pid_da_conexao(&mut segurando).await;
    (segurando, pid)
}

// Arquivamento em curso: a transação que arquiva `tabela` (fazenda ou sub_area) fica aberta, sem commit, e segura a linha.
async fn arquivar_em_curso(
    pool: &PgPool,
    tabela: &str,
    id: i64,
    admin: i64,
) -> (sqlx::Transaction<'static, sqlx::Postgres>, i32) {
    let mut arquivando = pool.begin().await.unwrap();
    exec(
        &mut *arquivando,
        format!(
            "UPDATE app.{tabela} SET arquivada_em = now(), arquivada_por_id = {admin}, \
             arquivamento = gen_random_uuid() WHERE id = {id}"
        ),
    )
    .await;
    let pid = pid_da_conexao(&mut arquivando).await;
    (arquivando, pid)
}

// A função tem de esperar o arquivamento em curso; depois do commit, nega como inexistente.
async fn espera_e_nega_apos_arquivar(
    pool: &PgPool,
    arquivando: sqlx::Transaction<'static, sqlx::Postgres>,
    pid: i32,
    tarefa: tokio::task::JoinHandle<Result<(), E>>,
) {
    espera_trava(pool, pid, &tarefa).await;
    assert!(
        !tarefa.is_finished(),
        "a função tem de esperar o arquivamento em curso"
    );
    arquivando.commit().await.unwrap();
    assert!(matches!(tarefa.await.unwrap(), Err(E::NaoEncontrado)));
}

// Deadlock do cancelar: quem segura o escopo (como `convidar_por_cpf`) e depois grava o convite tem de passar. Com o
// convite travado antes do escopo, o cancelar espera o escopo com a linha do convite presa, e os dois se esperam.
#[tokio::test]
async fn cancelar_nao_entra_em_deadlock_com_quem_segura_o_escopo() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (_, c) = convite_de(&pool, e.admin, &e, tec, 560).await;
    let (mut segurando, pid) = segurar_fazenda(&e, &pool).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { cancelar(&pool2, admin, c, &s2).await });
    espera_trava(&pool, pid, &tarefa).await;
    let gravou = sqlx::query(sqlx::AssertSqlSafe(format!(
        "UPDATE app.convite SET expira_em = expira_em WHERE id = {c}"
    )))
    .execute(&mut *segurando)
    .await;
    assert!(
        gravou.is_ok(),
        "gravar o convite não pode dar deadlock: {gravou:?}"
    );
    segurando.commit().await.unwrap();
    tarefa
        .await
        .unwrap()
        .expect("cancela depois de soltar o escopo");
    assert!(cancelado(&pool, c).await);
}

// Deadlock do reenviar: quem segura o escopo e depois pede a trava consultiva do convidador tem de passar. Com a trava
// antes do escopo, o reenviar segura a trava e espera o escopo, e os dois se esperam.
#[tokio::test]
async fn reenviar_nao_entra_em_deadlock_com_quem_segura_o_escopo() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (_, c) = convite_de(&pool, e.admin, &e, tec, 590).await;
    ajustar(&pool, c, "enviado_em = now() - interval '2 minutes'").await;
    let (mut segurando, pid) = segurar_fazenda(&e, &pool).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { reenviar(&pool2, admin, c, &s2).await });
    espera_trava(&pool, pid, &tarefa).await;
    let trava = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT pg_advisory_xact_lock(5301, {}::integer)",
        e.admin
    )))
    .execute(&mut *segurando)
    .await;
    assert!(
        trava.is_ok(),
        "a trava do convidador não pode dar deadlock: {trava:?}"
    );
    segurando.commit().await.unwrap();
    tarefa
        .await
        .unwrap()
        .expect("reenvia depois de soltar o escopo");
    assert_eq!(envios(&pool, c).await, 2);
}

// Arquivamento de fazenda em curso: o cancelar espera o commit e nega. Sem o bloqueio da fazenda no cancelar, termina antes.
#[tokio::test]
async fn cancelar_espera_arquivamento_de_fazenda_em_curso_e_nega_depois() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (_, c) = convite_de(&pool, e.admin, &e, tec, 562).await;
    let (arquivando, pid) = arquivar_em_curso(&pool, "fazenda", e.fazenda_a, e.admin).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { cancelar(&pool2, admin, c, &s2).await.map(|_| ()) });
    espera_e_nega_apos_arquivar(&pool, arquivando, pid, tarefa).await;
    assert!(!cancelado(&pool, c).await, "escopo arquivado não cancela");
}

// Arquivamento de sub-área em curso: o cancelar espera o commit e nega. Sem o bloqueio da sub-área, termina antes.
#[tokio::test]
async fn cancelar_espera_arquivamento_de_sub_area_em_curso_e_nega_depois() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let sub = sub_area_da_fazenda(&pool, &e).await;
    let mut no_sub = esc(tec, &e, &[]);
    no_sub.sub_area_id = Some(sub);
    let (_, c) = pessoa_com_convite(&pool, e.admin, no_sub, 563).await;
    let (arquivando, pid) = arquivar_em_curso(&pool, "sub_area", sub, e.admin).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { cancelar(&pool2, admin, c, &s2).await.map(|_| ()) });
    espera_e_nega_apos_arquivar(&pool, arquivando, pid, tarefa).await;
    assert!(!cancelado(&pool, c).await, "escopo arquivado não cancela");
}

// Arquivamento de fazenda em curso: o reenviar espera o commit e nega, sem gastar envio.
#[tokio::test]
async fn reenviar_espera_arquivamento_de_fazenda_em_curso_e_nega_depois() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (_, c) = convite_de(&pool, e.admin, &e, tec, 564).await;
    ajustar(&pool, c, "enviado_em = now() - interval '2 minutes'").await;
    let (arquivando, pid) = arquivar_em_curso(&pool, "fazenda", e.fazenda_a, e.admin).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { reenviar(&pool2, admin, c, &s2).await.map(|_| ()) });
    espera_e_nega_apos_arquivar(&pool, arquivando, pid, tarefa).await;
    assert_eq!(
        envios(&pool, c).await,
        1,
        "escopo arquivado não gasta envio"
    );
}

// Arquivamento de sub-área em curso: o reenviar espera o commit e nega, sem gastar envio.
#[tokio::test]
async fn reenviar_espera_arquivamento_de_sub_area_em_curso_e_nega_depois() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let sub = sub_area_da_fazenda(&pool, &e).await;
    let mut no_sub = esc(tec, &e, &[]);
    no_sub.sub_area_id = Some(sub);
    let (_, c) = pessoa_com_convite(&pool, e.admin, no_sub, 565).await;
    ajustar(&pool, c, "enviado_em = now() - interval '2 minutes'").await;
    let (arquivando, pid) = arquivar_em_curso(&pool, "sub_area", sub, e.admin).await;
    let (pool2, s2, admin) = (pool.clone(), s.clone(), e.admin);
    let tarefa = tokio::spawn(async move { reenviar(&pool2, admin, c, &s2).await.map(|_| ()) });
    espera_e_nega_apos_arquivar(&pool, arquivando, pid, tarefa).await;
    assert_eq!(
        envios(&pool, c).await,
        1,
        "escopo arquivado não gasta envio"
    );
}
