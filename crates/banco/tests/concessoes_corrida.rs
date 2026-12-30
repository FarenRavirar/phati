// Corrida e recusas de concessão (spec 021 Fase 4, T4.2; migração 0023 e `banco::concessoes`). Dados sintéticos
// (common::montar). Cobre: dois conceder iguais simultâneos gravam uma concessão só (trava de pessoa, escopo e cargo,
// FOR NO KEY UPDATE, como 0013); categoria arquivada é recusada sem gravar nada.
mod common;

use banco::concessoes::{ErroConcessao, NovaConcessao, conceder};
use common::{cargo_base, montar, nova_pessoa, segredo};
use sqlx::PgPool;
use std::time::{Duration, Instant};

// Espera até uma sessão ficar presa na trava de `pid` (pelo pid de quem a segura); falha se nunca ficar.
async fn espera_trava(pool: &PgPool, pid: i32) {
    let limite = Instant::now() + Duration::from_secs(20);
    let sql =
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)))";
    while !sqlx::query_scalar::<_, bool>(sql)
        .bind(pid)
        .fetch_one(pool)
        .await
        .unwrap()
    {
        assert!(Instant::now() < limite, "nenhuma sessão esperou a trava");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn pessoa_de(pool: &PgPool, empresa_id: i64) -> i64 {
    let id = nova_pessoa(pool, false, None).await;
    sqlx::query("UPDATE app.pessoa SET empresa_origem_id = $1 WHERE id = $2")
        .bind(empresa_id)
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn contar_concessoes(pool: &PgPool, pessoa: i64, cargo: i64) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.concessao WHERE pessoa_id = $1 AND cargo_id = $2")
        .bind(pessoa)
        .bind(cargo)
        .fetch_one(pool)
        .await
        .unwrap()
}

fn nova<'a>(
    pessoa: i64,
    cargo: i64,
    empresa: i64,
    fazenda: Option<i64>,
    categorias: &'a [i64],
) -> NovaConcessao<'a> {
    NovaConcessao {
        pessoa,
        cargo_id: cargo,
        empresa_id: empresa,
        fazenda_id: fazenda,
        sub_area_id: None,
        inicio: None,
        fim: None,
        categorias,
    }
}

// Feliz: duas concessões iguais ao mesmo tempo gravam uma linha só; uma volta criada e a outra, a vigente.
#[tokio::test]
async fn dois_conceder_iguais_simultaneos_gravam_uma_concessao() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let (a, b) = tokio::join!(
        conceder(
            &pool,
            e.admin,
            nova(pessoa, tec, e.id, Some(e.fazenda_a), &[]),
            &s
        ),
        conceder(
            &pool,
            e.admin,
            nova(pessoa, tec, e.id, Some(e.fazenda_a), &[]),
            &s
        ),
    );
    let a = a.expect("primeira concessão");
    let b = b.expect("segunda concessão");
    assert_eq!(
        a.concessao, b.concessao,
        "as duas apontam para a mesma concessão"
    );
    assert_eq!(
        [a.criada, b.criada].iter().filter(|c| **c).count(),
        1,
        "só uma criada"
    );
    assert_eq!(contar_concessoes(&pool, pessoa, tec).await, 1);
}

