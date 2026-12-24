// Semente da homologação (spec 020 T5.5): a guarda e a escrita `semear` no modo homologação. O caminho com conexão
// fixa (host `banco`, banco `phati`) não roda aqui, então os testes chamam `verificar_banco_sintetico` e `semear`
// direto. O dono da semente é um papel NOSUPERUSER NOBYPASSRLS membro de phati_migracao (como o dono do compose,
// servidor/banco/papeis.sql:34): sob FORCE RLS é esse papel que precisa passar. Setup e modo teste usam o superusuário.
use banco::ErroBanco;
use sqlx::AssertSqlSafe;

mod common;

const HASH_DO_MODO_TESTE: &str = "hash-do-modo-teste";
const HASH_DA_HOMOLOGACAO: &str = "hash-da-homologacao";

struct Banco {
    admin: String,
    url: String,
    nome: String,
    papel: String,
    senha: String,
}

async fn banco_descartavel(sufixo: &str) -> Banco {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let pid = std::process::id();
    let nome = format!("phati020_seed_semente_{sufixo}_{pid}");
    let papel = format!("phati020_semente_dono_{sufixo}_{pid}");
    // Senha própria do papel: a conexão por TCP ao contêiner (host publicado) cai em scram-sha-256 (medido).
    let senha = format!("senha-semente-{sufixo}-{pid}");
    let admin = common::url_com_banco(&base, "postgres");
    common::criar_banco(&base, &nome).await;
    let url = common::url_com_banco(&base, &nome);
    let pool_admin = banco::conectar(&admin).await.unwrap();
    common::provisionar_papeis(&pool_admin).await;
    sqlx::raw_sql(AssertSqlSafe(format!("DROP ROLE IF EXISTS {papel}")))
        .execute(&pool_admin)
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE ROLE {papel} LOGIN PASSWORD '{senha}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE"
    )))
    .execute(&pool_admin)
    .await
    .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("GRANT phati_migracao TO {papel}")))
        .execute(&pool_admin)
        .await
        .unwrap();
    pool_admin.close().await;
    Banco {
        admin,
        url,
        nome,
        papel,
        senha,
    }
}

impl Banco {
    fn url_dono(&self) -> String {
        common::url_com_credenciais(&self.url, &self.papel, &self.senha)
    }

    async fn descartar(&self) {
        let pool = banco::conectar(&self.admin).await.unwrap();
        sqlx::raw_sql(AssertSqlSafe(format!(
            "DROP DATABASE IF EXISTS {} WITH (FORCE)",
            self.nome
        )))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(AssertSqlSafe(format!("DROP ROLE IF EXISTS {}", self.papel)))
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
    }
}

async fn contagem(pool: &sqlx::PgPool, sql: &str) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn hash_da_pessoa_1(pool: &sqlx::PgPool) -> String {
    sqlx::query_scalar("SELECT senha_hash FROM app.pessoa WHERE id = 1")
        .fetch_one(pool)
        .await
        .unwrap()
}

// Desempacota o resultado da tarefa; panic dentro dela propaga depois da limpeza do banco.
fn resultado_da_tarefa<T>(resultado: Result<T, tokio::task::JoinError>) -> T {
    match resultado {
        Ok(valor) => valor,
        Err(falha) => match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação cancelada: {cancelada}"),
        },
    }
}

#[tokio::test]
async fn homologacao_como_dono_passa_em_banco_vazio_e_grava_a_senha_da_semente() {
    let banco = banco_descartavel("vazio").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        // Banco sem schema: a guarda passa antes da migração.
        banco::verificar_banco_sintetico(&pool_dono, &chave)
            .await
            .unwrap();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap();
        let hash = hash_da_pessoa_1(&pool_su).await;
        // A semente não grava o segredo RLS: quem grava é o provisionar do compose.
        let segredos = contagem(&pool_su, "SELECT count(*) FROM app.rls_segredo").await;
        pool_dono.close().await;
        pool_su.close().await;
        (hash, segredos)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (hash, segredos) = resultado_da_tarefa(resultado);
    assert_eq!(hash, HASH_DA_HOMOLOGACAO);
    assert_eq!(
        segredos, 0,
        "semente de homologação não pode gravar app.rls_segredo"
    );
}

