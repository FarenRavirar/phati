mod common;

#[tokio::test]
async fn cada_indice_de_escopo_fk_e_auditoria_existe() {
    let pool = common::banco().await;
    for nome in [
        "concessao_escopo_idx",
        "nivel_divisao_empresa_idx",
        "empresa_id_fazenda_idx",
        "sub_area_escopo_idx",
        "cargo_empresa_idx",
        "versao_escopo_idx",
        "valor_escopo_idx",
        "auditoria_pessoa_data_idx",
        "feicao_geometria_idx",
        "cargo_permissao_cargo_idx",
        "concessao_categoria_categoria_idx",
        "sub_area_pai_idx",
        "camada_escopo_idx",
        "versao_camada_escopo_idx",
        "feicao_escopo_idx",
        "valor_atributo_escopo_idx",
        "evento_auditoria_pessoa_idx",
    ] {
        let existe: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='app' AND indexname=$1)",
        )
        .bind(nome)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(existe, "índice ausente: {nome}");
    }
    // O nome não basta: a definição do índice geométrico é gist sobre feicao.geometria.
    let definicao: String = sqlx::query_scalar(
        "SELECT indexdef FROM pg_indexes WHERE schemaname='app' AND indexname='feicao_geometria_idx'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        definicao.contains("ON app.feicao USING gist (geometria)"),
        "definição inesperada: {definicao}"
    );
}
