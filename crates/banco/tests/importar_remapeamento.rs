// Spec 020 T5.13 (R33): o importador remapeia as referências do detalhe de auditoria (`de`/`para` de
// titularidade, `tema_id` de tipo de estudo), recusa destino não vazio, grava o município (vazio vira nulo),
// reconstrói o caminho da sub-área com os ids do destino e converte a categoria da concessão em texto.
// Dados sintéticos; origem e destino são bancos descartáveis (common::par_importacao).
mod common;

use banco::{ErroBanco, importar};
use serde_json::Value;
use sqlx::PgPool;

async fn id_destino(destino: &PgPool, tabela: &str, fonte_id: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT destino_id FROM app.importacao_origem WHERE fonte_tabela = $1 AND fonte_id = $2",
    )
    .bind(tabela)
    .bind(fonte_id)
    .fetch_one(destino)
    .await
    .unwrap()
}

async fn id_destino_pessoa(destino: &PgPool, fonte_id: &str) -> i64 {
    id_destino(destino, "pessoa", fonte_id).await
}

async fn nivel_sub_area(destino: &PgPool, id: i64) -> i32 {
    sqlx::query_scalar("SELECT nivel FROM app.sub_area WHERE id = $1")
        .bind(id)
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
        &common::segredo_teste(),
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
        &common::segredo_teste(),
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
        &common::segredo_teste(),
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
        &common::segredo_teste(),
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
        &common::segredo_teste(),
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
        &common::segredo_teste(),
    )
    .await
    .expect("primeira importação");
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("reexecução sem erro");
    par.limpar().await;
}

