// Spec 021 Fase 2, F1 (T2.1): criar empresa com o Administrador titular (`banco::empresa::criar_empresa_com_titular`,
// função `app.criar_empresa_com_titular` da 0012). Dados sintéticos; banco descartável (common::banco).
//
// Cada caminho infeliz compara o efeito: sem autoridade, contexto ausente ou forjado, CPF repetido e nome repetido não
// deixam empresa, nível, cargo, pessoa, concessão nem evento de auditoria. A autoridade vem do contexto assinado.
mod common;

use banco::empresa::{EmpresaCriada, ErroCriarEmpresa};
use common::{cpf_valido, criar_com, nanos, pessoa};
use sqlx::PgPool;

const PLATAFORMA: i64 = 2601;
const COMUM: i64 = 2602;
// Pessoa só deste teste: a auditoria dela não recebe escrita de outro teste em paralelo (antes/depois exatos).
const SOLICITANTE_DO_CPF: i64 = 2611;
// Pessoa 30 da semente de `common::inserir_catalogo`: Administrador de empresa 10, sem a plataforma.
const ADMIN_DE_EMPRESA: i64 = 30;
const CHAVES_DE_PLATAFORMA: [&str; 3] = [
    "criar_empresa",
    "ver_monitor_google",
    "ver_armazenamento_plataforma",
];

// Composição dos cargos de base (Django `servidor/permissao/cargos_base.py:12-34`, mais `ver_tabela_atributos` do Curador
// de fábrica pela regra da 0011). O Administrador leva o catálogo inteiro menos as de plataforma.
// `lancar_matricula` entra no Técnico pela 0026 (D231, R15): empresa criada depois da 0026 já nasce com ela.
const TECNICO: [&str; 7] = [
    "ver",
    "baixar_pacote_offline",
    "baixar_documento",
    "criar_registro_campo",
    "propor_alteracao_atributo",
    "revisar_trabalho_de_outro",
    "lancar_matricula",
];
const CURADOR_EXTRA: [&str; 14] = [
    "validar_registro",
    "validar_atributo",
    "conferir_revisao_enviada",
    "aprovar_atributo",
    "subir_documento",
    "definir_validade_documento",
    "convidar_pessoa",
    "revogar_acesso",
    "exportar_dados",
    "ver_atividade",
    "ver_revisao_em_analise",
    "gerenciar_categoria_documento",
    "ver_resultado_conferencia",
    "ver_tabela_atributos",
];
const USUARIO: [&str; 2] = ["ver", "baixar_pacote_offline"];

fn unico(prefixo: &str) -> String {
    format!("{prefixo} {}", nanos())
}

// Base de CPFs de um teste; `cpf_de(base, n)` dá CPFs distintos por `n` dentro dela.
fn base_cpf() -> u128 {
    nanos() % 1_000_000_000
}

fn cpf_de(base: u128, n: u128) -> String {
    cpf_valido(&format!("{:09}", (base + n) % 1_000_000_000))
}

fn cpf_unico() -> String {
    cpf_de(base_cpf(), 0)
}

async fn contar_empresas(pool: &PgPool, nome: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.empresa WHERE nome = $1")
        .bind(nome)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn contar_pessoas_do_cpf(pool: &PgPool, cpf: &str) -> i64 {
    let busca = common::chave_teste().busca(cpf);
    sqlx::query_scalar("SELECT count(*) FROM app.pessoa WHERE cpf_busca = $1")
        .bind(busca)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn eventos_de_criacao(pool: &PgPool, solicitante: i64) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria
          WHERE pessoa_id = $1 AND acao IN ('empresa_criada', 'pessoa_criada', 'concessao_criada')",
    )
    .bind(solicitante)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Chaves de um cargo-base da empresa, em ordem alfabética (para comparar conjuntos exatos).
async fn chaves_do_cargo(pool: &PgPool, empresa: i64, base: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT p.chave FROM app.cargo_permissao cp JOIN app.permissao p ON p.id = cp.permissao_id
          JOIN app.cargo c ON c.id = cp.cargo_id WHERE c.empresa_id = $1 AND c.base = $2 ORDER BY p.chave",
    )
    .bind(empresa)
    .bind(base)
    .fetch_all(pool)
    .await
    .unwrap()
}

