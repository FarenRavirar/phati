// Regras de autoridade da escrita de cargo e categoria, corrigidas na revisão da 0021 (spec 021 Fase 4, T4.1). Cada regra
// tem o caso feliz ao lado do infeliz: nível de outra concessão não escala privilégio (2), Administrador de plataforma sem
// concessão passa (3), empresa arquivada nega escrita e não leitura (4), ação de revisão leva `ver_revisao_em_analise` (5),
// ação não delegável só grava o Administrador (6), renomear com nome antigo dá 409 (7), redefinir senha só para
// plataforma ou Administrador da empresa (8) e convidar em algum lugar conta para `pode_convidar` (9). Dados sintéticos.
mod common;

use banco::cargos::{
    ErroEscrita, Recusa, Resposta, criar_cargo, criar_categoria, listar_cargos, renomear_categoria,
};
use banco::pessoas::{self, Resposta as RespostaPessoas};
use common::{cargo_proprio, conceder, montar, nova_pessoa, segredo};

fn recusado(resultado: Result<impl std::fmt::Debug, ErroEscrita>) -> Recusa {
    match resultado {
        Err(ErroEscrita::Recusado(recusa)) => recusa,
        outro => panic!("esperava recusa, veio {outro:?}"),
    }
}

fn chaves(lista: &[&str]) -> Vec<String> {
    lista.iter().map(|c| (*c).to_owned()).collect()
}

// (2) Nível pela base (Django `NIVEL_DA_BASE`): uma concessão de base Usuário com `gerenciar_cargo` e outra de base
// Curador sem gerenciar não somam. Criar cargo de base Técnico (nível 2) exige que a MESMA concessão tenha
// gerenciar_cargo e base acima de Técnico. Feliz: a concessão de base Curador com gerenciar cria.
#[tokio::test]
async fn nivel_de_outra_concessao_nao_escala_privilegio() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let gerente = cargo_proprio(&pool, e.id, "usuario", &["gerenciar_cargo", "ver"]).await;
    let alto = cargo_proprio(&pool, e.id, "curador", &["ver"]).await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, gerente, e.id, None, &[]).await;
    conceder(&pool, pessoa, alto, e.id, None, &[]).await;
    let escalada = criar_cargo(
        &pool,
        pessoa,
        e.id,
        "Escalada",
        "tecnico",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(escalada), Recusa::SemAlcance);
    let gerente_curador = cargo_proprio(&pool, e.id, "curador", &["gerenciar_cargo", "ver"]).await;
    conceder(&pool, pessoa, gerente_curador, e.id, None, &[]).await;
    criar_cargo(
        &pool,
        pessoa,
        e.id,
        "Legitimo",
        "tecnico",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .expect("mesma concessão de base Curador com gerenciar cria");
}

// (2a) Cargo importado do Django não tem `nivel` preenchido (o destino guarda o padrão 0): a hierarquia é pela base.
// Curador importado (nivel 0) com `gerenciar_cargo` cria cargo de base Usuário; no sentido oposto, um Técnico novo
// (nivel 2) não altera um Curador importado (nivel 0). Sem derivar o nível da base, os dois casos invertem.
#[tokio::test]
async fn hierarquia_de_cargo_importado_usa_a_base_e_nao_o_nivel_gravado() {
    use banco::cargos::{AlteracaoCargo, alterar_cargo};
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;

    let curador_importado =
        cargo_proprio(&pool, e.id, "curador", &["gerenciar_cargo", "ver"]).await;
    let nivel_gravado: i32 = sqlx::query_scalar("SELECT nivel FROM app.cargo WHERE id = $1")
        .bind(curador_importado)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(nivel_gravado, 0, "simula o cargo importado do Django");
    let gestor = nova_pessoa(&pool, false, None).await;
    conceder(&pool, gestor, curador_importado, e.id, None, &[]).await;
    criar_cargo(
        &pool,
        gestor,
        e.id,
        "Do importado",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .expect("curador importado (nivel 0) cria cargo de base Usuário");

    let alvo_curador = cargo_proprio(&pool, e.id, "curador", &["ver"]).await;
    let tecnico_novo = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Tecnico novo",
        "tecnico",
        &chaves(&["gerenciar_cargo", "ver"]),
        &s,
    )
    .await
    .expect("administrador cria técnico com gerenciar_cargo");
    let tecnico = nova_pessoa(&pool, false, None).await;
    conceder(&pool, tecnico, tecnico_novo, e.id, None, &[]).await;
    let permissoes = chaves(&["ver"]);
    let alteracao = alterar_cargo(
        &pool,
        tecnico,
        AlteracaoCargo {
            empresa: e.id,
            cargo: alvo_curador,
            nome: "Tentativa",
            permissoes: &permissoes,
            versao_lida: 1,
        },
        &s,
    )
    .await;
    assert_eq!(
        recusado(alteracao),
        Recusa::SemAlcance,
        "técnico não altera curador importado (nivel 0)"
    );
}

