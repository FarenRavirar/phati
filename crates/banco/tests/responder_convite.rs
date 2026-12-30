// Responder convite no banco (`banco::convite`, migração 0014): só a própria pessoa, valores gravados, D225, fim e
// categoria da autoridade, arquivamento, plataforma e inatividade, concessão igual, corridas, travas e auditoria.
// Dados sintéticos (common::banco). Cada regra tem o caso feliz ao lado.
mod common;

use banco::convite::{
    ErroConvidar, ErroResposta as E, Escopo, ResultadoAceite, aceitar, listar_recebidos, recusar,
};
use common::{Empresa, cargo_base, categoria, conceder, contar, convidador, convidar};
use common::{cpf, empresa, esc, exec, montar, nova_pessoa, pessoa_com_convite, segredo, um};
use sqlx::{AssertSqlSafe, PgPool};
use std::time::{Duration, Instant};

type Aceite = Result<ResultadoAceite, E>;

async fn sub_area(pool: &PgPool, e: &Empresa) -> i64 {
    let sql = format!(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, pai_id, nome, nivel) VALUES ({}, {}, NULL, 'Talhão', 1) RETURNING id",
        e.id, e.fazenda_a
    );
    um::<(i64,)>(pool, sql).await.0
}

async fn pessoa_convidada(
    pool: &PgPool,
    quem: i64,
    e: &Empresa,
    cargo: i64,
    n: u128,
) -> (i64, i64) {
    pessoa_com_convite(pool, quem, esc(cargo, e, &[]), n).await
}

async fn concessoes_da_pessoa(pool: &PgPool, pessoa: i64) -> i64 {
    contar(
        pool,
        "SELECT count(*) FROM app.concessao WHERE pessoa_id = $1",
        pessoa,
    )
    .await
}

async fn auditoria(pool: &PgPool, acao: &str, tipo: &str, alvo: i64, pessoa: i64) -> i64 {
    let sql = format!(
        "SELECT count(*) FROM app.evento_auditoria WHERE acao = '{acao}' AND alvo_tipo = '{tipo}' \
         AND alvo_id = {alvo} AND pessoa_id = {pessoa}"
    );
    um::<(i64,)>(pool, sql).await.0
}

async fn situacao_do_convite(pool: &PgPool, convite: i64) -> (bool, bool) {
    let sql = format!(
        "SELECT aceito_em IS NOT NULL, recusado_em IS NOT NULL FROM app.convite WHERE id = {convite}"
    );
    um(pool, sql).await
}

async fn tentar_aceite(pool: &PgPool, pessoa: i64, convite: i64) -> Aceite {
    aceitar(pool, pessoa, convite, &segredo(pool).await).await
}

fn arquivar_sql(tabela: &str, id: i64, quem: i64) -> String {
    format!(
        "UPDATE app.{tabela} SET arquivada_em = now(), arquivada_por_id = {quem}, \
         arquivamento = gen_random_uuid() WHERE id = {id}"
    )
}

// Espera até uma sessão ficar presa na trava de `pid` (pelo pid de quem a segura); falha se nunca ficar.
async fn espera(pool: &PgPool, pid: i32) {
    let limite = Instant::now() + Duration::from_secs(20);
    let sql =
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)))";
    while !sqlx::query_scalar::<_, bool>(sql)
        .bind(pid)
        .fetch_one(pool)
        .await
        .unwrap()
    {
        assert!(Instant::now() < limite, "nenhuma sessão esperou a trava");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

// Segura `sql` numa transação; o aceite espera nela (confirmado pelo pid) e roda depois do commit.
async fn aceitar_com_espera(pool: &PgPool, pessoa: i64, convite: i64, sql: String) -> Aceite {
    let mut segura = pool.begin().await.unwrap();
    exec(&mut *segura, sql).await;
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *segura)
        .await
        .unwrap();
    let p = pool.clone();
    let tarefa = tokio::spawn(async move { tentar_aceite(&p, pessoa, convite).await });
    espera(pool, pid).await;
    segura.commit().await.unwrap();
    tarefa.await.unwrap()
}