#[tokio::test]
async fn homologacao_repetida_atualiza_senha_e_teste_nao_atualiza() {
    let banco = banco_descartavel("repete").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        // Banco já semeado passa pela guarda; a senha da homologação entra.
        banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap();
        let depois_homologacao = hash_da_pessoa_1(&pool_su).await;
        // Modo teste repetido não mexe na senha já gravada (ON CONFLICT DO NOTHING, sem UPDATE).
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        let depois_teste = hash_da_pessoa_1(&pool_su).await;
        pool_dono.close().await;
        pool_su.close().await;
        (depois_homologacao, depois_teste)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (depois_homologacao, depois_teste) = resultado_da_tarefa(resultado);
    assert_eq!(depois_homologacao, HASH_DA_HOMOLOGACAO);
    assert_eq!(depois_teste, HASH_DA_HOMOLOGACAO);
}

// Migrações antes da 0009 (a ordem do sqlx) e a própria 0009, lidas do disco pelo compilador.
const MIGRACOES_ANTES_DA_0009: [&str; 8] = [
    include_str!("../migrations/0001_base.sql"),
    include_str!("../migrations/0002_catalogo.sql"),
    include_str!("../migrations/0003_paridade_django.sql"),
    include_str!("../migrations/0004_escopo_empresas_fazendas.sql"),
    include_str!("../migrations/0005_identidade_origem.sql"),
    include_str!("../migrations/0006_raster_busca.sql"),
    include_str!("../migrations/0007_raster_sub_area_versao.sql"),
    include_str!("../migrations/0008_busca_indices_vigente.sql"),
];
const MIGRACAO_0009: &str =
    include_str!("../migrations/0009_fase6_acesso_redefinicao_sub_area.sql");

// Semente antiga (coluna `nivel` das sub-áreas filhas omitida, padrão 1) + 0009 + nova semente de homologação. A 0009
// corrige o nível gravado antes da constraint; sem a correção a migração falha, e a semente recusa por divergência.
#[tokio::test]
async fn semente_antiga_com_filhas_em_nivel_1_passa_na_0009_e_na_homologacao() {
    let banco = banco_descartavel("nivel_antigo").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        for migracao in MIGRACOES_ANTES_DA_0009 {
            sqlx::raw_sql(migracao).execute(&pool_su).await.unwrap();
        }
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        // Reproduz a semente antiga: filhas gravadas com nível 1.
        sqlx::query("UPDATE app.sub_area SET nivel = 1 WHERE pai_id IS NOT NULL")
            .execute(&pool_su)
            .await
            .unwrap();
        sqlx::raw_sql(MIGRACAO_0009)
            .execute(&pool_su)
            .await
            .expect("0009 aplica sobre semente antiga");
        let niveis: Vec<(i64, i32)> = sqlx::query_as(
            "SELECT id, nivel FROM app.sub_area WHERE pai_id IS NOT NULL ORDER BY id",
        )
        .fetch_all(&pool_su)
        .await
        .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let homologacao = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true).await;
        pool_dono.close().await;
        pool_su.close().await;
        (niveis, homologacao.is_ok())
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (niveis, homologacao_ok) = resultado_da_tarefa(resultado);
    // Filha da raiz sobe para 2; neta da filha sobe para 3 (a correção segue até não mudar mais).
    assert_eq!(niveis, vec![(2, 2), (4, 3)]);
    assert!(
        homologacao_ok,
        "semente de homologação recusou banco semeado pela antiga"
    );
}

