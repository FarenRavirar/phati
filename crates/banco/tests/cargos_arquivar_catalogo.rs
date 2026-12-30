// Catálogo de permissões, detalhe de cargo e arquivar e desarquivar categoria de dado (spec 021 Fase 4, T4.1; migração 0022).
// Feliz e negativo lado a lado: técnico sem a ação (`SemAlcance`), administrador de outra empresa (`SemAcesso`), id
// inexistente (`NaoEncontrado`), recusas de regra (já arquivada, última ativa, já ativa) e a atomicidade com a auditoria.
// Dados sintéticos (common::montar, common::empresa, common::convidador).
mod common;

use banco::cargos::{
    Detalhe, ErroEscrita, Recusa, Resposta, arquivar_categoria, catalogo_permissoes,
    criar_categoria, desarquivar_categoria, detalhar_cargo, listar_categorias,
};
use common::{convidador, empresa, montar, segredo};
use sqlx::{AssertSqlSafe, PgPool};

// Três categorias da empresa com nomes próprios de teste (o nome é único por empresa, 0020).
async fn categoria(pool: &PgPool, quem: i64, empresa: i64, nome: &str) -> i64 {
    let s = segredo(pool).await;
    criar_categoria(pool, quem, empresa, nome, &s)
        .await
        .expect("administrador cria categoria")
}

// Quantas linhas de auditoria existem para a ação e a categoria dada (o alvo fica no detalhe).
async fn auditorias(pool: &PgPool, acao: &str, categoria: i64) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria WHERE acao = $1 AND detalhe->>'categoria_dado_id' = $2::text",
    )
    .bind(acao)
    .bind(categoria)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Situação da categoria como a listagem a devolve: `arquivada` (true ou false).
async fn arquivada(pool: &PgPool, quem: i64, empresa: i64, id: i64) -> bool {
    let s = segredo(pool).await;
    let Resposta::Lista(lista) = listar_categorias(pool, quem, empresa, &s).await.unwrap() else {
        panic!("administrador lista categorias");
    };
    lista
        .iter()
        .find(|c| c.id == id)
        .expect("categoria na lista")
        .arquivada
}

// Feliz: o administrador vê o catálogo sem as permissões da plataforma, com rótulo em português e a marca de delegável,
// em ordem de rótulo.
#[tokio::test]
async fn catalogo_do_administrador_sem_permissao_de_plataforma_e_em_ordem() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let Resposta::Lista(lista) = catalogo_permissoes(&pool, e.admin, e.id, &s).await.unwrap()
    else {
        panic!("administrador vê o catálogo");
    };
    assert!(!lista.is_empty(), "{lista:?}");
    assert!(
        lista.iter().all(|p| p.chave != "criar_empresa"
            && p.chave != "ver_monitor_google"
            && p.chave != "ver_armazenamento_plataforma"),
        "{lista:?}"
    );
    assert!(lista.iter().all(|p| !p.descricao.is_empty()), "{lista:?}");
    // A ordem é a do banco (`ORDER BY descricao`, collation do banco): comparar strings do Rust daria outra ordem com acento.
    let esperada: Vec<String> = sqlx::query_scalar(
        "SELECT chave FROM app.permissao WHERE chave NOT IN ('criar_empresa', 'ver_monitor_google', 'ver_armazenamento_plataforma') ORDER BY descricao, chave",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let obtida: Vec<String> = lista.iter().map(|p| p.chave.clone()).collect();
    assert_eq!(obtida, esperada, "ordem do rótulo");
}

// Negativo: técnico com concessão sem a ação de cargo recebe `SemAlcance`; administrador de outra empresa, `SemAcesso`.
#[tokio::test]
async fn catalogo_negado_sem_acao_ou_fora_da_empresa() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let tecnico = convidador(&pool, &e, "tecnico").await;
    assert_eq!(
        catalogo_permissoes(&pool, tecnico, e.id, &s).await.unwrap(),
        Resposta::SemAlcance
    );
    let outra = empresa(&pool).await;
    assert_eq!(
        catalogo_permissoes(&pool, outra.admin, e.id, &s)
            .await
            .unwrap(),
        Resposta::SemAcesso
    );
}

