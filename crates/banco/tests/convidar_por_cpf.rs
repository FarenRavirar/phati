// Convite por CPF no banco (`banco::convite`, `app.pode_convidar`, `app.convidar_por_cpf`): autoridade, escopo, cargo,
// permissão, delegável, nível, fim, categoria, limites, período, corridas, auditoria e colisão de CPF. Dados sintéticos;
// banco descartável (common::banco). Cada regra negada tem o caso feliz ao lado.
mod common;

use banco::convite::{ErroConvidar, Escopo, Situacao};
use common::{
    Empresa, base_cpf, cargo_base, cargo_proprio, categoria, conceder, conceder_base, contar,
    convidador, convidar, cpf_de, empresa, escopo, nanos, nova_pessoa, pessoas_do_cpf, pode,
};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgPool};
use std::time::{Duration, Instant};

// Banco, empresa com titular Administrador, um Curador de fazenda e o cargo Técnico de base.
async fn montar() -> (PgPool, Empresa, i64, i64) {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let curador = convidador(&pool, &e, "curador").await;
    let tecnico = cargo_base(&pool, e.id, "tecnico").await;
    (pool, e, curador, tecnico)
}

// Recusa de autoridade (`SemAutoridade`), com o rótulo do caso na mensagem.
fn nega<T: std::fmt::Debug>(r: &Result<T, ErroConvidar>, rotulo: &str) {
    assert!(
        matches!(r, Err(ErroConvidar::SemAutoridade)),
        "{rotulo}: {r:?}"
    );
}

// Convites de uma pessoa, pendentes ou não.
async fn convites_de(pool: &PgPool, pessoa: i64) -> i64 {
    contar(
        pool,
        "SELECT count(*) FROM app.convite WHERE pessoa_id = $1",
        pessoa,
    )
    .await
}

// Id do convite gravado; falha se a situação não for de convite.
fn id_do_convite(r: &banco::convite::ResultadoConvite) -> i64 {
    match r.situacao {
        Situacao::Convite { convite, .. } => convite,
        ref outra => panic!("devia gravar convite: {outra:?}"),
    }
}

// CPF sintético do teste: a base é sorteada uma vez por processo, então o mesmo `n` dá o mesmo CPF em todo o teste.
fn cpf(n: u128) -> String {
    static BASE: std::sync::OnceLock<u128> = std::sync::OnceLock::new();
    cpf_de(*BASE.get_or_init(base_cpf), n)
}

// Pedido com o escopo de fazenda inteira, sem categoria e sem período.
fn esc_fazenda(cargo: i64, e: &Empresa) -> Escopo<'static> {
    escopo_de(cargo, e, Some(e.fazenda_a), None)
}

// Escopo de fazenda, ou de sub-área dentro dela.
fn escopo_de(cargo: i64, e: &Empresa, fazenda: Option<i64>, sub: Option<i64>) -> Escopo<'static> {
    Escopo {
        cargo_id: cargo,
        empresa_id: e.id,
        fazenda_id: fazenda,
        sub_area_id: sub,
        inicio: None,
        fim: None,
        categorias: &[],
    }
}

// Sub-área de `fazenda` (raiz se `pai` for None). O nível sai do pai, como no seed.
async fn sub_area(pool: &PgPool, empresa: i64, fazenda: i64, pai: Option<i64>, nome: &str) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, pai_id, nome, nivel)
         VALUES ($1, $2, $3, $4, COALESCE((SELECT nivel + 1 FROM app.sub_area WHERE id = $3), 1)) RETURNING id",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(pai)
    .bind(nome)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Arquiva com as três colunas coerentes (a restrição do banco exige as três).
fn sql_arquivar(tabela: &'static str) -> AssertSqlSafe<String> {
    AssertSqlSafe(format!(
        "UPDATE app.{tabela} SET arquivada_em = now(), arquivada_por_id = $2, arquivamento = gen_random_uuid() WHERE id = $1"
    ))
}

// Concessão de `cargo` na fazenda (e na sub-área, se houver). `prazo` = (início, fim, revogada), intervalos SQL
// relativos a agora; fim None é aberto.
async fn conceder_com_prazo(
    pool: &PgPool,
    pessoa: i64,
    cargo: i64,
    e: &Empresa,
    sub: Option<i64>,
    prazo: (&str, Option<&str>, bool),
) {
    let (inicio, fim, revogada) = prazo;
    sqlx::query(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id, inicio, fim, revogada_em)
         VALUES ($1, $2, $3, $4, $5, now() + $6::text::interval,
                 CASE WHEN $7::text IS NULL THEN NULL ELSE now() + $7::text::interval END,
                 CASE WHEN $8 THEN now() ELSE NULL END)",
    )
    .bind(pessoa)
    .bind(e.id)
    .bind(e.fazenda_a)
    .bind(sub)
    .bind(cargo)
    .bind(inicio)
    .bind(fim)
    .bind(revogada)
    .execute(pool)
    .await
    .unwrap();
}

// Consultas de espera: a primeira vê se alguma sessão está bloqueada pelo `pid`; a segunda, se o próprio `pid` está.
const BLOQUEOU_O_PID: &str =
    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))";
const PID_ESTA_BLOQUEADO: &str = "SELECT cardinality(pg_blocking_pids($1)) > 0";

// Espera até `sql` dar verdadeiro para `pid`, ou até `tarefa` acabar (aí o teste reprova pelo resultado).
async fn esperar_bloqueio<T>(
    pool: &PgPool,
    sql: &'static str,
    pid: i32,
    tarefa: &tokio::task::JoinHandle<T>,
) {
    let limite = Instant::now() + Duration::from_secs(20);
    loop {
        let bloqueado: bool = sqlx::query_scalar(sql)
            .bind(pid)
            .fetch_one(pool)
            .await
            .unwrap();
        if bloqueado || tarefa.is_finished() {
            return;
        }
        assert!(Instant::now() < limite, "nenhuma espera pelo backend {pid}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn pid_da_sessao(conexao: &mut sqlx::PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(conexao)
        .await
        .unwrap()
}

// Convites recentes de quem convida, inseridos direto: enchem a cota de 50 por hora.
async fn preencher_cota(pool: &PgPool, quem: i64, empresa: i64, cargo: i64, quantidade: i64) {
    sqlx::query(
        "INSERT INTO app.convite (pessoa_id, convidado_por_id, cargo_id, empresa_id, empresa_nome, cargo_nome, expira_em)
         SELECT $1, $1, $2, $3, 'Empresa', 'Cargo', now() + interval '7 days' FROM generate_series(1, $4)",
    )
    .bind(quem)
    .bind(cargo)
    .bind(empresa)
    .bind(quantidade)
    .execute(pool)
    .await
    .unwrap();
}

// Cria uma categoria ativa da empresa, para a troca de categoria num pendente.
async fn categoria_nova(pool: &PgPool, empresa: i64, nome: &str) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, $2) RETURNING id",
    )
    .bind(empresa)
    .bind(nome)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Reenvio com categoria diferente herda o intervalo de 60 s: o envio anterior volta no passado para liberar a troca.