// Cada caso põe um dado fora do sintético. A semente de homologação recusa e não grava nada.
#[tokio::test]
async fn homologacao_recusa_banco_com_empresa_real_sem_escrever() {
    let banco = banco_descartavel("empresa_real").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        sqlx::query("INSERT INTO app.empresa (id, nome) VALUES (99, 'Empresa Real')")
            .execute(&pool_su)
            .await
            .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let guarda = banco::verificar_banco_sintetico(&pool_dono, &chave)
            .await
            .unwrap_err();
        let escrita = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap_err();
        let sem_escrita = (
            contagem(&pool_su, "SELECT count(*) FROM app.pessoa").await,
            contagem(&pool_su, "SELECT count(*) FROM app.fazenda").await,
            contagem(
                &pool_su,
                "SELECT count(*) FROM app.empresa WHERE nome = 'Empresa Sintetica'",
            )
            .await,
        );
        pool_dono.close().await;
        pool_su.close().await;
        (guarda, escrita, sem_escrita)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (guarda, escrita, sem_escrita) = resultado_da_tarefa(resultado);
    assert!(
        matches!(guarda, ErroBanco::BancoNaoSintetico),
        "guarda: {guarda}"
    );
    assert!(
        matches!(escrita, ErroBanco::BancoNaoSintetico),
        "escrita: {escrita}"
    );
    assert_eq!(sem_escrita, (0, 0, 0));
}

#[tokio::test]
async fn homologacao_recusa_pessoa_fora_do_sintetico() {
    let banco = banco_descartavel("pessoa_real").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO app.pessoa (id, cpf, cpf_busca, cpf_cifrado, senha_hash)
             VALUES (2, 'outro', 'busca-de-pessoa-real', '\\x00'::bytea, 'hash-real')",
        )
        .execute(&pool_su)
        .await
        .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let erro = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap_err();
        let hash = hash_da_pessoa_1(&pool_su).await;
        pool_dono.close().await;
        pool_su.close().await;
        (erro, hash)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (erro, hash) = resultado_da_tarefa(resultado);
    assert!(matches!(erro, ErroBanco::BancoNaoSintetico), "erro: {erro}");
    assert_eq!(
        hash, HASH_DO_MODO_TESTE,
        "senha da pessoa 1 não pode mudar numa recusa"
    );
}

#[tokio::test]
async fn homologacao_recusa_fazenda_renomeada() {
    let banco = banco_descartavel("fazenda_real").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        sqlx::query("UPDATE app.fazenda SET nome = 'Fazenda Real' WHERE id = 1")
            .execute(&pool_su)
            .await
            .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let erro = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap_err();
        let hash = hash_da_pessoa_1(&pool_su).await;
        pool_dono.close().await;
        pool_su.close().await;
        (erro, hash)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (erro, hash) = resultado_da_tarefa(resultado);
    assert!(matches!(erro, ErroBanco::BancoNaoSintetico), "erro: {erro}");
    assert_eq!(hash, HASH_DO_MODO_TESTE);
}

// cpf_busca nulo na pessoa sintética: a condição dá NULL e NOT(...) deixava passar; IS NOT TRUE recusa.
#[tokio::test]
async fn homologacao_recusa_pessoa_sintetica_com_cpf_busca_nulo() {
    let banco = banco_descartavel("busca_nula").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        sqlx::query("UPDATE app.pessoa SET cpf_busca = NULL WHERE id = 1")
            .execute(&pool_su)
            .await
            .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let guarda = banco::verificar_banco_sintetico(&pool_dono, &chave)
            .await
            .unwrap_err();
        let escrita = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap_err();
        pool_dono.close().await;
        pool_su.close().await;
        (guarda, escrita)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (guarda, escrita) = resultado_da_tarefa(resultado);
    assert!(
        matches!(guarda, ErroBanco::BancoNaoSintetico),
        "guarda: {guarda}"
    );
    assert!(
        matches!(escrita, ErroBanco::BancoNaoSintetico),
        "escrita: {escrita}"
    );
}