// Feliz: o detalhe traz nome, nível, base, versão e as permissões vigentes do cargo da própria empresa.
#[tokio::test]
async fn detalhe_do_cargo_da_propria_empresa() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    let Detalhe::Achado(linha) = detalhar_cargo(&pool, e.admin, e.id, tec, &s).await.unwrap()
    else {
        panic!("administrador vê o cargo técnico");
    };
    assert_eq!(linha.id, tec);
    assert!(linha.versao >= 1, "{linha:?}");
}

// Negativo: cargo inexistente é `NaoEncontrado`; técnico sem a ação é `SemAlcance`; outra empresa é `SemAcesso`.
#[tokio::test]
async fn detalhe_do_cargo_negado_ou_inexistente() {
    let (pool, e, tec) = montar().await;
    let s = segredo(&pool).await;
    assert_eq!(
        detalhar_cargo(&pool, e.admin, e.id, 999_999_999, &s)
            .await
            .unwrap(),
        Detalhe::NaoEncontrado
    );
    let tecnico = convidador(&pool, &e, "tecnico").await;
    assert_eq!(
        detalhar_cargo(&pool, tecnico, e.id, tec, &s).await.unwrap(),
        Detalhe::SemAlcance
    );
    let outra = empresa(&pool).await;
    assert_eq!(
        detalhar_cargo(&pool, outra.admin, e.id, tec, &s)
            .await
            .unwrap(),
        Detalhe::SemAcesso
    );
}

// Feliz: arquivar tira a categoria das opções novas (marcada na listagem) e grava uma auditoria `categoria_dado_arquivada`.
#[tokio::test]
async fn arquivar_marca_a_categoria_e_grava_auditoria() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let _ativa = categoria(&pool, e.admin, e.id, "Ativa de teste A").await;
    let alvo = categoria(&pool, e.admin, e.id, "Alvo de teste A").await;
    arquivar_categoria(&pool, e.admin, e.id, alvo, &s)
        .await
        .expect("administrador arquiva");
    assert!(arquivada(&pool, e.admin, e.id, alvo).await);
    assert_eq!(auditorias(&pool, "categoria_dado_arquivada", alvo).await, 1);
}

// Infeliz: arquivar de novo, a última ativa e a inexistente são recusadas, sem auditoria nova e sem mudar o estado.
#[tokio::test]
async fn arquivar_recusa_ja_arquivada_ultima_ativa_e_inexistente() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let so = categoria(&pool, e.admin, e.id, "Unica de teste B").await;
    let ja = categoria(&pool, e.admin, e.id, "Ja arquivada de teste B").await;
    arquivar_categoria(&pool, e.admin, e.id, ja, &s)
        .await
        .unwrap();
    assert!(matches!(
        arquivar_categoria(&pool, e.admin, e.id, ja, &s).await,
        Err(ErroEscrita::Recusado(Recusa::CategoriaJaArquivada))
    ));
    assert_eq!(auditorias(&pool, "categoria_dado_arquivada", ja).await, 1);
    // Arquiva todas as ativas menos `so` (a empresa de teste pode já trazer categorias de fábrica): `so` vira a última.
    let outras: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM app.categoria_dado WHERE empresa_id = $1 AND arquivada_em IS NULL AND id <> $2",
    )
    .bind(e.id)
    .bind(so)
    .fetch_all(&pool)
    .await
    .unwrap();
    for id in outras {
        arquivar_categoria(&pool, e.admin, e.id, id, &s)
            .await
            .unwrap();
    }
    assert!(matches!(
        arquivar_categoria(&pool, e.admin, e.id, so, &s).await,
        Err(ErroEscrita::Recusado(Recusa::CategoriaUltimaAtiva))
    ));
    assert!(!arquivada(&pool, e.admin, e.id, so).await);
    assert_eq!(auditorias(&pool, "categoria_dado_arquivada", so).await, 0);
    assert!(matches!(
        arquivar_categoria(&pool, e.admin, e.id, 999_999_999, &s).await,
        Err(ErroEscrita::Recusado(Recusa::CategoriaNaoEncontrada))
    ));
}

