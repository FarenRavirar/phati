// Spec 020 (R33, paridade com servidor/catalogo/migrations/0007): os CHECKs `documento_link_coerente` e
// `documento_link_host` recusam link fora do formato Drive e anexo com link. Dados sintéticos.
mod common;

async fn categorias(pool: &sqlx::PgPool) -> (i64, i64) {
    let cd: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome)
         VALUES (10, 'Dado documento teste')
         ON CONFLICT (empresa_id, nome) DO UPDATE SET nome = EXCLUDED.nome
         RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let cdoc: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_documento (empresa_id, nome) VALUES (10, 'Contrato documento teste') RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    (cd, cdoc)
}

// Insere um anexo sintético. Devolve o nome da restrição violada (ou a mensagem, se não for violação de restrição).
async fn inserir(
    pool: &sqlx::PgPool,
    origem: &str,
    link: &str,
    tamanho: Option<i64>,
    estado: &str,
) -> Result<(), String> {
    let (cd, cdoc) = categorias(pool).await;
    sqlx::query(
        "INSERT INTO app.documento (empresa_id, fazenda_id, categoria_documento_id, categoria_dado_id, criado_por_id, origem, link_url, tamanho_bytes, estado)
         VALUES (10, 20, $1, $2, 30, $3, $4, $5, $6)",
    )
    .bind(cdoc)
    .bind(cd)
    .bind(origem)
    .bind(link)
    .bind(tamanho)
    .bind(estado)
    .execute(pool)
    .await
    .map(|_| ())
    .map_err(|erro| match erro.as_database_error().and_then(|e| e.constraint().map(str::to_owned)) {
        Some(nome) => nome,
        None => erro.to_string(),
    })
}

#[tokio::test]
async fn link_drive_no_formato_e_arquivo_sem_link_sao_aceitos() {
    let pool = common::banco().await;
    inserir(
        &pool,
        "link_drive",
        "https://docs.google.com/document/d/sintetico",
        None,
        "ativo",
    )
    .await
    .expect("link do Drive com host permitido");
    inserir(&pool, "arquivo", "", Some(10), "ativo")
        .await
        .expect("arquivo sem link");
}

#[tokio::test]
async fn link_com_host_fora_da_lista_e_recusado() {
    let pool = common::banco().await;
    let nome = inserir(
        &pool,
        "link_drive",
        "https://evil.invalido/documento",
        None,
        "ativo",
    )
    .await
    .unwrap_err();
    assert_eq!(nome, "documento_link_host");
}

#[tokio::test]
async fn arquivo_com_link_e_link_com_tamanho_sao_recusados() {
    let pool = common::banco().await;
    let arquivo_com_link = inserir(
        &pool,
        "arquivo",
        "https://docs.google.com/x",
        Some(10),
        "ativo",
    )
    .await
    .unwrap_err();
    assert_eq!(arquivo_com_link, "documento_link_coerente");
    let link_com_tamanho = inserir(
        &pool,
        "link_drive",
        "https://docs.google.com/x",
        Some(10),
        "ativo",
    )
    .await
    .unwrap_err();
    assert_eq!(link_com_tamanho, "documento_link_coerente");
}

#[tokio::test]
async fn eliminado_com_link_vazio_e_aceito() {
    // Feliz: CHECK documento_link_coerente (migrations/0003, linha 331-334) aceita link_drive eliminado com link ''.
    let pool = common::banco().await;
    inserir(&pool, "link_drive", "", None, "eliminado")
        .await
        .expect("eliminado com link vazio");
}

#[tokio::test]
async fn eliminado_com_link_fora_do_formato_e_recusado() {
    // Infeliz: eliminado só dispensa o link quando ele é vazio; link http ou de outro formato é recusado.
    let pool = common::banco().await;
    let nome = inserir(
        &pool,
        "link_drive",
        "http://docs.google.com/x",
        None,
        "eliminado",
    )
    .await
    .unwrap_err();
    assert_eq!(nome, "documento_link_coerente");
}

#[tokio::test]
async fn ativo_com_link_vazio_no_formato_drive_e_recusado() {
    // Infeliz: em estado ativo, link_drive com link '' não passa no CHECK documento_link_coerente.
    let pool = common::banco().await;
    let nome = inserir(&pool, "link_drive", "", None, "ativo")
        .await
        .unwrap_err();
    assert_eq!(nome, "documento_link_coerente");
}
