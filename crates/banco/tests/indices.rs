mod common;

// Cada índice tem de existir com tabela, método e colunas na ordem certa.
const ESPERADOS: [(&str, &str, &str, &[&str]); 17] = [
    (
        "concessao_escopo_idx",
        "concessao",
        "btree",
        &["pessoa_id", "empresa_id", "fazenda_id", "sub_area_id"],
    ),
    (
        "nivel_divisao_empresa_idx",
        "nivel_divisao",
        "btree",
        &["empresa_id", "nivel"],
    ),
    (
        "empresa_id_fazenda_idx",
        "fazenda",
        "btree",
        &["empresa_id", "id"],
    ),
    (
        "sub_area_escopo_idx",
        "sub_area",
        "btree",
        &["empresa_id", "fazenda_id", "pai_id"],
    ),
    ("cargo_empresa_idx", "cargo", "btree", &["empresa_id"]),
    (
        "versao_escopo_idx",
        "versao_camada",
        "btree",
        &["empresa_id", "fazenda_id", "camada_id"],
    ),
    (
        "valor_escopo_idx",
        "valor_atributo",
        "btree",
        &["empresa_id", "fazenda_id", "sub_area_id", "feicao_id"],
    ),
    (
        "auditoria_pessoa_data_idx",
        "evento_auditoria",
        "btree",
        &["pessoa_id", "criado_em"],
    ),
    ("feicao_geometria_idx", "feicao", "gist", &["geometria"]),
    (
        "cargo_permissao_cargo_idx",
        "cargo_permissao",
        "btree",
        &["cargo_id", "permissao_id"],
    ),
    (
        "concessao_categoria_categoria_idx",
        "concessao_categoria",
        "btree",
        &["categoria", "concessao_id"],
    ),
    (
        "sub_area_pai_idx",
        "sub_area",
        "btree",
        &["empresa_id", "fazenda_id", "pai_id"],
    ),
    (
        "camada_escopo_idx",
        "camada",
        "btree",
        &["empresa_id", "fazenda_id"],
    ),
    (
        "versao_camada_escopo_idx",
        "versao_camada",
        "btree",
        &["empresa_id", "fazenda_id", "camada_id"],
    ),
    (
        "feicao_escopo_idx",
        "feicao",
        "btree",
        &["empresa_id", "fazenda_id", "sub_area_id"],
    ),
    (
        "valor_atributo_escopo_idx",
        "valor_atributo",
        "btree",
        &["empresa_id", "fazenda_id", "sub_area_id", "feicao_id"],
    ),
    (
        "evento_auditoria_pessoa_idx",
        "evento_auditoria",
        "btree",
        &["pessoa_id", "criado_em"],
    ),
];

#[tokio::test]
async fn cada_indice_de_escopo_fk_e_auditoria_tem_colunas_esperadas() {
    let pool = common::banco().await;
    for (nome, tabela, metodo, colunas) in ESPERADOS {
        let resultado: Option<(String, String, Vec<String>)> = sqlx::query_as(
            "SELECT t.relname::text, am.amname::text,
                    array_agg(a.attname::text ORDER BY k.ord)
             FROM pg_index i
             JOIN pg_class ic ON ic.oid = i.indexrelid
             JOIN pg_namespace n ON n.oid = ic.relnamespace
             JOIN pg_class t ON t.oid = i.indrelid
             JOIN pg_am am ON am.oid = ic.relam
             CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
             WHERE n.nspname = 'app' AND ic.relname = $1
             GROUP BY t.relname, am.amname",
        )
        .bind(nome)
        .fetch_optional(&pool)
        .await
        .unwrap();
        let (tabela_atual, metodo_atual, colunas_atuais) =
            resultado.unwrap_or_else(|| panic!("índice ausente: {nome}"));
        assert_eq!(tabela_atual, tabela, "tabela errada em {nome}");
        assert_eq!(metodo_atual, metodo, "método errado em {nome}");
        assert_eq!(colunas_atuais, colunas, "colunas erradas em {nome}");
    }
}
