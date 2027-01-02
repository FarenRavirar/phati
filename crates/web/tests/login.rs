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
        ResultadoLogin::Sucesso {
            pessoa_id: 7,
            deve_trocar: false
        }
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
        ResultadoLogin::Sucesso {
            pessoa_id: 7,
            deve_trocar: false
        }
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

/// Segundos do último bloqueio gravado na auditoria da pessoa 7 (`conta_bloqueada`). Valor calculado no banco ao gravar,
/// então independe de quanto tempo de parede passou entre a falha e a leitura.
async fn ultimo_bloqueio_gravado(pool: &sqlx::PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT (detalhe->>'segundos')::bigint FROM app.evento_auditoria WHERE pessoa_id IS NULL AND alvo_tipo = 'Pessoa' AND alvo_id = 7 AND acao = 'conta_bloqueada' ORDER BY id DESC LIMIT 1",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

// Tentativa de login da pessoa 7 (CPF sem máscara), para o teste de bloqueio.
async fn tentar_pessoa_7(pool: &sqlx::PgPool, senha: &str) -> ResultadoLogin {
    autenticar(pool, &common::chave_teste(), "52998224725", senha)
        .await
        .unwrap()
}

#[tokio::test]
async fn cinco_falhas_bloqueiam_dobram_e_login_correto_zera() {
    let (pool, base, nome) = common::banco_isolado().await;
    for _ in 0..5 {
        assert_eq!(
            tentar_pessoa_7(&pool, "errada").await,
            ResultadoLogin::CredenciaisInvalidas
        );
    }
    assert!(matches!(
        tentar_pessoa_7(&pool, "senha-correta").await,
        ResultadoLogin::ContaBloqueada { segundos } if segundos > 0
    ));
    // O intervalo gravado sai da auditoria (`segundos`), não do relógio de parede: a espera restante depende do tempo
    // decorrido na máquina e não pode entrar na conta.
    assert_eq!(
        ultimo_bloqueio_gravado(&pool).await,
        30,
        "primeiro bloqueio = base"
    );
    sqlx::query("UPDATE app.pessoa SET bloqueado_ate = NULL WHERE id = 7")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        tentar_pessoa_7(&pool, "errada").await,
        ResultadoLogin::CredenciaisInvalidas
    );
    assert_eq!(
        ultimo_bloqueio_gravado(&pool).await,
        60,
        "a segunda falha dobra o bloqueio para 60 s"
    );
    assert!(matches!(
        tentar_pessoa_7(&pool, "senha-correta").await,
        ResultadoLogin::ContaBloqueada { segundos } if segundos > 0 && segundos <= 60
    ));
    sqlx::query("UPDATE app.pessoa SET bloqueado_ate = NULL")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        tentar_pessoa_7(&pool, "senha-correta").await,
        ResultadoLogin::Sucesso {
            pessoa_id: 7,
            deve_trocar: false
        }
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

// Senha importada do Django (T5.14): o hash vem com o prefixo `argon2` e passa por `banco::hash_django_para_rust`,
// a mesma conversão da importação. Só dado sintético: senha inventada e CPF de teste.
const CPF_IMPORTADO: &str = "11144477735";
const SENHA_IMPORTADA: &str = "senha-importada-sintetica";

async fn inserir_pessoa_com_hash(pool: &sqlx::PgPool, id: i64, senha_hash: &str) {
    let chave = common::chave_teste();
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, cpf_busca, cpf_cifrado, senha_hash)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(id)
    .bind(banco::valor_legado(id))
    .bind(chave.busca(CPF_IMPORTADO))
    .bind(chave.cifrar(CPF_IMPORTADO).unwrap())
    .bind(senha_hash)
    .execute(pool)
    .await
    .unwrap();
}

fn hash_django_sintetico(senha: &str) -> String {
    use argon2::PasswordHasher;
    format!(
        "argon2{}",
        argon2::Argon2::default()
            .hash_password(senha.as_bytes())
            .unwrap()
    )
}