// (2b) Nível só conta na concessão da empresa inteira: concessão de fazenda com `gerenciar_cargo` e base Curador não cria
// cargo de empresa (Técnico). Feliz: a mesma função com concessão da empresa inteira cria.
#[tokio::test]
async fn concessao_de_fazenda_nao_conta_para_nivel_da_empresa() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let basica = cargo_proprio(&pool, e.id, "usuario", &["gerenciar_cargo", "ver"]).await;
    let gerente = cargo_proprio(&pool, e.id, "curador", &["gerenciar_cargo", "ver"]).await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, basica, e.id, None, &[]).await;
    conceder(&pool, pessoa, gerente, e.id, Some(e.fazenda_a), &[]).await;
    let pela_fazenda = criar_cargo(
        &pool,
        pessoa,
        e.id,
        "Pela fazenda",
        "tecnico",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(pela_fazenda), Recusa::SemAlcance);
    conceder(&pool, pessoa, gerente, e.id, None, &[]).await;
    criar_cargo(
        &pool,
        pessoa,
        e.id,
        "Pela empresa",
        "tecnico",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .expect("concessão da empresa inteira com nível 3 cria");
}

// (2c) Concessão futura (`inicio` no futuro) não conta para o nível: só a vigente entra. Feliz: depois de vigente, cria.
#[tokio::test]
async fn concessao_futura_nao_conta_para_nivel() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let basica = cargo_proprio(&pool, e.id, "usuario", &["gerenciar_cargo", "ver"]).await;
    let gerente = cargo_proprio(&pool, e.id, "curador", &["gerenciar_cargo", "ver"]).await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, basica, e.id, None, &[]).await;
    conceder(&pool, pessoa, gerente, e.id, None, &[]).await;
    sqlx::query(
        "UPDATE app.concessao SET inicio = now() + interval '1 day' WHERE pessoa_id = $1 AND cargo_id = $2",
    )
    .bind(pessoa)
    .bind(gerente)
    .execute(&pool)
    .await
    .unwrap();
    let futura = criar_cargo(
        &pool,
        pessoa,
        e.id,
        "Futuro",
        "tecnico",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(futura), Recusa::SemAlcance);
    sqlx::query(
        "UPDATE app.concessao SET inicio = now() - interval '1 day' WHERE pessoa_id = $1 AND cargo_id = $2",
    )
    .bind(pessoa)
    .bind(gerente)
    .execute(&pool)
    .await
    .unwrap();
    criar_cargo(
        &pool,
        pessoa,
        e.id,
        "Vigente",
        "tecnico",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .expect("concessão já vigente cria");
}