async fn voltar_envio(pool: &PgPool, convite: i64) {
    sqlx::query("UPDATE app.convite SET enviado_em = now() - interval '1 hour' WHERE id = $1")
        .bind(convite)
        .execute(pool)
        .await
        .unwrap();
}

// --- Gravação e convite ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn cpf_novo_cria_pessoa_sem_senha_com_link_de_24_h_e_concessao() {
    let (pool, e, curador, tecnico) = montar().await;
    let r = convidar(
        &pool,
        curador,
        &escopo(tecnico, e.id, e.fazenda_a, &[]),
        &cpf(2),
    )
    .await
    .expect("convida");
    assert!(matches!(r.situacao, Situacao::Nova { .. }));
    let (deve_trocar, sem_senha, sem_validade_de_senha): (bool, bool, bool) = sqlx::query_as(
        "SELECT deve_trocar_senha, senha_hash = '', senha_temporaria_ate IS NULL FROM app.pessoa WHERE id = $1",
    )
    .bind(r.pessoa_id())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(deve_trocar, "troca obrigatória");
    assert!(
        sem_senha,
        "senha_hash vazio: a pessoa não entra antes do link"
    );
    assert!(sem_validade_de_senha, "sem senha temporária com validade");
    let horas: f64 = sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM (expira_em - now()))::float8 / 3600 FROM app.pedido_redefinicao
          WHERE pessoa_id = $1 AND finalidade = 'criacao'",
    )
    .bind(r.pessoa_id())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        (23.99..=24.01).contains(&horas),
        "link de 24 h, medido {horas}"
    );
    assert_eq!(
        contar(
            &pool,
            "SELECT count(*) FROM app.concessao WHERE pessoa_id = $1",
            r.pessoa_id()
        )
        .await,
        1
    );
    assert_eq!(convites_de(&pool, r.pessoa_id()).await, 0);
}

#[tokio::test]
async fn cpf_existente_grava_convite_de_7_dias_sem_concessao_e_repetido_nao_empilha() {
    let (pool, e, curador, tecnico) = montar().await;
    let pessoa = nova_pessoa(&pool, false, Some(&cpf(3))).await;
    let esc = escopo(tecnico, e.id, e.fazenda_a, &[]);
    let r = convidar(&pool, curador, &esc, &cpf(3))
        .await
        .expect("convite");
    assert!(matches!(r.situacao, Situacao::Convite { .. }));
    assert_eq!(
        contar(
            &pool,
            "SELECT count(*) FROM app.concessao WHERE pessoa_id = $1",
            pessoa
        )
        .await,
        0
    );
    let dias: f64 = sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM (expira_em - criado_em))::float8 / 86400 FROM app.convite WHERE pessoa_id = $1",
    )
    .bind(pessoa)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(dias, 7.0);
    assert_eq!(r.destino_email.as_deref(), Some("pessoa@exemplo.test"));

    let repetido = convidar(&pool, curador, &esc, &cpf(3))
        .await
        .expect("repetido");
    assert!(matches!(repetido.situacao, Situacao::Repetido { .. }));
    assert_eq!(convites_de(&pool, pessoa).await, 1);
    assert!(
        repetido.destino_email.is_none(),
        "repetido não manda e-mail"
    );

    // Já tem o acesso exato: nada a convidar.
    let com_acesso = nova_pessoa(&pool, false, Some(&cpf(4))).await;
    conceder_base(&pool, com_acesso, "tecnico", e.id, e.fazenda_a).await;
    let ja = convidar(&pool, curador, &esc, &cpf(4))
        .await
        .expect("já tem");
    assert!(matches!(ja.situacao, Situacao::JaTem { .. }));
    assert_eq!(convites_de(&pool, com_acesso).await, 0);
}

#[tokio::test]
async fn novo_periodo_substitui_so_apos_60_s_e_teto_de_4_envios() {
    let (pool, e, curador, tecnico) = montar().await;
    let pessoa = nova_pessoa(&pool, false, Some(&cpf(5))).await;
    let esc = escopo(tecnico, e.id, e.fazenda_a, &[]);
    convidar(&pool, curador, &esc, &cpf(5))
        .await
        .expect("inicial");
    let primeiro = contar(
        &pool,
        "SELECT max(id) FROM app.convite WHERE pessoa_id = $1",
        pessoa,
    )
    .await;
    let com_fim = Escopo {
        fim: Some("2999-01-01T00:00:00Z"),
        ..esc
    };
    let ajustar = |segundos: f64| {
        sqlx::query(
            "UPDATE app.convite SET enviado_em = now() - make_interval(secs => $2) WHERE id = $1",
        )
        .bind(primeiro)
        .bind(segundos)
        .execute(&pool)
    };

    ajustar(59.0).await.unwrap();
    let cedo = convidar(&pool, curador, &com_fim, &cpf(5)).await;
    assert!(
        matches!(cedo, Err(ErroConvidar::ReenvioCedo)),
        "59 s: {cedo:?}"
    );
    ajustar(60.0).await.unwrap();
    let r = convidar(&pool, curador, &com_fim, &cpf(5))
        .await
        .expect("60 s passam");
    assert_eq!(r.substituidos, vec![primeiro]);

    // Quatro envios: recusa o quinto, mesmo com o intervalo cumprido.
    sqlx::query("UPDATE app.convite SET envios = 4, enviado_em = now() - interval '1 hour' WHERE pessoa_id = $1 AND cancelado_em IS NULL")
        .bind(pessoa)
        .execute(&pool)
        .await
        .unwrap();
    let com_fim_2 = Escopo {
        fim: Some("2999-03-01T00:00:00Z"),
        ..esc
    };
    let esgotado = convidar(&pool, curador, &com_fim_2, &cpf(5)).await;
    assert!(
        matches!(esgotado, Err(ErroConvidar::ReenvioEsgotado)),
        "4 envios: {esgotado:?}"
    );
}

// --- Autoridade, escopo, cargo, permissão, delegável, nível, fim e categoria -----------------------------------------