// Sobrescrita de linha sintética por dado de outra origem: a semente (DO UPDATE) reescreveria o método do valor.
// A foto das tabelas da semente pega a mudança e a escrita inteira é desfeita.
#[tokio::test]
async fn homologacao_recusa_sobrescrita_de_valor_atributo_sem_escrever() {
    let banco = banco_descartavel("sobrescrita_valor").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        sqlx::query("UPDATE app.valor_atributo SET metodo = 'digitacao_real' WHERE id = 1")
            .execute(&pool_su)
            .await
            .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let erro = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap_err();
        let metodo: String =
            sqlx::query_scalar("SELECT metodo FROM app.valor_atributo WHERE id = 1")
                .fetch_one(&pool_su)
                .await
                .unwrap();
        let hash = hash_da_pessoa_1(&pool_su).await;
        pool_dono.close().await;
        pool_su.close().await;
        (erro, metodo, hash)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (erro, metodo, hash) = resultado_da_tarefa(resultado);
    assert!(matches!(erro, ErroBanco::BancoNaoSintetico), "erro: {erro}");
    assert_eq!(
        metodo, "digitacao_real",
        "a escrita não pode sobrescrever o valor"
    );
    assert_eq!(
        hash, HASH_DO_MODO_TESTE,
        "a senha não pode mudar numa recusa"
    );
}

// Mesmo caso em outra tabela da semente: a camada tem a ordem reescrita pelo DO UPDATE do sintetico.sql.
#[tokio::test]
async fn homologacao_recusa_camada_com_ordem_alterada() {
    let banco = banco_descartavel("camada_ordem").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        sqlx::query("UPDATE app.camada SET ordem = 9 WHERE id = 1")
            .execute(&pool_su)
            .await
            .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let erro = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap_err();
        let ordem: i32 = sqlx::query_scalar("SELECT ordem FROM app.camada WHERE id = 1")
            .fetch_one(&pool_su)
            .await
            .unwrap();
        pool_dono.close().await;
        pool_su.close().await;
        (erro, ordem)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (erro, ordem) = resultado_da_tarefa(resultado);
    assert!(matches!(erro, ErroBanco::BancoNaoSintetico), "erro: {erro}");
    assert_eq!(ordem, 9, "a escrita não pode sobrescrever a camada");
}

// Ids trocados entre duas concessões da semente (1 e 2), com o conteúdo de cada uma preservado: concessão tem ON CONFLICT
// DO NOTHING, então a semente não corrige o id. Sem id na comparação, o multiconjunto das linhas bate e a guarda deixava
// passar; com a identidade comparada, a recusa vem antes da escrita e a troca fica como estava.
#[tokio::test]
async fn homologacao_recusa_ids_de_concessao_trocados_sem_gravar() {
    let banco = banco_descartavel("concessao_ids_trocados").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        sqlx::query("UPDATE app.concessao SET id = id + 100 WHERE id IN (1, 2)")
            .execute(&pool_su)
            .await
            .unwrap();
        sqlx::query("UPDATE app.concessao SET id = 3 - (id - 100) WHERE id IN (101, 102)")
            .execute(&pool_su)
            .await
            .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let erro = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap_err();
        let fazenda_do_id_1: i64 =
            sqlx::query_scalar("SELECT fazenda_id FROM app.concessao WHERE id = 1")
                .fetch_one(&pool_su)
                .await
                .unwrap();
        let senha = hash_da_pessoa_1(&pool_su).await;
        pool_dono.close().await;
        pool_su.close().await;
        (erro, fazenda_do_id_1, senha)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (erro, fazenda_do_id_1, senha) = resultado_da_tarefa(resultado);
    assert!(matches!(erro, ErroBanco::BancoNaoSintetico), "erro: {erro}");
    assert_eq!(
        fazenda_do_id_1, 2,
        "a troca de ids não pode ser desfeita nem aceita"
    );
    assert_eq!(
        senha, HASH_DO_MODO_TESTE,
        "a recusa não pode gravar a senha da homologação"
    );
}