#[tokio::test]
async fn municipio_da_origem_vai_ao_destino_e_vazio_vira_nulo() {
    // Feliz: fazenda 1 tem município na origem e segue como está. Infeliz: fazenda 2 tem '' na origem (o Django usa
    // default vazio) e vai nula ao destino (ausente é nulo, não texto vazio).
    let par = common::par_importacao("municipio").await;
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("importação do fixture");
    let um: Option<String> =
        sqlx::query_scalar("SELECT municipio FROM app.fazenda WHERE nome = 'Fazenda Sintetica Um'")
            .fetch_one(&par.destino)
            .await
            .unwrap();
    let dois: Option<String> = sqlx::query_scalar(
        "SELECT municipio FROM app.fazenda WHERE nome = 'Fazenda Sintetica Dois'",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert_eq!(um.as_deref(), Some("Cidade Sintetica"));
    assert_eq!(
        dois, None,
        "município vazio na origem deveria ser nulo no destino"
    );
    par.limpar().await;
}

#[tokio::test]
async fn caminho_da_sub_area_usa_os_ids_do_destino() {
    // Os ids da origem (101, 102) não existem como ids do destino (sequência avançada): o caminho do filho
    // tem de citar o id do pai no destino, no formato do gatilho do Django (`/` na raiz, `/<pai>/` no filho).
    let par = common::par_importacao("caminho_sub_area").await;
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("importação com sub-áreas");
    let raiz = id_destino(&par.destino, "sub_area", "101").await;
    let filho = id_destino(&par.destino, "sub_area", "102").await;
    assert_ne!(raiz, 101, "id do destino tem de diferir do id da origem");
    assert_ne!(filho, 102, "id do destino tem de diferir do id da origem");
    let caminho_raiz: String = sqlx::query_scalar("SELECT caminho FROM app.sub_area WHERE id = $1")
        .bind(raiz)
        .fetch_one(&par.destino)
        .await
        .unwrap();
    let caminho_filho: String =
        sqlx::query_scalar("SELECT caminho FROM app.sub_area WHERE id = $1")
            .bind(filho)
            .fetch_one(&par.destino)
            .await
            .unwrap();
    assert_eq!(caminho_raiz, "/");
    assert_eq!(caminho_filho, format!("/{raiz}/"));
    par.limpar().await;
}

#[tokio::test]
async fn nivel_da_sub_area_vai_da_origem_ao_destino_em_raiz_e_filha() {
    // O Django grava `sub_area.nivel` (raiz 1, filha 2); o importador copia o valor, não o recalcula. A filha tem de sair
    // com nível 2 e com o pai do destino, não com o padrão 1 do esquema.
    let par = common::par_importacao("nivel_sub_area").await;
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("importação com sub-áreas de níveis 1 e 2");
    let raiz = id_destino(&par.destino, "sub_area", "101").await;
    let filho = id_destino(&par.destino, "sub_area", "102").await;
    assert_eq!(
        nivel_sub_area(&par.destino, raiz).await,
        1,
        "raiz tem de sair com nível 1"
    );
    assert_eq!(
        nivel_sub_area(&par.destino, filho).await,
        2,
        "filha tem de sair com nível 2, como na origem"
    );
    par.limpar().await;
}

#[tokio::test]
async fn concessao_categoria_grava_a_chave_da_categoria_no_destino() {
    // Feliz: categoria_id 1 (categoria_dado 'geral') vira o texto 'geral' em concessao_categoria do destino.
    let par = common::par_importacao("concessao_categoria").await;
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("importação com categoria de concessão");
    let concessao = id_destino(&par.destino, "concessao", "1").await;
    let categorias: Vec<String> =
        sqlx::query_scalar("SELECT categoria FROM app.concessao_categoria WHERE concessao_id = $1")
            .bind(concessao)
            .fetch_all(&par.destino)
            .await
            .unwrap();
    assert_eq!(categorias, vec!["geral".to_owned()]);
    par.limpar().await;
}

#[tokio::test]
async fn concessao_categoria_sem_categoria_importada_recusa_sem_gravar() {
    // Infeliz: categoria_id 999 não existe na origem: a importação recusa e nada fica gravado.
    let par = common::par_importacao("concessao_categoria_sem_destino").await;
    sqlx::query(
        "INSERT INTO concessao_categoria (id, concessao_id, categoria_id) VALUES (2, 1, 999)",
    )
    .execute(&par.origem)
    .await
    .unwrap();
    let erro = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(&erro, ErroBanco::ReferenciaSemDestino(tabela) if tabela == "categoria_dado"),
        "erro: {erro}"
    );
    let gravadas: i64 = sqlx::query_scalar("SELECT count(*) FROM app.importacao_origem")
        .fetch_one(&par.destino)
        .await
        .unwrap();
    assert_eq!(gravadas, 0, "recusa não pode deixar linha gravada");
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
        &common::segredo_teste(),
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

#[tokio::test]
async fn evento_com_pessoa_apagada_na_origem_importa_com_nulo_e_conta() {
    // Infeliz: `pessoa_id` sem pessoa importada (o Django não tem FK em evento_auditoria, então o registro sobrevive).
    // Antes, a referência aborta a importação com ReferenciaSemDestino; agora sai NULL e conta 1.
    let par = common::par_importacao("evento_pessoa_apagada").await;
    inserir_evento_origem(&par.origem, 6, "concessao_criada", "Empresa", r#"{}"#).await;
    sqlx::query("UPDATE evento_auditoria SET pessoa_id = 999 WHERE id = 6")
        .execute(&par.origem)
        .await
        .unwrap();
    let relatorio = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("importação com pessoa_id sem destino não pode abortar");
    let pessoa: Option<i64> = sqlx::query_scalar(
        "SELECT pessoa_id FROM app.evento_auditoria WHERE acao = 'concessao_criada' AND alvo_tipo = 'Empresa' ORDER BY id DESC LIMIT 1",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert_eq!(
        pessoa, None,
        "pessoa sem destino vira NULL, não id da origem"
    );
    assert_eq!(
        relatorio.referencias_sem_destino, 1,
        "a pessoa perdida precisa ser contada"
    );
    par.limpar().await;
}

#[tokio::test]
async fn concessao_categoria_sem_chave_grava_texto_por_id_como_o_django() {
    // Feliz (Django): Geral com chave nula e categoria criada pelo Administrador sem chave. A importação não aborta,
    // e cada uma grava `id:<id do destino>`, textos distintos.
    let par = common::par_importacao("concessao_categoria_sem_chave").await;
    sqlx::query("UPDATE categoria_dado SET chave = NULL WHERE id = 1")
        .execute(&par.origem)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO categoria_dado (id, nome, empresa_id, chave) VALUES (2, 'Criada pelo Administrador', 1, NULL)",
    )
    .execute(&par.origem)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO concessao_categoria (id, concessao_id, categoria_id) VALUES (2, 1, 2)",
    )
    .execute(&par.origem)
    .await
    .unwrap();
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("importação com categoria sem chave");
    let concessao = id_destino(&par.destino, "concessao", "1").await;
    let textos: Vec<String> = sqlx::query_scalar(
        "SELECT categoria FROM app.concessao_categoria WHERE concessao_id = $1 ORDER BY categoria",
    )
    .bind(concessao)
    .fetch_all(&par.destino)
    .await
    .unwrap();
    let geral = id_destino(&par.destino, "categoria_dado", "1").await;
    let criada = id_destino(&par.destino, "categoria_dado", "2").await;
    let mut esperado = vec![format!("id:{geral}"), format!("id:{criada}")];
    esperado.sort();
    assert_eq!(textos, esperado);
    par.limpar().await;
}