fn ordenado(lista: &[&str]) -> Vec<String> {
    let mut saida: Vec<String> = lista.iter().map(|c| (*c).to_owned()).collect();
    saida.sort();
    saida
}

// Níveis, quatro cargos-base e o conjunto exato de ações de cada um.
async fn conferir_estrutura(pool: &PgPool, empresa: i64) {
    let niveis: Vec<(i32, String)> = sqlx::query_as(
        "SELECT nivel, nome FROM app.nivel_divisao WHERE empresa_id = $1 ORDER BY nivel",
    )
    .bind(empresa)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(
        niveis,
        vec![(1, "Gleba".to_owned()), (2, "Talhão".to_owned())]
    );

    let cargos: Vec<(String, String, i32, bool)> = sqlx::query_as(
        "SELECT base, nome, nivel, de_base FROM app.cargo WHERE empresa_id = $1 ORDER BY nivel DESC",
    )
    .bind(empresa)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(cargos.len(), 4, "quatro cargos-base");
    assert_eq!(
        cargos[0],
        (
            "administrador".to_owned(),
            "Administrador".to_owned(),
            4,
            true
        )
    );
    assert_eq!(
        cargos[3],
        ("usuario".to_owned(), "Usuário".to_owned(), 1, true)
    );

    conferir_acoes(pool, empresa).await;
}

// Conjunto exato de ações de cada cargo-base.
async fn conferir_acoes(pool: &PgPool, empresa: i64) {
    // Administrador: o catálogo inteiro menos as de plataforma, lido no momento da conferência.
    let catalogo: Vec<String> =
        sqlx::query_scalar("SELECT chave FROM app.permissao ORDER BY chave")
            .fetch_all(pool)
            .await
            .unwrap();
    let esperado_admin: Vec<String> = catalogo
        .into_iter()
        .filter(|c| !CHAVES_DE_PLATAFORMA.contains(&c.as_str()))
        .collect();
    assert_eq!(
        chaves_do_cargo(pool, empresa, "administrador").await,
        esperado_admin,
        "Administrador"
    );

    // O Curador de fábrica leva `lancar_matricula` como o Técnico (decisão do mantenedor, 2026-12-28): a base dele é o Técnico mais as ações extras.
    let mut curador: Vec<&str> = TECNICO.to_vec();
    curador.extend(CURADOR_EXTRA);
    assert_eq!(
        chaves_do_cargo(pool, empresa, "curador").await,
        ordenado(&curador),
        "Curador"
    );
    assert_eq!(
        chaves_do_cargo(pool, empresa, "tecnico").await,
        ordenado(&TECNICO),
        "Técnico"
    );
    assert_eq!(
        chaves_do_cargo(pool, empresa, "usuario").await,
        ordenado(&USUARIO),
        "Usuário"
    );
}

// Categorias de fábrica (Django `CATEGORIAS_DE_FABRICA`): "Geral" sem chave e "Dado pessoal" com a chave estável.
async fn conferir_categorias(pool: &PgPool, empresa: i64) {
    let categorias: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT nome, chave FROM app.categoria_dado WHERE empresa_id = $1 ORDER BY nome",
    )
    .bind(empresa)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(
        categorias,
        vec![
            ("Dado pessoal".to_owned(), Some("pessoal".to_owned())),
            ("Geral".to_owned(), None),
        ]
    );
}

// Link de criar senha do titular: finalidade 'criacao' e 24 h de validade (só o hash no banco).
async fn conferir_link_de_criacao(pool: &PgPool, titular: i64) {
    let (finalidade, horas_do_link): (String, f64) = sqlx::query_as(
        "SELECT finalidade, EXTRACT(EPOCH FROM (expira_em - now()))::float8 / 3600
           FROM app.pedido_redefinicao WHERE pessoa_id = $1",
    )
    .bind(titular)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(finalidade, "criacao");
    assert!(
        (23.9..=24.1).contains(&horas_do_link),
        "link de criar senha de 24 h, medido {horas_do_link}"
    );
}

