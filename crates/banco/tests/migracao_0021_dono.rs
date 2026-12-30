//! Migração 0021 aplicada pelo papel dono (NOSUPERUSER NOBYPASSRLS, como `servidor/banco/papeis.sql`), sobre um banco que já
//! tem as anteriores. Confere o dono de cada função nova (phati_migracao), o REVOKE de PUBLIC, o EXECUTE do papel app nas
//! funções de entrada e a ausência dele nas auxiliares. Mesmo molde de `migracao_0019_dono.rs`. Banco próprio, criado e
//! removido aqui. Cobre a causa do 42501 em `exigir_acao_empresa` (rodada anterior): a chamada de dentro de `criar_cargo`,
//! com o dono da migração, tem de passar.
mod common;

const DONO: &str = "dono_migracao_0021_teste";

// (função, o papel app executa?). As de entrada são chamadas pelo app; as auxiliares só pelas funções com o dono.
const FUNCOES: [(&str, bool); 22] = [
    ("app.combinacoes_de_convite(bigint)", true),
    ("app.de_plataforma_de_quem()", true),
    ("app.convida_na_empresa(bigint)", true),
    ("app.alcance_pessoas_com_empresa(bigint)", true),
    ("app.cargos_para_convite(bigint)", true),
    ("app.categorias_para_convite(bigint)", true),
    ("app.fazendas_para_convite(bigint)", true),
    ("app.sub_areas_para_convite(bigint)", true),
    ("app.pode_redefinir_senha_de(bigint,bigint,bigint)", false),
    ("app.exigir_escrita_empresa(bigint)", false),
    ("app.exigir_acao_empresa(bigint,text)", false),
    (
        "app.exigir_permissoes_delegaveis(bigint,text[],integer)",
        false,
    ),
    ("app.autorizado_empresa_inteira(bigint,text)", true),
    ("app.criar_cargo(bigint,text,text,text[])", true),
    ("app.alterar_cargo(bigint,bigint,text,text[],integer)", true),
    ("app.criar_categoria_dado(bigint,text)", true),
    ("app.renomear_categoria_dado(bigint,bigint,text,text)", true),
    ("app.cargos_com_permissoes(bigint)", true),
    ("app.vinculos_da_pessoa(bigint,timestamptz)", true),
    ("app.vinculos_com_base(bigint,timestamptz)", true),
    (
        "app.autorizado(bigint,bigint,bigint,text,text,integer)",
        true,
    ),
    ("app.convida_no_lugar(bigint,bigint,bigint,bigint)", false),
];

#[tokio::test]
async fn migracao_0021_pelo_dono_cria_as_funcoes_com_dono_e_execute_certo() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0021_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    common::assumir_sessao_do_dono(&mut conexao, DONO).await;
    // Limite exclusivo: `< 21` aplica as anteriores, e a 0021 entra sozinha depois.
    common::aplicar_ate_versao(&mut conexao, sqlx::migrate!(), 21).await;
    common::reafirmar_dono(&mut conexao, DONO).await;
    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 21)
        .await
        .expect("0021 aplicada inteira pelo dono");
    drop(conexao);

    common::conferir_funcoes_dono(&su, &FUNCOES).await;

    dono.close().await;
    su.close().await;
    common::descartar_banco(&admin, &nome).await;
}
