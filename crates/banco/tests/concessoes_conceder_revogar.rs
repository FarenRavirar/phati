// Concessão de cargo e revogação (spec 021 Fase 4, T4.2 e T4.3; migração 0023 e `banco::concessoes`). Dados sintéticos
// (common::montar). Cada regra tem o caso feliz ao lado do infeliz: quem não tem a ação não concede o que não tem; o
// motivo de revogação sai sanitizado na auditoria; o titular é protegido; a revogação não apaga a linha.
mod common;

use banco::concessoes::{ErroConcessao, NovaConcessao, conceder, descrever_revogacao, revogar};
use common::{
    Empresa, cargo_base, cargo_proprio, conceder as conceder_fixture, empresa, montar, nova_pessoa,
    segredo,
};
use sqlx::PgPool;

// Pessoa ativa com origem na empresa: é o que a lista de pessoas mostra, e o alcance de `conceder` a inclui (o
// `conceder` da lista, `app.pessoas_concediveis`). Sem origem nem concessão na empresa, a pessoa é de fora.
async fn pessoa_de(pool: &PgPool, empresa_id: i64) -> i64 {
    let id = nova_pessoa(pool, false, None).await;
    sqlx::query("UPDATE app.pessoa SET empresa_origem_id = $1 WHERE id = $2")
        .bind(empresa_id)
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

fn nova<'a>(
    pessoa: i64,
    cargo: i64,
    empresa: i64,
    fazenda: Option<i64>,
    categorias: &'a [i64],
) -> NovaConcessao<'a> {
    NovaConcessao {
        pessoa,
        cargo_id: cargo,
        empresa_id: empresa,
        fazenda_id: fazenda,
        sub_area_id: None,
        inicio: None,
        fim: None,
        categorias,
    }
}

async fn contar_concessoes(pool: &PgPool, pessoa: i64, cargo: i64) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.concessao WHERE pessoa_id = $1 AND cargo_id = $2")
        .bind(pessoa)
        .bind(cargo)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn concessao_de(pool: &PgPool, pessoa: i64, cargo: i64) -> i64 {
    sqlx::query_scalar("SELECT id FROM app.concessao WHERE pessoa_id = $1 AND cargo_id = $2 ORDER BY id DESC LIMIT 1")
        .bind(pessoa)
        .bind(cargo)
        .fetch_one(pool)
        .await
        .unwrap()
}

// Último evento de auditoria da concessão, como JSON (detalhe).
async fn detalhe_da_concessao(pool: &PgPool, concessao: i64, acao: &str) -> serde_json::Value {
    let texto: String = sqlx::query_scalar(
        "SELECT detalhe::text FROM app.evento_auditoria
         WHERE acao = $1 AND alvo_tipo = 'Concessao' AND alvo_id = $2 ORDER BY id DESC LIMIT 1",
    )
    .bind(acao)
    .bind(concessao)
    .fetch_one(pool)
    .await
    .unwrap();
    serde_json::from_str(&texto).unwrap()
}

// (revogada, revogada_por_id) da concessão.
async fn estado_revogacao(pool: &PgPool, concessao: i64) -> (bool, Option<i64>) {
    sqlx::query_as(
        "SELECT revogada_em IS NOT NULL, revogada_por_id FROM app.concessao WHERE id = $1",
    )
    .bind(concessao)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn primeira_categoria(pool: &PgPool, empresa: i64) -> i64 {
    sqlx::query_scalar(
        "SELECT id FROM app.categoria_dado WHERE empresa_id = $1 ORDER BY id LIMIT 1",
    )
    .bind(empresa)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Feliz: administrador concede Técnico em uma fazenda a pessoa nova; a concessão e a auditoria entram.
#[tokio::test]
async fn administrador_concede_tecnico_e_audita() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let r = conceder(
        &pool,
        e.admin,
        nova(pessoa, tec, e.id, Some(e.fazenda_a), &[]),
        &s,
    )
    .await
    .expect("administrador concede");
    assert!(r.criada);
    assert_eq!(contar_concessoes(&pool, pessoa, tec).await, 1);
    let detalhe = detalhe_da_concessao(&pool, r.concessao, "concessao_criada").await;
    assert_eq!(detalhe["pessoa_id"], pessoa);
    assert_eq!(detalhe["cargo_id"], tec);
}

// Idempotente: a mesma concessão vigente volta sem gravar outra linha.
#[tokio::test]
async fn concessao_igual_e_idempotente() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let primeira = conceder(
        &pool,
        e.admin,
        nova(pessoa, tec, e.id, Some(e.fazenda_a), &[]),
        &s,
    )
    .await
    .unwrap();
    let segunda = conceder(
        &pool,
        e.admin,
        nova(pessoa, tec, e.id, Some(e.fazenda_a), &[]),
        &s,
    )
    .await
    .unwrap();
    assert!(primeira.criada);
    assert!(!segunda.criada, "a vigente já existia");
    assert_eq!(primeira.concessao, segunda.concessao);
    assert_eq!(contar_concessoes(&pool, pessoa, tec).await, 1);
}