// --- Listagem, dono e respostas ----------------------------------------------------------------------------------

// Só os pendentes da própria pessoa aparecem: não os vencidos, aceitos, recusados ou cancelados. Convite alheio e
// inexistente: mesma resposta, nada muda. Sem contexto, a função não acha nada.
#[tokio::test]
async fn listar_e_responder_so_o_que_e_da_propria_pessoa() {
    let (pool, e, tec) = montar().await;
    let (eu, meu) = pessoa_convidada(&pool, e.admin, &e, tec, 401).await;
    let (dona, alheio) = pessoa_convidada(&pool, e.admin, &e, tec, 402).await;
    for (n, sql) in [
        (421, "expira_em = now() - interval '1 minute'"),
        (422, "recusado_em = now()"),
        (423, "cancelado_em = now()"),
    ] {
        let (_, c) = pessoa_convidada(&pool, e.admin, &e, tec, n).await;
        exec(
            &pool,
            format!("UPDATE app.convite SET pessoa_id = {eu}, {sql} WHERE id = {c}"),
        )
        .await;
    }
    let s = segredo(&pool).await;
    let lista = listar_recebidos(&pool, eu, &s).await.unwrap();
    assert_eq!(lista.iter().map(|c| c.id).collect::<Vec<_>>(), vec![meu]);
    assert!(lista[0].expira_em.ends_with('Z'), "{}", lista[0].expira_em);
    let intrusa = nova_pessoa(&pool, false, Some(&cpf(403))).await;
    let r_alheio = tentar_aceite(&pool, intrusa, alheio).await;
    let r_nada = tentar_aceite(&pool, intrusa, 999_999_999).await;
    assert!(matches!(r_alheio, Err(E::NaoEncontrado)), "{r_alheio:?}");
    assert_eq!(format!("{r_alheio:?}"), format!("{r_nada:?}"));
    assert!(matches!(
        recusar(&pool, intrusa, alheio, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert_eq!(
        (
            situacao_do_convite(&pool, alheio).await,
            concessoes_da_pessoa(&pool, dona).await
        ),
        ((false, false), 0)
    );
    let sem_contexto = sqlx::query("SELECT * FROM app.aceitar_convite(1)")
        .execute(&pool)
        .await;
    assert!(
        sem_contexto
            .unwrap_err()
            .to_string()
            .contains("convite_nao_encontrado")
    );
}

// --- Aceite: linha da concessão, auditoria, reaproveitamento -----------------------------------------------------

// Regressão: o fim do convite vence enquanto o aceite espera a trava da pessoa. Antes, o INSERT batia no CHECK e virava
// erro de banco (500 na API); agora o prazo é revalidado depois das travas e recusa como `Vencido`.
#[tokio::test]
async fn fim_que_vence_durante_a_espera_da_trava_recusa_como_vencido() {
    let (pool, e, tec) = montar().await;
    let (p, c) = pessoa_convidada(&pool, e.admin, &e, tec, 412).await;
    exec(
        &pool,
        format!(
            "UPDATE app.convite SET inicio = clock_timestamp(), fim = clock_timestamp() + interval '1 second' WHERE id = {c}"
        ),
    )
    .await;
    let mut segura = pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM app.pessoa WHERE id = ANY (ARRAY[$1, $2]) ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(p)
    .bind(e.admin)
    .execute(&mut *segura)
    .await
    .unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *segura)
        .await
        .unwrap();
    let p2 = pool.clone();
    let tarefa = tokio::spawn(async move { tentar_aceite(&p2, p, c).await });
    espera(&pool, pid).await;
    tokio::time::sleep(Duration::from_millis(1200)).await;
    segura.commit().await.unwrap();
    let r = tarefa.await.unwrap();
    assert!(
        matches!(r, Err(E::Vencido)),
        "fim vencido na espera do aceite vira convite_vencido: {r:?}"
    );
    assert_eq!(concessoes_da_pessoa(&pool, p).await, 0, "nada gravado");
}

// A concessão é a linha do convite (cargo, empresa, fazenda, sub-área, início, fim, categoria), e a categoria
// renomeada depois não muda nada. A auditoria: convite_aceito em nome de quem aceita, concessao_criada em nome de
// quem convidou.
#[tokio::test]
async fn aceite_grava_a_linha_do_convite_e_audita_com_o_convidante() {
    let (pool, e, tec) = montar().await;
    let cat = categoria(&pool, e.id, "Dado pessoal").await;
    let sub = sub_area(&pool, &e).await;
    let cats = [cat];
    let escopo = Escopo {
        sub_area_id: Some(sub),
        inicio: Some("2027-01-01T00:00:00Z"),
        fim: Some("2999-01-01T00:00:00Z"),
        ..esc(tec, &e, &cats)
    };
    let (p, c) = pessoa_com_convite(&pool, e.admin, escopo, 405).await;
    exec(
        &pool,
        format!("UPDATE app.categoria_dado SET nome = 'Renomeada' WHERE id = {cat}"),
    )
    .await;
    let r = tentar_aceite(&pool, p, c).await.expect("aceite");
    assert!(r.criada);
    let sql = format!(
        "SELECT c.cargo_id, c.empresa_id, c.fazenda_id, c.sub_area_id, c.inicio = '2027-01-01T00:00:00Z'::timestamptz, \
         c.fim = '2999-01-01T00:00:00Z'::timestamptz, c.concedida_por_id, \
         (SELECT count(*) FROM app.concessao_categoria cc WHERE cc.concessao_id = c.id) \
         FROM app.concessao c WHERE c.id = {}",
        r.concessao
    );
    let linha: (i64, i64, i64, i64, bool, bool, i64, i64) = um(&pool, sql).await;
    assert_eq!(linha, (tec, e.id, e.fazenda_a, sub, true, true, e.admin, 1));
    assert_eq!(situacao_do_convite(&pool, c).await, (true, false));
    assert_eq!(auditoria(&pool, "convite_aceito", "Convite", c, p).await, 1);
    assert_eq!(
        auditoria(&pool, "concessao_criada", "Concessao", r.concessao, e.admin).await,
        1
    );
}

// Duplo clique: uma concessão só, e o outro aceite recebe `convite_encerrado`.
#[tokio::test]
async fn aceites_simultaneos_criam_uma_concessao_so() {
    let (pool, e, tec) = montar().await;
    let (p, c) = pessoa_convidada(&pool, e.admin, &e, tec, 406).await;
    let s = segredo(&pool).await;
    let (a, b) = tokio::join!(aceitar(&pool, p, c, &s), aceitar(&pool, p, c, &s));
    assert_eq!(
        [a.is_ok(), b.is_ok()].iter().filter(|ok| **ok).count(),
        1,
        "um aceite passa"
    );
    let perdedor = if a.is_err() { a } else { b };
    assert!(matches!(perdedor, Err(E::Encerrado)), "{perdedor:?}");
    assert_eq!(concessoes_da_pessoa(&pool, p).await, 1);
}

// Concessão igual já existente: reaproveita, sem segunda linha e sem concessão auditada.
#[tokio::test]
async fn concessao_igual_e_reaproveitada_sem_segunda_linha() {
    let (pool, e, tec) = montar().await;
    let (p, c) = pessoa_convidada(&pool, e.admin, &e, tec, 407).await;
    conceder(&pool, p, tec, e.id, Some(e.fazenda_a), &[]).await;
    let r = tentar_aceite(&pool, p, c).await.expect("aceite");
    assert!(!r.criada);
    assert_eq!(concessoes_da_pessoa(&pool, p).await, 1);
    assert_eq!(auditoria(&pool, "convite_aceito", "Convite", c, p).await, 1);
}

// Cargo que virou Curador depois do envio, com categoria no convite: recusa, como o gatilho do Django.
#[tokio::test]
async fn cargo_que_virou_curador_recusa_convite_com_categoria() {
    let (pool, e, tec) = montar().await;
    let cat = categoria(&pool, e.id, "Dado pessoal").await;
    let (p, c) = pessoa_com_convite(&pool, e.admin, esc(tec, &e, &[cat]), 413).await;
    exec(
        &pool,
        format!("UPDATE app.cargo SET base = 'curador' WHERE id = {tec}"),
    )
    .await;
    assert!(matches!(
        tentar_aceite(&pool, p, c).await,
        Err(E::CategoriaIncompativel)
    ));
    assert_eq!(concessoes_da_pessoa(&pool, p).await, 0);
}

// --- Estados finais e prazo ---------------------------------------------------------------------------------------

// Recusado, cancelado e aceito não respondem de novo; a recusa grava a auditoria.
#[tokio::test]
async fn recusado_cancelado_e_aceito_nao_respondem_de_novo() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let (p, c) = pessoa_convidada(&pool, e.admin, &e, tec, 408).await;
    recusar(&pool, p, c, &s).await.expect("recusa");
    assert_eq!(
        auditoria(&pool, "convite_recusado", "Convite", c, p).await,
        1
    );
    assert!(matches!(
        tentar_aceite(&pool, p, c).await,
        Err(E::Encerrado)
    ));
    assert!(matches!(recusar(&pool, p, c, &s).await, Err(E::Encerrado)));
    let (p2, c2) = pessoa_convidada(&pool, e.admin, &e, tec, 409).await;
    exec(
        &pool,
        format!("UPDATE app.convite SET cancelado_em = now() WHERE id = {c2}"),
    )
    .await;
    assert!(matches!(
        tentar_aceite(&pool, p2, c2).await,
        Err(E::Encerrado)
    ));
    assert!(matches!(
        recusar(&pool, p2, c2, &s).await,
        Err(E::Encerrado)
    ));
    let (p3, c3) = pessoa_convidada(&pool, e.admin, &e, tec, 414).await;
    tentar_aceite(&pool, p3, c3).await.expect("aceite");
    assert!(matches!(
        recusar(&pool, p3, c3, &s).await,
        Err(E::Encerrado)
    ));
    assert_eq!(concessoes_da_pessoa(&pool, p2).await, 0);
}

// Vencido por prazo (`expira_em`) ou por período já terminado (`fim`): recusa, sem concessão.
#[tokio::test]
async fn vencido_por_prazo_ou_por_periodo_e_recusado() {
    let (pool, e, tec) = montar().await;
    let (p, prazo) = pessoa_convidada(&pool, e.admin, &e, tec, 410).await;
    exec(
        &pool,
        format!(
            "UPDATE app.convite SET expira_em = now() - interval '1 minute' WHERE id = {prazo}"
        ),
    )
    .await;
    assert!(matches!(
        tentar_aceite(&pool, p, prazo).await,
        Err(E::Vencido)
    ));
    let (p2, periodo) = pessoa_convidada(&pool, e.admin, &e, tec, 411).await;
    let sql = format!(
        "UPDATE app.convite SET inicio = now() - interval '2 days', fim = now() - interval '1 day' WHERE id = {periodo}"
    );
    exec(&pool, sql).await;
    assert!(matches!(
        tentar_aceite(&pool, p2, periodo).await,
        Err(E::Vencido)
    ));
    assert_eq!(
        concessoes_da_pessoa(&pool, p).await + concessoes_da_pessoa(&pool, p2).await,
        0
    );
}

// --- Autoridade de quem convidou -------------------------------------------------------------------------------

// D225: quem convidou perdeu o poder de conceder. O aceite recusa e o convite segue pendente.
#[tokio::test]
async fn convidador_sem_autoridade_recusa_no_aceite() {
    let (pool, e, tec) = montar().await;
    let curador = convidador(&pool, &e, "curador").await;
    let (p, c) = pessoa_convidada(&pool, curador, &e, tec, 412).await;
    exec(
        &pool,
        format!("UPDATE app.concessao SET revogada_em = now() WHERE pessoa_id = {curador}"),
    )
    .await;
    assert!(matches!(
        tentar_aceite(&pool, p, c).await,
        Err(E::SemAutoridade)
    ));
    assert_eq!(situacao_do_convite(&pool, c).await, (false, false));
    assert_eq!(concessoes_da_pessoa(&pool, p).await, 0);
}

// No aceite, a autoridade do convidante confere o fim do próprio acesso e a categoria que concede (com os valores
// gravados no convite). Um e outro recusam, sem concessão.
#[tokio::test]
async fn autoridade_do_convidante_confere_fim_e_categoria_do_convite() {
    let (pool, e, tec) = montar().await;
    let cat = categoria(&pool, e.id, "Dado pessoal").await;
    let usuario = cargo_base(&pool, e.id, "usuario").await;
    // Técnico de base não convida: o teste dá a permissão ao cargo técnico, só nesta empresa de teste.
    let perm = "INSERT INTO app.cargo_permissao (cargo_id, permissao_id) SELECT {tec}, id FROM app.permissao WHERE chave = 'convidar_pessoa'";
    exec(&pool, perm.replace("{tec}", &tec.to_string())).await;
    let fim = Some("2999-01-01T00:00:00Z");
    let t1 = nova_pessoa(&pool, false, None).await;
    conceder(&pool, t1, tec, e.id, Some(e.fazenda_a), &[]).await;
    let t2 = nova_pessoa(&pool, false, None).await;
    conceder(&pool, t2, tec, e.id, Some(e.fazenda_a), &[cat]).await;
    let (p1, c1) = pessoa_com_convite(
        &pool,
        t1,
        Escopo {
            fim,
            ..esc(usuario, &e, &[])
        },
        433,
    )
    .await;
    let (p2, c2) = pessoa_com_convite(
        &pool,
        t2,
        Escopo {
            fim,
            ..esc(usuario, &e, &[cat])
        },
        434,
    )
    .await;
    exec(
        &pool,
        format!("UPDATE app.concessao SET fim = now() + interval '1 day' WHERE pessoa_id = {t1}"),
    )
    .await;
    exec(&pool, format!("DELETE FROM app.concessao_categoria WHERE concessao_id IN (SELECT id FROM app.concessao WHERE pessoa_id = {t2})")).await;
    assert!(
        matches!(tentar_aceite(&pool, p1, c1).await, Err(E::SemAutoridade)),
        "fim do convidante"
    );
    assert!(
        matches!(tentar_aceite(&pool, p2, c2).await, Err(E::SemAutoridade)),
        "categoria do convidante"
    );
    assert_eq!(
        concessoes_da_pessoa(&pool, p1).await + concessoes_da_pessoa(&pool, p2).await,
        0
    );
}

// Plataforma convida e a pessoa aceita. Convidante inativo não convida e não aceita por ninguém. Pessoa inativa com
// sessão aberta não lista, não aceita e não recusa o próprio convite: lista vazia e a mesma resposta do inexistente.
#[tokio::test]
async fn plataforma_convida_e_inativo_nao_convida_nem_aceita() {
    let (pool, e, tec) = montar().await;
    let plataforma = nova_pessoa(&pool, true, None).await;
    let (p, c) = pessoa_convidada(&pool, plataforma, &e, tec, 424).await;
    assert!(
        tentar_aceite(&pool, p, c)
            .await
            .expect("plataforma convida")
            .criada
    );
    let curador = convidador(&pool, &e, "curador").await;
    let (p2, c2) = pessoa_convidada(&pool, curador, &e, tec, 425).await;
    exec(
        &pool,
        format!("UPDATE app.pessoa SET ativo = false WHERE id = {curador}"),
    )
    .await;
    let nova = esc(tec, &e, &[]);
    let novo = convidar(&pool, curador, &nova, &cpf(426)).await;
    assert!(matches!(novo, Err(ErroConvidar::SemAutoridade)), "{novo:?}");
    assert!(matches!(
        tentar_aceite(&pool, p2, c2).await,
        Err(E::SemAutoridade)
    ));
    assert_eq!(concessoes_da_pessoa(&pool, p2).await, 0);
    let s = segredo(&pool).await;
    let (inativa, c4) = pessoa_convidada(&pool, e.admin, &e, tec, 435).await;
    exec(
        &pool,
        format!("UPDATE app.pessoa SET ativo = false WHERE id = {inativa}"),
    )
    .await;
    assert!(
        listar_recebidos(&pool, inativa, &s)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(matches!(
        tentar_aceite(&pool, inativa, c4).await,
        Err(E::NaoEncontrado)
    ));
    assert!(matches!(
        recusar(&pool, inativa, c4, &s).await,
        Err(E::NaoEncontrado)
    ));
    assert_eq!(situacao_do_convite(&pool, c4).await, (false, false));
    assert_eq!(concessoes_da_pessoa(&pool, inativa).await, 0);
}

// Decisão de 2026-12-17: categoria arquivada depois do convite recusa o aceite; fazenda arquivada, sem autoridade.
#[tokio::test]
async fn categoria_ou_fazenda_arquivada_depois_do_convite_recusa_o_aceite() {
    let (pool, e, tec) = montar().await;
    let cat = categoria(&pool, e.id, "Dado pessoal").await;
    let (p, c) = pessoa_com_convite(&pool, e.admin, esc(tec, &e, &[cat]), 415).await;
    exec(&pool, arquivar_sql("categoria_dado", cat, e.admin)).await;
    assert!(matches!(
        tentar_aceite(&pool, p, c).await,
        Err(E::CategoriaArquivada)
    ));
    assert_eq!(concessoes_da_pessoa(&pool, p).await, 0);
    let (p2, c2) = pessoa_convidada(&pool, e.admin, &e, tec, 416).await;
    exec(&pool, arquivar_sql("fazenda", e.fazenda_a, e.admin)).await;
    assert!(matches!(
        tentar_aceite(&pool, p2, c2).await,
        Err(E::SemAutoridade)
    ));
    assert_eq!(concessoes_da_pessoa(&pool, p2).await, 0);
}

// --- Corridas e travas: o aceite espera a outra transação, com o pid de quem segura confirmado -------------------

// Cancelamento, arquivamento e revogação em curso: o aceite espera e vê a situação que a outra transação gravou.
#[tokio::test]
async fn aceite_espera_cancelamento_arquivamento_e_revogacao_em_curso() {
    let (pool, e, tec) = montar().await;
    let curador = convidador(&pool, &e, "curador").await;
    let (p1, c1) = pessoa_convidada(&pool, e.admin, &e, tec, 417).await;
    let (p2, c2) = pessoa_convidada(&pool, e.admin, &e, tec, 418).await;
    let (p3, c3) = pessoa_convidada(&pool, curador, &e, tec, 419).await;
    let cancela = format!("UPDATE app.convite SET cancelado_em = now() WHERE id = {c1}");
    assert!(matches!(
        aceitar_com_espera(&pool, p1, c1, cancela).await,
        Err(E::Encerrado)
    ));
    let revoga = format!(
        "SELECT id FROM app.pessoa WHERE id = {curador} FOR NO KEY UPDATE; \
         UPDATE app.concessao SET revogada_em = now() WHERE pessoa_id = {curador};"
    );
    assert!(matches!(
        aceitar_com_espera(&pool, p3, c3, revoga).await,
        Err(E::SemAutoridade)
    ));
    // Arquivamento por último: a fazenda arquivada mudaria a resposta de todos os outros.
    let arquivar = arquivar_sql("fazenda", e.fazenda_a, e.admin);
    assert!(matches!(
        aceitar_com_espera(&pool, p2, c2, arquivar).await,
        Err(E::SemAutoridade)
    ));
}

// Travas do aceite, uma por vez: a categoria, a empresa e a sub-área arquivadas em curso, e o cargo em edição, fazem
// o aceite esperar. Cargo em edição (trava compartilhada do cargo) só se prova pela espera: o resultado é o mesmo.
#[tokio::test]
async fn travas_de_categoria_cargo_empresa_e_subarea_esperam_a_gravacao() {
    let (pool, e, tec) = montar().await;
    let cat = categoria(&pool, e.id, "Dado pessoal").await;
    let sub = sub_area(&pool, &e).await;
    let (p, c) = pessoa_com_convite(&pool, e.admin, esc(tec, &e, &[cat]), 427).await;
    let r = aceitar_com_espera(&pool, p, c, arquivar_sql("categoria_dado", cat, e.admin)).await;
    assert!(matches!(r, Err(E::CategoriaArquivada)), "categoria: {r:?}");
    let (p, c) = pessoa_com_convite(
        &pool,
        e.admin,
        Escopo {
            sub_area_id: Some(sub),
            ..esc(tec, &e, &[])
        },
        428,
    )
    .await;
    let r = aceitar_com_espera(&pool, p, c, arquivar_sql("sub_area", sub, e.admin)).await;
    assert!(matches!(r, Err(E::SemAutoridade)), "sub-área: {r:?}");
    let (p, c) = pessoa_convidada(&pool, e.admin, &e, tec, 429).await;
    let cargo = format!(
        "SELECT pg_advisory_xact_lock((49344::bigint << 32) | ({tec} & 4294967295::bigint))"
    );
    let r = aceitar_com_espera(&pool, p, c, cargo).await;
    assert!(
        r.is_ok(),
        "cargo em edição: o aceite espera e depois segue: {r:?}"
    );
    // Convite de escopo da empresa inteira: o aceite trava a linha da empresa (sem fazenda).
    let (p, c) = pessoa_com_convite(
        &pool,
        e.admin,
        Escopo {
            fazenda_id: None,
            ..esc(tec, &e, &[])
        },
        430,
    )
    .await;
    let r = aceitar_com_espera(&pool, p, c, arquivar_sql("empresa", e.id, e.admin)).await;
    assert!(matches!(r, Err(E::SemAutoridade)), "empresa: {r:?}");
}

// Ordem das travas: as duas pessoas por id crescente. Com a de menor id presa noutra transação, o aceite ainda não
// travou a de maior id (um NOWAIT nela passa). Ordem invertida travaria a maior primeiro.
#[tokio::test]
async fn aceite_trava_as_pessoas_por_id_crescente() {
    let (pool, e, tec) = montar().await;
    let curador = convidador(&pool, &e, "curador").await;
    let (p, c) = pessoa_convidada(&pool, curador, &e, tec, 431).await;
    let (baixa, alta) = (p.min(curador), p.max(curador));
    let mut segura = pool.begin().await.unwrap();
    exec(
        &mut *segura,
        format!("SELECT id FROM app.pessoa WHERE id = {baixa} FOR NO KEY UPDATE"),
    )
    .await;
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *segura)
        .await
        .unwrap();
    let p2 = pool.clone();
    let tarefa = tokio::spawn(async move { tentar_aceite(&p2, p, c).await });
    espera(&pool, pid).await;
    let mut sonda = pool.begin().await.unwrap();
    let nowait = format!("SELECT id FROM app.pessoa WHERE id = {alta} FOR NO KEY UPDATE NOWAIT");
    let livre = sqlx::raw_sql(AssertSqlSafe(nowait))
        .execute(&mut *sonda)
        .await
        .is_ok();
    sonda.rollback().await.unwrap();
    assert!(
        livre,
        "o aceite travou a pessoa de maior id antes da de menor"
    );
    segura.commit().await.unwrap();
    assert!(tarefa.await.unwrap().is_ok());
}

// Relógio depois da trava: a concessão idêntica gravada enquanto o aceite espera a trava da pessoa é reaproveitada.
// Com `now()` (início da transação, como na 0014), o aceite veria o `inicio` gravado como futuro e duplicaria; com
// `clock_timestamp()` (redefinido na 0023, depois das travas), acha a linha e devolve `criada = false`.
#[tokio::test]
async fn aceite_nao_duplica_concessao_gravada_enquanto_espera_a_trava() {
    let (pool, e, tec) = montar().await;
    let (p, c) = pessoa_convidada(&pool, e.admin, &e, tec, 433).await;
    let mut segura = pool.begin().await.unwrap();
    exec(
        &mut *segura,
        format!("SELECT 1 FROM app.pessoa WHERE id = {p} FOR NO KEY UPDATE"),
    )
    .await;
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *segura)
        .await
        .unwrap();
    let p2 = pool.clone();
    let tarefa = tokio::spawn(async move { tentar_aceite(&p2, p, c).await });
    espera(&pool, pid).await;
    // Garante que o relógio da gravação fique depois do início da transação do aceite.
    tokio::time::sleep(Duration::from_millis(50)).await;
    let existente: i64 = sqlx::query_scalar(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, inicio, concedida_por_id)
         VALUES ($1, $2, $3, $4, clock_timestamp(), $5) RETURNING id",
    )
    .bind(p)
    .bind(e.id)
    .bind(e.fazenda_a)
    .bind(tec)
    .bind(e.admin)
    .fetch_one(&mut *segura)
    .await
    .unwrap();
    segura.commit().await.unwrap();
    let r = tarefa.await.unwrap().expect("aceite depois da trava");
    assert!(!r.criada, "reaproveita a concessão gravada na espera");
    assert_eq!(r.concessao, existente);
    assert_eq!(concessoes_da_pessoa(&pool, p).await, 1, "uma concessão só");
}