// Relógio depois da trava: a concessão idêntica gravada enquanto o conceder espera a trava da pessoa é reaproveitada.
// Com `now()` (início da transação), o conceder veria o `inicio` gravado como futuro e duplicaria; com
// `clock_timestamp()` (depois das travas), acha a linha e devolve `criada = false`.
#[tokio::test]
async fn conceder_nao_duplica_concessao_gravada_enquanto_espera_a_trava() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let (admin, empresa, fazenda) = (e.admin, e.id, e.fazenda_a);
    let mut segura = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM app.pessoa WHERE id = $1 FOR NO KEY UPDATE")
        .bind(pessoa)
        .execute(&mut *segura)
        .await
        .unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *segura)
        .await
        .unwrap();
    let (pool2, s2) = (pool.clone(), s.clone());
    let tarefa = tokio::spawn(async move {
        conceder(
            &pool2,
            admin,
            nova(pessoa, tec, empresa, Some(fazenda), &[]),
            &s2,
        )
        .await
    });
    espera_trava(&pool, pid).await;
    // Garante que o relógio da gravação fique depois do início da transação do conceder.
    tokio::time::sleep(Duration::from_millis(50)).await;
    let existente: i64 = sqlx::query_scalar(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, inicio, concedida_por_id)
         VALUES ($1, $2, $3, $4, clock_timestamp(), $5) RETURNING id",
    )
    .bind(pessoa)
    .bind(empresa)
    .bind(fazenda)
    .bind(tec)
    .bind(admin)
    .fetch_one(&mut *segura)
    .await
    .unwrap();
    segura.commit().await.unwrap();
    let r = tarefa.await.unwrap().expect("concessão depois da trava");
    assert!(!r.criada, "reaproveita a concessão gravada na espera");
    assert_eq!(r.concessao, existente);
    assert_eq!(contar_concessoes(&pool, pessoa, tec).await, 1);
}

// Regressão: o fim vence enquanto a concessão espera a trava da pessoa. Antes, o INSERT batia no CHECK e virava erro de
// banco (500 na API); agora o período é revalidado com o mesmo instante do início efetivo e vira `PeriodoInvalido`.
#[tokio::test]
async fn fim_que_vence_durante_a_espera_da_trava_e_periodo_invalido() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let fim: String = sqlx::query_scalar(
        "SELECT to_char((clock_timestamp() + interval '1 second') AT TIME ZONE 'UTC', \
                         'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let mut segura = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM app.pessoa WHERE id = $1 FOR NO KEY UPDATE")
        .bind(pessoa)
        .execute(&mut *segura)
        .await
        .unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *segura)
        .await
        .unwrap();
    let (pool2, s2, fim2, admin, empresa, fazenda) = (
        pool.clone(),
        s.clone(),
        fim.clone(),
        e.admin,
        e.id,
        e.fazenda_a,
    );
    let tarefa = tokio::spawn(async move {
        let mut n = nova(pessoa, tec, empresa, Some(fazenda), &[]);
        n.fim = Some(&fim2);
        conceder(&pool2, admin, n, &s2).await
    });
    espera_trava(&pool, pid).await;
    tokio::time::sleep(Duration::from_millis(1200)).await;
    segura.commit().await.unwrap();
    let r = tarefa.await.unwrap();
    assert!(
        matches!(r, Err(ErroConcessao::PeriodoInvalido)),
        "fim vencido na espera vira periodo_invalido: {r:?}"
    );
    assert_eq!(
        contar_concessoes(&pool, pessoa, tec).await,
        0,
        "nada gravado"
    );
}

// Infeliz: categoria arquivada é recusada, e nada é gravado (sem concessão nem categoria vinculada).
#[tokio::test]
async fn categoria_arquivada_e_recusada_sem_gravar() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let categoria: i64 = sqlx::query_scalar(
        "SELECT id FROM app.categoria_dado WHERE empresa_id = $1 ORDER BY id LIMIT 1",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE app.categoria_dado SET arquivada_em = now(), arquivada_por_id = $2, arquivamento = gen_random_uuid()
          WHERE id = $1",
    )
    .bind(categoria)
    .bind(e.admin)
        .execute(&pool)
        .await
        .unwrap();
    let r = conceder(
        &pool,
        e.admin,
        nova(pessoa, tec, e.id, Some(e.fazenda_a), &[categoria]),
        &s,
    )
    .await;
    assert!(
        matches!(r, Err(ErroConcessao::CategoriaArquivada)),
        "recusa: {r:?}"
    );
    assert_eq!(
        contar_concessoes(&pool, pessoa, tec).await,
        0,
        "nada gravado"
    );
}