#[tokio::test]
async fn login_com_senha_importada_do_django_entra_com_hash_convertido() {
    let (pool, base, nome) = common::banco_isolado().await;
    let convertido = banco::hash_django_para_rust(&hash_django_sintetico(SENHA_IMPORTADA)).unwrap();
    assert!(
        convertido.starts_with("$argon2id$"),
        "sem prefixo argon2: {convertido}"
    );
    inserir_pessoa_com_hash(&pool, 8, &convertido).await;
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            "111.444.777-35",
            SENHA_IMPORTADA
        )
        .await
        .unwrap(),
        ResultadoLogin::Sucesso {
            pessoa_id: 8,
            deve_trocar: false
        }
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn login_com_senha_importada_errada_recusa_sem_detalhar() {
    let (pool, base, nome) = common::banco_isolado().await;
    let convertido = banco::hash_django_para_rust(&hash_django_sintetico(SENHA_IMPORTADA)).unwrap();
    inserir_pessoa_com_hash(&pool, 8, &convertido).await;
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            "111.444.777-35",
            "senha-errada"
        )
        .await
        .unwrap(),
        ResultadoLogin::CredenciaisInvalidas
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn hash_importado_sem_conversao_nao_autentica_nem_com_senha_certa() {
    let (pool, base, nome) = common::banco_isolado().await;
    // Hash ainda com o prefixo do Django: o login Rust não o lê, então a senha certa também é recusada.
    inserir_pessoa_com_hash(&pool, 8, &hash_django_sintetico(SENHA_IMPORTADA)).await;
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            "111.444.777-35",
            SENHA_IMPORTADA
        )
        .await
        .unwrap(),
        ResultadoLogin::CredenciaisInvalidas
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[test]
fn conversao_recusa_hash_que_nao_e_argon2id_do_django() {
    let phc = hash_django_sintetico(SENHA_IMPORTADA)
        .trim_start_matches("argon2")
        .to_owned();
    assert!(
        banco::hash_django_para_rust(&phc).is_err(),
        "PHC sem prefixo argon2 não converte"
    );
    assert!(banco::hash_django_para_rust("argon2$argon2id$lixo").is_err());
    assert!(banco::hash_django_para_rust("pbkdf2_sha256$1000$sal$hash").is_err());
}

// Senha temporária (Django `deve_trocar_senha`, spec 021 F3): vigente, a senha certa entra só para a troca (o
// middleware da sessão barra o resto) e a temporária não é consumida. Vencida ou sem prazo, recusa com a resposta
// genérica e sem contar falha. Sem a flag, a mesma senha entra sem troca: o controle.
#[tokio::test]
async fn deve_trocar_senha_vigente_entra_so_para_a_troca_e_nao_consome() {
    let (pool, base, nome) = common::banco_isolado().await;
    let convertido = banco::hash_django_para_rust(&hash_django_sintetico(SENHA_IMPORTADA)).unwrap();
    inserir_pessoa_com_hash(&pool, 8, &convertido).await;
    sqlx::query("UPDATE app.pessoa SET deve_trocar_senha = true, senha_temporaria_ate = now() + interval '1 day' WHERE id = 8")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            "111.444.777-35",
            SENHA_IMPORTADA
        )
        .await
        .unwrap(),
        ResultadoLogin::Sucesso {
            pessoa_id: 8,
            deve_trocar: true
        }
    );
    let ainda_deve: bool =
        sqlx::query_scalar("SELECT deve_trocar_senha FROM app.pessoa WHERE id = 8")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(ainda_deve, "o login não consome a senha temporária");
    sqlx::query("UPDATE app.pessoa SET deve_trocar_senha = false WHERE id = 8")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            "111.444.777-35",
            SENHA_IMPORTADA
        )
        .await
        .unwrap(),
        ResultadoLogin::Sucesso {
            pessoa_id: 8,
            deve_trocar: false
        }
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Senha temporária vencida ou sem prazo: recusa com a resposta genérica, sem contar falha (falhas_login segue 0).
#[tokio::test]
async fn deve_trocar_senha_vencida_ou_sem_prazo_recusa_sem_contar_falha() {
    for prazo in [Some(time::Duration::minutes(-1)), None] {
        let (pool, base, nome) = common::banco_isolado().await;
        let convertido =
            banco::hash_django_para_rust(&hash_django_sintetico(SENHA_IMPORTADA)).unwrap();
        inserir_pessoa_com_hash(&pool, 8, &convertido).await;
        let ate = prazo.map(|dif| time::OffsetDateTime::now_utc() + dif);
        sqlx::query("UPDATE app.pessoa SET deve_trocar_senha = true, senha_temporaria_ate = $1 WHERE id = 8")
            .bind(ate)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            autenticar(
                &pool,
                &common::chave_teste(),
                "111.444.777-35",
                SENHA_IMPORTADA
            )
            .await
            .unwrap(),
            ResultadoLogin::CredenciaisInvalidas,
            "prazo {prazo:?}"
        );
        let falhas: i32 = sqlx::query_scalar("SELECT falhas_login FROM app.pessoa WHERE id = 8")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(falhas, 0, "prazo {prazo:?} não conta falha");
        common::limpar(&base, &nome).await;
        pool.close().await;
    }
}

