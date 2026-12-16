mod common;

use web::login::{ResultadoLogin, autenticar};

#[tokio::test]
async fn cpf_invalido_e_recusado_antes_da_consulta() {
    let (pool, base, nome) = common::banco_isolado().await;
    assert_eq!(
        autenticar(&pool, "111.111.111-11", "senha-correta")
            .await
            .unwrap(),
        ResultadoLogin::CpfInvalido
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn login_tem_resposta_igual_para_cpf_inexistente_e_senha_errada() {
    let (pool, base, nome) = common::banco_isolado().await;
    let errado = autenticar(&pool, "529.982.247-25", "errada").await.unwrap();
    let ausente = autenticar(&pool, "935.411.347-80", "errada").await.unwrap();
    let ausente_com_dummy_correta = autenticar(&pool, "935.411.347-80", "senha-correta")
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
            autenticar(&pool, "52998224725", "errada").await.unwrap(),
            ResultadoLogin::CredenciaisInvalidas
        );
    }
    assert_eq!(
        autenticar(&pool, "52998224725", "errada").await.unwrap(),
        ResultadoLogin::CredenciaisInvalidas
    );
    assert!(
        matches!(autenticar(&pool, "52998224725", "senha-correta").await.unwrap(), ResultadoLogin::ContaBloqueada { segundos } if segundos > 0)
    );
    sqlx::query("UPDATE app.pessoa SET bloqueado_ate = NULL WHERE id = 7")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        autenticar(&pool, "52998224725", "errada").await.unwrap(),
        ResultadoLogin::CredenciaisInvalidas
    );
    assert!(
        matches!(autenticar(&pool, "52998224725", "senha-correta").await.unwrap(), ResultadoLogin::ContaBloqueada { segundos } if segundos >= 59)
    );
    sqlx::query("UPDATE app.pessoa SET bloqueado_ate = NULL")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        autenticar(&pool, "52998224725", "senha-correta")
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
        autenticar(&pool, "52998224725", "senha-correta"),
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