// Titular sem senha, com link de criar senha de 24 h, CPF só como busca e cifra, concessão da empresa inteira e auditoria.
async fn conferir_titular(pool: &PgPool, criada: EmpresaCriada, cpf: &str) {
    let (cpf_legado, deve_trocar, sem_senha): (String, bool, bool) = sqlx::query_as(
        "SELECT cpf, deve_trocar_senha, senha_hash = '' FROM app.pessoa WHERE id = $1",
    )
    .bind(criada.titular_id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(deve_trocar, "titular troca a senha no primeiro acesso");
    assert!(sem_senha, "titular nasce sem senha: o link é que a cria");
    conferir_link_de_criacao(pool, criada.titular_id).await;
    assert_eq!(
        cpf_legado,
        format!("removido:{}", criada.titular_id),
        "CPF legado sem CPF em claro"
    );

    let chave = common::chave_teste();
    let (busca_gravada, cifrado_gravado): (String, Vec<u8>) =
        sqlx::query_as("SELECT cpf_busca, cpf_cifrado FROM app.pessoa WHERE id = $1")
            .bind(criada.titular_id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(
        busca_gravada,
        chave.busca(cpf),
        "titular guarda a busca HMAC"
    );
    assert_eq!(
        chave.decifrar(&cifrado_gravado).unwrap(),
        cpf,
        "titular guarda a cifra, e ela volta ao CPF"
    );

    let (concessao_id, fazenda, sub_area, concedida_por): (i64, Option<i64>, Option<i64>, Option<i64>) =
        sqlx::query_as(
            "SELECT id, fazenda_id, sub_area_id, concedida_por_id FROM app.concessao WHERE pessoa_id = $1 AND empresa_id = $2",
        )
        .bind(criada.titular_id)
        .bind(criada.empresa_id)
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(
        (fazenda, sub_area),
        (None, None),
        "concessão da empresa inteira"
    );
    assert_eq!(concedida_por, Some(PLATAFORMA), "concedida por quem criou");

    conferir_auditoria(pool, criada, concessao_id).await;
}

// Auditoria com alvo como em `cadastro.py`: empresa, pessoa e concessão, todas com o `empresa_id` da empresa.
async fn conferir_auditoria(pool: &PgPool, criada: EmpresaCriada, concessao_id: i64) {
    let eventos: Vec<(String, String, i64, i64)> = sqlx::query_as(
        "SELECT acao, alvo_tipo, alvo_id, empresa_id FROM app.evento_auditoria
          WHERE pessoa_id = $1 AND empresa_id = $2 AND acao IN ('empresa_criada','pessoa_criada','concessao_criada')
          ORDER BY id",
    )
    .bind(PLATAFORMA)
    .bind(criada.empresa_id)
    .fetch_all(pool)
    .await
    .unwrap();
    let esperado = [
        ("empresa_criada", "Empresa", criada.empresa_id),
        ("pessoa_criada", "Pessoa", criada.titular_id),
        ("concessao_criada", "Concessao", concessao_id),
    ]
    .map(|(acao, tipo, id)| (acao.to_owned(), tipo.to_owned(), id, criada.empresa_id));
    assert_eq!(eventos, esperado, "auditoria com alvo tipo, id e empresa");
}

#[tokio::test]
async fn plataforma_cria_empresa_com_titular_e_estrutura_completa() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    pessoa(&pool, PLATAFORMA, true).await;
    let cpf = cpf_unico();
    let nome = unico("Empresa Feliz Sintetica");

    let criada = criar_com(&pool, &segredo, PLATAFORMA, &nome, &cpf)
        .await
        .expect("plataforma cria a empresa");

    let titular_da_empresa: i64 =
        sqlx::query_scalar("SELECT titular_id FROM app.empresa WHERE id = $1")
            .bind(criada.empresa_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        titular_da_empresa, criada.titular_id,
        "empresa nasce com titular"
    );
    conferir_estrutura(&pool, criada.empresa_id).await;
    conferir_categorias(&pool, criada.empresa_id).await;
    conferir_titular(&pool, criada, &cpf).await;
    assert_eq!(contar_empresas(&pool, &nome).await, 1);
}

#[tokio::test]
async fn administrador_de_empresa_e_pessoa_comum_nao_criam_empresa() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    pessoa(&pool, COMUM, false).await;
    let cpf = cpf_unico();
    let nome = unico("Empresa Negada Sintetica");
    let antes = eventos_de_criacao(&pool, ADMIN_DE_EMPRESA).await;

    for solicitante in [ADMIN_DE_EMPRESA, COMUM] {
        let resultado = criar_com(&pool, &segredo, solicitante, &nome, &cpf).await;
        assert!(
            matches!(resultado, Err(ErroCriarEmpresa::SemAutoridade)),
            "pessoa {solicitante} sem plataforma criou empresa: {resultado:?}"
        );
    }
    assert_eq!(contar_empresas(&pool, &nome).await, 0);
    assert_eq!(
        contar_pessoas_do_cpf(&pool, &cpf).await,
        0,
        "nenhuma pessoa criada"
    );
    assert_eq!(
        eventos_de_criacao(&pool, ADMIN_DE_EMPRESA).await,
        antes,
        "negativa não audita"
    );
}