#[tokio::test]
async fn sem_autoridade_para_usuario_tecnico_curador_de_outra_fazenda_e_cargo_alheio() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let outra = empresa(&pool).await;
    let usuario = convidador(&pool, &e, "usuario").await;
    let tecnico_sem = convidador(&pool, &e, "tecnico").await;
    let curador_b = nova_pessoa(&pool, false, None).await;
    conceder_base(&pool, curador_b, "curador", e.id, e.fazenda_b).await;
    let cargo_tec = cargo_base(&pool, e.id, "tecnico").await;

    assert!(
        !pode(&pool, usuario, &esc_fazenda(cargo_tec, &e)).await,
        "usuário não pode"
    );
    assert!(
        pode(&pool, e.admin, &esc_fazenda(cargo_tec, &e)).await,
        "admin pode"
    );
    for quem in [usuario, tecnico_sem, curador_b] {
        let r = convidar(&pool, quem, &esc_fazenda(cargo_tec, &e), &cpf(7)).await;
        nega(&r, &format!("pessoa {quem}"));
    }
    let cargo_alheio = cargo_base(&pool, outra.id, "tecnico").await;
    let r = convidar(
        &pool,
        outra.admin,
        &escopo(cargo_alheio, e.id, e.fazenda_a, &[]),
        &cpf(7),
    )
    .await;
    nega(&r, "cargo de outra empresa");
    assert_eq!(pessoas_do_cpf(&pool, &cpf(7)).await, 0, "nada gravado");
}

// Fazenda de outra empresa nega, mesmo para quem tem a empresa inteira: o escopo tem de ser da empresa do convite.
#[tokio::test]
async fn fazenda_de_outra_empresa_nega_mesmo_com_a_empresa_inteira() {
    let (pool, e, _curador, tec) = montar().await;
    let outra = empresa(&pool).await;
    let r = convidar(
        &pool,
        e.admin,
        &escopo(tec, e.id, outra.fazenda_a, &[]),
        &cpf(33),
    )
    .await;
    nega(&r, "fazenda de outra empresa");
    assert_eq!(pessoas_do_cpf(&pool, &cpf(33)).await, 0, "nada gravado");
    convidar(&pool, e.admin, &esc_fazenda(tec, &e), &cpf(33))
        .await
        .expect("controle: a fazenda da própria empresa passa");
}

// Subconjunto, delegável e nível: o que quem convida não tem, não concede; o que tem, concede (controle).
#[tokio::test]
async fn subconjunto_delegavel_e_nivel_negam_o_que_quem_convida_nao_tem() {
    let (pool, e, _curador, _tec) = montar().await;
    let tec = nova_pessoa(&pool, false, None).await;
    let tec_cargo = cargo_proprio(&pool, e.id, "tecnico", &["ver", "convidar_pessoa"]).await;
    conceder(&pool, tec, tec_cargo, e.id, Some(e.fazenda_a), &[]).await;
    let extra = cargo_proprio(&pool, e.id, "usuario", &["ver", "validar_atributo"]).await;
    let so_ver = cargo_proprio(&pool, e.id, "usuario", &["ver"]).await;
    let r = convidar(&pool, tec, &esc_fazenda(extra, &e), &cpf(8)).await;
    nega(&r, "subconjunto");
    convidar(&pool, tec, &esc_fazenda(so_ver, &e), &cpf(9))
        .await
        .expect("controle: o que ele tem, ele concede");

    // Delegável: `aprovar_geometria` não se concede, nem pelo Curador que a tem.
    let cur = nova_pessoa(&pool, false, None).await;
    let cargo_cur = cargo_proprio(
        &pool,
        e.id,
        "curador",
        &["ver", "convidar_pessoa", "aprovar_geometria"],
    )
    .await;
    conceder(&pool, cur, cargo_cur, e.id, Some(e.fazenda_a), &[]).await;
    let geo = cargo_proprio(&pool, e.id, "usuario", &["ver", "aprovar_geometria"]).await;
    let r = convidar(&pool, cur, &esc_fazenda(geo, &e), &cpf(8)).await;
    nega(&r, "não delegável");

    // Nível: Técnico não convida Técnico.
    let cargo_tec = cargo_base(&pool, e.id, "tecnico").await;
    let r = convidar(&pool, tec, &esc_fazenda(cargo_tec, &e), &cpf(8)).await;
    nega(&r, "nível");
    assert_eq!(pessoas_do_cpf(&pool, &cpf(8)).await, 0);
}

// Nível e exigência de `convidar_pessoa`, isolados. (a) Técnico com ver+convidar_pessoa, para cargo Técnico só com ver:
// o nível igual nega. (b) Técnico só com ver, para cargo Usuário só com ver: falta convidar_pessoa. Controle: o primeiro
// convida para cargo Usuário com a permissão que tem.
#[tokio::test]
async fn nivel_e_convidar_pessoa_isolados_negam_so_o_que_nao_cabe() {
    let (pool, e, _curador, _tec) = montar().await;
    let so_ver_usuario = cargo_proprio(&pool, e.id, "usuario", &["ver"]).await;
    let tec_convida = nova_pessoa(&pool, false, None).await;
    let convida_cargo = cargo_proprio(&pool, e.id, "tecnico", &["ver", "convidar_pessoa"]).await;
    conceder(
        &pool,
        tec_convida,
        convida_cargo,
        e.id,
        Some(e.fazenda_a),
        &[],
    )
    .await;
    let tec_so_ver = cargo_proprio(&pool, e.id, "tecnico", &["ver"]).await;
    assert!(
        !pode(&pool, tec_convida, &esc_fazenda(tec_so_ver, &e)).await,
        "(a) nível igual nega"
    );
    assert!(
        pode(&pool, tec_convida, &esc_fazenda(so_ver_usuario, &e)).await,
        "controle: nível abaixo passa"
    );

    let tec_sem_convidar = nova_pessoa(&pool, false, None).await;
    let so_ver_tec = cargo_proprio(&pool, e.id, "tecnico", &["ver"]).await;
    conceder(
        &pool,
        tec_sem_convidar,
        so_ver_tec,
        e.id,
        Some(e.fazenda_a),
        &[],
    )
    .await;
    assert!(
        !pode(&pool, tec_sem_convidar, &esc_fazenda(so_ver_usuario, &e)).await,
        "(b) sem convidar_pessoa nega, mesmo com nível abaixo"
    );
}

#[tokio::test]
async fn fim_do_acesso_de_quem_convida_limita_o_convite() {
    let (pool, e, _curador, _tec) = montar().await;
    let cur = nova_pessoa(&pool, false, None).await;
    let cargo = cargo_proprio(&pool, e.id, "curador", &["ver"]).await;
    sqlx::query("INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, fim) VALUES ($1, $2, $3, $4, '2999-06-01T00:00:00Z')")
        .bind(cur)
        .bind(e.id)
        .bind(e.fazenda_a)
        .bind(cargo)
        .execute(&pool)
        .await
        .unwrap();
    let alvo = cargo_proprio(&pool, e.id, "usuario", &["ver"]).await;
    let depois = Escopo {
        fim: Some("2999-07-01T00:00:00Z"),
        ..escopo(alvo, e.id, e.fazenda_a, &[])
    };
    let r = convidar(&pool, cur, &depois, &cpf(31)).await;
    nega(&r, "depois do prazo de quem convida");
    let antes = Escopo {
        fim: Some("2999-05-01T00:00:00Z"),
        ..escopo(alvo, e.id, e.fazenda_a, &[])
    };
    convidar(&pool, cur, &antes, &cpf(31))
        .await
        .expect("dentro do prazo passa");
}

