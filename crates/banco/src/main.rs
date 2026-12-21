use banco::{ChaveCpf, ErroBanco, conectar_migracao, executar_seed, migrar_com_chave};

// `migrar` roda com o papel dono (PHATI_BANCO_DONO_*): o preenchimento dos CPFs legados faz UPDATE em
// app.pessoa, que o papel app não pode escrever por RLS. O processo web só recebe DATABASE_URL (papel app).
async fn executar_comando(
    comando: Option<&str>,
    ambiente: Option<&str>,
    dados: Option<&str>,
    url_seed: Option<&str>,
    chave_cpf: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    match comando {
        Some("seed") => {
            executar_seed(ambiente, dados, url_seed, chave_cpf).await?;
            println!("seed_ok");
            Ok(())
        }
        Some("migrar") => {
            let chave = ChaveCpf::de_variavel(chave_cpf)?;
            let pool = conectar_migracao().await?;
            migrar_com_chave(&pool, &chave).await?;
            pool.close().await;
            println!("migrar_ok");
            Ok(())
        }
        Some("importar") => {
            let relatorio = banco::importar_do_ambiente(|nome| std::env::var(nome).ok()).await?;
            print!("{relatorio}");
            println!("importar_ok");
            Ok(())
        }
        _ => {
            // `importar` lê a origem com RLS desligada (`SET LOCAL row_security = off`): a credencial da origem precisa
            // de BYPASSRLS ou de tabelas sem RLS. Sem isso a leitura falha (42501) e nada é gravado.
            eprintln!(
                "uso: banco seed|migrar|importar\n  importar: credencial da origem com BYPASSRLS ou tabelas sem RLS (senão falha 42501, nada gravado)"
            );
            Ok(())
        }
    }
}

// Erro sai pelo `resumo_seguro`, nunca pelo `Debug` do `main` (que imprimiria o DETAIL do Postgres).
#[tokio::main]
async fn main() -> std::process::ExitCode {
    let comando = std::env::args().nth(1);
    let ambiente = std::env::var("PHATI_AMBIENTE").ok();
    let dados = std::env::var("PHATI_DADOS").ok();
    let url_seed = std::env::var("PHATI_TEST_DATABASE_URL").ok();
    let chave_cpf = std::env::var(banco::VARIAVEL_CHAVE_CPF).ok();
    let resultado = executar_comando(
        comando.as_deref(),
        ambiente.as_deref(),
        dados.as_deref(),
        url_seed.as_deref(),
        chave_cpf.as_deref(),
    )
    .await;
    match resultado {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(erro) => {
            match erro.downcast_ref::<ErroBanco>() {
                Some(erro_banco) => eprintln!("{}", banco::resumo_seguro(erro_banco)),
                None => eprintln!("erro: {erro}"),
            }
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::executar_comando;
    use banco::ErroBanco;

    fn erro_banco<'a>(erro: &'a (dyn std::error::Error + 'static)) -> Option<&'a ErroBanco> {
        erro.downcast_ref::<ErroBanco>()
    }

    #[tokio::test]
    async fn main_sem_comando_sintetico_so_mostra_uso_sem_erro() {
        executar_comando(None, None, None, None, None)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn comando_ausente_ou_desconhecido_so_mostra_uso() {
        executar_comando(None, None, None, None, None)
            .await
            .unwrap();
        executar_comando(Some("inventado"), None, None, None, None)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn seed_sem_ambiente_sintetico_falha_antes_de_conectar() {
        let erro = executar_comando(Some("seed"), None, None, None, None)
            .await
            .unwrap_err();
        assert!(matches!(
            erro_banco(erro.as_ref()),
            Some(ErroBanco::AmbienteSinteticoAusente)
        ));
    }

    #[tokio::test]
    async fn migrar_sem_chave_falha_antes_de_conectar() {
        let erro = executar_comando(Some("migrar"), None, None, None, None)
            .await
            .unwrap_err();
        assert!(matches!(
            erro_banco(erro.as_ref()),
            Some(ErroBanco::ChaveCpfAusente)
        ));
    }
}