// (3) Administrador de plataforma ativo, sem concessão na empresa, cria cargo. Infeliz: pessoa comum sem concessão, `SemAcesso`.
#[tokio::test]
async fn administrador_de_plataforma_sem_concessao_cria_cargo() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let plataforma = nova_pessoa(&pool, true, None).await;
    criar_cargo(
        &pool,
        plataforma,
        e.id,
        "Da plataforma",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await
    .expect("plataforma sem concessão cria");
    let comum = nova_pessoa(&pool, false, None).await;
    let r = criar_cargo(
        &pool,
        comum,
        e.id,
        "Intruso",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(r), Recusa::SemAcesso);
}

// (4) Empresa arquivada: cargo e categoria não se criam nem se renomeiam (`SemAlcance`), e a leitura da lista segue.
#[tokio::test]
async fn empresa_arquivada_nega_escrita_e_deixa_ler() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let categoria = criar_categoria(&pool, e.admin, e.id, "Antes", &s)
        .await
        .unwrap();
    // Arquivamento coerente (0003 `empresa_arquivamento_coerente`): data, quem arquivou e o id do arquivamento juntos.
    sqlx::query(
        "UPDATE app.empresa SET arquivada_em = now(), arquivada_por_id = $2, arquivamento = gen_random_uuid() WHERE id = $1",
    )
    .bind(e.id)
    .bind(e.admin)
    .execute(&pool)
    .await
    .unwrap();
    let cargo = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Depois",
        "usuario",
        &chaves(&["ver"]),
        &s,
    )
    .await;
    assert_eq!(recusado(cargo), Recusa::SemAlcance);
    let nova = criar_categoria(&pool, e.admin, e.id, "Depois", &s).await;
    assert_eq!(recusado(nova), Recusa::SemAlcance);
    let renomeio = renomear_categoria(&pool, e.admin, e.id, categoria, "Depois", "Antes", &s).await;
    assert_eq!(recusado(renomeio), Recusa::SemAlcance);
    assert!(matches!(
        listar_cargos(&pool, e.admin, e.id, &s).await.unwrap(),
        Resposta::Lista(_)
    ));
}

// (5) Ação de revisão entra com `ver_revisao_em_analise` (Django `CARGO_COM_REVISAO`). Infeliz: quem tem `gerenciar_cargo`
// e `publicar_camada`, mas não `ver_revisao_em_analise`, não concede publicar.
#[tokio::test]
async fn acao_de_revisao_grava_ver_revisao_junto() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let id = criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Revisor",
        "curador",
        &chaves(&["publicar_camada"]),
        &s,
    )
    .await
    .expect("administrador concede publicar_camada");
    let gravadas: Vec<String> = sqlx::query_scalar(
        "SELECT p.chave FROM app.cargo_permissao cp JOIN app.permissao p ON p.id = cp.permissao_id \
         WHERE cp.cargo_id = $1 AND cp.revogada_em IS NULL ORDER BY p.chave",
    )
    .bind(id)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert!(
        gravadas.contains(&"ver_revisao_em_analise".to_owned()),
        "{gravadas:?}"
    );
    assert!(
        gravadas.contains(&"publicar_camada".to_owned()),
        "{gravadas:?}"
    );
    let sem_revisao = cargo_proprio(
        &pool,
        e.id,
        "curador",
        &["gerenciar_cargo", "ver", "publicar_camada"],
    )
    .await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, sem_revisao, e.id, None, &[]).await;
    let r = criar_cargo(
        &pool,
        pessoa,
        e.id,
        "Sem revisao",
        "usuario",
        &chaves(&["publicar_camada"]),
        &s,
    )
    .await;
    assert_eq!(recusado(r), Recusa::SemAlcance);
}

// (6) `aprovar_geometria` é não delegável. Administrador grava; quem tem `gerenciar_cargo`, nível acima e a ação no
// próprio cargo, mas não é Administrador, não grava (a ação não é delegável).
#[tokio::test]
async fn permissao_nao_delegavel_so_o_administrador_concede() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    criar_cargo(
        &pool,
        e.admin,
        e.id,
        "Aprovador",
        "curador",
        &chaves(&["aprovar_geometria"]),
        &s,
    )
    .await
    .expect("administrador concede ação não delegável");
    let gerente = cargo_proprio(
        &pool,
        e.id,
        "curador",
        &["gerenciar_cargo", "ver", "aprovar_geometria"],
    )
    .await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, gerente, e.id, None, &[]).await;
    let r = criar_cargo(
        &pool,
        pessoa,
        e.id,
        "Nao delegavel",
        "usuario",
        &chaves(&["aprovar_geometria"]),
        &s,
    )
    .await;
    assert_eq!(recusado(r), Recusa::SemAlcance);
}

