// Spec 020 T5.5.4 (R23): validação pura dos parâmetros da busca (texto, chave, página, tamanho, alvo).
// Caminho feliz e infeliz: NUL, acima do limite, vazio, não numérico, zero, negativo e alvo desconhecido.

use banco::busca::{
    Alvo, ErroBusca, TAMANHO_MAXIMO, TAMANHO_PADRAO, TEXTO_MAXIMO, pagina_da_busca,
    tamanho_da_busca, validar_chave, validar_texto,
};

#[test]
fn texto_aparado_e_limite_de_100_caracteres() {
    assert_eq!(validar_texto(Some("  Sede  ")), Ok("Sede".to_owned()));
    assert_eq!(validar_texto(None), Ok(String::new()));
    assert_eq!(validar_texto(Some("")), Ok(String::new()));
    let no_limite = "a".repeat(TEXTO_MAXIMO);
    assert_eq!(validar_texto(Some(&no_limite)), Ok(no_limite.clone()));
}

#[test]
fn texto_com_nul_ou_acima_do_limite_e_recusado() {
    assert_eq!(validar_texto(Some("a\0b")), Err(ErroBusca::TextoInvalido));
    let acima = "a".repeat(TEXTO_MAXIMO + 1);
    assert_eq!(validar_texto(Some(&acima)), Err(ErroBusca::TextoInvalido));
    // Conta caracteres, não bytes: 100 letras acentuadas cabem.
    let acentuado = "ç".repeat(TEXTO_MAXIMO);
    assert_eq!(validar_texto(Some(&acentuado)), Ok(acentuado.clone()));
}

#[test]
fn chave_vazia_vira_sem_filtro_e_nul_ou_longa_e_recusada() {
    assert_eq!(validar_chave(None), Ok(None));
    assert_eq!(validar_chave(Some("   ")), Ok(None));
    assert_eq!(validar_chave(Some("argila")), Ok(Some("argila".to_owned())));
    assert_eq!(validar_chave(Some("a\0")), Err(ErroBusca::ChaveInvalida));
    assert_eq!(
        validar_chave(Some(&"b".repeat(101))),
        Err(ErroBusca::ChaveInvalida)
    );
}

#[test]
fn pagina_invalida_ou_negativa_cai_em_1() {
    assert_eq!(pagina_da_busca(None), 1);
    assert_eq!(pagina_da_busca(Some("")), 1);
    assert_eq!(pagina_da_busca(Some("abc")), 1);
    assert_eq!(pagina_da_busca(Some("0")), 1);
    assert_eq!(pagina_da_busca(Some("-7")), 1);
    assert_eq!(pagina_da_busca(Some("99999999999999999999")), 1);
    assert_eq!(pagina_da_busca(Some(" 3 ")), 3);
    assert_eq!(pagina_da_busca(Some("999")), 999);
}

#[test]
fn tamanho_padrao_maximo_e_recusas() {
    assert_eq!(tamanho_da_busca(None), Ok(TAMANHO_PADRAO));
    assert_eq!(tamanho_da_busca(Some("")), Ok(TAMANHO_PADRAO));
    assert_eq!(tamanho_da_busca(Some("1")), Ok(1));
    assert_eq!(tamanho_da_busca(Some("100")), Ok(TAMANHO_MAXIMO));
    assert_eq!(
        tamanho_da_busca(Some("101")),
        Err(ErroBusca::TamanhoInvalido)
    );
    assert_eq!(tamanho_da_busca(Some("0")), Err(ErroBusca::TamanhoInvalido));
    assert_eq!(
        tamanho_da_busca(Some("-1")),
        Err(ErroBusca::TamanhoInvalido)
    );
    assert_eq!(
        tamanho_da_busca(Some("abc")),
        Err(ErroBusca::TamanhoInvalido)
    );
}

#[test]
fn alvo_so_aceita_os_tres_conhecidos() {
    assert_eq!(Alvo::de_texto("imovel"), Ok(Alvo::Imovel));
    assert_eq!(Alvo::de_texto("feicao"), Ok(Alvo::Feicao));
    assert_eq!(Alvo::de_texto("atributo"), Ok(Alvo::Atributo));
    assert_eq!(Alvo::de_texto("Imovel"), Err(ErroBusca::AlvoInvalido));
    assert_eq!(Alvo::de_texto(""), Err(ErroBusca::AlvoInvalido));
    assert_eq!(Alvo::de_texto("*"), Err(ErroBusca::AlvoInvalido));
}