// Chama a função como papel app, com ou sem contexto de assinatura forjada. Devolve o erro (esperado 42501).
async fn chamar_funcao_como_app(
    pool: &PgPool,
    assinatura: Option<&str>,
    nome: &str,
    cpf: &str,
) -> sqlx::Error {
    let chave = common::chave_teste();
    let busca = chave.busca(cpf);
    let cifrado = chave.cifrar(cpf).unwrap();
    let mut tx = pool.begin().await.unwrap();
    if let Some(valor) = assinatura {
        sqlx::query(
            "SELECT set_config('app.pessoa', $1, true), set_config('app.plataforma', '1', true),
                    set_config('app.assinatura', $2, true), set_config('app.assinatura_pessoa', $2, true)",
        )
        .bind(PLATAFORMA.to_string())
        .bind(valor)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let erro = sqlx::query_scalar::<_, i64>(
        "SELECT id_empresa FROM app.criar_empresa_com_titular($1, $2, $3, $4, $5, $6)",
    )
    .bind(nome)
    .bind("Titular")
    .bind("t@exemplo.test")
    .bind(busca)
    .bind(cifrado)
    .bind(banco::sha256_hex(b"segredo-sintetico"))
    .fetch_one(&mut *tx)
    .await
    .expect_err("a função não cria empresa sem autoridade");
    tx.rollback().await.unwrap();
    erro
}

#[tokio::test]
async fn funcao_direta_como_app_sem_contexto_ou_com_contexto_forjado_e_negada() {
    let pool = common::banco().await;
    pessoa(&pool, PLATAFORMA, true).await;
    let cpf = cpf_unico();
    let nome = unico("Empresa Forjada Sintetica");

    let sem_contexto = chamar_funcao_como_app(&pool, None, &nome, &cpf).await;
    assert_eq!(
        codigo(&sem_contexto),
        Some("42501".to_owned()),
        "sem contexto"
    );
    let forjado = chamar_funcao_como_app(&pool, Some("falsa"), &nome, &cpf).await;
    assert_eq!(
        codigo(&forjado),
        Some("42501".to_owned()),
        "assinatura forjada"
    );

    assert_eq!(contar_empresas(&pool, &nome).await, 0);
}

#[tokio::test]
async fn cpf_repetido_nao_deixa_empresa_nem_auditoria() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    pessoa(&pool, SOLICITANTE_DO_CPF, true).await;
    let cpf = cpf_unico();
    let primeira = unico("Empresa Primeira Sintetica");
    criar_com(&pool, &segredo, SOLICITANTE_DO_CPF, &primeira, &cpf)
        .await
        .expect("primeira criação");
    let segunda = unico("Empresa Segunda Sintetica");
    let antes = eventos_de_criacao(&pool, SOLICITANTE_DO_CPF).await;

    let resultado = criar_com(&pool, &segredo, SOLICITANTE_DO_CPF, &segunda, &cpf).await;

    assert!(
        matches!(resultado, Err(ErroCriarEmpresa::CpfDuplicado)),
        "CPF repetido: {resultado:?}"
    );
    assert_eq!(
        contar_empresas(&pool, &segunda).await,
        0,
        "empresa desfeita"
    );
    assert_eq!(
        eventos_de_criacao(&pool, SOLICITANTE_DO_CPF).await,
        antes,
        "auditoria da tentativa desfeita"
    );
}

