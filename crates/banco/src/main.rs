use banco::executar_seed;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().nth(1).as_deref() != Some("seed") {
        eprintln!("uso: banco seed");
        return Ok(());
    }
    let ambiente = std::env::var("PHATI_AMBIENTE").ok();
    let dados = std::env::var("PHATI_DADOS").ok();
    let url = std::env::var("PHATI_TEST_DATABASE_URL").ok();
    let chave_cpf = std::env::var(banco::VARIAVEL_CHAVE_CPF).ok();
    executar_seed(
        ambiente.as_deref(),
        dados.as_deref(),
        url.as_deref(),
        chave_cpf.as_deref(),
    )
    .await?;
    println!("seed_ok");
    Ok(())
}