#[tokio::test]
async fn administrador_curador_e_tecnico_concedem_so_o_que_podem() {
    let (pool, e, _curador, _tec) = montar().await;
    let pessoal = categoria(&pool, e.id, "Dado pessoal").await;
    let cats = [pessoal];
    let alvo_ver = cargo_proprio(&pool, e.id, "usuario", &["ver"]).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    // Administrador e Curador concedem a categoria que não têm.
    convidar(
        &pool,
        e.admin,
        &escopo(tec, e.id, e.fazenda_a, &cats),
        &cpf(12),
    )
    .await
    .expect("admin concede");
    let cur = convidador(&pool, &e, "curador").await;
    convidar(
        &pool,
        cur,
        &escopo(alvo_ver, e.id, e.fazenda_a, &cats),
        &cpf(13),
    )
    .await
    .expect("curador concede");

    // Técnico com convidar: só concede a categoria que tem. Usuário não convida, mesmo com ela.
    let cargo_conv = cargo_proprio(&pool, e.id, "tecnico", &["ver", "convidar_pessoa"]).await;
    let sem = nova_pessoa(&pool, false, None).await;
    conceder(&pool, sem, cargo_conv, e.id, Some(e.fazenda_a), &[]).await;
    let r = convidar(
        &pool,
        sem,
        &escopo(alvo_ver, e.id, e.fazenda_a, &cats),
        &cpf(14),
    )
    .await;
    nega(&r, "técnico sem categoria");
    let com = nova_pessoa(&pool, false, None).await;
    conceder(&pool, com, cargo_conv, e.id, Some(e.fazenda_a), &cats).await;
    convidar(
        &pool,
        com,
        &escopo(alvo_ver, e.id, e.fazenda_a, &cats),
        &cpf(15),
    )
    .await
    .expect("técnico com categoria concede");
}

// --- Limites, período, corridas e falhas ----------------------------------------------------------------------------

#[tokio::test]
async fn cota_de_50_por_hora_passa_no_limite_e_recusa_o_51() {
    let (pool, e, _curador, tec) = montar().await;
    preencher_cota(&pool, e.admin, e.id, tec, 49).await;
    let esc = esc_fazenda(tec, &e);
    let cinquenta = convidar(&pool, e.admin, &esc, &cpf(19)).await.expect("50º");
    assert!(matches!(cinquenta.situacao, Situacao::Nova { .. }));
    let r = convidar(&pool, e.admin, &esc, &cpf(20)).await;
    assert!(matches!(r, Err(ErroConvidar::CotaEsgotada)), "51º: {r:?}");
    assert_eq!(pessoas_do_cpf(&pool, &cpf(20)).await, 0);
}

// Leitura da cota antes do hash: abaixo do limite é falso; no limite (50) é verdadeiro. Mesma regra da gravação.
#[tokio::test]
async fn cota_esgotada_e_falsa_abaixo_de_50_e_verdadeira_no_limite() {
    let (pool, e, _curador, tec) = montar().await;
    let segredo = common::segredo(&pool).await;
    preencher_cota(&pool, e.admin, e.id, tec, 49).await;
    assert!(
        !banco::convite::cota_esgotada(&pool, e.admin, &segredo)
            .await
            .unwrap()
    );
    preencher_cota(&pool, e.admin, e.id, tec, 1).await;
    assert!(
        banco::convite::cota_esgotada(&pool, e.admin, &segredo)
            .await
            .unwrap()
    );
}

// Sem contexto assinado a leitura recusa (42501) e o papel app não ganha nada além do EXECUTE da função.
#[tokio::test]
async fn cota_sem_contexto_recusa_no_papel_app() {
    let (pool, _e, _curador, _tec) = montar().await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let erro = sqlx::query_scalar::<_, bool>("SELECT app.cota_convites_esgotada()")
        .fetch_one(&mut *tx)
        .await
        .err()
        .and_then(|e| {
            e.as_database_error()
                .and_then(|b| b.code().map(|c| c.into_owned()))
        });
    assert_eq!(erro.as_deref(), Some("42501"));
    tx.rollback().await.unwrap();
}

// Duas requisições do mesmo remetente na última vaga (49 + 1): uma cabe, a outra recebe `CotaEsgotada`.
#[tokio::test]
async fn duas_requisicoes_na_ultima_vaga_deixam_passar_so_uma() {
    let (pool, e, _curador, tec) = montar().await;
    preencher_cota(&pool, e.admin, e.id, tec, 49).await;
    let esc = esc_fazenda(tec, &e);
    let (cpf_a, cpf_b) = (cpf(40), cpf(41));
    let (a, b) = tokio::join!(
        convidar(&pool, e.admin, &esc, &cpf_a),
        convidar(&pool, e.admin, &esc, &cpf_b)
    );
    assert_eq!(
        [a.is_ok(), b.is_ok()].iter().filter(|ok| **ok).count(),
        1,
        "só uma cabe na última vaga"
    );
    let recusado = if a.is_err() { a } else { b };
    assert!(
        matches!(recusado, Err(ErroConvidar::CotaEsgotada)),
        "{recusado:?}"
    );
}

#[tokio::test]
async fn corrida_de_cota_deixa_passar_so_o_que_cabe() {
    let (pool, e, _curador, tec) = montar().await;
    preencher_cota(&pool, e.admin, e.id, tec, 49).await;
    let esc = esc_fazenda(tec, &e);
    let (cpf_a, cpf_b) = (cpf(22), cpf(23));
    // Fazendas diferentes: as travas de linha não se cruzam, então só a trava consultiva por quem convida serializa.
    let esc_b = escopo_de(tec, &e, Some(e.fazenda_b), None);
    let (a, b) = tokio::join!(
        convidar(&pool, e.admin, &esc, &cpf_a),
        convidar(&pool, e.admin, &esc_b, &cpf_b)
    );
    assert_eq!(
        [a.is_ok(), b.is_ok()].iter().filter(|ok| **ok).count(),
        1,
        "só um cabe"
    );
    let recusado = if a.is_err() { a } else { b };
    assert!(matches!(recusado, Err(ErroConvidar::CotaEsgotada)));
}