// Infeliz, ninguém concede o que não tem: Curador só com `ver` não concede cargo que pede `gerenciar_cargo`.
// Com `ver` só, concede o cargo com `ver` (caminho feliz do mesmo teste).
#[tokio::test]
async fn curador_nao_concede_o_que_nao_tem() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let curador = pessoa_de(&pool, e.id).await;
    let cargo_curador = cargo_proprio(&pool, e.id, "curador", &["ver"]).await;
    conceder_fixture(&pool, curador, cargo_curador, e.id, Some(e.fazenda_a), &[]).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let com_mais = cargo_proprio(&pool, e.id, "tecnico", &["ver", "gerenciar_cargo"]).await;
    let so_ver = cargo_proprio(&pool, e.id, "tecnico", &["ver"]).await;
    // Curador de fazenda só alcança quem já tem concessão coberta na fazenda dele (a regra da lista de pessoas).
    let usuario_na_fazenda = cargo_base(&pool, e.id, "usuario").await;
    conceder_fixture(
        &pool,
        pessoa,
        usuario_na_fazenda,
        e.id,
        Some(e.fazenda_a),
        &[],
    )
    .await;

    let recusa = conceder(
        &pool,
        curador,
        nova(pessoa, com_mais, e.id, Some(e.fazenda_a), &[]),
        &s,
    )
    .await
    .expect_err("cargo com permissão que o curador não tem");
    assert!(matches!(recusa, ErroConcessao::SemAutoridade), "{recusa:?}");
    assert_eq!(
        contar_concessoes(&pool, pessoa, com_mais).await,
        0,
        "nada gravado na recusa"
    );

    let ok = conceder(
        &pool,
        curador,
        nova(pessoa, so_ver, e.id, Some(e.fazenda_a), &[]),
        &s,
    )
    .await
    .expect("curador concede o que tem");
    assert!(ok.criada);
}

// Infeliz: categoria em cargo de base Curador é recusada (só Técnico e Usuário recebem categoria).
#[tokio::test]
async fn categoria_em_curador_e_recusada() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let cat = primeira_categoria(&pool, e.id).await;
    let cur = cargo_base(&pool, e.id, "curador").await;
    let erro = conceder(
        &pool,
        e.admin,
        nova(pessoa, cur, e.id, Some(e.fazenda_a), &[cat]),
        &s,
    )
    .await
    .expect_err("categoria em curador");
    assert!(
        matches!(erro, ErroConcessao::CategoriaIncompativel),
        "{erro:?}"
    );
}

// Infeliz: fim anterior ou igual ao início é período inválido.
#[tokio::test]
async fn periodo_com_fim_antes_do_inicio_e_recusado() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let mut proposta = nova(pessoa, tec, e.id, Some(e.fazenda_a), &[]);
    proposta.inicio = Some("2027-02-01T00:00:00Z");
    proposta.fim = Some("2027-01-01T00:00:00Z");
    let erro = conceder(&pool, e.admin, proposta, &s)
        .await
        .expect_err("período invertido");
    assert!(matches!(erro, ErroConcessao::PeriodoInvalido), "{erro:?}");
}

