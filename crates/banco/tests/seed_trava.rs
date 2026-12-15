use banco::{ErroBanco, url_do_seed};

const URL: &str = "postgres://u@127.0.0.1:5432/phati_teste";

#[test]
fn seed_feliz_com_ambiente_sintetico_e_url() {
    assert_eq!(url_do_seed(Some("teste"), Some("sinteticos"), Some(URL)).unwrap(), URL);
}

#[test]
fn seed_recusa_ambiente_ausente_ou_diferente() {
    for ambiente in [None, Some("producao"), Some("Teste"), Some("")] {
        assert!(
            matches!(
                url_do_seed(ambiente, Some("sinteticos"), Some(URL)),
                Err(ErroBanco::AmbienteSinteticoAusente)
            ),
            "ambiente {ambiente:?} deveria ser recusado"
        );
    }
}

#[test]
fn seed_recusa_dados_ausentes_ou_reais() {
    for dados in [None, Some("reais"), Some("")] {
        assert!(
            matches!(
                url_do_seed(Some("teste"), dados, Some(URL)),
                Err(ErroBanco::AmbienteSinteticoAusente)
            ),
            "dados {dados:?} deveriam ser recusados"
        );
    }
}

#[test]
fn seed_sem_url_de_teste_falha() {
    assert!(matches!(
        url_do_seed(Some("teste"), Some("sinteticos"), None),
        Err(ErroBanco::UrlAusente)
    ));
}

// Binário de ponta a ponta com ambiente limpo: a trava tem que recusar antes de qualquer conexão.
#[test]
fn binario_seed_sem_ambiente_recusa() {
    let saida = std::process::Command::new(env!("CARGO_BIN_EXE_banco"))
        .arg("seed")
        .env_clear()
        .output()
        .unwrap();
    assert!(!saida.status.success());
    let erro = String::from_utf8_lossy(&saida.stderr);
    assert!(erro.contains("AmbienteSinteticoAusente"), "stderr: {erro}");
}