// Categoria que não entra recusa com o erro próprio e nada grava: cargo que não aceita categoria, arquivada e de outra
// empresa (fora do escopo).
#[tokio::test]
async fn categoria_incompativel_arquivada_e_de_outra_empresa_nao_entram() {
    let (pool, e, _curador, tec) = montar().await;
    let outra = empresa(&pool).await;
    let cargo_cur = cargo_base(&pool, e.id, "curador").await;
    let pessoal = categoria(&pool, e.id, "Dado pessoal").await;
    let alheia = categoria(&pool, outra.id, "Dado pessoal").await;
    let arquivada: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome, arquivada_em, arquivada_por_id, arquivamento)
         VALUES ($1, 'Arquivada', now(), $2, gen_random_uuid()) RETURNING id",
    )
    .bind(e.id)
    .bind(e.admin)
    .fetch_one(&pool)
    .await
    .unwrap();
    let casos = [
        (
            "cargo Curador",
            cargo_cur,
            vec![pessoal],
            "CategoriaIncompativel",
        ),
        ("arquivada", tec, vec![arquivada], "CategoriaArquivada"),
        ("de outra empresa", tec, vec![alheia], "SemAutoridade"),
    ];
    for (rotulo, cargo, cats, esperado) in casos {
        let r = convidar(
            &pool,
            e.admin,
            &escopo(cargo, e.id, e.fazenda_a, &cats),
            &cpf(17),
        )
        .await;
        let codigo = r.as_ref().err().map(|erro| format!("{erro:?}"));
        assert!(
            codigo.as_deref().is_some_and(|c| c.starts_with(esperado)),
            "{rotulo}: {r:?}"
        );
        assert_eq!(
            pessoas_do_cpf(&pool, &cpf(17)).await,
            0,
            "{rotulo}: nada gravado"
        );
    }
}

// Período recusado sem gravar: invertido, e inteiro no passado (o início não fica antes de agora).
#[tokio::test]
async fn periodo_invertido_ou_inteiro_no_passado_e_recusado_sem_gravar() {
    let (pool, e, cur, tec) = montar().await;
    let casos = [
        (
            "invertido",
            "2999-01-02T00:00:00Z",
            "2999-01-01T00:00:00Z",
            25,
        ),
        (
            "inteiro no passado",
            "2019-01-01T00:00:00Z",
            "2020-01-01T00:00:00Z",
            29,
        ),
    ];
    for (rotulo, inicio, fim, n) in casos {
        let esc = Escopo {
            inicio: Some(inicio),
            fim: Some(fim),
            ..escopo(tec, e.id, e.fazenda_a, &[])
        };
        let r = convidar(&pool, cur, &esc, &cpf(n)).await;
        assert!(
            matches!(r, Err(ErroConvidar::PeriodoInvalido)),
            "{rotulo}: {r:?}"
        );
        assert_eq!(
            pessoas_do_cpf(&pool, &cpf(n)).await,
            0,
            "{rotulo}: nada gravado"
        );
    }
}

// Falha no meio da auditoria: a linha que falha desfaz o convite inteiro, na mesma transação.
// Banco próprio: CREATE/DROP TRIGGER toma trava exclusiva em `app.evento_auditoria` e não pode tocar o compartilhado.
#[tokio::test]
async fn falha_da_auditoria_desfaz_o_convite() {
    let (pool, base, banco_nome) = common::banco_isolado("convite_auditoria").await;
    let e = empresa(&pool).await;
    let cur = convidador(&pool, &e, "curador").await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let pessoa = nova_pessoa(&pool, false, Some(&cpf(27))).await;
    let n = nanos();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE FUNCTION app.teste_falha_auditoria_convite_{n}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF NEW.pessoa_id = {cur} AND NEW.acao = 'convite_criado' THEN RAISE EXCEPTION 'falha de teste'; END IF;
           RETURN NEW;
         END $$;
         CREATE TRIGGER teste_falha_auditoria_convite_{n} BEFORE INSERT ON app.evento_auditoria
           FOR EACH ROW EXECUTE FUNCTION app.teste_falha_auditoria_convite_{n}();"
    )))
    .execute(&pool)
    .await
    .unwrap();
    let r = convidar(&pool, cur, &esc_fazenda(tec, &e), &cpf(27)).await;
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP TRIGGER teste_falha_auditoria_convite_{n} ON app.evento_auditoria; DROP FUNCTION app.teste_falha_auditoria_convite_{n}();"
    )))
    .execute(&pool)
    .await
    .unwrap();
    assert!(matches!(r, Err(ErroConvidar::Banco(_))), "{r:?}");
    assert_eq!(convites_de(&pool, pessoa).await, 0);
    pool.close().await;
    common::limpar_banco(&base, &banco_nome).await;
}

// Papel app: sem contexto a autoridade nega, e o app não insere convite direto.
#[tokio::test]
async fn papel_app_sem_contexto_nao_convida_e_nao_insere_convite() {
    let (pool, e, _curador, tec) = montar().await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let pode_sem: bool =
        sqlx::query_scalar("SELECT app.pode_convidar($1, $2, $3, NULL, NULL, '{}')")
            .bind(tec)
            .bind(e.id)
            .bind(e.fazenda_a)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert!(!pode_sem);
    let gravar = sqlx::query("INSERT INTO app.convite (pessoa_id, convidado_por_id, cargo_id, empresa_id, empresa_nome, cargo_nome, expira_em) VALUES ($1, $1, $2, $3, 'E', 'C', now())")
        .bind(e.admin)
        .bind(tec)
        .bind(e.id)
        .execute(&mut *tx)
        .await
        .err()
        .and_then(|erro| erro.as_database_error().and_then(|b| b.code().map(|c| c.into_owned())));
    assert_eq!(gravar.as_deref(), Some("42501"));
    tx.rollback().await.unwrap();
}

// --- Escopo arquivado, sub-área, autoridade de quem convida e categorias ----------------------------------------------

// Empresa, fazenda, sub-área e ancestral arquivados negam; sem arquivamento, o mesmo convite passa.
#[tokio::test]
async fn escopo_arquivado_nega_em_empresa_fazenda_sub_area_e_ancestral_e_o_vivo_passa() {
    let pool = common::banco().await;
    for (i, caso) in ["empresa", "fazenda", "sub_area", "ancestral", "vivo"]
        .into_iter()
        .enumerate()
    {
        let e = empresa(&pool).await;
        let tec = cargo_base(&pool, e.id, "tecnico").await;
        let raiz = sub_area(&pool, e.id, e.fazenda_a, None, "Raiz").await;
        let filha = sub_area(&pool, e.id, e.fazenda_a, Some(raiz), "Filha").await;
        let arquivado = match caso {
            "empresa" => Some(("empresa", e.id)),
            "fazenda" => Some(("fazenda", e.fazenda_a)),
            "sub_area" => Some(("sub_area", filha)),
            "ancestral" => Some(("sub_area", raiz)),
            _ => None,
        };
        if let Some((tabela, id)) = arquivado {
            sqlx::query(sql_arquivar(tabela))
                .bind(id)
                .bind(e.admin)
                .execute(&pool)
                .await
                .unwrap();
        }
        let c = cpf(100 + i as u128);
        let r = convidar(
            &pool,
            e.admin,
            &escopo_de(tec, &e, Some(e.fazenda_a), Some(filha)),
            &c,
        )
        .await;
        if caso == "vivo" {
            r.expect("sem arquivamento, convida");
            assert_eq!(pessoas_do_cpf(&pool, &c).await, 1, "{caso}: gravado");
        } else {
            nega(&r, caso);
            assert_eq!(pessoas_do_cpf(&pool, &c).await, 0, "{caso}: nada gravado");
        }
    }
}