// Convite de CPF novo e titular de empresa nascem sem senha (`senha_hash` vazio) e com a troca obrigatória: o login
// recusa com a resposta genérica, mesmo com uma senha forte. Quem entra é a pessoa que criou a senha pelo link.
#[tokio::test]
async fn cpf_novo_sem_senha_nao_entra_com_nenhuma_senha() {
    let (pool, base, nome) = common::banco_isolado().await;
    inserir_pessoa_com_hash(&pool, 8, "").await;
    sqlx::query("UPDATE app.pessoa SET deve_trocar_senha = true WHERE id = 8")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            "111.444.777-35",
            "senha-forte-de-teste-2026"
        )
        .await
        .unwrap(),
        ResultadoLogin::CredenciaisInvalidas
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Sem a troca obrigatória, o `senha_hash` vazio sozinho precisa recusar: nenhuma senha entra sem hash utilizável.
#[tokio::test]
async fn senha_hash_vazio_recusa_mesmo_sem_troca_obrigatoria() {
    let (pool, base, nome) = common::banco_isolado().await;
    inserir_pessoa_com_hash(&pool, 8, "").await;
    sqlx::query("UPDATE app.pessoa SET deve_trocar_senha = false WHERE id = 8")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        autenticar(
            &pool,
            &common::chave_teste(),
            "111.444.777-35",
            "senha-forte-de-teste-2026"
        )
        .await
        .unwrap(),
        ResultadoLogin::CredenciaisInvalidas
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// A13/R17: a quinta falha grava `conta_bloqueada` na auditoria; as quatro anteriores não gravam.
#[tokio::test]
async fn quinta_falha_grava_conta_bloqueada_na_auditoria() {
    let (pool, base, nome) = common::banco_isolado().await;
    for _ in 0..4 {
        autenticar(&pool, &common::chave_teste(), "52998224725", "errada")
            .await
            .unwrap();
    }
    let antes: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria WHERE pessoa_id IS NULL AND alvo_tipo = 'Pessoa' AND alvo_id = 7 AND acao = 'conta_bloqueada'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(antes, 0, "quatro falhas não bloqueiam");
    autenticar(&pool, &common::chave_teste(), "52998224725", "errada")
        .await
        .unwrap();
    let depois: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria WHERE pessoa_id IS NULL AND alvo_tipo = 'Pessoa' AND alvo_id = 7 AND acao = 'conta_bloqueada'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(depois, 1, "a quinta falha precisa gravar conta_bloqueada");
    common::limpar(&base, &nome).await;
    pool.close().await;
}
