mod common;

use web::login::{ResultadoLogin, autenticar};

#[tokio::test]
async fn cpf_invalido_e_recusado_antes_da_consulta() {
    let (pool, base, nome) = common::banco_isolado().await;
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            "111.111.111-11",
            "senha-correta"
        )
        .await
        .unwrap(),
        ResultadoLogin::CpfInvalido
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn login_encontra_pessoa_por_cpf_busca_com_cpf_legado_removido() {
    let (pool, base, nome) = common::banco_isolado().await;
    let legado: String = sqlx::query_scalar("SELECT cpf FROM app.pessoa WHERE id = 7")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_ne!(legado, common::CPF_SINTETICO);
    assert!(!legado.contains(common::CPF_SINTETICO));
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            common::CPF_SINTETICO,
            "senha-correta"
        )
        .await
        .unwrap(),
        ResultadoLogin::Sucesso { pessoa_id: 7 }
    );
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            "529.982.247-25",
            "senha-correta"
        )
        .await
        .unwrap(),
        ResultadoLogin::Sucesso { pessoa_id: 7 }
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

fn comando_web() -> std::process::Command {
    let mut comando = std::process::Command::new(env!("CARGO_BIN_EXE_web"));
    comando.env_clear();
    common::preservar_perfil_std(&mut comando);
    comando
}

#[test]
fn partida_falha_com_chave_cpf_ausente_ou_malformada() {
    let ausente = comando_web().output().unwrap();
    assert!(!ausente.status.success());
    assert!(
        String::from_utf8_lossy(&ausente.stderr).contains("ChaveCpfAusente"),
        "stderr: {}",
        String::from_utf8_lossy(&ausente.stderr)
    );
    // Filtro de log explícito no ambiente exercita a outra ramificação de instalar_log_global.
    let com_filtro = comando_web().env("RUST_LOG", "debug").output().unwrap();
    assert!(!com_filtro.status.success());
    assert!(
        String::from_utf8_lossy(&com_filtro.stderr).contains("ChaveCpfAusente"),
        "stderr: {}",
        String::from_utf8_lossy(&com_filtro.stderr)
    );
    for invalida in ["", "curta", "nao-base64!"] {
        let saida = comando_web()
            .env("PHATI_CHAVE_CPF", invalida)
            .output()
            .unwrap();
        assert!(!saida.status.success());
        assert!(
            String::from_utf8_lossy(&saida.stderr).contains("ChaveCpfInvalida"),
            "chave {invalida:?} stderr: {}",
            String::from_utf8_lossy(&saida.stderr)
        );
    }
}

#[tokio::test]
async fn login_tem_resposta_igual_para_cpf_inexistente_e_senha_errada() {
    let (pool, base, nome) = common::banco_isolado().await;
    let errado = autenticar(&pool, &common::chave_teste(), "529.982.247-25", "errada")
        .await
        .unwrap();
    let ausente = autenticar(&pool, &common::chave_teste(), "935.411.347-80", "errada")
        .await
        .unwrap();
    let ausente_com_dummy_correta = autenticar(
        &pool,
        &common::chave_teste(),
        "935.411.347-80",
        "senha-correta",
    )
    .await
    .unwrap();
    assert_eq!(errado, ResultadoLogin::CredenciaisInvalidas);
    assert_eq!(ausente, ResultadoLogin::CredenciaisInvalidas);
    assert_eq!(
        ausente_com_dummy_correta,
        ResultadoLogin::CredenciaisInvalidas
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn cinco_falhas_bloqueiam_dobram_e_login_correto_zera() {
    let (pool, base, nome) = common::banco_isolado().await;
    for _ in 0..4 {
        assert_eq!(
            autenticar(&pool, &common::chave_teste(), "52998224725", "errada")
                .await
                .unwrap(),
            ResultadoLogin::CredenciaisInvalidas
        );
    }
    assert_eq!(
        autenticar(&pool, &common::chave_teste(), "52998224725", "errada")
            .await
            .unwrap(),
        ResultadoLogin::CredenciaisInvalidas
    );
    assert!(
        matches!(autenticar(&pool, &common::chave_teste(), "52998224725", "senha-correta").await.unwrap(), ResultadoLogin::ContaBloqueada { segundos } if segundos > 0)
    );
    sqlx::query("UPDATE app.pessoa SET bloqueado_ate = NULL WHERE id = 7")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        autenticar(&pool, &common::chave_teste(), "52998224725", "errada")
            .await
            .unwrap(),
        ResultadoLogin::CredenciaisInvalidas
    );
    assert!(
        matches!(autenticar(&pool, &common::chave_teste(), "52998224725", "senha-correta").await.unwrap(), ResultadoLogin::ContaBloqueada { segundos } if segundos >= 59)
    );
    sqlx::query("UPDATE app.pessoa SET bloqueado_ate = NULL")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            "52998224725",
            "senha-correta"
        )
        .await
        .unwrap(),
        ResultadoLogin::Sucesso { pessoa_id: 7 }
    );
    let falhas: i32 = sqlx::query_scalar("SELECT falhas_login FROM app.pessoa WHERE id=7")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(falhas, 0);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn login_com_linha_bloqueada_falha_apos_lock_timeout() {
    let (pool, base, nome) = common::banco_isolado().await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM app.pessoa WHERE id = 7 FOR UPDATE")
        .execute(&mut *tx)
        .await
        .unwrap();
    let inicio = std::time::Instant::now();
    let resultado = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        autenticar(
            &pool,
            &common::chave_teste(),
            "52998224725",
            "senha-correta",
        ),
    )
    .await;
    let decorrido = inicio.elapsed();
    assert!(
        resultado.is_ok(),
        "autenticar esperou além do lock_timeout: {decorrido:?}"
    );
    assert!(
        matches!(resultado.unwrap(), Err(web::login::ErroLogin::Banco(_))),
        "login bloqueado deveria devolver erro de banco"
    );
    assert!(
        decorrido >= std::time::Duration::from_millis(banco::LOCK_TIMEOUT_MS - 500)
            && decorrido < std::time::Duration::from_secs(7),
        "tempo fora do lock_timeout esperado: {decorrido:?}"
    );
    tx.rollback().await.unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}