// Corrida com arquivamento: a fazenda ou a categoria é arquivada em outra transação, ainda não confirmada, quando o
// convite chega. O convite espera a trava e, ao entrar, lê o estado já gravado: arquivado, nega.
#[tokio::test]
async fn corrida_com_arquivamento_espera_e_nega_na_fazenda_e_na_categoria() {
    let pool = common::banco().await;
    for (rotulo, quer_fazenda, esperado, n) in [
        ("fazenda", true, "SemAutoridade", 110),
        ("categoria", false, "CategoriaArquivada", 180),
    ] {
        let e = empresa(&pool).await;
        let tec = cargo_base(&pool, e.id, "tecnico").await;
        let pessoal = categoria(&pool, e.id, "Dado pessoal").await;
        let (tabela, arquivado, categorias) = if quer_fazenda {
            ("fazenda", e.fazenda_a, vec![])
        } else {
            ("categoria_dado", pessoal, vec![pessoal])
        };
        let c = cpf(n);
        let mut arquivando = pool.begin().await.unwrap();
        sqlx::query(sql_arquivar(tabela))
            .bind(arquivado)
            .bind(e.admin)
            .execute(&mut *arquivando)
            .await
            .unwrap();
        let pid_arquivando = pid_da_sessao(&mut arquivando).await;
        let (p, admin, fazenda, empresa_id, cc) =
            (pool.clone(), e.admin, e.fazenda_a, e.id, c.clone());
        let convite = tokio::spawn(async move {
            convidar(
                &p,
                admin,
                &escopo(tec, empresa_id, fazenda, &categorias),
                &cc,
            )
            .await
        });
        esperar_bloqueio(&pool, BLOQUEOU_O_PID, pid_arquivando, &convite).await;
        arquivando.commit().await.unwrap();
        let r = convite.await.unwrap();
        let codigo = r.as_ref().err().map(|erro| format!("{erro:?}"));
        assert!(
            codigo.as_deref().is_some_and(|x| x.starts_with(esperado)),
            "{rotulo}: {r:?}"
        );
        assert_eq!(pessoas_do_cpf(&pool, &c).await, 0, "{rotulo}: nada gravado");
    }
}

// Quem tem concessão de sub-área convida só no ramo dela (a própria e os descendentes). Fora do ramo e na fazenda
// inteira, nega. Quem tem a fazenda inteira convida em todas as sub-áreas. A função direta confirma o ramo.
#[tokio::test]
async fn sub_area_convida_so_no_ramo_e_fazenda_inteira_vale_para_todas() {
    let pool = common::banco().await;
    let e = empresa(&pool).await;
    let raiz = sub_area(&pool, e.id, e.fazenda_a, None, "Raiz").await;
    let filha = sub_area(&pool, e.id, e.fazenda_a, Some(raiz), "Filha").await;
    let irma = sub_area(&pool, e.id, e.fazenda_a, None, "Irma").await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let cargo_cur = cargo_base(&pool, e.id, "curador").await;
    let so_raiz = nova_pessoa(&pool, false, None).await;
    conceder_com_prazo(
        &pool,
        so_raiz,
        cargo_cur,
        &e,
        Some(raiz),
        ("-1 day", None, false),
    )
    .await;
    let fazenda_toda = convidador(&pool, &e, "curador").await;
    convida_no_ramo(&pool, &e, tec, so_raiz, [raiz, filha, irma]).await;
    for (i, alvo) in [Some(raiz), Some(filha), Some(irma), None]
        .into_iter()
        .enumerate()
    {
        let c = cpf(130 + i as u128);
        convidar(
            &pool,
            fazenda_toda,
            &escopo_de(tec, &e, Some(e.fazenda_a), alvo),
            &c,
        )
        .await
        .expect("quem tem a fazenda inteira convida em qualquer sub-área e na fazenda");
    }
    for ((sub, ramo), esperado) in [
        ((filha, raiz), true),
        ((raiz, raiz), true),
        ((irma, raiz), false),
        ((raiz, filha), false),
    ] {
        let no_ramo: bool = sqlx::query_scalar("SELECT app.sub_area_no_ramo($1, $2)")
            .bind(sub)
            .bind(ramo)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(no_ramo, esperado, "sub_area_no_ramo({sub}, {ramo})");
    }
}

// Quem tem a sub-área raiz convida na raiz e na filha; na irmã e na fazenda inteira, nega com SemAutoridade.
async fn convida_no_ramo(
    pool: &PgPool,
    e: &Empresa,
    tec: i64,
    quem: i64,
    [raiz, filha, irma]: [i64; 3],
) {
    let casos = [
        ("raiz", Some(raiz), true),
        ("filha, no ramo", Some(filha), true),
        ("irma, fora do ramo", Some(irma), false),
        ("fazenda inteira", None, false),
    ];
    for (i, (rotulo, alvo, esperado)) in casos.into_iter().enumerate() {
        let c = cpf(120 + i as u128);
        let r = convidar(pool, quem, &escopo_de(tec, e, Some(e.fazenda_a), alvo), &c).await;
        assert_eq!(r.is_ok(), esperado, "{rotulo}: {r:?}");
        if !esperado {
            nega(&r, rotulo);
        }
    }
}

// Início, fim e revogação de uma concessão, como intervalos SQL relativos a agora.
type Ajuste = (&'static str, Option<&'static str>, bool);

// Plataforma convida em qualquer escopo; cargo de outra empresa nega. Curador de fazenda convida na fazenda, nunca na
// empresa inteira; vínculo revogado, futuro e vencido negam, e o vivo passa.
#[tokio::test]
async fn autoridade_de_quem_convida_respeita_plataforma_cargo_escopo_e_vinculo_vigente() {
    let (pool, e, _curador, tec) = montar().await;
    let outra = empresa(&pool).await;
    let cargo_cur = cargo_base(&pool, e.id, "curador").await;
    let alheio = cargo_base(&pool, outra.id, "tecnico").await;

    let plataforma = nova_pessoa(&pool, true, None).await;
    convidar(
        &pool,
        plataforma,
        &escopo(tec, e.id, e.fazenda_a, &[]),
        &cpf(140),
    )
    .await
    .expect("plataforma convida");
    let r = convidar(
        &pool,
        plataforma,
        &escopo(alheio, e.id, e.fazenda_a, &[]),
        &cpf(141),
    )
    .await;
    nega(&r, "cargo de outra empresa");

    let casos: [(&str, Ajuste, bool, bool); 5] = [
        ("revogado", ("-1 day", None, true), true, false),
        ("futuro", ("+1 day", None, false), true, false),
        ("vencido", ("-2 days", Some("-1 day"), false), true, false),
        ("vivo, na fazenda", ("-1 day", None, false), true, true),
        (
            "vivo, na empresa inteira",
            ("-1 day", None, false),
            false,
            false,
        ),
    ];
    for (i, (rotulo, prazo, na_fazenda, esperado)) in casos.into_iter().enumerate() {
        let quem = nova_pessoa(&pool, false, None).await;
        conceder_com_prazo(&pool, quem, cargo_cur, &e, None, prazo).await;
        let fazenda = if na_fazenda { Some(e.fazenda_a) } else { None };
        let alvo = Escopo {
            fazenda_id: fazenda,
            ..escopo(tec, e.id, e.fazenda_a, &[])
        };
        let r = convidar(&pool, quem, &alvo, &cpf(144 + i as u128)).await;
        assert_eq!(r.is_ok(), esperado, "{rotulo}: {r:?}");
        if !esperado {
            nega(&r, rotulo);
        }
    }
}