// Infeliz: pessoa inexistente não recebe concessão.
#[tokio::test]
async fn pessoa_inexistente_nao_recebe_concessao() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let erro = conceder(
        &pool,
        e.admin,
        nova(987_654_321, tec, e.id, Some(e.fazenda_a), &[]),
        &s,
    )
    .await
    .expect_err("pessoa que não existe");
    assert!(
        matches!(erro, ErroConcessao::PessoaNaoEncontrada),
        "{erro:?}"
    );
}

// Infeliz: pessoa de outra empresa, sem concessão coberta nem origem na empresa de quem concede, é a mesma resposta de
// inexistente: nada gravado e nada auditado (o alcance é o do `conceder` da lista de pessoas, `pessoas_concediveis`).
#[tokio::test]
async fn pessoa_de_outra_empresa_e_inexistente_para_quem_concede() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let outra = empresa(&pool).await;
    let alheia = pessoa_de(&pool, outra.id).await;
    let tec_outra = cargo_base(&pool, outra.id, "tecnico").await;
    conceder_fixture(
        &pool,
        alheia,
        tec_outra,
        outra.id,
        Some(outra.fazenda_a),
        &[],
    )
    .await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let erro = conceder(
        &pool,
        e.admin,
        nova(alheia, tec, e.id, Some(e.fazenda_a), &[]),
        &s,
    )
    .await
    .expect_err("pessoa de outra empresa");
    assert!(
        matches!(erro, ErroConcessao::PessoaNaoEncontrada),
        "{erro:?}"
    );
    assert_eq!(
        contar_concessoes(&pool, alheia, tec).await,
        0,
        "nada gravado"
    );
    let auditadas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria
         WHERE acao = 'concessao_criada' AND (detalhe->>'pessoa_id')::bigint = $1",
    )
    .bind(alheia)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(auditadas, 0, "nada auditado");
}

// Infeliz: a autoridade de revogar é por empresa: Administrador de outra empresa recebe a resposta de inexistente e a
// concessão desta fica como estava.
#[tokio::test]
async fn revogar_concessao_de_outra_empresa_e_inexistente() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let outra = empresa(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    conceder_fixture(&pool, pessoa, tec, e.id, Some(e.fazenda_a), &[]).await;
    let concessao = concessao_de(&pool, pessoa, tec).await;
    let erro = revogar(&pool, outra.admin, concessao, None, &s)
        .await
        .expect_err("administrador de outra empresa");
    assert!(matches!(erro, ErroConcessao::NaoEncontrada), "{erro:?}");
    assert_eq!(estado_revogacao(&pool, concessao).await, (false, None));
}

// Feliz: revogar grava `revogada_em` e `revogada_por_id`, não apaga a linha, e o motivo sai sanitizado na auditoria.
#[tokio::test]
async fn revogar_grava_fim_e_motivo_sanitizado() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    conceder_fixture(&pool, pessoa, tec, e.id, Some(e.fazenda_a), &[]).await;
    let concessao = concessao_de(&pool, pessoa, tec).await;
    revogar(
        &pool,
        e.admin,
        concessao,
        Some("  <i>Saiu</i> da equipe "),
        &s,
    )
    .await
    .expect("administrador revoga");
    assert_eq!(
        estado_revogacao(&pool, concessao).await,
        (true, Some(e.admin))
    );
    assert_eq!(
        contar_concessoes(&pool, pessoa, tec).await,
        1,
        "a linha não some"
    );
    let detalhe = detalhe_da_concessao(&pool, concessao, "concessao_revogada").await;
    assert_eq!(detalhe["motivo"], "iSaiu/i da equipe");
}

// Feliz sem motivo: a revogação vai e a auditoria não traz a chave `motivo`.
#[tokio::test]
async fn revogar_sem_motivo_nao_grava_motivo() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    conceder_fixture(&pool, pessoa, tec, e.id, Some(e.fazenda_a), &[]).await;
    let concessao = concessao_de(&pool, pessoa, tec).await;
    revogar(&pool, e.admin, concessao, Some("   "), &s)
        .await
        .expect("sem motivo");
    assert!(estado_revogacao(&pool, concessao).await.0);
    let detalhe = detalhe_da_concessao(&pool, concessao, "concessao_revogada").await;
    assert!(detalhe.get("motivo").is_none(), "{detalhe}");
}

