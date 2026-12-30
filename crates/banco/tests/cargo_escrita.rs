// Escrita de cargo e categoria de dado (spec 021 Fase 4, T4.1): criar e alterar cargo, criar e renomear categoria, com
// autorização no banco (`app.exigir_acao_empresa`), versão otimista, nível imutável, cargo Administrador só leitura e
// auditoria na mesma transação. Dados sintéticos (common::montar). Cada regra tem o caso feliz ao lado do infeliz.
mod common;

use banco::cargos::{
    AlteracaoCargo, ErroEscrita, Recusa, Resposta, alterar_cargo, criar_cargo, criar_categoria,
    listar_cargos, listar_categorias, renomear_categoria,
};
use common::{
    cargo_proprio, conceder, convidador, detalhe_evento, empresa, montar, nova_pessoa, segredo,
};

fn recusado(resultado: Result<impl std::fmt::Debug, ErroEscrita>) -> Recusa {
    match resultado {
        Err(ErroEscrita::Recusado(recusa)) => recusa,
        outro => panic!("esperava recusa, veio {outro:?}"),
    }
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

fn chaves(lista: &[&str]) -> Vec<String> {
    lista.iter().map(|c| (*c).to_owned()).collect()
}

// Feliz: administrador cria cargo de base Curador com permissão que ele tem; o cargo aparece na lista.
#[tokio::test]
async fn administrador_cria_cargo_com_permissao_que_tem() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let id = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Gestor de campo",
        "curador",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .expect("administrador cria cargo");
    let nome: String = sqlx::query_scalar("SELECT nome FROM app.cargo WHERE id = $1")
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(nome, "Gestor de campo");
}

// Infeliz: técnico tem concessão na empresa, mas não `gerenciar_cargo`: `SemAlcance` (403 na web), e nada é gravado.
#[tokio::test]
async fn tecnico_sem_acao_nao_cria_cargo() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let tecnico = convidador(&pool, &e, "tecnico").await;
    let r = criar_cargo(
        &pool,
        tecnico,
        e.id,
        "Intruso",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(r), Recusa::SemAlcance);
}

// Infeliz: administrador de outra empresa, sem concessão nesta: `SemAcesso` (404), igual ao id inexistente.
#[tokio::test]
async fn administrador_de_outra_empresa_recebe_sem_acesso() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let outra = empresa(&pool).await;
    let r = criar_cargo(
        &pool,
        outra.admin,
        e.id,
        "Alheio",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(r), Recusa::SemAcesso);
}

// Infeliz: base Administrador não se cria (nasce com a empresa); base fora da lista é inválida.
#[tokio::test]
async fn base_administrador_e_base_desconhecida_sao_recusadas() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let fixo = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Outro admin",
        "administrador",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(fixo), Recusa::CargoFixo);
    let invalida = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Estranho",
        "diretor",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(invalida), Recusa::BaseInvalida);
}

// Infeliz: ação fora do catálogo delegável é recusada; nome vazio e nome repetido também.
#[tokio::test]
async fn permissao_fora_do_catalogo_nome_vazio_e_repetido_sao_recusados() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let fora = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Inventado",
        "usuario",
        &chaves(&["acao_inexistente"]),
        &s,
    )
    .await;
    assert_eq!(recusado(fora), Recusa::PermissaoInvalida);
    let vazio = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "   ",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(vazio), Recusa::NomeInvalido);
    criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Único",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .unwrap();
    let repetido = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Único",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(repetido), Recusa::NomeRepetido);
}

