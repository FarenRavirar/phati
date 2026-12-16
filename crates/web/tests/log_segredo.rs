use web::login::redigir_log;

#[test]
fn log_nao_carrega_cpf_senha_token_cookie_ou_chave() {
    let texto = redigir_log(&[
        ("cpf", "52998224725"),
        ("senha", "senha-correta"),
        ("token", "token-sintetico"),
        ("cookie", "cookie-sintetico"),
        ("chave_api", "chave-sintetica"),
        ("resultado", "falha"),
    ]);
    for secreto in [
        "52998224725",
        "senha-correta",
        "token-sintetico",
        "cookie-sintetico",
        "chave-sintetica",
    ] {
        assert!(!texto.contains(secreto), "segredo vazou: {secreto}");
    }
    assert!(texto.contains("resultado=falha"));
}