// Infeliz: o Administrador titular da empresa inteira não é revogado por outro Administrador.
#[tokio::test]
async fn titular_e_protegido() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let outro_admin = pessoa_de(&pool, e.id).await;
    let admin_cargo = cargo_base(&pool, e.id, "administrador").await;
    conceder_fixture(&pool, outro_admin, admin_cargo, e.id, None, &[]).await;
    let do_titular = concessao_de(&pool, e.admin, admin_cargo).await;
    let erro = revogar(&pool, outro_admin, do_titular, None, &s)
        .await
        .expect_err("titular protegido");
    assert!(matches!(erro, ErroConcessao::TitularProtegido), "{erro:?}");
    assert_eq!(estado_revogacao(&pool, do_titular).await, (false, None));
}

// Infeliz: quem não tem autoridade sobre a concessão recebe a mesma resposta de inexistente (404 na web).
#[tokio::test]
async fn revogar_fora_da_autoridade_e_como_inexistente() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let tecnico = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    conceder_fixture(&pool, tecnico, tec, e.id, Some(e.fazenda_a), &[]).await;
    let alheia = pessoa_de(&pool, e.id).await;
    conceder_fixture(&pool, alheia, tec, e.id, Some(e.fazenda_a), &[]).await;
    let concessao = concessao_de(&pool, alheia, tec).await;
    let erro = revogar(&pool, tecnico, concessao, None, &s)
        .await
        .expect_err("técnico não revoga");
    assert!(matches!(erro, ErroConcessao::NaoEncontrada), "{erro:?}");
    assert_eq!(estado_revogacao(&pool, concessao).await, (false, None));
    let inexistente = revogar(&pool, e.admin, 987_654_321, None, &s)
        .await
        .expect_err("concessão inexistente");
    assert!(
        matches!(inexistente, ErroConcessao::NaoEncontrada),
        "{inexistente:?}"
    );
}

// Infeliz: revogar de novo a mesma concessão é recusado; a data da primeira revogação não muda.
#[tokio::test]
async fn revogar_duas_vezes_e_recusado() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    conceder_fixture(&pool, pessoa, tec, e.id, Some(e.fazenda_a), &[]).await;
    let concessao = concessao_de(&pool, pessoa, tec).await;
    revogar(&pool, e.admin, concessao, None, &s).await.unwrap();
    let erro = revogar(&pool, e.admin, concessao, None, &s)
        .await
        .expect_err("já revogada");
    assert!(matches!(erro, ErroConcessao::JaRevogada), "{erro:?}");
}

// Autoridade de revogar é a do Django `_pode_revogar`, não a de conceder: Técnico com `revogar_acesso` (sem
// `convidar_pessoa`) revoga Usuário do seu escopo.
#[tokio::test]
async fn tecnico_com_revogar_acesso_revoga_usuario_no_escopo() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let quem = pessoa_de(&pool, e.id).await;
    let tec_revoga = cargo_proprio(&pool, e.id, "tecnico", &["revogar_acesso"]).await;
    conceder_fixture(&pool, quem, tec_revoga, e.id, Some(e.fazenda_a), &[]).await;
    let alvo = pessoa_de(&pool, e.id).await;
    let usuario = cargo_base(&pool, e.id, "usuario").await;
    conceder_fixture(&pool, alvo, usuario, e.id, Some(e.fazenda_a), &[]).await;
    let concessao = concessao_de(&pool, alvo, usuario).await;
    revogar(&pool, quem, concessao, None, &s)
        .await
        .expect("técnico com revogar_acesso revoga usuário");
    assert_eq!(estado_revogacao(&pool, concessao).await, (true, Some(quem)));
}