// (7) Renomear com o nome que quem edita viu: o primeiro passa; com o nome antigo, `CategoriaDesatualizada` (409) e nada grava.
#[tokio::test]
async fn renomear_com_nome_visto_antigo_recusa_409() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let id = criar_categoria(&pool, e.admin, e.id, "Pessoal", &s)
        .await
        .unwrap();
    renomear_categoria(&pool, e.admin, e.id, id, "Pessoal 2", "Pessoal", &s)
        .await
        .expect("nome visto atual renomeia");
    let velho = renomear_categoria(&pool, e.admin, e.id, id, "Outro", "Pessoal", &s).await;
    assert_eq!(recusado(velho), Recusa::CategoriaDesatualizada);
    let nome: String = sqlx::query_scalar("SELECT nome FROM app.categoria_dado WHERE id = $1")
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(nome, "Pessoal 2", "versão velha não grava");
}

// (8) `redefinir` na lista só para plataforma ou Administrador da empresa. Quem tem `redefinir_senha` como permissão de
// Curador não vê o botão; o Administrador da empresa vê.
#[tokio::test]
async fn redefinir_senha_so_para_plataforma_ou_administrador_da_empresa() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let resposta = pessoas::listar(&pool, e.admin, e.id, None, 1, 20, &s)
        .await
        .unwrap();
    let RespostaPessoas::Lista(admin) = resposta else {
        panic!("administrador lista");
    };
    assert!(admin.redefinir, "administrador da empresa redefine");
    let curador = cargo_proprio(&pool, e.id, "curador", &["ver", "redefinir_senha"]).await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, curador, e.id, None, &[]).await;
    let lista = pessoas::listar(&pool, pessoa, e.id, None, 1, 20, &s)
        .await
        .unwrap();
    let RespostaPessoas::Lista(lista) = lista else {
        panic!("curador com alcance lista");
    };
    assert!(
        !lista.redefinir,
        "permissão de Curador não redefine na lista"
    );
}

// (9) `pode_convidar` vale em algum lugar da empresa: concessão de fazenda com `convidar_pessoa` conta. Infeliz: quem só
// tem `redefinir_senha` (alcance, mas sem convidar) não convida.
#[tokio::test]
async fn convidar_em_algum_lugar_conta_para_pode_convidar() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let convida = cargo_proprio(&pool, e.id, "usuario", &["ver", "convidar_pessoa"]).await;
    let pessoa = nova_pessoa(&pool, false, None).await;
    conceder(&pool, pessoa, convida, e.id, Some(e.fazenda_a), &[]).await;
    let RespostaPessoas::Lista(lista) = pessoas::listar(&pool, pessoa, e.id, None, 1, 20, &s)
        .await
        .unwrap()
    else {
        panic!("convidador de fazenda lista");
    };
    assert!(
        lista.pode_convidar,
        "convida numa fazenda: conta para a empresa"
    );
    let so_redefine = cargo_proprio(&pool, e.id, "usuario", &["ver", "redefinir_senha"]).await;
    let outra = nova_pessoa(&pool, false, None).await;
    conceder(&pool, outra, so_redefine, e.id, Some(e.fazenda_a), &[]).await;
    let RespostaPessoas::Lista(sem) = pessoas::listar(&pool, outra, e.id, None, 1, 20, &s)
        .await
        .unwrap()
    else {
        panic!("alcance sem convidar lista");
    };
    assert!(!sem.pode_convidar, "sem convidar_pessoa não convida");
}
