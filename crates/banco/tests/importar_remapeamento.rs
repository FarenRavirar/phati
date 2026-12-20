// Spec 020 T5.13 (R33): o importador remapeia as referências do detalhe de auditoria (`de`/`para` de
// titularidade, `tema_id` de tipo de estudo), recusa destino não vazio e deixa nulo o município ausente na origem.
// Dados sintéticos; origem e destino são bancos descartáveis (common::par_importacao).
mod common;

use banco::{ErroBanco, importar};
use serde_json::Value;
use sqlx::PgPool;

async fn id_destino_pessoa(destino: &PgPool, fonte_id: &str) -> i64 {
    sqlx::query_scalar("SELECT destino_id FROM app.importacao_origem WHERE fonte_tabela = 'pessoa' AND fonte_id = $1")
        .bind(fonte_id)
        .fetch_one(destino)
        .await
        .unwrap()
}

async fn detalhe_da_acao(destino: &PgPool, acao: &str) -> Value {
    sqlx::query_scalar("SELECT detalhe FROM app.evento_auditoria WHERE acao = $1 ORDER BY id")
        .bind(acao)
        .fetch_one(destino)
        .await
        .unwrap()
}

// Linha de auditoria extra na origem (ids 6 a 8 depois da fixture de 1 a 5); só dado sintético.
async fn inserir_evento_origem(
    origem: &PgPool,
    id: i64,
    acao: &str,
    alvo_tipo: &str,
    detalhes: &str,
) {
    sqlx::query("INSERT INTO evento_auditoria (id, pessoa_id, acao, alvo_tipo, alvo_id, empresa_id, detalhes, hora_servidor) VALUES ($1, 1, $2, $3, NULL, 1, $4::jsonb, '2026-12-10 10:00+00')")
        .bind(id)
        .bind(acao)
        .bind(alvo_tipo)
        .bind(detalhes)
        .execute(origem)
        .await
        .unwrap();
}

#[tokio::test]
async fn titularidade_remapeia_de_e_para_para_ids_de_pessoa_do_destino() {
    let par = common::par_importacao("titularidade").await;
    inserir_evento_origem(
        &par.origem,
        6,
        "titularidade_transferida",
        "Empresa",
        r#"{"de": 1, "para": 2, "justificativa": "sintetica"}"#,
    )
    .await;
    let relatorio = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("importação com titularidade");
    let detalhe = detalhe_da_acao(&par.destino, "titularidade_transferida").await;
    let de = id_destino_pessoa(&par.destino, "1").await;
    let para = id_destino_pessoa(&par.destino, "2").await;
    assert_eq!(
        detalhe["de"],
        Value::from(de),
        "de deveria apontar a pessoa 1 do destino"
    );
    assert_eq!(
        detalhe["para"],
        Value::from(para),
        "para deveria apontar a pessoa 2 do destino"
    );
    assert_eq!(
        relatorio.referencias_sem_destino, 0,
        "todas as referências tinham destino"
    );
    par.limpar().await;
}

#[tokio::test]
async fn titularidade_com_pessoa_sem_destino_conta_e_remove_a_referencia() {
    // Infeliz: `para` aponta para pessoa que não existe na origem: sai do detalhe e conta como sem destino.
    let par = common::par_importacao("titularidade_sem_destino").await;
    inserir_evento_origem(
        &par.origem,
        6,
        "titularidade_transferida",
        "Empresa",
        r#"{"de": 1, "para": 999}"#,
    )
    .await;
    let relatorio = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("importação com referência perdida");
    let detalhe = detalhe_da_acao(&par.destino, "titularidade_transferida").await;
    assert!(
        detalhe.get("para").is_none(),
        "para sem destino não pode sair com id da origem: {detalhe}"
    );
    assert_eq!(
        detalhe["de"],
        Value::from(id_destino_pessoa(&par.destino, "1").await)
    );
    assert_eq!(relatorio.referencias_sem_destino, 1);
    par.limpar().await;
}

#[tokio::test]
async fn referencia_nula_no_detalhe_nao_conta_como_perdida() {
    // Feliz: `de` nulo não aponta para nada (não é pessoa perdida); `para` válido segue remapeado.
    let par = common::par_importacao("referencia_nula").await;
    inserir_evento_origem(
        &par.origem,
        6,
        "titularidade_transferida",
        "Empresa",
        r#"{"de": null, "para": 2, "justificativa": "sintetica"}"#,
    )
    .await;
    let relatorio = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("importação com referência nula");
    let detalhe = detalhe_da_acao(&par.destino, "titularidade_transferida").await;
    assert_eq!(
        detalhe["para"],
        Value::from(id_destino_pessoa(&par.destino, "2").await),
        "para válido deveria apontar a pessoa 2 do destino"
    );
    assert_eq!(
        relatorio.referencias_sem_destino, 0,
        "referência nula não é referência perdida"
    );
    par.limpar().await;
}

