//! Lista de pessoas da empresa (spec 021 Fase 4, fatia 2; Django `servidor/projeto/pessoas_paginas.py`: `pessoas`,
//! `_da_empresa`, `_concessoes_visiveis`, `_itens_da_pagina`, `_situacao`, e `_com_alcance`). Uma transação com um número
//! fixo de consultas: alcance, contagem, página, flags da empresa, concessões da página e quem pode conceder. Quem decide
//! o alcance é o banco (funções `app.*` da migração 0020, SECURITY DEFINER, porque a RLS de `concessao` só mostra a própria
//! pessoa). Esta camada só pagina e monta a forma; sem CPF nem hash de senha. Devolve `None` quando quem chama não tem
//! alcance de pessoas na empresa (o 403 do Django) e `SemAcesso` quando não tem concessão nenhuma nela (o 404 do Django).

use crate::ErroBanco;
use crate::empresa::transacao_do_solicitante;
use sqlx::PgPool;

/// Concessão visível de uma pessoa da página (`_concessoes_visiveis`): `inicio_utc` e `fim_utc` em RFC 3339 UTC,
/// `inicio_local` é o dia `DD/MM/AAAA` em São Paulo (a tela mostra "Começa em" com ele).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Concessao {
    pub cargo_nome: String,
    pub cargo_base: String,
    pub onde: String,
    pub inicio_utc: String,
    pub inicio_local: String,
    pub comeca: bool,
    pub fim_utc: Option<String>,
}

/// Uma pessoa da página. `ultimo_acesso` é `None` quando "nunca entrou" ou quando quem chama não pode ver (a forma da
/// resposta decide pela flag `ver_ultimo` da lista, não por este campo).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PessoaLinha {
    pub id: i64,
    pub nome: Option<String>,
    pub email: Option<String>,
    pub deve_trocar_senha: bool,
    pub ultimo_acesso: Option<String>,
    pub concessoes: Vec<Concessao>,
    pub situacao: String,
    pub conceder: bool,
}

/// Página pedida (já validada e limitada ao total: página acima da última vira a última, como `Paginator.get_page`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lista {
    pub total: i64,
    pub pagina: i64,
    pub limite: i64,
    pub redefinir: bool,
    pub ver_ultimo: bool,
    pub itens: Vec<PessoaLinha>,
}

/// Resultado de `listar`: lista, ou a recusa que a camada web traduz em 404 (sem concessão na empresa) e 403 (com
/// concessão, mas sem alcance de pessoas).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resposta {
    Lista(Lista),
    SemAcesso,
    SemAlcance,
}

/// Situação da pessoa na empresa (Django `_situacao`): "Ativo" se alguma concessão já começou; senão "Começa em"
/// com a primeira data; sem concessão visível, "Sem acesso ativo".
pub fn situacao(concessoes: &[Concessao]) -> String {
    if concessoes.is_empty() {
        return "Sem acesso ativo".to_owned();
    }
    if concessoes.iter().any(|concessao| !concessao.comeca) {
        return "Ativo".to_owned();
    }
    let primeira = concessoes
        .iter()
        .min_by(|a, b| a.inicio_utc.cmp(&b.inicio_utc));
    match primeira {
        Some(concessao) => format!("Começa em {}", concessao.inicio_local),
        None => "Sem acesso ativo".to_owned(),
    }
}

// Quem chama tem concessão vigente na empresa (mesmo sem alcance de pessoas): 404 ou 403.
async fn tem_concessao_vigente(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    quem: i64,
    empresa: i64,
) -> Result<bool, ErroBanco> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.concessao c WHERE c.pessoa_id = $1 AND c.empresa_id = $2 \
         AND c.revogada_em IS NULL AND (c.fim IS NULL OR c.fim > now()))",
    )
    .bind(quem)
    .bind(empresa)
    .fetch_one(&mut **tx)
    .await?)
}

// Último acesso visível e botão de redefinir têm a mesma regra (Django `ver_ultimo` e `permissoes_efetivas`):
// plataforma ou Administrador da empresa inteira. `app.autorizado(empresa, NULL, …)` não serve: aceita concessão só de
// fazenda.
async fn administra_a_empresa(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    empresa: i64,
) -> Result<bool, ErroBanco> {
    Ok(sqlx::query_scalar("SELECT app.ve_ultimo_acesso($1)")
        .bind(empresa)
        .fetch_one(&mut **tx)
        .await?)
}

// Linha da página: id, nome, e-mail, troca de senha e último acesso (já com a regra de quem pode ver).
type LinhaPessoa = (i64, Option<String>, Option<String>, bool, Option<String>);
// Linha de concessão: pessoa, cargo, base do cargo, onde, início UTC, início local, começa e fim UTC.
type LinhaConcessao = (
    i64,
    String,
    String,
    String,
    String,
    String,
    bool,
    Option<String>,
);

