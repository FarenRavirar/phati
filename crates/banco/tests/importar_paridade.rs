// Spec 020 T5.13/T5.15 (R33, A28): a importação do Django sintético copia cada tabela mapeada com contagem
// igual, recifra CPF com a chave Rust, tira o prefixo argon2 da senha e remapeia as referências. Caminho
// infeliz: hash sem prefixo, cifra com chave errada, CPF inválido, linha sem destino, origem incompleta e
// dado em coluna sem destino: cada um recusa e não grava nada.
mod common;

use argon2::{Argon2, PasswordHash, PasswordVerifier};
use banco::{ChaveCpf, ErroBanco, Relatorio, importar};
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgPool};

const ESPERADO: [(&str, i64); 25] = [
    ("pessoa", 2),
    ("empresa", 2),
    ("categoria_dado", 1),
    ("fazenda", 2),
    ("nivel_divisao", 1),
    ("sub_area", 2),
    ("cargo", 3),
    ("permissao", 2),
    ("cargo_permissao", 3),
    ("concessao", 2),
    ("concessao_categoria", 1),
    ("convite", 1),
    ("pedido_redefinicao", 1),
    ("uso_acao", 1),
    ("catalogo_tema", 1),
    ("catalogo_estudo", 1),
    ("catalogo_regra", 1),
    ("catalogo_camada_esperada", 1),
    ("catalogo_esquema_camada", 1),
    ("catalogo_atributo_esperado", 1),
    ("catalogo_marca_atributo", 1),
    ("catalogo_categoria_documento", 1),
    ("catalogo_documento", 1),
    ("catalogo_envio_camada", 1),
    ("evento_auditoria", 5),
];

// Linhas que a migração grava no destino e a origem Django não tem: a 0011 cria `ver_tabela_atributos` (spec 021 R5) e a
// 0012 cria as 44 ações que o Django dá aos cargos de base (spec 021 Fase 2, F1): 45 permissões no total.
// `cargo_permissao`: ver_tabela_atributos, lancar_matricula, criar_estudo e gerenciar_tipo_estudo concedidas ao cargo
// de Administrador importado.
const EXTRA_DESTINO_MIGRACAO: &[(&str, i64)] = &[("permissao", 46), ("cargo_permissao", 4)];

