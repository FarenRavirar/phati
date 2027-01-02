// Spec 021 T1.4: matriz de testes negativos de acesso das tabelas de identidade/acesso (empresa, fazenda, cargo,
// categoria, concessão, convite e categoria do convite). Dados sintéticos; banco descartável (common::banco).
//
// Cada caso compara o papel app com o dono, que enxerga as linhas (controle positivo). Leitura negada pelo banco
// (SQLSTATE 42501, sem GRANT) e zero linha pela política RLS contam como negado: as duas barreiras valem.
// Escrita: o papel app não tem INSERT/UPDATE/DELETE nessas tabelas; a negativa vem do banco (42501) antes de qualquer
// linha ser avaliada, mesmo com contexto legítimo da pessoa.
// Ação `ver_tabela_atributos` (catálogo da 0011): decidida por `app.autorizado`, a única regra de acesso do banco.
mod common;

use banco::{escopo_da_pessoa, transacao_com_contexto};
use sqlx::{PgPool, Postgres, Row, Transaction};

// Fixtures com IDs altos e próprios (2301 em diante) para não colidir com os outros testes do banco compartilhado.
const PESSOA_ALHEIA: i64 = 2303;
const CARGO_ALHEIO: i64 = 2304;
const PESSOA_SEM_VINCULO: i64 = 2305;
const PESSOA_DA_EMPRESA_10: i64 = 30;

// Perfis de `ver_tabela_atributos` (IDs 2401 em diante, empresa 10, fazenda 20). Os quatro cargos têm `ver` na
// fazenda; a ação `ver_tabela_atributos` separa os perfis: Administrador e Curador de base a recebem pela função da 0011.
const PESSOA_ADMIN: i64 = 2401;
const PESSOA_CURADOR: i64 = 2402;
const PESSOA_TECNICO: i64 = 2403;
const PESSOA_USUARIO: i64 = 2404;

// Tabelas de 021 que o papel app não pode ler sem escopo. A ordem é só para a mensagem de falha.
const TABELAS: [(&str, &str); 7] = [
    ("empresa", "SELECT count(*) FROM app.empresa"),
    ("fazenda", "SELECT count(*) FROM app.fazenda"),
    ("cargo", "SELECT count(*) FROM app.cargo"),
    ("categoria_dado", "SELECT count(*) FROM app.categoria_dado"),
    ("concessao", "SELECT count(*) FROM app.concessao"),
    ("convite", "SELECT count(*) FROM app.convite"),
    (
        "convite_categoria",
        "SELECT count(*) FROM app.convite_categoria",
    ),
];

// Escritas de prova, todas com SQL literal (o savepoint exige 'static). INSERT sem valores e UPDATE/DELETE com
// `WHERE false`: a permissão é checada antes de qualquer linha, então nenhuma linha muda se a escrita for negada.
const ESCRITAS_NEGADAS: [&str; 21] = [
    "INSERT INTO app.empresa DEFAULT VALUES",
    "UPDATE app.empresa SET titular_id = titular_id WHERE false",
    "DELETE FROM app.empresa WHERE false",
    "INSERT INTO app.fazenda DEFAULT VALUES",
    "UPDATE app.fazenda SET area_ha = area_ha WHERE false",
    "DELETE FROM app.fazenda WHERE false",
    "INSERT INTO app.cargo DEFAULT VALUES",
    "UPDATE app.cargo SET nome = nome WHERE false",
    "DELETE FROM app.cargo WHERE false",
    "INSERT INTO app.categoria_dado DEFAULT VALUES",
    "UPDATE app.categoria_dado SET nome = nome WHERE false",
    "DELETE FROM app.categoria_dado WHERE false",
    "INSERT INTO app.concessao DEFAULT VALUES",
    "UPDATE app.concessao SET fim = fim WHERE false",
    "DELETE FROM app.concessao WHERE false",
    "INSERT INTO app.convite DEFAULT VALUES",
    "UPDATE app.convite SET empresa_nome = empresa_nome WHERE false",
    "DELETE FROM app.convite WHERE false",
    "INSERT INTO app.convite_categoria DEFAULT VALUES",
    "UPDATE app.convite_categoria SET empresa_id = empresa_id WHERE false",
    "DELETE FROM app.convite_categoria WHERE false",
];

#[derive(Debug, PartialEq, Eq)]
enum Resultado {
    // Consulta que devolveu linha: o primeiro valor (contagem).
    Linhas(i64),
    // Comando sem linha de retorno (escrita) que o banco aceitou.
    Feita,
    // Permissão negada pelo banco (42501).
    Negada,
    // Qualquer outro SQLSTATE: o teste reprova, porque não é negativa de acesso.
    Outro(String),
}

