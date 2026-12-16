use banco::{ChaveCpf, conectar_migracao, executar_seed, migrar_com_chave};

// `migrar` roda com o papel dono (PHATI_BANCO_DONO_*): o preenchimento dos CPFs legados faz UPDATE em
// app.pessoa, que o papel app não pode escrever por RLS. O processo web só recebe DATABASE_URL (papel app).
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    match std::env::args().nth(1).as_deref() {
        Some("seed") => {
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
        Some("migrar") => {
            let chave = ChaveCpf::do_ambiente()?;
            let pool = conectar_migracao().await?;
            migrar_com_chave(&pool, &chave).await?;
            pool.close().await;
            println!("migrar_ok");
            Ok(())
        }
        _ => {
            eprintln!("uso: banco seed|migrar");
            Ok(())
        }
    }
}