// Negativos da mesma regra: sem `revogar_acesso` não revoga; com ela, não revoga cargo de nível igual nem de fazenda
// que não cobre; e o Curador revoga Técnico sem permissão nenhuma no cargo (D073).
#[tokio::test]
async fn revogar_acesso_respeita_nivel_e_escopo() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let usuario = cargo_base(&pool, e.id, "usuario").await;

    let sem_acao = pessoa_de(&pool, e.id).await;
    let tec_so_ver = cargo_proprio(&pool, e.id, "tecnico", &["ver"]).await;
    conceder_fixture(&pool, sem_acao, tec_so_ver, e.id, Some(e.fazenda_a), &[]).await;
    let alvo_u = pessoa_de(&pool, e.id).await;
    conceder_fixture(&pool, alvo_u, usuario, e.id, Some(e.fazenda_a), &[]).await;
    let do_usuario = concessao_de(&pool, alvo_u, usuario).await;
    let erro = revogar(&pool, sem_acao, do_usuario, None, &s)
        .await
        .expect_err("sem revogar_acesso");
    assert!(matches!(erro, ErroConcessao::NaoEncontrada), "{erro:?}");

    let mesmo_nivel = pessoa_de(&pool, e.id).await;
    let tec_revoga = cargo_proprio(&pool, e.id, "tecnico", &["revogar_acesso"]).await;
    conceder_fixture(&pool, mesmo_nivel, tec_revoga, e.id, Some(e.fazenda_a), &[]).await;
    let alvo_t = pessoa_de(&pool, e.id).await;
    conceder_fixture(&pool, alvo_t, tec, e.id, Some(e.fazenda_a), &[]).await;
    let do_tecnico = concessao_de(&pool, alvo_t, tec).await;
    let erro = revogar(&pool, mesmo_nivel, do_tecnico, None, &s)
        .await
        .expect_err("nível igual não revoga");
    assert!(matches!(erro, ErroConcessao::NaoEncontrada), "{erro:?}");

    let de_outra_fazenda = pessoa_de(&pool, e.id).await;
    conceder_fixture(
        &pool,
        de_outra_fazenda,
        tec_revoga,
        e.id,
        Some(e.fazenda_b),
        &[],
    )
    .await;
    let erro = revogar(&pool, de_outra_fazenda, do_usuario, None, &s)
        .await
        .expect_err("fazenda que não cobre o alvo");
    assert!(matches!(erro, ErroConcessao::NaoEncontrada), "{erro:?}");

    let curador = cargo_base(&pool, e.id, "curador").await;
    let quem_curador = pessoa_de(&pool, e.id).await;
    conceder_fixture(&pool, quem_curador, curador, e.id, Some(e.fazenda_a), &[]).await;
    revogar(&pool, quem_curador, do_tecnico, None, &s)
        .await
        .expect("curador revoga técnico sem permissão no cargo");
    assert_eq!(
        estado_revogacao(&pool, do_tecnico).await,
        (true, Some(quem_curador))
    );
}

// Confirmação de revogação: quem pode revogar lê o cargo e o escopo; o titular aparece como protegido.
#[tokio::test]
async fn confirmacao_descreve_o_efeito_e_nega_quem_nao_revoga() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let alvo = pessoa_de(&pool, e.id).await;
    conceder_fixture(&pool, alvo, tec, e.id, Some(e.fazenda_a), &[]).await;
    let concessao = concessao_de(&pool, alvo, tec).await;
    let descricao = descrever_revogacao(&pool, e.admin, concessao, &s)
        .await
        .expect("administrador lê a confirmação");
    assert_eq!(descricao.pessoa_id, alvo);
    assert_eq!(descricao.cargo_base, "tecnico");
    assert_eq!(descricao.fazenda_id, Some(e.fazenda_a));
    assert!(!descricao.titular_protegido && !descricao.ja_revogada);

    let do_titular = concessao_de(
        &pool,
        e.admin,
        cargo_base(&pool, e.id, "administrador").await,
    )
    .await;
    let titular = descrever_revogacao(&pool, e.admin, do_titular, &s)
        .await
        .expect("titular lê");
    assert!(titular.titular_protegido);

    let sem_acao = pessoa_de(&pool, e.id).await;
    conceder_fixture(&pool, sem_acao, tec, e.id, Some(e.fazenda_a), &[]).await;
    let erro = descrever_revogacao(&pool, sem_acao, concessao, &s)
        .await
        .expect_err("sem revogar_acesso");
    assert!(matches!(erro, ErroConcessao::NaoEncontrada), "{erro:?}");
    let inexistente = descrever_revogacao(&pool, e.admin, 987_654_321, &s)
        .await
        .expect_err("inexistente");
    assert!(
        matches!(inexistente, ErroConcessao::NaoEncontrada),
        "{inexistente:?}"
    );
}