// Executa como o papel app, num savepoint próprio: erro no Postgres aborta a transação inteira, então o caso volta ao
// savepoint e a próxima execução do mesmo caso não cai em 25P02. Leitura e escrita passam por aqui.
async fn executar(tx: &mut Transaction<'_, Postgres>, sql: &'static str) -> Resultado {
    sqlx::query("SAVEPOINT caso_matriz")
        .execute(&mut **tx)
        .await
        .unwrap();
    match sqlx::query(sql).fetch_optional(&mut **tx).await {
        Ok(linha) => {
            sqlx::query("RELEASE SAVEPOINT caso_matriz")
                .execute(&mut **tx)
                .await
                .unwrap();
            match linha {
                Some(linha) => Resultado::Linhas(linha.try_get::<i64, _>(0).unwrap()),
                None => Resultado::Feita,
            }
        }
        Err(erro) => {
            let codigo = erro
                .as_database_error()
                .and_then(|e| e.code().map(|c| c.to_string()))
                .unwrap_or_default();
            sqlx::query("ROLLBACK TO SAVEPOINT caso_matriz")
                .execute(&mut **tx)
                .await
                .unwrap();
            if codigo == "42501" {
                Resultado::Negada
            } else {
                Resultado::Outro(codigo)
            }
        }
    }
}

// Negado = o banco recusou a leitura ou a política devolveu zero linha.
fn negado(resultado: &Resultado) -> bool {
    matches!(resultado, Resultado::Negada | Resultado::Linhas(0))
}

// Dono sem contexto: enxerga as linhas (controle positivo de cada tabela).
async fn controle_do_dono(pool: &PgPool) {
    for (tabela, sql) in TABELAS {
        let total: i64 = sqlx::query_scalar(sql).fetch_one(pool).await.unwrap();
        assert!(total > 0, "controle positivo: o dono vê linhas em {tabela}");
    }
}

// Transação do papel app com o escopo real calculado pelo banco para a pessoa (sem escopo montado à mão).
async fn como_pessoa<'a>(
    pool: &'a PgPool,
    pessoa: i64,
    segredo: &[u8],
) -> Transaction<'a, Postgres> {
    let escopo = escopo_da_pessoa(pool, pessoa, segredo).await.unwrap();
    let mut tx = transacao_com_contexto(
        pool,
        pessoa,
        &escopo.plataforma,
        &escopo.empresas,
        &escopo.empresas_de_fazendas,
        &escopo.fazendas,
        segredo,
    )
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

async fn inserir_fixtures(pool: &PgPool) {
    let sql = [
        "INSERT INTO app.empresa (id,nome) VALUES (2301,'Empresa Alheia Sintetica') ON CONFLICT DO NOTHING",
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (2302,2301,'Fazenda Alheia Sintetica') ON CONFLICT DO NOTHING",
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES (2303,'cpf-alheio-sintetico','hash') ON CONFLICT DO NOTHING",
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES (2305,'cpf-sem-vinculo-sintetico','hash') ON CONFLICT DO NOTHING",
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES (2306,'cpf-convidada-sintetica','hash') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (2304,2301,'Leitura Alheia') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 2304,id FROM app.permissao WHERE chave='ver' ON CONFLICT DO NOTHING",
        "INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (2309,2303,2301,2302,2304) ON CONFLICT DO NOTHING",
        "INSERT INTO app.categoria_dado (id,empresa_id,nome) VALUES (2307,2301,'Categoria Alheia Sintetica') ON CONFLICT DO NOTHING",
        "INSERT INTO app.categoria_dado (id,empresa_id,nome) VALUES (2310,10,'Categoria Sintetica Empresa 10') ON CONFLICT DO NOTHING",
        "INSERT INTO app.convite (id,pessoa_id,convidado_por_id,cargo_id,empresa_id,empresa_nome,cargo_nome,expira_em)
         VALUES (2308,2306,2303,2304,2301,'Empresa Alheia Sintetica','Leitura Alheia',now() + interval '7 days') ON CONFLICT DO NOTHING",
        "INSERT INTO app.convite_categoria (empresa_id,convite_id,categoria_id) VALUES (2301,2308,2307) ON CONFLICT DO NOTHING",
    ];
    for comando in sql {
        sqlx::query(comando).execute(pool).await.unwrap();
    }
}