// Junta a página de pessoas com as concessões visíveis e a lista de quem pode conceder (sem consulta nova).
fn montar_itens(
    linhas: Vec<LinhaPessoa>,
    concessoes: &[LinhaConcessao],
    concediveis: &[i64],
) -> Vec<PessoaLinha> {
    linhas
        .into_iter()
        .map(|(id, nome, email, deve_trocar_senha, ultimo_acesso)| {
            let mais: Vec<Concessao> = concessoes
                .iter()
                .filter(|c| c.0 == id)
                .map(|c| Concessao {
                    cargo_nome: c.1.clone(),
                    cargo_base: c.2.clone(),
                    onde: c.3.clone(),
                    inicio_utc: c.4.clone(),
                    inicio_local: c.5.clone(),
                    comeca: c.6,
                    fim_utc: c.7.clone(),
                })
                .collect();
            PessoaLinha {
                id,
                nome,
                email,
                deve_trocar_senha,
                ultimo_acesso,
                situacao: situacao(&mais),
                concessoes: mais,
                conceder: concediveis.contains(&id),
            }
        })
        .collect()
}

/// Lista paginada das pessoas de `empresa` para `quem`. `pessoa` é o `?pessoa=` da busca do topo (`None` = todas). A
/// página pedida é 1 ou mais; acima da última, vale a última (`Paginator.get_page`).
pub async fn listar(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    pessoa: Option<i64>,
    pagina: i64,
    limite: i64,
    segredo: &[u8],
) -> Result<Resposta, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let alcance: bool = sqlx::query_scalar("SELECT app.alcance_pessoas($1)")
        .bind(empresa)
        .fetch_one(&mut *tx)
        .await?;
    if !alcance {
        let concessao = tem_concessao_vigente(&mut tx, quem, empresa).await?;
        tx.commit().await?;
        return Ok(if concessao {
            Resposta::SemAlcance
        } else {
            Resposta::SemAcesso
        });
    }
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM app.pessoas_da_empresa($1, $2)")
        .bind(empresa)
        .bind(pessoa)
        .fetch_one(&mut *tx)
        .await?;
    let ultima = ((total + limite - 1) / limite).max(1);
    let pagina = pagina.clamp(1, ultima);
    let deslocamento = (pagina - 1) * limite;
    let ver_ultimo = administra_a_empresa(&mut tx, empresa).await?;
    let linhas: Vec<LinhaPessoa> = sqlx::query_as(
        "SELECT id, nome, email, deve_trocar_senha, ultimo_acesso FROM app.pessoas_da_empresa($1, $2) \
         ORDER BY id LIMIT $3 OFFSET $4",
    )
    .bind(empresa)
    .bind(pessoa)
    .bind(limite)
    .bind(deslocamento)
    .fetch_all(&mut *tx)
    .await?;
    let ids: Vec<i64> = linhas.iter().map(|linha| linha.0).collect();
    let concediveis: Vec<i64> = sqlx::query_scalar("SELECT * FROM app.pessoas_concediveis($1, $2)")
        .bind(empresa)
        .bind(&ids)
        .fetch_all(&mut *tx)
        .await?;
    let concessoes: Vec<LinhaConcessao> = sqlx::query_as(
        "SELECT pessoa_id, cargo_nome, cargo_base, onde, inicio_utc, inicio_local, comeca, fim_utc \
             FROM app.concessoes_da_pagina($1, $2)",
    )
    .bind(empresa)
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Resposta::Lista(Lista {
        total,
        pagina,
        limite,
        redefinir: ver_ultimo,
        ver_ultimo,
        itens: montar_itens(linhas, &concessoes, &concediveis),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn concessao(comeca: bool, inicio_utc: &str, inicio_local: &str) -> Concessao {
        Concessao {
            cargo_nome: "Cargo".to_owned(),
            cargo_base: "tecnico".to_owned(),
            onde: "Empresa inteira".to_owned(),
            inicio_utc: inicio_utc.to_owned(),
            inicio_local: inicio_local.to_owned(),
            comeca,
            fim_utc: None,
        }
    }

    // Sem concessão visível: "Sem acesso ativo", como o Django.
    #[test]
    fn situacao_sem_concessao_e_sem_acesso_ativo() {
        assert_eq!(situacao(&[]), "Sem acesso ativo");
    }

    // Alguma concessão já começou (`comeca` falso): "Ativo", mesmo com outra que ainda vai começar.
    #[test]
    fn situacao_com_concessao_ja_iniciada_e_ativo() {
        let lista = [
            concessao(true, "2999-01-01T00:00:00Z", "01/01/2999"),
            concessao(false, "2020-01-01T00:00:00Z", "01/01/2020"),
        ];
        assert_eq!(situacao(&lista), "Ativo");
    }

    // Só concessões que ainda vão começar: "Começa em" com a data da que chega primeiro, não a primeira da lista.
    #[test]
    fn situacao_so_futuras_usa_a_data_mais_cedo() {
        let lista = [
            concessao(true, "2999-03-01T00:00:00Z", "01/03/2999"),
            concessao(true, "2999-02-01T00:00:00Z", "01/02/2999"),
        ];
        assert_eq!(situacao(&lista), "Começa em 01/02/2999");
    }
}