// Medição nova e não sintética em valor_atributo (id que a semente não escreve): o conteúdo das tabelas não bate com
// o de uma semente em tabelas vazias, a recusa vem depois da escrita, e a transação inteira é desfeita.
#[tokio::test]
async fn homologacao_recusa_medicao_nova_nao_sintetica_sem_gravar() {
    let banco = banco_descartavel("medicao_nova").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO app.valor_atributo (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem, unidade, fonte, data_referencia, metodo, situacao, ressalva)
             VALUES (99, 1, 1, 1, 1, 'medicao_real', '5', 'medicao', 'ha', 'Campo real', DATE '2026-02-01', 'campo', 'vigente', NULL)",
        )
        .execute(&pool_su)
        .await
        .unwrap();
        let valores_antes = contagem(&pool_su, "SELECT count(*) FROM app.valor_atributo").await;
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let erro = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap_err();
        let valores_depois = contagem(&pool_su, "SELECT count(*) FROM app.valor_atributo").await;
        let hash = hash_da_pessoa_1(&pool_su).await;
        pool_dono.close().await;
        pool_su.close().await;
        (erro, valores_antes, valores_depois, hash)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (erro, antes, depois, hash) = resultado_da_tarefa(resultado);
    assert!(matches!(erro, ErroBanco::BancoNaoSintetico), "erro: {erro}");
    assert_eq!(antes, depois, "a recusa não pode deixar linha gravada");
    assert_eq!(
        hash, HASH_DO_MODO_TESTE,
        "a senha não pode mudar numa recusa"
    );
}

// Recusa não pode baixar sequência: setval não é desfeito pelo ROLLBACK. Quatro medições sem id (ids 7 a 10) levam a
// sequência do valor_atributo para além do máximo que a semente deixa; a recusa não pode devolvê-la para 6. Depois,
// um INSERT sem id tem de passar (com a sequência baixada, pega o 7 e colide, 23505).
#[tokio::test]
async fn recusa_da_semente_nao_baixa_sequencia_e_insert_sem_id_passa() {
    let banco = banco_descartavel("sequencia").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        for indice in 0..4 {
            sqlx::query(
                "INSERT INTO app.valor_atributo (empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem, unidade, fonte, data_referencia, metodo, situacao, ressalva)
                 VALUES (1, 1, 1, 1, $1, '5', 'medicao', 'ha', 'Campo real', DATE '2026-02-01', 'campo', 'vigente', NULL)",
            )
            .bind(format!("medicao_real_{indice}"))
            .execute(&pool_su)
            .await
            .unwrap();
        }
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let erro = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap_err();
        pool_dono.close().await;
        let insercao = sqlx::query(
            "INSERT INTO app.valor_atributo (empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem, unidade, fonte, data_referencia, metodo, situacao, ressalva)
             VALUES (1, 1, 1, 1, 'medicao_sem_id', '6', 'medicao', 'ha', 'Campo real', DATE '2026-02-02', 'campo', 'vigente', NULL)",
        )
        .execute(&pool_su)
        .await;
        pool_su.close().await;
        (erro, insercao.map(|_| ()).map_err(|e| e.to_string()))
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (erro, insercao) = resultado_da_tarefa(resultado);
    assert!(matches!(erro, ErroBanco::BancoNaoSintetico), "erro: {erro}");
    assert!(
        insercao.is_ok(),
        "INSERT sem id depois da recusa falhou: {insercao:?}"
    );
}

// Lock preso por leitora: a transação do superusuário segura ACCESS SHARE em app.empresa. A semente (dono) chega ao
// TRUNCATE da referência e espera o ACCESS EXCLUSIVE; o `lock_timeout` de 5s recusa com 55P03 (fail-closed). Nada
// fica gravado: a senha da pessoa 1 continua a do modo teste.
#[tokio::test]
async fn homologacao_com_lock_preso_recusa_por_lock_timeout_sem_gravar() {
    let banco = banco_descartavel("lock_preso").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        let mut leitora = pool_su.begin().await.unwrap();
        sqlx::query("SELECT count(*) FROM app.empresa")
            .execute(&mut *leitora)
            .await
            .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let tentativa = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true),
        )
        .await;
        leitora.rollback().await.unwrap();
        let hash = hash_da_pessoa_1(&pool_su).await;
        pool_dono.close().await;
        pool_su.close().await;
        (tentativa, hash)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (tentativa, hash) = resultado_da_tarefa(resultado);
    let erro = match tentativa {
        Ok(Err(erro)) => erro,
        Ok(Ok(())) => panic!("semente gravou com lock preso"),
        Err(_) => panic!("semente não respeitou o lock_timeout: ficou presa além de 20s"),
    };
    let codigo = match &erro {
        ErroBanco::Sqlx(sqlx::Error::Database(banco_erro)) => {
            banco_erro.code().map(|c| c.to_string())
        }
        outro => panic!("erro inesperado: {outro}"),
    };
    assert_eq!(codigo.as_deref(), Some("55P03"), "erro: {erro}");
    assert_eq!(
        hash, HASH_DO_MODO_TESTE,
        "a senha não pode mudar com a semente recusada"
    );
}