// Troca de categoria no pendente: o antigo sai (`substituidos` e `cancelado_em`) e o novo leva só a categoria pedida agora.
// Sem a troca, o aceite criaria o acesso antigo (Greptile PR #16). Devolve o convite novo.
async fn trocar_categoria(
    pool: &PgPool,
    e: &Empresa,
    tec: i64,
    outra: i64,
    c: &str,
    existente: i64,
    antigo: i64,
) -> i64 {
    voltar_envio(pool, antigo).await;
    let segundo = convidar(pool, e.admin, &escopo(tec, e.id, e.fazenda_a, &[outra]), c)
        .await
        .expect("troca de categoria");
    let novo = id_do_convite(&segundo);
    assert_eq!(segundo.substituidos, vec![antigo], "o antigo sai da lista");
    let cancelado: bool =
        sqlx::query_scalar("SELECT cancelado_em IS NOT NULL FROM app.convite WHERE id = $1")
            .bind(antigo)
            .fetch_one(pool)
            .await
            .unwrap();
    assert!(cancelado, "convite antigo cancelado");
    let do_novo: Vec<i64> =
        sqlx::query_scalar("SELECT categoria_id FROM app.convite_categoria WHERE convite_id = $1")
            .bind(novo)
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(
        do_novo,
        vec![outra],
        "o novo leva só a categoria pedida agora"
    );
    assert_eq!(
        contar(
            pool,
            "SELECT count(*) FROM app.convite WHERE pessoa_id = $1 AND cancelado_em IS NULL",
            existente
        )
        .await,
        1,
        "um pendente só"
    );
    novo
}

// CPF novo com categoria, CPF existente com categoria e a troca de categoria no pendente, com a auditoria exata na ordem
// da gravação. Nenhum CPF ou e-mail vai ao detalhe: o detalhe é comparado inteiro.
#[tokio::test]
async fn categorias_troca_e_auditoria_do_convite_e_do_cpf_novo() {
    let (pool, e, _curador, tec) = montar().await;
    let pessoal = categoria(&pool, e.id, "Dado pessoal").await;
    let outra = categoria_nova(&pool, e.id, "Outra sintetica").await;
    let (pessoa, concessao) = gravar_cpf_novo_com_categoria(&pool, &e, tec, pessoal).await;
    let c = cpf(161);
    let existente = nova_pessoa(&pool, false, Some(&c)).await;
    let primeiro = convidar(
        &pool,
        e.admin,
        &escopo(tec, e.id, e.fazenda_a, &[pessoal]),
        &c,
    )
    .await
    .expect("CPF existente com categoria");
    let antigo = id_do_convite(&primeiro);
    let no_antigo: Vec<i64> =
        sqlx::query_scalar("SELECT categoria_id FROM app.convite_categoria WHERE convite_id = $1")
            .bind(antigo)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(no_antigo, vec![pessoal], "convite leva o id da categoria");
    let novo_convite = trocar_categoria(&pool, &e, tec, outra, &c, existente, antigo).await;
    conferir_auditoria(
        &pool,
        &e,
        tec,
        [pessoa, concessao, existente, antigo, novo_convite],
    )
    .await;
}

// CPF novo com categoria: a concessão leva o texto da categoria (chave de fábrica ou `id:<id>`). Devolve pessoa e concessão.
async fn gravar_cpf_novo_com_categoria(
    pool: &PgPool,
    e: &Empresa,
    tec: i64,
    pessoal: i64,
) -> (i64, i64) {
    let novo = convidar(
        pool,
        e.admin,
        &escopo(tec, e.id, e.fazenda_a, &[pessoal]),
        &cpf(160),
    )
    .await
    .expect("CPF novo com categoria");
    let Situacao::Nova { pessoa, concessao } = novo.situacao else {
        panic!("CPF novo devia criar concessão: {:?}", novo.situacao);
    };
    let esperado: String = sqlx::query_scalar(
        "SELECT COALESCE(chave, 'id:' || id) FROM app.categoria_dado WHERE id = $1",
    )
    .bind(pessoal)
    .fetch_one(pool)
    .await
    .unwrap();
    let gravadas: Vec<String> =
        sqlx::query_scalar("SELECT categoria FROM app.concessao_categoria WHERE concessao_id = $1")
            .bind(concessao)
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(
        gravadas,
        vec![esperado],
        "concessão leva o texto da categoria"
    );
    (pessoa, concessao)
}

// Auditoria exata na ordem da gravação: ids = [pessoa, concessão, convite antigo, novo]. Nenhum CPF ou e-mail no detalhe.
async fn conferir_auditoria(pool: &PgPool, e: &Empresa, tec: i64, ids: [i64; 5]) {
    let [pessoa, concessao, existente, antigo, novo_convite] = ids;
    let eventos: Vec<(String, String, i64, i64, String)> = sqlx::query_as(
        "SELECT acao, alvo_tipo, alvo_id, empresa_id, detalhe::text FROM app.evento_auditoria
          WHERE pessoa_id = $1 ORDER BY id",
    )
    .bind(e.admin)
    .fetch_all(pool)
    .await
    .unwrap();
    let detalhes: Vec<(String, String, i64, i64, Value)> = eventos
        .into_iter()
        .map(|(a, t, id, emp, d)| (a, t, id, emp, serde_json::from_str(&d).unwrap()))
        .collect();
    let esperado = vec![
        (
            "pessoa_criada".into(),
            "Pessoa".into(),
            pessoa,
            e.id,
            json!({}),
        ),
        (
            "concessao_criada".into(),
            "Concessao".into(),
            concessao,
            e.id,
            json!({"pessoa_id": pessoa, "cargo_id": tec, "fazenda_id": e.fazenda_a, "sub_area_id": null}),
        ),
        (
            "convite_criado".into(),
            "Convite".into(),
            antigo,
            e.id,
            json!({"pessoa_id": existente, "cargo_id": tec}),
        ),
        (
            "convite_cancelado".into(),
            "Convite".into(),
            antigo,
            e.id,
            json!({"pessoa_id": existente, "substituido": true}),
        ),
        (
            "convite_criado".into(),
            "Convite".into(),
            novo_convite,
            e.id,
            json!({"pessoa_id": existente, "cargo_id": tec}),
        ),
    ];
    assert_eq!(detalhes, esperado, "auditoria exata, na ordem da gravação");
}

