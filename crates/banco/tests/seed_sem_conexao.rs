use banco::ErroBanco;

const CHAVE_CPF_TESTE: &str = "Y2hhdmUtZGUtdGVzdGUtY2ktMzItYnl0ZXMtLS0tLS0=";

// Porta 1 fechada: se a trava deixasse passar, a tentativa de conexão falharia com erro de conexão,
// não com AmbienteSinteticoAusente. Assim o teste prova que nada é conectado nem migrado.
const URL_INALCANCAVEL: &str = "postgres://u@127.0.0.1:1/phati_teste";

#[tokio::test]
async fn seed_com_ambiente_ou_dados_errados_recusa_sem_conectar() {
    for (ambiente, dados) in [
        (Some("producao"), Some("sinteticos")),
        (Some("Teste"), Some("sinteticos")),
        (Some("teste"), Some("reais")),
        (None, None),
    ] {
        let r = banco::executar_seed(
            ambiente,
            dados,
            Some(URL_INALCANCAVEL),
            Some(CHAVE_CPF_TESTE),
        )
        .await;
        assert!(
            matches!(r, Err(ErroBanco::AmbienteSinteticoAusente)),
            "ambiente {ambiente:?} dados {dados:?} deveria ser recusado antes de conectar: {r:?}"
        );
    }
}

// Controle: com o ambiente certo, a trava passa e a falha vem da conexão (a URL é inalcançável).
#[tokio::test]
async fn seed_com_ambiente_certo_tenta_conectar() {
    let r = banco::executar_seed(
        Some("teste"),
        Some("sinteticos"),
        Some(URL_INALCANCAVEL),
        Some(CHAVE_CPF_TESTE),
    )
    .await;
    assert!(
        matches!(r, Err(ErroBanco::Sqlx(_)) | Err(ErroBanco::ConexaoTimeout)),
        "com ambiente certo a falha deveria ser de conexão: {r:?}"
    );
}