// Nome de camada trocado com a ordem igual à do sintético: o DO UPDATE do sintetico.sql só regrava a ordem, então a
// linha fica com nome real e a contagem por tabela bate. A comparação de conteúdo recusa sem gravar nada.
#[tokio::test]
async fn homologacao_recusa_camada_com_nome_trocado_e_ordem_igual_sem_gravar() {
    let banco = banco_descartavel("camada_nome").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        sqlx::query("UPDATE app.camada SET nome = 'Camada Real' WHERE id = 1")
            .execute(&pool_su)
            .await
            .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let erro = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true)
            .await
            .unwrap_err();
        let nome: String = sqlx::query_scalar("SELECT nome FROM app.camada WHERE id = 1")
            .fetch_one(&pool_su)
            .await
            .unwrap();
        let hash = hash_da_pessoa_1(&pool_su).await;
        pool_dono.close().await;
        pool_su.close().await;
        (erro, nome, hash)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (erro, nome, hash) = resultado_da_tarefa(resultado);
    assert!(matches!(erro, ErroBanco::BancoNaoSintetico), "erro: {erro}");
    assert_eq!(nome, "Camada Real", "a recusa não pode gravar a camada");
    assert_eq!(
        hash, HASH_DO_MODO_TESTE,
        "a senha não pode mudar numa recusa"
    );
}

// Login falho grava falhas_login e bloqueado_ate em pessoa. Re-semeadura legítima do sintético tem de passar: a
// semente zera esses campos junto da senha, então a comparação de conteúdo bate com a referência.
#[tokio::test]
async fn re_semeadura_passa_com_falhas_de_login_gravadas() {
    let banco = banco_descartavel("falhas_login").await;
    let url = banco.url.clone();
    let url_dono = banco.url_dono();
    let tarefa = tokio::spawn(async move {
        let chave = common::chave_teste();
        let pool_su = banco::conectar(&url).await.unwrap();
        banco::migrar_com_chave(&pool_su, &chave).await.unwrap();
        banco::semear(&pool_su, &chave, HASH_DO_MODO_TESTE, false)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE app.pessoa SET falhas_login = 5, bloqueado_ate = now() + interval '1 hour' WHERE id = 1",
        )
        .execute(&pool_su)
        .await
        .unwrap();
        let pool_dono = banco::conectar(&url_dono).await.unwrap();
        let resultado = banco::semear(&pool_dono, &chave, HASH_DA_HOMOLOGACAO, true).await;
        let falhas: i32 = sqlx::query_scalar("SELECT falhas_login FROM app.pessoa WHERE id = 1")
            .fetch_one(&pool_su)
            .await
            .unwrap();
        let hash = hash_da_pessoa_1(&pool_su).await;
        pool_dono.close().await;
        pool_su.close().await;
        (resultado, falhas, hash)
    });
    let resultado = tarefa.await;
    banco.descartar().await;
    let (resultado, falhas, hash) = resultado_da_tarefa(resultado);
    assert!(resultado.is_ok(), "re-semeadura recusada: {resultado:?}");
    assert_eq!(falhas, 0, "a semente zera falhas_login");
    assert_eq!(hash, HASH_DA_HOMOLOGACAO);
}