// Duas criações simultâneas com o nome dado e CPFs diferentes: a trava serializa, uma grava e a outra recusa o nome.
async fn corrida_de_nome(pool: &PgPool, segredo: &[u8], a: (&str, &str), b: (&str, &str)) {
    let (ra, rb) = tokio::join!(
        criar_com(pool, segredo, PLATAFORMA, a.0, a.1),
        criar_com(pool, segredo, PLATAFORMA, b.0, b.1),
    );
    let resultados = [ra, rb];
    let gravadas = resultados.iter().filter(|r| r.is_ok()).count();
    let recusadas = resultados
        .iter()
        .filter(|r| matches!(r, Err(ErroCriarEmpresa::NomeDuplicado)))
        .count();
    assert_eq!(
        (gravadas, recusadas),
        (1, 1),
        "uma grava e a outra recusa o nome repetido"
    );
}

// Nome ativo é único sem diferenciar maiúscula (Django `lower(nome)` entre ativas), na sequência e em corrida; empresa
// arquivada libera o nome.
#[tokio::test]
async fn nome_repetido_recusa_igual_e_outra_caixa_e_arquivada_libera() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    pessoa(&pool, PLATAFORMA, true).await;
    let base = base_cpf();
    let cpf = |n: u128| cpf_de(base, n);
    let nome = unico("Empresa Nome Repetido");
    let caixa_alta = nome.to_uppercase();

    let primeira = criar_com(&pool, &segredo, PLATAFORMA, &nome, &cpf(1))
        .await
        .expect("primeira com o nome");
    let igual = criar_com(&pool, &segredo, PLATAFORMA, &nome, &cpf(2)).await;
    assert!(
        matches!(igual, Err(ErroCriarEmpresa::NomeDuplicado)),
        "nome igual: {igual:?}"
    );
    let outra_caixa = criar_com(&pool, &segredo, PLATAFORMA, &caixa_alta, &cpf(3)).await;
    assert!(
        matches!(outra_caixa, Err(ErroCriarEmpresa::NomeDuplicado)),
        "outra caixa: {outra_caixa:?}"
    );
    assert_eq!(
        contar_empresas(&pool, &nome).await,
        1,
        "nome gravado uma vez"
    );
    assert_eq!(
        contar_pessoas_do_cpf(&pool, &cpf(2)).await,
        0,
        "a recusa pelo nome não cria a pessoa"
    );

    let corrida = unico("Empresa Corrida Nome");
    let minuscula = corrida.to_lowercase();
    corrida_de_nome(&pool, &segredo, (&corrida, &cpf(4)), (&minuscula, &cpf(5))).await;
    let corrida_igual = unico("Empresa Corrida Igual");
    corrida_de_nome(
        &pool,
        &segredo,
        (&corrida_igual, &cpf(6)),
        (&corrida_igual, &cpf(7)),
    )
    .await;
    assert_eq!(contar_empresas(&pool, &corrida_igual).await, 1);

    sqlx::query(
        "UPDATE app.empresa SET arquivada_em = now(), arquivada_por_id = $1, arquivamento = gen_random_uuid() WHERE id = $2",
    )
    .bind(PLATAFORMA)
    .bind(primeira.empresa_id)
    .execute(&pool)
    .await
    .unwrap();
    criar_com(&pool, &segredo, PLATAFORMA, &nome, &cpf(8))
        .await
        .expect("nome liberado pela arquivada");
}