#[tokio::test]
async fn tipo_de_estudo_remapeia_tema_id_para_o_tema_importado() {
    let par = common::par_importacao("tema_id").await;
    inserir_evento_origem(
        &par.origem,
        6,
        "tipo_estudo_criado",
        "TipoEstudo",
        r#"{"tema_id": 1, "nome": "Tema sintetico"}"#,
    )
    .await;
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("importação com tipo de estudo");
    let tema_destino: i64 = sqlx::query_scalar("SELECT destino_id FROM app.importacao_origem WHERE fonte_tabela = 'catalogo_tema' AND fonte_id = '1'")
        .fetch_one(&par.destino)
        .await
        .unwrap();
    let detalhe = detalhe_da_acao(&par.destino, "tipo_estudo_criado").await;
    assert_eq!(detalhe["tema_id"], Value::from(tema_destino));
    par.limpar().await;
}

#[tokio::test]
async fn destino_com_linha_sem_origem_recusa_antes_de_gravar() {
    // Infeliz: semente da homologação (pessoa sem origem importada) no destino: recusa sem gravar nada.
    let par = common::par_importacao("destino_nao_vazio").await;
    sqlx::query("INSERT INTO app.pessoa (cpf, cpf_busca, senha_hash) VALUES ('semente', 'semente-busca', 'hash')")
        .execute(&par.destino)
        .await
        .unwrap();
    let erro = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .unwrap_err();
    assert!(matches!(erro, ErroBanco::DestinoNaoVazio), "erro: {erro}");
    let importadas: i64 = sqlx::query_scalar("SELECT count(*) FROM app.importacao_origem")
        .fetch_one(&par.destino)
        .await
        .unwrap();
    assert_eq!(
        importadas, 0,
        "nada pode ser gravado quando o destino não está vazio"
    );
    par.limpar().await;
}

#[tokio::test]
async fn reexecucao_sobre_o_proprio_destino_passa() {
    // Feliz: a segunda execução do mesmo Django não é destino não vazio (as linhas têm origem registrada).
    let par = common::par_importacao("reexecucao").await;
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("primeira importação");
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("reexecução sem erro");
    par.limpar().await;
}

#[tokio::test]
async fn fazenda_sem_municipio_na_origem_fica_nula_no_destino() {
    // Medido no Django (2026-12-20, information_schema): a tabela `fazenda` não tem coluna `municipio`, então o
    // importador não a copia e o destino fica nulo (ausente é nulo, não texto vazio). Sem coluna na origem, não há
    // conversão a testar.
    let par = common::par_importacao("municipio").await;
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("importação do fixture");
    let nulos: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.fazenda WHERE municipio IS NULL AND nome IN ('Fazenda Sintetica Um', 'Fazenda Sintetica Dois')",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert_eq!(
        nulos, 2,
        "município não copiado deveria ficar nulo nas duas fazendas"
    );
    par.limpar().await;
}

#[tokio::test]
async fn alvo_de_tipo_sem_tabela_mapeada_conta_como_perdido() {
    // Infeliz: alvo_tipo que o Django usa e o importador não mapeia, com id preenchido: alvo sai nulo e conta.
    let par = common::par_importacao("alvo_sem_mapa").await;
    inserir_evento_origem(
        &par.origem,
        6,
        "concessao_criada",
        "TipoSemMapa",
        r#"{"pessoa_id": 1}"#,
    )
    .await;
    sqlx::query("UPDATE evento_auditoria SET alvo_id = 1 WHERE id = 6")
        .execute(&par.origem)
        .await
        .unwrap();
    let relatorio = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("importação com alvo sem mapa");
    let alvo: Option<i64> = sqlx::query_scalar(
        "SELECT alvo_id FROM app.evento_auditoria WHERE alvo_tipo = 'TipoSemMapa'",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert_eq!(alvo, None, "alvo sem mapa não pode sair com id da origem");
    assert_eq!(
        relatorio.referencias_sem_destino, 1,
        "o alvo perdido precisa ser contado"
    );
    par.limpar().await;
}