// Feliz e infeliz de versão: a versão lida é a atual, grava e devolve a versão nova; versão velha recusa (409) e não grava.
#[tokio::test]
async fn alteracao_com_versao_atual_grava_e_versao_velha_recusa() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let id = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Campo",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .unwrap();
    let nova = alterar_cargo(
        &pool,
        e.admin,
        alteracao(e.id, id, "Campo 2", &chaves(&["ver"]), 1),
        &s,
    )
    .await
    .unwrap();
    assert_eq!(nova, 2);
    let velha = alterar_cargo(
        &pool,
        e.admin,
        alteracao(e.id, id, "Campo 3", &chaves(&["ver"]), 1),
        &s,
    )
    .await;
    assert_eq!(recusado(velha), Recusa::VersaoAntiga);
    let nome: String = sqlx::query_scalar("SELECT nome FROM app.cargo WHERE id = $1")
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(nome, "Campo 2", "versão velha não grava");
}

// Infeliz: cargo inexistente ou de outra empresa dá `CargoNaoEncontrado` (404 igual); cargo Administrador não se edita.
#[tokio::test]
async fn cargo_inexistente_e_cargo_administrador_sao_recusados() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let inexistente = alterar_cargo(
        &pool,
        e.admin,
        alteracao(e.id, 999_999_999, "X", &chaves(&["ver"]), 1),
        &s,
    )
    .await;
    assert_eq!(recusado(inexistente), Recusa::CargoNaoEncontrado);
    let admin_id: i64 = sqlx::query_scalar(
        "SELECT id FROM app.cargo WHERE empresa_id = $1 AND base = 'administrador'",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let fixo = alterar_cargo(
        &pool,
        e.admin,
        alteracao(e.id, admin_id, "Admin 2", &chaves(&["ver"]), 1),
        &s,
    )
    .await;
    assert_eq!(recusado(fixo), Recusa::CargoFixo);
}

// Feliz e infeliz de auditoria: a alteração grava `cargo_alterado` na mesma transação; sem permissão não há evento.
#[tokio::test]
async fn cargo_gravado_tem_auditoria_e_recusado_nao_tem() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    // Conta só a empresa deste teste: os testes de outras empresas rodam em paralelo no mesmo banco.
    let antes: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria WHERE acao = 'cargo_alterado' AND empresa_id = $1",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let tecnico = convidador(&pool, &e, "tecnico").await;
    let _ = criar_cargo(
        &pool,
        tecnico,
        e.id,
        "Negado",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    let id = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Gravado",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .unwrap();
    let depois: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria WHERE acao = 'cargo_alterado' AND empresa_id = $1",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(depois - antes, 1, "só o cargo gravado tem evento (id {id})");
}

// Auditoria do que foi gravado: `ver_revisao_em_analise` entra sozinho com ação de revisão (0021) e o evento lista
// as chaves persistidas em ordem de código, não as pedidas. Criar e alterar, com a mesma regra.
#[tokio::test]
async fn auditoria_grava_permissoes_persistidas_ordenadas() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let id = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Revisor",
        "curador",
        &chaves(&["publicar_camada", "ver"]),
        &s,
    )
    .await
    .expect("administrador cria cargo com ação de revisão");
    let mut tx = pool.begin().await.unwrap();
    let criado = detalhe_evento(&mut tx, e.admin, "cargo_alterado").await;
    tx.commit().await.unwrap();
    assert_eq!(
        criado["permissoes"],
        serde_json::json!(["publicar_camada", "ver", "ver_revisao_em_analise"]),
        "criar: evento tem o conjunto persistido (cargo {id})"
    );
    let versao: i32 = sqlx::query_scalar("SELECT versao FROM app.cargo WHERE id = $1")
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    alterar_cargo(
        &pool,
        e.admin,
        alteracao(
            e.id,
            id,
            "Revisor",
            &chaves(&["tornar_revisao_vigente", "ver"]),
            versao,
        ),
        &s,
    )
    .await
    .expect("administrador altera cargo");
    let mut tx = pool.begin().await.unwrap();
    let alterado = detalhe_evento(&mut tx, e.admin, "cargo_alterado").await;
    tx.commit().await.unwrap();
    assert_eq!(
        alterado["permissoes"],
        serde_json::json!(["tornar_revisao_vigente", "ver", "ver_revisao_em_analise"]),
        "alterar: evento tem o conjunto persistido"
    );
}

