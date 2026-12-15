use banco::{executar_seed, seed_database_url};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().nth(1).as_deref() != Some("seed") {
        eprintln!("uso: banco seed");
        return Ok(());
    }
    executar_seed(&seed_database_url()?).await?;
    println!("seed_ok");
    Ok(())
}