// Quatro perfis na empresa 10 (fazenda 20). Os cargos recebem `base` como a semente real; a ação
// `ver_tabela_atributos` vem só da função da 0011 (Administrador e Curador de base), chamada depois de gravar os cargos.
async fn inserir_perfis(pool: &PgPool) {
    let sql = [
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES (2401,'cpf-admin-sintetico','hash') ON CONFLICT DO NOTHING",
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES (2402,'cpf-curador-sintetico','hash') ON CONFLICT DO NOTHING",
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES (2403,'cpf-tecnico-sintetico','hash') ON CONFLICT DO NOTHING",
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES (2404,'cpf-usuario-sintetico','hash') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome,base,de_base) VALUES (2401,10,'Administrador Sintetico','administrador',false) ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome,base,de_base) VALUES (2402,10,'Curador Sintetico','curador',true) ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome,base,de_base) VALUES (2403,10,'Tecnico Sintetico','tecnico',false) ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome,base,de_base) VALUES (2404,10,'Usuario Sintetico','usuario',false) ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT c.id,p.id FROM app.cargo c, app.permissao p WHERE c.id IN (2401,2402,2403,2404) AND p.chave='ver' ON CONFLICT DO NOTHING",
        "INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (2411,2401,10,20,2401) ON CONFLICT DO NOTHING",
        "INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (2412,2402,10,20,2402) ON CONFLICT DO NOTHING",
        "INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (2413,2403,10,20,2403) ON CONFLICT DO NOTHING",
        "INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (2414,2404,10,20,2404) ON CONFLICT DO NOTHING",
        "SELECT app.conceder_ver_tabela_atributos()",
    ];
    for comando in sql {
        sqlx::query(comando).execute(pool).await.unwrap();
    }
}

// Empresa 10 e pessoa 30 vêm da semente sintética de `common::inserir_catalogo` (cargo 40, concessão 60, fazenda 20).
#[tokio::test]
async fn papel_app_sem_contexto_nao_le_tabelas_de_021() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_fixtures(&pool).await;
    controle_do_dono(&pool).await;

    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    for (tabela, sql) in TABELAS {
        let resultado = executar(&mut tx, sql).await;
        assert!(
            negado(&resultado),
            "papel app sem contexto leu {resultado:?} em {tabela}"
        );
    }
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn pessoa_de_outra_empresa_nao_le_linhas_da_empresa_10() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_fixtures(&pool).await;
    let segredo = common::segredo(&pool).await;

    let mut controle = como_pessoa(&pool, PESSOA_ALHEIA, &segredo).await;
    let proprio: i64 = sqlx::query_scalar("SELECT count(*) FROM app.cargo WHERE id = $1")
        .bind(CARGO_ALHEIO)
        .fetch_one(&mut *controle)
        .await
        .unwrap();
    assert_eq!(
        proprio, 1,
        "controle positivo: a pessoa alheia vê o próprio cargo"
    );
    controle.rollback().await.unwrap();

    let mut tx = como_pessoa(&pool, PESSOA_ALHEIA, &segredo).await;
    for sql in [
        "SELECT count(*) FROM app.cargo WHERE empresa_id = 10",
        "SELECT count(*) FROM app.categoria_dado WHERE empresa_id = 10",
        "SELECT count(*) FROM app.fazenda WHERE empresa_id = 10",
        "SELECT count(*) FROM app.convite WHERE empresa_id = 10",
        "SELECT count(*) FROM app.convite_categoria WHERE empresa_id = 10",
        "SELECT count(*) FROM app.concessao WHERE empresa_id = 10",
    ] {
        let resultado = executar(&mut tx, sql).await;
        assert!(
            negado(&resultado),
            "outra empresa leu {resultado:?} com {sql}"
        );
    }
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn pessoa_sem_concessao_nao_le_cargo_categoria_nem_convite_da_empresa() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_fixtures(&pool).await;
    let segredo = common::segredo(&pool).await;

    let mut controle = como_pessoa(&pool, PESSOA_DA_EMPRESA_10, &segredo).await;
    let vê: i64 = sqlx::query_scalar("SELECT count(*) FROM app.cargo WHERE id = 40")
        .fetch_one(&mut *controle)
        .await
        .unwrap();
    assert_eq!(
        vê, 1,
        "controle positivo: a pessoa 30 vê o cargo 40 da empresa 10"
    );
    controle.rollback().await.unwrap();

    // A categoria 2310 existe na empresa 10: o zero é da política, não de tabela vazia.
    let mut tx = como_pessoa(&pool, PESSOA_SEM_VINCULO, &segredo).await;
    for sql in [
        "SELECT count(*) FROM app.cargo WHERE empresa_id = 10",
        "SELECT count(*) FROM app.concessao WHERE empresa_id = 10",
        "SELECT count(*) FROM app.categoria_dado WHERE empresa_id = 10",
        "SELECT count(*) FROM app.convite WHERE empresa_id = 10",
        "SELECT count(*) FROM app.convite_categoria WHERE empresa_id = 10",
    ] {
        let resultado = executar(&mut tx, sql).await;
        assert!(
            negado(&resultado),
            "sem concessão leu {resultado:?} com {sql}"
        );
    }
    tx.rollback().await.unwrap();
}