// Banco próprio para os testes com gatilho: CREATE/DROP TRIGGER toma trava exclusiva em `app.evento_auditoria` e, no
// banco compartilhado, colidia com INSERT paralelo dos outros testes (deadlock 40P01).
async fn montar_para_gatilho() -> (PgPool, Empresa, i64, String, String) {
    let (pool, base, nome) = common::banco_isolado("concessoes_gatilho").await;
    let e = empresa(&pool).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    (pool, e, tec, base, nome)
}

// Falha na auditoria desfaz a concessão: a linha que falha cancela a gravação inteira, na mesma transação.
#[tokio::test]
async fn falha_da_auditoria_desfaz_a_concessao() {
    let (pool, e, tec, base, banco_nome) = montar_para_gatilho().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let nome = falhar_auditoria(&pool, "concessao_criada", pessoa).await;
    let r = conceder(
        &pool,
        e.admin,
        nova(pessoa, tec, e.id, Some(e.fazenda_a), &[]),
        &s,
    )
    .await;
    soltar_falha(&pool, &nome).await;
    assert!(matches!(r, Err(ErroConcessao::Banco(_))), "{r:?}");
    assert_eq!(contar_concessoes(&pool, pessoa, tec).await, 0);
    pool.close().await;
    common::limpar_banco(&base, &banco_nome).await;
}

// Falha na auditoria desfaz a revogação: a concessão continua vigente, sem `revogada_em`.
#[tokio::test]
async fn falha_da_auditoria_desfaz_a_revogacao() {
    let (pool, e, tec, base, banco_nome) = montar_para_gatilho().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    conceder_fixture(&pool, pessoa, tec, e.id, Some(e.fazenda_a), &[]).await;
    let concessao = concessao_de(&pool, pessoa, tec).await;
    let nome = falhar_auditoria(&pool, "concessao_revogada", pessoa).await;
    let r = revogar(&pool, e.admin, concessao, Some("motivo"), &s).await;
    soltar_falha(&pool, &nome).await;
    assert!(matches!(r, Err(ErroConcessao::Banco(_))), "{r:?}");
    assert_eq!(estado_revogacao(&pool, concessao).await, (false, None));
    pool.close().await;
    common::limpar_banco(&base, &banco_nome).await;
}

// Gatilho que faz o INSERT na auditoria falhar para uma ação DESTA pessoa. Banco isolado: o gatilho é do banco inteiro
// e não toca a tabela compartilhada. O nome sai para `soltar_falha`.
async fn falhar_auditoria(pool: &PgPool, acao: &str, pessoa: i64) -> String {
    let nome = format!("teste_falha_concessao_{}", common::nanos());
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION app.{nome}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF NEW.acao = '{acao}' AND NEW.detalhe->>'pessoa_id' = '{pessoa}' THEN RAISE EXCEPTION 'falha de teste'; END IF;
           RETURN NEW;
         END $$;
         CREATE TRIGGER {nome} BEFORE INSERT ON app.evento_auditoria
           FOR EACH ROW EXECUTE FUNCTION app.{nome}();"
    )))
    .execute(pool)
    .await
    .unwrap();
    nome
}

async fn soltar_falha(pool: &PgPool, nome: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "DROP TRIGGER {nome} ON app.evento_auditoria; DROP FUNCTION app.{nome}();"
    )))
    .execute(pool)
    .await
    .unwrap();
}
