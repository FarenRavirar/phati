use web::login::redigir_log;

#[test]
fn log_nao_carrega_cpf_senha_token_cookie_ou_chave() {
    let texto = redigir_log(&[
        ("cpf", "52998224725"),
        ("senha", "senha-correta"),
        ("token", "token-sintetico"),
        ("cookie", "cookie-sintetico"),
        ("chave_api", "chave-sintetica"),
        ("chave", "chave-generica"),
        ("senha_temporaria", "temporaria-sintetica"),
        ("resultado", "falha"),
        (
            "mensagem",
            "cpf=52998224725 token=token-em-texto chave_api=chave-em-texto",
        ),
        ("erro", "CPF 529.982.247-25 recusado"),
    ]);
    for secreto in [
        "52998224725",
        "529.982.247-25",
        "senha-correta",
        "token-sintetico",
        "cookie-sintetico",
        "chave-sintetica",
        "chave-generica",
        "temporaria-sintetica",
        "token-em-texto",
        "chave-em-texto",
    ] {
        assert!(!texto.contains(secreto), "segredo vazou: {secreto}");
    }
    assert!(texto.contains("resultado=falha"));
    assert!(texto.contains("[REDACTED]"));
}