// Infeliz: técnico sem a ação recebe `SemAlcance`; administrador de outra empresa, `SemAcesso`; nada muda.
#[tokio::test]
async fn arquivar_negado_sem_acao_ou_fora_da_empresa() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let _ativa = categoria(&pool, e.admin, e.id, "Ativa de teste C").await;
    let alvo = categoria(&pool, e.admin, e.id, "Alvo de teste C").await;
    let tecnico = convidador(&pool, &e, "tecnico").await;
    assert!(matches!(
        arquivar_categoria(&pool, tecnico, e.id, alvo, &s).await,
        Err(ErroEscrita::Recusado(Recusa::SemAlcance))
    ));
    let outra = empresa(&pool).await;
    assert!(matches!(
        arquivar_categoria(&pool, outra.admin, e.id, alvo, &s).await,
        Err(ErroEscrita::Recusado(Recusa::SemAcesso))
    ));
    assert!(!arquivada(&pool, e.admin, e.id, alvo).await);
}

// Desarquivar: a arquivada volta às opções e grava `categoria_dado_desarquivada`; a que já está ativa é recusada.
#[tokio::test]
async fn desarquivar_volta_a_categoria_e_recusa_a_ativa() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let _ativa = categoria(&pool, e.admin, e.id, "Ativa de teste D").await;
    let alvo = categoria(&pool, e.admin, e.id, "Alvo de teste D").await;
    assert!(matches!(
        desarquivar_categoria(&pool, e.admin, e.id, alvo, &s).await,
        Err(ErroEscrita::Recusado(Recusa::CategoriaJaAtiva))
    ));
    arquivar_categoria(&pool, e.admin, e.id, alvo, &s)
        .await
        .unwrap();
    desarquivar_categoria(&pool, e.admin, e.id, alvo, &s)
        .await
        .expect("administrador desarquiva");
    assert!(!arquivada(&pool, e.admin, e.id, alvo).await);
    assert_eq!(
        auditorias(&pool, "categoria_dado_desarquivada", alvo).await,
        1
    );
}

// Atomicidade: se a auditoria falha, o arquivamento não fica gravado (mesma transação, como em convidar_por_cpf).
// Banco próprio: CREATE/DROP TRIGGER toma trava exclusiva em `app.evento_auditoria` e não pode tocar o compartilhado.
#[tokio::test]
async fn falha_da_auditoria_desfaz_o_arquivamento() {
    let (pool, base, banco_nome) = common::banco_isolado("cargos_auditoria").await;
    let e = empresa(&pool).await;
    let s = segredo(&pool).await;
    let _ativa = categoria(&pool, e.admin, e.id, "Ativa de teste E").await;
    let alvo = categoria(&pool, e.admin, e.id, "Alvo de teste E").await;
    let n = common::nanos();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE FUNCTION app.teste_falha_auditoria_arquivar_{n}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF NEW.acao = 'categoria_dado_arquivada' AND NEW.detalhe->>'categoria_dado_id' = '{alvo}' THEN RAISE EXCEPTION 'falha de teste'; END IF;
           RETURN NEW;
         END $$;
         CREATE TRIGGER teste_falha_auditoria_arquivar_{n} BEFORE INSERT ON app.evento_auditoria
           FOR EACH ROW EXECUTE FUNCTION app.teste_falha_auditoria_arquivar_{n}();"
    )))
    .execute(&pool)
    .await
    .unwrap();
    let r = arquivar_categoria(&pool, e.admin, e.id, alvo, &s).await;
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP TRIGGER teste_falha_auditoria_arquivar_{n} ON app.evento_auditoria; DROP FUNCTION app.teste_falha_auditoria_arquivar_{n}();"
    )))
    .execute(&pool)
    .await
    .unwrap();
    assert!(matches!(r, Err(ErroEscrita::Banco(_))), "{r:?}");
    assert!(!arquivada(&pool, e.admin, e.id, alvo).await);
    pool.close().await;
    common::limpar_banco(&base, &banco_nome).await;
}