// Categoria: criar feliz, nome repetido recusado, renomear feliz, renomear de outra empresa recusado (404).
#[tokio::test]
async fn categoria_criar_renomear_com_negativos() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let id = criar_categoria(&pool, e.admin, e.id, "Pessoal", &s)
        .await
        .unwrap();
    let repetida = criar_categoria(&pool, e.admin, e.id, "Pessoal", &s).await;
    assert_eq!(recusado(repetida), Recusa::NomeRepetido);
    renomear_categoria(&pool, e.admin, e.id, id, "Pessoal 2", "Pessoal", &s)
        .await
        .unwrap();
    let outra = empresa(&pool).await;
    let alheia = renomear_categoria(&pool, outra.admin, e.id, id, "Invasor", "Pessoal 2", &s).await;
    assert_eq!(recusado(alheia), Recusa::SemAcesso);
    let tecnico = convidador(&pool, &e, "tecnico").await;
    let sem_acao = criar_categoria(&pool, tecnico, e.id, "Sem acao", &s).await;
    assert_eq!(recusado(sem_acao), Recusa::SemAlcance);
}

// Regressão (0021): `gerenciar_cargo` e `gerenciar_categoria_dado` só numa fazenda não valem na empresa inteira. Antes
// da correção, `app.autorizado` com fazenda nula aceitava a concessão da fazenda e listar/criar passavam.
#[tokio::test]
async fn acao_so_na_fazenda_nao_lista_nem_cria_cargo_nem_categoria() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let cargo = cargo_proprio(
        &pool,
        e.id,
        "tecnico",
        &["ver", "gerenciar_cargo", "gerenciar_categoria_dado"],
    )
    .await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, cargo, e.id, Some(e.fazenda_a), &[]).await;
    assert_eq!(
        listar_cargos(&pool, pessoa, e.id, &s).await.unwrap(),
        Resposta::SemAlcance
    );
    assert_eq!(
        listar_categorias(&pool, pessoa, e.id, &s).await.unwrap(),
        Resposta::SemAlcance
    );
    let cargo_novo = criar_cargo(
        &pool,
        pessoa,
        e.id,
        "Da fazenda",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(cargo_novo), Recusa::SemAlcance);
    let categoria_nova = criar_categoria(&pool, pessoa, e.id, "Da fazenda", &s).await;
    assert_eq!(recusado(categoria_nova), Recusa::SemAlcance);
    let gravadas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.cargo WHERE empresa_id = $1 AND nome = 'Da fazenda'",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(gravadas, 0, "recusado não grava cargo");
}

// Feliz: as mesmas ações concedidas na empresa inteira listam e criam (o negativo acima não é só recusa geral).
#[tokio::test]
async fn acao_na_empresa_inteira_lista_e_cria_cargo_e_categoria() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let cargo = cargo_proprio(
        &pool,
        e.id,
        "tecnico",
        &["ver", "gerenciar_cargo", "gerenciar_categoria_dado"],
    )
    .await;
    // Nível 3 (Curador): só quem tem nível acima do novo cargo (1) concede a permissão (`_nivel_permite`).
    sqlx::query("UPDATE app.cargo SET nivel = 3 WHERE id = $1")
        .bind(cargo)
        .execute(&pool)
        .await
        .unwrap();
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, cargo, e.id, None, &[]).await;
    assert!(matches!(
        listar_cargos(&pool, pessoa, e.id, &s).await.unwrap(),
        Resposta::Lista(_)
    ));
    assert!(matches!(
        listar_categorias(&pool, pessoa, e.id, &s).await.unwrap(),
        Resposta::Lista(_)
    ));
    criar_cargo(
        &pool,
        pessoa,
        e.id,
        "Da empresa",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .expect("empresa inteira cria cargo");
    criar_categoria(&pool, pessoa, e.id, "Da empresa", &s)
        .await
        .expect("empresa inteira cria categoria");
}