#[tokio::test]
async fn corrida_com_o_mesmo_cpf_cria_uma_empresa_e_recusa_a_outra() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    pessoa(&pool, PLATAFORMA, true).await;
    let cpf = cpf_unico();
    let nome_a = unico("Empresa Corrida A");
    let nome_b = unico("Empresa Corrida B");

    let (ra, rb) = tokio::join!(
        criar_com(&pool, &segredo, PLATAFORMA, &nome_a, &cpf),
        criar_com(&pool, &segredo, PLATAFORMA, &nome_b, &cpf),
    );

    let resultados = [ra, rb];
    let criadas = resultados.iter().filter(|r| r.is_ok()).count();
    let duplicadas = resultados
        .iter()
        .filter(|r| matches!(r, Err(ErroCriarEmpresa::CpfDuplicado)))
        .count();
    assert_eq!(
        (criadas, duplicadas),
        (1, 1),
        "exatamente uma cria e a outra recusa o CPF repetido"
    );
    let total = contar_empresas(&pool, &nome_a).await + contar_empresas(&pool, &nome_b).await;
    assert_eq!(total, 1, "só uma empresa foi gravada");
}

// Código SQLSTATE do erro do banco, quando houver.
fn codigo(erro: &sqlx::Error) -> Option<String> {
    erro.as_database_error()
        .and_then(|e| e.code().map(|c| c.into_owned()))
}

async fn esperar_criacao_bloqueada_no_indice(pool: &PgPool) {
    for _ in 0..200 {
        let bloqueadas: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND query ILIKE '%criar_empresa_com_titular%'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if bloqueadas > 0 {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("a criação deveria aguardar a renomeação aberta no índice único");
}

// Corrida criar x renomear: a renomeação de outra empresa para o nome alvo está aberta (não commitada) quando a
// criação chega ao INSERT. O índice `empresa_nome_ativo_unico` barra a criação, e o erro sai `NomeDuplicado`, não erro
// genérico do banco (500). Antes do ajuste, a restrição não era traduzida e virava `Banco`.
#[tokio::test]
async fn corrida_de_criar_com_renomear_sai_como_nome_duplicado() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    pessoa(&pool, PLATAFORMA, true).await;
    let base = base_cpf();
    let cpf_existente = cpf_de(base, 0);
    let cpf_novo = cpf_de(base, 1);
    let cpf_novo_tarefa = cpf_novo.clone();
    let existente = unico("Empresa Corrida Renomear Existente");
    let alvo = unico("Empresa Corrida Renomear Alvo");

    let empresa = criar_com(&pool, &segredo, PLATAFORMA, &existente, &cpf_existente)
        .await
        .expect("empresa existente para renomear");

    // Renomear em transação aberta, ainda sem commit: simula a renomeação concorrente que venceu a checagem da criação.
    let mut renomear = pool.begin().await.unwrap();
    sqlx::query("UPDATE app.empresa SET nome = $1 WHERE id = $2")
        .bind(&alvo)
        .bind(empresa.empresa_id)
        .execute(&mut *renomear)
        .await
        .unwrap();

    let pool_tarefa = pool.clone();
    let segredo_tarefa = segredo.clone();
    let alvo_tarefa = alvo.clone();
    let tarefa = tokio::spawn(async move {
        criar_com(
            &pool_tarefa,
            &segredo_tarefa,
            PLATAFORMA,
            &alvo_tarefa,
            &cpf_novo_tarefa,
        )
        .await
    });

    esperar_criacao_bloqueada_no_indice(&pool).await;
    renomear.commit().await.unwrap();

    let resultado = tarefa.await.unwrap();
    assert!(
        matches!(resultado, Err(ErroCriarEmpresa::NomeDuplicado)),
        "corrida criar x renomear deve sair como nome duplicado: {resultado:?}"
    );
    assert_eq!(contar_empresas(&pool, &alvo).await, 1);
    assert_eq!(
        contar_pessoas_do_cpf(&pool, &cpf_novo).await,
        0,
        "a recusa pelo nome não cria a pessoa"
    );
}