// Situação gravada no banco (sem a listagem): `true` se a categoria está arquivada.
async fn arquivada_no_banco(pool: &PgPool, id: i64) -> bool {
    sqlx::query_scalar("SELECT arquivada_em IS NOT NULL FROM app.categoria_dado WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

// Negativo: desarquivar com técnico sem a ação é `SemAlcance`; com administrador de outra empresa, `SemAcesso`.
// A categoria segue arquivada e nenhuma auditoria de desarquivamento é gravada.
#[tokio::test]
async fn desarquivar_negado_sem_acao_ou_fora_da_empresa() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let _ativa = categoria(&pool, e.admin, e.id, "Ativa de teste F").await;
    let alvo = categoria(&pool, e.admin, e.id, "Alvo de teste F").await;
    arquivar_categoria(&pool, e.admin, e.id, alvo, &s)
        .await
        .expect("administrador arquiva");
    let tecnico = convidador(&pool, &e, "tecnico").await;
    assert!(matches!(
        desarquivar_categoria(&pool, tecnico, e.id, alvo, &s).await,
        Err(ErroEscrita::Recusado(Recusa::SemAlcance))
    ));
    let outra = empresa(&pool).await;
    assert!(matches!(
        desarquivar_categoria(&pool, outra.admin, e.id, alvo, &s).await,
        Err(ErroEscrita::Recusado(Recusa::SemAcesso))
    ));
    assert!(arquivada_no_banco(&pool, alvo).await);
    assert!(arquivada(&pool, e.admin, e.id, alvo).await);
    assert_eq!(
        auditorias(&pool, "categoria_dado_desarquivada", alvo).await,
        0
    );
}

// IDOR: o administrador da empresa A, com `empresa = A`, não alcança categoria da empresa B. Arquivar e desarquivar
// devolvem `CategoriaNaoEncontrada`, e o estado da B fica igual (a categoria da B arquivada segue arquivada).
#[tokio::test]
async fn arquivar_e_desarquivar_nao_alcancam_categoria_de_outra_empresa() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let b = empresa(&pool).await;
    let _ativa_a = categoria(&pool, e.admin, e.id, "Ativa de teste G A").await;
    let _ativa_b = categoria(&pool, b.admin, b.id, "Ativa de teste G B").await;
    let alvo_b = categoria(&pool, b.admin, b.id, "Alvo de teste G B").await;
    assert!(matches!(
        arquivar_categoria(&pool, e.admin, e.id, alvo_b, &s).await,
        Err(ErroEscrita::Recusado(Recusa::CategoriaNaoEncontrada))
    ));
    assert!(!arquivada_no_banco(&pool, alvo_b).await);
    assert_eq!(
        auditorias(&pool, "categoria_dado_arquivada", alvo_b).await,
        0
    );
    arquivar_categoria(&pool, b.admin, b.id, alvo_b, &s)
        .await
        .expect("administrador da B arquiva");
    assert!(matches!(
        desarquivar_categoria(&pool, e.admin, e.id, alvo_b, &s).await,
        Err(ErroEscrita::Recusado(Recusa::CategoriaNaoEncontrada))
    ));
    assert!(arquivada_no_banco(&pool, alvo_b).await);
    assert_eq!(
        auditorias(&pool, "categoria_dado_desarquivada", alvo_b).await,
        0
    );
}

// Empresa arquivada nega escrita: arquivar e desarquivar recusam com `SemAlcance` (0021, `exigir_escrita_empresa`),
// sem mudar a categoria e sem auditoria.
#[tokio::test]
async fn arquivar_e_desarquivar_negados_com_empresa_arquivada() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let _ativa = categoria(&pool, e.admin, e.id, "Ativa de teste H").await;
    let alvo = categoria(&pool, e.admin, e.id, "Alvo de teste H").await;
    let ativa_antes = !arquivada_no_banco(&pool, alvo).await;
    assert!(ativa_antes);
    sqlx::query(
        "UPDATE app.empresa SET arquivada_em = now(), arquivada_por_id = $2, arquivamento = gen_random_uuid() WHERE id = $1",
    )
    .bind(e.id)
    .bind(e.admin)
    .execute(&pool)
    .await
    .unwrap();
    assert!(matches!(
        arquivar_categoria(&pool, e.admin, e.id, alvo, &s).await,
        Err(ErroEscrita::Recusado(Recusa::SemAlcance))
    ));
    assert!(!arquivada_no_banco(&pool, alvo).await);
    assert_eq!(auditorias(&pool, "categoria_dado_arquivada", alvo).await, 0);
    assert!(matches!(
        desarquivar_categoria(&pool, e.admin, e.id, alvo, &s).await,
        Err(ErroEscrita::Recusado(Recusa::SemAlcance))
    ));
    assert!(!arquivada_no_banco(&pool, alvo).await);
    assert_eq!(
        auditorias(&pool, "categoria_dado_desarquivada", alvo).await,
        0
    );
}