// Falha na auditoria no meio do aceite desfaz o aceite inteiro. Banco próprio: o trigger é DDL e não toca o banco
// compartilhado. A falha vem só de `convite_aceito`.
#[tokio::test]
async fn falha_da_auditoria_desfaz_o_aceite() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida");
    let nome = format!("resp_aud_{}", std::process::id());
    common::criar_banco(&base, &nome).await;
    let pool = banco::conectar(&common::url_com_banco(&base, &nome))
        .await
        .unwrap();
    common::provisionar_papeis(&pool).await;
    banco::migrar(&pool).await.unwrap();
    let seed = "INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING";
    exec(&pool, seed.into()).await;
    let e = empresa(&pool).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let (p, c) = pessoa_convidada(&pool, e.admin, &e, tec, 432).await;
    let trigger = "CREATE FUNCTION app.falha_auditoria_do_aceite() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN IF NEW.acao = 'convite_aceito' THEN RAISE EXCEPTION 'falha de teste'; END IF; RETURN NEW; END $$;
         CREATE TRIGGER falha_auditoria_do_aceite BEFORE INSERT ON app.evento_auditoria
           FOR EACH ROW EXECUTE FUNCTION app.falha_auditoria_do_aceite();";
    exec(&pool, trigger.into()).await;
    let r = tentar_aceite(&pool, p, c).await;
    assert!(matches!(r, Err(E::Banco(_))), "{r:?}");
    assert_eq!(
        situacao_do_convite(&pool, c).await,
        (false, false),
        "convite segue aberto"
    );
    assert_eq!(
        concessoes_da_pessoa(&pool, p).await,
        0,
        "nenhuma concessão sem auditoria"
    );
    pool.close().await;
    common::limpar_banco(&base, &nome).await;
}