// Fim já passado sem início é recusado para CPF novo e para CPF que já existe, e nada é gravado (defeito: o CPF novo
// virava erro de restrição, e o existente gravava convite fora do prazo). Com fim futuro, o mesmo pedido passa.
#[tokio::test]
async fn periodo_sem_inicio_com_fim_passado_nao_grava_nem_para_cpf_novo_nem_para_existente() {
    let (pool, e, cur, tec) = montar().await;
    let existente = cpf(201);
    let id_existente = nova_pessoa(&pool, false, Some(&existente)).await;
    let passado = Escopo {
        fim: Some("2020-01-01T00:00:00Z"),
        ..escopo(tec, e.id, e.fazenda_a, &[])
    };
    for c in [cpf(200), existente.clone()] {
        let r = convidar(&pool, cur, &passado, &c).await;
        assert!(
            matches!(r, Err(ErroConvidar::PeriodoInvalido)),
            "{c}: {r:?}"
        );
    }
    assert_eq!(
        pessoas_do_cpf(&pool, &cpf(200)).await,
        0,
        "CPF novo: nada gravado"
    );
    assert_eq!(
        convites_de(&pool, id_existente).await,
        0,
        "CPF existente: nenhum convite"
    );
    let futuro = Escopo {
        fim: Some("2999-01-01T00:00:00Z"),
        ..escopo(tec, e.id, e.fazenda_a, &[])
    };
    convidar(&pool, cur, &futuro, &cpf(202))
        .await
        .expect("controle: fim futuro sem início passa");
}

// Corrida de CPF com pessoa travada por outra transação, sem DDL no banco compartilhado. `convidar` trava a fazenda e
// espera a chave consultiva de cota (5301, quem convida), que `segura` tem. Enquanto espera, a outra conexão grava o mesmo
// CPF e confirma. Uma terceira trava essa pessoa e pede a fazenda (espera confirmada pelo pid). Solta-se a cota: `convidar`
// bate no unique_violation, desfaz e refaz com a pessoa existente, e a terceira ganha a fazenda. O resultado é convite,
// sem erro 40P01. Com o desenho antigo (travar a pessoa dentro da função depois do unique_violation), o ciclo fecha.
#[tokio::test]
async fn colisao_de_cpf_com_pessoa_travada_por_outra_transacao_nao_da_deadlock() {
    let (pool, e, _curador, tec) = montar().await;
    let c = cpf(210);
    let admin = i32::try_from(e.admin).expect("id do titular cabe em int4");
    let mut segura = pool.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock(5301, $1)")
        .bind(admin)
        .execute(&mut *segura)
        .await
        .unwrap();
    let pid_segura = pid_da_sessao(&mut segura).await;
    let (p, admin_id, fazenda, cargo, id, cc) =
        (pool.clone(), e.admin, e.fazenda_a, tec, e.id, c.clone());
    let convidando =
        tokio::spawn(
            async move { convidar(&p, admin_id, &escopo(cargo, id, fazenda, &[]), &cc).await },
        );
    esperar_bloqueio(&pool, BLOQUEOU_O_PID, pid_segura, &convidando).await;

    // Outra conexão grava o mesmo CPF e confirma enquanto `convidar` espera a cota com a fazenda já travada.
    let existente = nova_pessoa(&pool, false, Some(&c)).await;

    // Terceira transação: trava a pessoa e pede a fazenda que `convidar` já segura.
    let mut terceira = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM app.pessoa WHERE id = $1 FOR NO KEY UPDATE")
        .bind(existente)
        .execute(&mut *terceira)
        .await
        .unwrap();
    let pid_terceira = pid_da_sessao(&mut terceira).await;
    let pedindo_fazenda = tokio::spawn(async move {
        sqlx::query("SELECT id FROM app.fazenda WHERE id = $1 FOR NO KEY UPDATE")
            .bind(fazenda)
            .execute(&mut *terceira)
            .await
            .unwrap();
        terceira.commit().await.unwrap();
    });
    esperar_bloqueio(&pool, PID_ESTA_BLOQUEADO, pid_terceira, &pedindo_fazenda).await;

    sqlx::query("SELECT pg_advisory_unlock(5301, $1)")
        .bind(admin)
        .execute(&mut *segura)
        .await
        .unwrap();
    drop(segura);

    let r = convidando.await.unwrap();
    pedindo_fazenda.await.unwrap();

    let r = r.expect("sem 40P01: a segunda tentativa passa");
    assert!(
        matches!(r.situacao, Situacao::Convite { .. }),
        "{:?}",
        r.situacao
    );
    assert_eq!(
        r.pessoa_id(),
        existente,
        "o convite é da pessoa que já existia"
    );
    assert_eq!(pessoas_do_cpf(&pool, &c).await, 1, "uma pessoa só");
}

// Decisão do mantenedor (2026-12-28, "Curador também lança"): o Curador de fábrica leva `lancar_matricula` e, por isso,
// convida Técnico, que a leva. Quem não tem a ação no cargo não concede o Técnico (regra única de concessão).
#[tokio::test]
async fn curador_de_fabrica_lanca_matricula_e_convida_tecnico() {
    let (pool, e, curador, tec) = montar().await;
    let leva: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.cargo_permissao cp
           JOIN app.cargo c ON c.id = cp.cargo_id JOIN app.permissao p ON p.id = cp.permissao_id
          WHERE c.empresa_id = $1 AND c.base = 'curador' AND c.de_base AND p.chave = 'lancar_matricula')",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(leva, "Curador de fábrica sem lancar_matricula");
    convidar(
        &pool,
        curador,
        &escopo(tec, e.id, e.fazenda_a, &[]),
        &cpf(30),
    )
    .await
    .expect("curador com lancar_matricula convida técnico");
}

#[tokio::test]
async fn cargo_sem_lancar_matricula_nao_concede_tecnico() {
    let (pool, e, _curador, tec) = montar().await;
    let sem_lancar = cargo_proprio(&pool, e.id, "curador", &["ver", "convidar_pessoa"]).await;
    let quem = nova_pessoa(&pool, false, None).await;
    conceder(&pool, quem, sem_lancar, e.id, Some(e.fazenda_a), &[]).await;
    let r = convidar(&pool, quem, &escopo(tec, e.id, e.fazenda_a, &[]), &cpf(31)).await;
    nega(&r, "cargo sem lancar_matricula concede técnico");
}