async fn importar_com(
    par: &common::ParImportacao,
    chave_origem: &ChaveCpf,
) -> Result<Relatorio, ErroBanco> {
    importar(
        &par.origem,
        &par.destino,
        chave_origem,
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
}

async fn importar_fixture(par: &common::ParImportacao) -> Relatorio {
    importar_com(par, &par.chave_origem())
        .await
        .expect("importação do fixture sintético")
}

async fn total_pessoas(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.pessoa")
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn id_pessoa_por_cpf(pool: &PgPool, cpf: &str) -> i64 {
    let chave = common::chave_teste();
    let busca = chave.busca(cpf);
    sqlx::query_scalar("SELECT id FROM app.pessoa WHERE cpf_busca = $1")
        .bind(busca)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn importacao_copia_cada_tabela_com_contagem_igual() {
    let par = common::par_importacao("paridade").await;
    let relatorio = importar_fixture(&par).await;
    let cargo_importado_com_acao: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1
               FROM app.cargo c
               JOIN app.cargo_permissao cp ON cp.cargo_id = c.id
               JOIN app.permissao p ON p.id = cp.permissao_id
              WHERE c.nome = 'Administrador' AND p.chave = 'lancar_matricula'
         )",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert!(
        cargo_importado_com_acao,
        "cargo Administrador importado recebe lancar_matricula"
    );
    assert_eq!(relatorio.tabelas.len(), ESPERADO.len());
    for (tabela, total) in ESPERADO {
        let contagem = relatorio
            .tabelas
            .iter()
            .find(|c| c.origem_tabela == tabela)
            .unwrap_or_else(|| panic!("sem contagem de {tabela}"));
        assert_eq!(contagem.origem, total, "origem de {tabela}");
        assert_eq!(contagem.importadas, total, "importadas de {tabela}");
        // O destino tem mais as linhas que a própria migração grava (fora da origem Django), como ver_tabela_atributos.
        let extra = EXTRA_DESTINO_MIGRACAO
            .iter()
            .find(|(t, _)| *t == tabela)
            .map_or(0, |(_, n)| *n);
        assert_eq!(contagem.destino, total + extra, "destino de {tabela}");
    }
    // Chaves do detalhe fora da allowlist (senha e cpf do evento de teste) saem e são contadas.
    assert!(
        relatorio.detalhes_descartados >= 2,
        "relatório: {relatorio:?}"
    );
    par.limpar().await;
}

#[tokio::test]
async fn cpf_recifrado_com_chave_rust_e_senha_verifica_no_destino() {
    let par = common::par_importacao("cpf_senha").await;
    importar_fixture(&par).await;
    let chave = common::chave_teste();
    for (cpf, admin) in [
        (common::CPF_SINTETICO_UM, true),
        (common::CPF_SINTETICO_DOIS, false),
    ] {
        let id = id_pessoa_por_cpf(&par.destino, cpf).await;
        let (senha_hash, cifrado, legado, administrador): (String, Vec<u8>, String, bool) = sqlx::query_as(
            "SELECT senha_hash, cpf_cifrado, cpf, administrador_plataforma FROM app.pessoa WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&par.destino)
        .await
        .unwrap();
        assert_eq!(
            chave.decifrar(&cifrado).unwrap(),
            cpf,
            "CPF recifrado com a chave Rust"
        );
        assert_eq!(
            legado,
            format!("removido:{id}"),
            "coluna legada sem CPF em claro"
        );
        assert_eq!(administrador, admin);
        assert!(
            senha_hash.starts_with("$argon2id$"),
            "prefixo argon2 do Django saiu"
        );
        let phc = PasswordHash::new(&senha_hash).expect("hash PHC válido");
        assert!(
            Argon2::default()
                .verify_password(common::SENHA_SINTETICA_ORIGEM.as_bytes(), &phc)
                .is_ok(),
            "a senha original do Django continua válida no Rust (login)"
        );
        assert!(
            Argon2::default()
                .verify_password(b"senha errada", &phc)
                .is_err(),
            "senha errada não entra"
        );
    }
    par.limpar().await;
}

#[tokio::test]
async fn referencias_apontam_para_os_ids_novos() {
    let par = common::par_importacao("referencias").await;
    importar_fixture(&par).await;
    let dois = id_pessoa_por_cpf(&par.destino, common::CPF_SINTETICO_DOIS).await;
    let empresa_dois: i64 =
        sqlx::query_scalar("SELECT id FROM app.empresa WHERE nome = 'Empresa Sintetica Dois'")
            .fetch_one(&par.destino)
            .await
            .unwrap();
    let origem_da_pessoa: Option<i64> =
        sqlx::query_scalar("SELECT empresa_origem_id FROM app.pessoa WHERE id = $1")
            .bind(dois)
            .fetch_one(&par.destino)
            .await
            .unwrap();
    assert_eq!(
        origem_da_pessoa,
        Some(empresa_dois),
        "empresa de origem remapeada"
    );
    let (pessoa, empresa, cargo): (i64, i64, i64) = sqlx::query_as(
        "SELECT c.pessoa_id, c.empresa_id, c.cargo_id FROM app.concessao c
         JOIN app.empresa e ON e.id = c.empresa_id WHERE e.nome = 'Empresa Sintetica Dois'",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert_eq!(pessoa, dois);
    assert_eq!(empresa, empresa_dois);
    let nome_cargo: String = sqlx::query_scalar("SELECT nome FROM app.cargo WHERE id = $1")
        .bind(cargo)
        .fetch_one(&par.destino)
        .await
        .unwrap();
    assert_eq!(nome_cargo, "Usuario Empresa Dois");
    par.limpar().await;
}

#[tokio::test]
async fn detalhe_de_auditoria_filtrado_e_com_referencia_nova() {
    let par = common::par_importacao("auditoria").await;
    importar_fixture(&par).await;
    let dois = id_pessoa_por_cpf(&par.destino, common::CPF_SINTETICO_DOIS).await;
    let detalhe: String = sqlx::query_scalar(
        "SELECT detalhe::text FROM app.evento_auditoria WHERE acao = 'concessao_criada'",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    let detalhe: Value = serde_json::from_str(&detalhe).unwrap();
    assert!(
        detalhe.get("cpf").is_none(),
        "CPF fora da allowlist não vai ao destino"
    );
    assert_eq!(
        detalhe.get("pessoa_id"),
        Some(&Value::from(dois)),
        "referência do detalhe remapeada"
    );
    par.limpar().await;
}

#[tokio::test]
async fn hash_sem_prefixo_argon2_recusa_sem_gravar() {
    let par = common::par_importacao("hash_sem_prefixo").await;
    sqlx::query("UPDATE pessoa SET senha = substring(senha from 7) WHERE id = 1")
        .execute(&par.origem)
        .await
        .unwrap();
    let erro = importar_com(&par, &par.chave_origem()).await.unwrap_err();
    assert!(
        matches!(erro, ErroBanco::HashSemPrefixoArgon2),
        "erro: {erro}"
    );
    assert_eq!(total_pessoas(&par.destino).await, 0, "nada gravado");
    par.limpar().await;
}

#[tokio::test]
async fn cifra_com_chave_errada_recusa_sem_gravar() {
    let par = common::par_importacao("chave_errada").await;
    let outra = ChaveCpf::de_texto("IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI=").unwrap();
    let erro = importar_com(&par, &outra).await.unwrap_err();
    assert!(
        matches!(erro, ErroBanco::CifraOrigemInvalida),
        "erro: {erro}"
    );
    assert_eq!(total_pessoas(&par.destino).await, 0, "nada gravado");
    par.limpar().await;
}

#[tokio::test]
async fn cpf_invalido_na_origem_recusa_sem_gravar() {
    let par = common::par_importacao("cpf_invalido").await;
    // Token da chave de origem derivada (common::cifra_origem) de um CPF com dígito verificador inválido: decifra, mas não é CPF.
    sqlx::query("UPDATE pessoa SET cpf_cifrado = $1 WHERE id = 2")
        .bind(common::cifra_origem("12345678900"))
        .execute(&par.origem)
        .await
        .unwrap();
    let erro = importar_com(&par, &par.chave_origem()).await.unwrap_err();
    assert!(matches!(erro, ErroBanco::CpfOrigemInvalido), "erro: {erro}");
    assert_eq!(total_pessoas(&par.destino).await, 0, "nada gravado");
    par.limpar().await;
}

#[tokio::test]
async fn tabela_com_linha_sem_destino_recusa_sem_gravar() {
    let par = common::par_importacao("sem_destino").await;
    sqlx::query("INSERT INTO convite_categoria VALUES (1, 1, 1)")
        .execute(&par.origem)
        .await
        .unwrap();
    let erro = importar_com(&par, &par.chave_origem()).await.unwrap_err();
    assert!(
        matches!(&erro, ErroBanco::TabelaSemDestino(tabela) if tabela == "convite_categoria"),
        "erro: {erro}"
    );
    assert_eq!(total_pessoas(&par.destino).await, 0, "nada gravado");
    par.limpar().await;
}

#[tokio::test]
async fn tabela_ignorada_com_linhas_nao_recusa_nem_conta() {
    // django_session é ignorada: linhas extras nela não entram na recusa por tabela sem destino.
    let par = common::par_importacao("ignorada_com_linha").await;
    sqlx::query(
        "INSERT INTO django_session VALUES ('sessao-extra', 'dados', '2026-12-30 00:00+00')",
    )
    .execute(&par.origem)
    .await
    .unwrap();
    let relatorio = importar_fixture(&par).await;
    assert!(
        relatorio
            .tabelas
            .iter()
            .all(|t| t.origem_tabela != "django_session"),
        "tabela ignorada aparece no relatório"
    );
    par.limpar().await;
}

#[tokio::test]
async fn coluna_com_dado_sem_destino_recusa_sem_gravar() {
    let par = common::par_importacao("coluna_sem_destino").await;
    sqlx::query("UPDATE catalogo_documento SET revisao_id = 7 WHERE id = 1")
        .execute(&par.origem)
        .await
        .unwrap();
    let erro = importar_com(&par, &par.chave_origem()).await.unwrap_err();
    assert!(
        matches!(&erro, ErroBanco::ColunaSemDestino { tabela, coluna } if tabela == "catalogo_documento" && coluna == "revisao_id"),
        "erro: {erro}"
    );
    assert_eq!(total_pessoas(&par.destino).await, 0, "nada gravado");
    par.limpar().await;
}

#[tokio::test]
async fn envio_com_camada_sem_esperada_recusa_no_servidor_sem_gravar() {
    let par = common::par_importacao("envio_camada_sem_esperada").await;
    sqlx::query(
        "UPDATE catalogo_envio_camada SET camada_id = 1, camada_esperada_id = NULL WHERE id = 1",
    )
    .execute(&par.origem)
    .await
    .unwrap();
    let erro = importar_com(&par, &par.chave_origem()).await.unwrap_err();
    assert!(
        matches!(&erro, ErroBanco::ValorOrigemInvalido { tabela, campo } if tabela == "catalogo_envio_camada" && campo == "camada_id"),
        "erro: {erro}"
    );
    assert_eq!(total_pessoas(&par.destino).await, 0, "nada gravado");
    par.limpar().await;
}

#[tokio::test]
async fn origem_sem_tabela_mapeada_recusa_sem_gravar() {
    let par = common::par_importacao("origem_incompleta").await;
    sqlx::raw_sql(AssertSqlSafe("DROP TABLE catalogo_tema CASCADE".to_owned()))
        .execute(&par.origem)
        .await
        .unwrap();
    let erro = importar_com(&par, &par.chave_origem()).await.unwrap_err();
    assert!(
        matches!(&erro, ErroBanco::OrigemIncompleta(tabela) if tabela == "catalogo_tema"),
        "erro: {erro}"
    );
    assert_eq!(total_pessoas(&par.destino).await, 0, "nada gravado");
    par.limpar().await;
}

// Original intocado (R33 a, objetivo do mantenedor de 2026-12-20): a importação só lê o Django. O checksum
// de cada tabela de origem é o mesmo antes e depois da execução, inclusive nas tabelas de cliente.
#[tokio::test]
async fn origem_fica_intacta_depois_da_importacao() {
    let par = common::par_importacao("origem_intacta").await;
    let tabelas = [
        "pessoa",
        "empresa",
        "concessao",
        "evento_auditoria",
        "catalogo_documento",
    ];
    let checksum = |tabela: &str| {
        let sql = format!(
            "SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) FROM public.{tabela} t"
        );
        let origem = par.origem.clone();
        async move {
            sqlx::query_scalar::<_, String>(AssertSqlSafe(sql))
                .fetch_one(&origem)
                .await
                .unwrap()
        }
    };
    let mut antes = Vec::new();
    for tabela in tabelas {
        antes.push(checksum(tabela).await);
    }
    importar_fixture(&par).await;
    let mut depois = Vec::new();
    for tabela in tabelas {
        depois.push(checksum(tabela).await);
    }
    assert_eq!(antes, depois, "a origem não muda com a importação");
    par.limpar().await;
}

#[tokio::test]
async fn nome_de_territorio_acima_de_200_recusa_a_importacao_sem_gravar() {
    for (tabela, sql) in [
        (
            "empresa",
            "UPDATE empresa SET nome = repeat('x', 201) WHERE id = 1",
        ),
        (
            "fazenda",
            "UPDATE fazenda SET nome = repeat('x', 201) WHERE id = 1",
        ),
        (
            "sub_area",
            "UPDATE sub_area SET nome = repeat('x', 201) WHERE id = 101",
        ),
        (
            "nivel_divisao",
            "UPDATE nivel_divisao SET nome = repeat('x', 201) WHERE id = 1",
        ),
    ] {
        let par = common::par_importacao("nome_territorio_longo").await;
        sqlx::query(sql).execute(&par.origem).await.unwrap();
        let erro = importar_com(&par, &par.chave_origem())
            .await
            .expect_err("nome de 201 caracteres recusado");
        assert!(
            matches!(
                &erro,
                ErroBanco::ValorOrigemInvalido { tabela: t, campo } if t == tabela && campo == "nome"
            ),
            "{tabela}: {erro}"
        );
        assert_eq!(
            total_pessoas(&par.destino).await,
            0,
            "{tabela}: nada gravado"
        );
        par.limpar().await;
    }
}

#[tokio::test]
async fn nivel_fora_de_1_a_3_recusa_a_importacao_sem_gravar() {
    for (tabela, sql) in [
        ("sub_area", "UPDATE sub_area SET nivel = 4 WHERE id = 102"),
        (
            "nivel_divisao",
            "UPDATE nivel_divisao SET nivel = 4 WHERE id = 1",
        ),
    ] {
        let par = common::par_importacao("nivel_territorio_invalido").await;
        sqlx::query(sql).execute(&par.origem).await.unwrap();
        let erro = importar_com(&par, &par.chave_origem())
            .await
            .expect_err("nível 4 recusado");
        assert!(
            matches!(
                &erro,
                ErroBanco::ValorOrigemInvalido { tabela: t, campo } if t == tabela && campo == "nivel"
            ),
            "{tabela}: {erro}"
        );
        assert_eq!(
            total_pessoas(&par.destino).await,
            0,
            "{tabela}: nada gravado"
        );
        par.limpar().await;
    }
}

#[tokio::test]
async fn nome_aparado_na_origem_nao_colide_no_indice_ao_importar() {
    let par = common::par_importacao("nome_territorio_aparado").await;
    sqlx::query("UPDATE empresa SET nome = 'Boa Vista' WHERE id = 1")
        .execute(&par.origem)
        .await
        .unwrap();
    sqlx::query("UPDATE empresa SET nome = 'Boa Vista ' WHERE id = 2")
        .execute(&par.origem)
        .await
        .unwrap();
    importar_fixture(&par).await;
    let nomes: Vec<String> = sqlx::query_scalar(
        "SELECT nome FROM app.empresa WHERE nome IN ('Boa Vista', 'Boa Vista ') ORDER BY nome",
    )
    .fetch_all(&par.destino)
    .await
    .unwrap();
    assert_eq!(nomes, vec!["Boa Vista".to_owned(), "Boa Vista ".to_owned()]);
    par.limpar().await;
}

// Precisão (spec 020 R33): `numeric(20,6)` e número dentro de `jsonb` chegam ao destino com os mesmos dígitos.
// Sem `::text` na origem, o serde_json passa o número por f64 e o destino grava 12345678901234.123.
#[tokio::test]
async fn decimal_de_numeric_e_jsonb_chegam_com_os_mesmos_digitos() {
    let par = common::par_importacao("precisao").await;
    sqlx::query(
        "UPDATE catalogo_atributo_esperado SET faixa_minima = 12345678901234.123456, \
         faixa_maxima = 12345678901235.000000, \
         valor_padrao = '{\"limite\": 12345678901234.123456}'::jsonb WHERE id = 1",
    )
    .execute(&par.origem)
    .await
    .unwrap();
    // O id muda no destino (sequência começa em 1000): a linha é achada pelo `nome`, que é a chave de negócio.
    let nome: String =
        sqlx::query_scalar("SELECT nome FROM catalogo_atributo_esperado WHERE id = 1")
            .fetch_one(&par.origem)
            .await
            .unwrap();
    importar_fixture(&par).await;
    let (minima, valor_padrao): (String, String) = sqlx::query_as(
        "SELECT faixa_minima::text, valor_padrao::text FROM app.atributo_esperado WHERE nome = $1",
    )
    .bind(&nome)
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert_eq!(minima, "12345678901234.123456", "numeric(20,6) sem perda");
    assert_eq!(
        valor_padrao, r#"{"limite": 12345678901234.123456}"#,
        "número dentro de jsonb sem perda"
    );
    par.limpar().await;
}