// Caminho feliz com contexto legítimo: a pessoa 30 (concessão 60, fazenda 20, cargo 40 com `ver`) lê o que a
// concessão alcança, inclusive a categoria 2310 da empresa 10. Sem esta prova, os negativos acima poderiam passar
// com um contexto que não enxerga nada.
#[tokio::test]
async fn pessoa_com_concessao_le_empresa_fazenda_cargo_categoria_e_concessao_proprias() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_fixtures(&pool).await;
    let segredo = common::segredo(&pool).await;

    let mut tx = como_pessoa(&pool, PESSOA_DA_EMPRESA_10, &segredo).await;
    for (tabela, sql) in [
        ("empresa", "SELECT count(*) FROM app.empresa WHERE id = 10"),
        ("fazenda", "SELECT count(*) FROM app.fazenda WHERE id = 20"),
        ("cargo", "SELECT count(*) FROM app.cargo WHERE id = 40"),
        (
            "categoria_dado",
            "SELECT count(*) FROM app.categoria_dado WHERE id = 2310",
        ),
        (
            "concessao",
            "SELECT count(*) FROM app.concessao WHERE id = 60",
        ),
    ] {
        let resultado = executar(&mut tx, sql).await;
        assert_eq!(
            resultado,
            Resultado::Linhas(1),
            "caminho feliz: a concessão 60 deve dar acesso a {tabela}"
        );
    }
    tx.rollback().await.unwrap();
}

// Papel app não escreve nas sete tabelas de 021, nem com contexto legítimo da pessoa que as lê: INSERT, UPDATE e DELETE
// negados pelo privilégio (42501). Escrita sem privilégio não chega a avaliar linha nem política.
#[tokio::test]
async fn papel_app_nao_escreve_tabelas_de_021_mesmo_com_contexto_legitimo() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_fixtures(&pool).await;
    let segredo = common::segredo(&pool).await;

    let mut tx = como_pessoa(&pool, PESSOA_DA_EMPRESA_10, &segredo).await;
    for sql in ESCRITAS_NEGADAS {
        let resultado = executar(&mut tx, sql).await;
        assert_eq!(
            resultado,
            Resultado::Negada,
            "papel app escreveu ou falhou fora do privilégio com: {sql}"
        );
    }
    tx.rollback().await.unwrap();
}

// `ver_tabela_atributos` (0011): Administrador e Curador de base leem a tabela de atributos; Técnico e Usuário, mesmo
// com `ver` na mesma fazenda, não. Controle positivo: os dois têm `ver`, então a negativa é da ação, não da concessão.
#[tokio::test]
async fn ver_tabela_atributos_so_administrador_e_curador_de_base() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_fixtures(&pool).await;
    inserir_perfis(&pool).await;
    let segredo = common::segredo(&pool).await;

    for (pessoa, esperado) in [
        (PESSOA_ADMIN, true),
        (PESSOA_CURADOR, true),
        (PESSOA_TECNICO, false),
        (PESSOA_USUARIO, false),
    ] {
        let mut tx = como_pessoa(&pool, pessoa, &segredo).await;
        let ve_fazenda: bool = sqlx::query_scalar("SELECT app.autorizado(10, 20, NULL, 'ver')")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert!(
            ve_fazenda,
            "controle positivo: a pessoa {pessoa} vê a fazenda 20"
        );
        let tabela: bool =
            sqlx::query_scalar("SELECT app.autorizado(10, 20, NULL, 'ver_tabela_atributos')")
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        assert_eq!(
            tabela, esperado,
            "ver_tabela_atributos da pessoa {pessoa} deveria ser {esperado}"
        );
        tx.rollback().await.unwrap();
    }
}
