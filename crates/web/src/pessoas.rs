//! Pessoas da empresa (spec 021 Fase 4, fatia 2; Django `servidor/projeto/pessoas_paginas.py`, `pessoas`, aba "Todas").
//! Rota `GET /pessoas?empresa=<id>&pagina=<n>&limite=<n>&pessoa=<id>`. Decisão de alcance no banco
//! (`banco::pessoas::listar`, funções `app.*` das migrações 0019 e 0021); esta camada só traduz.
//!
//! Contrato (fatia 2 da Fase 4):
//! - `empresa`: obrigatório, número positivo. Ausente ou inválido, ou sem concessão vigente na empresa: 404 sem corpo
//!   (o `resolver_escopo` do Django). Com concessão, mas sem nenhuma das ações de pessoas (convidar, revogar, redefinir):
//!   403 sem corpo (o `_com_alcance` do Django). Sem sessão: o redirecionamento de login das rotas protegidas.
//! - `pagina`: número a partir de 1; ausente, vazio, não numérico ou menor que 1 vira 1. Acima da última página vale a
//!   última (o `Paginator.get_page` do Django).
//! - `limite`: ausente ou vazio é 30 (padrão da API, T4.7); a tela manda 25; de 1 a 100 é aceito (teto da API). Zero, acima de 100 ou não numérico: 400
//!   `{"erro": "limite_invalido"}`.
//! - `pessoa`: id da busca do topo. Id que não existe, não numérico ou zero dá lista vazia, nunca erro.
//! - Resposta 200, `no-store` pela lista de identidade: `{"itens": [...], "pagina", "limite", "total"}`. Cada item tem
//!   `id`, `nome`, `email`, `deve_trocar_senha`, `concessoes` (com `cargo`, `tom` "marca" para cargo Administrador e
//!   "neutro" para os demais, `onde`, `comeca` em RFC 3339 UTC só se a concessão ainda não começou, e `fim` em RFC 3339
//!   UTC, último dia de acesso), `situacao`, `redefinir`, `conceder`, `tem_menu` e, só quando quem chama pode ver o último
//!   acesso, `ultimo_acesso` (RFC 3339 UTC, ou `null` se nunca entrou). Sem CPF, sem hash de senha.
//! - Pendência: o `revogar` por concessão do Django ainda não existe no Rust, então não entra na resposta e `tem_menu`
//!   considera só conceder e redefinir.

use crate::catalogo::sessao_pessoa;
use crate::{EstadoWeb, casca_do_build, pede_json};
use axum::{
    Json,
    extract::{OriginalUri, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use banco::busca::{pagina_da_busca, tamanho_da_busca};
use banco::pessoas::{Concessao, Lista, PessoaLinha, Resposta};
use serde::{Deserialize, Serialize};
use tower_sessions::Session;

#[derive(Debug, Deserialize, Default)]
pub struct Parametros {
    pub empresa: Option<String>,
    pub pagina: Option<String>,
    pub limite: Option<String>,
    pub pessoa: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct SaidaConcessao {
    pub cargo: String,
    pub tom: &'static str,
    pub onde: String,
    pub comeca: Option<String>,
    pub fim: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct SaidaPessoa {
    pub id: i64,
    pub nome: Option<String>,
    pub email: Option<String>,
    pub deve_trocar_senha: bool,
    pub concessoes: Vec<SaidaConcessao>,
    pub situacao: String,
    pub redefinir: bool,
    pub conceder: bool,
    pub tem_menu: bool,
    // Fora do alcance de quem chama, a chave não existe (`None` some); dentro, `null` é "nunca entrou".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ultimo_acesso: Option<Option<String>>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct SaidaLista {
    pub itens: Vec<SaidaPessoa>,
    pub pagina: i64,
    pub limite: i64,
    pub total: i64,
    pub pode_convidar: bool,
    pub empresa_nome: String,
}

pub async fn listar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    headers: axum::http::HeaderMap,
    Query(parametros): Query<Parametros>,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    // Navegação da tela (sem `Accept: application/json`) recebe a casca do SvelteKit; a lista vem por JSON, depois da sessão.
    if !pede_json(&headers) {
        return casca_do_build(&estado, "/pessoas/index.html").await;
    }
    let Some(empresa) = parametros.empresa.as_deref().and_then(id_positivo) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let limite = match limite_da_api(parametros.limite.as_deref()) {
        Ok(limite) => limite,
        Err(_) => return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "limite_invalido"),
    };
    let pagina = pagina_da_busca(parametros.pagina.as_deref());
    // Id que não existe (zero ou não numérico) não casa com nenhuma pessoa: lista vazia, como o Django.
    let pessoa = parametros
        .pessoa
        .as_deref()
        .map(|bruto| id_positivo(bruto).unwrap_or(0));
    match banco::pessoas::listar(
        &estado.pool,
        quem,
        empresa,
        pessoa,
        pagina,
        limite,
        &estado.segredo_rls,
    )
    .await
    {
        Ok(Resposta::Lista(lista)) => (StatusCode::OK, Json(de_lista(&lista))).into_response(),
        Ok(Resposta::SemAcesso) => StatusCode::NOT_FOUND.into_response(),
        Ok(Resposta::SemAlcance) => StatusCode::FORBIDDEN.into_response(),
        Err(_) => {
            tracing::error!(evento = "listar_pessoas", motivo = "banco", quem = quem);
            crate::criar_empresa::erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

// Tamanho de página da API de pessoas (T4.7, decisão do mantenedor de 2026-12-17): ausente ou vazio vale 30; o resto
// segue `tamanho_da_busca` (1 a 100; zero, acima de 100 ou não numérico são recusados). A tela manda 25 explicitamente.
const LIMITE_PADRAO_API: i64 = 30;

fn limite_da_api(bruto: Option<&str>) -> Result<i64, banco::busca::ErroBusca> {
    match bruto.map(str::trim) {
        None | Some("") => Ok(LIMITE_PADRAO_API),
        outro => tamanho_da_busca(outro),
    }
}

// Número de empresa ou pessoa em texto: positivo, ou `None` (o chamador decide o que isso quer dizer).
fn id_positivo(bruto: &str) -> Option<i64> {
    bruto
        .trim()
        .parse::<i64>()
        .ok()
        .filter(|numero| *numero > 0)
}

fn de_lista(lista: &Lista) -> SaidaLista {
    SaidaLista {
        itens: lista
            .itens
            .iter()
            .map(|pessoa| de_pessoa(pessoa, lista.redefinir, lista.ver_ultimo))
            .collect(),
        pagina: lista.pagina,
        limite: lista.limite,
        total: lista.total,
        pode_convidar: lista.pode_convidar,
        empresa_nome: lista.empresa_nome.clone(),
    }
}

fn de_pessoa(pessoa: &PessoaLinha, redefinir: bool, ver_ultimo: bool) -> SaidaPessoa {
    SaidaPessoa {
        id: pessoa.id,
        nome: pessoa.nome.clone(),
        email: pessoa.email.clone(),
        deve_trocar_senha: pessoa.deve_trocar_senha,
        concessoes: pessoa.concessoes.iter().map(de_concessao).collect(),
        situacao: pessoa.situacao.clone(),
        redefinir,
        conceder: pessoa.conceder,
        tem_menu: pessoa.conceder || redefinir,
        ultimo_acesso: ver_ultimo.then(|| pessoa.ultimo_acesso.clone()),
    }
}

fn de_concessao(concessao: &Concessao) -> SaidaConcessao {
    SaidaConcessao {
        cargo: concessao.cargo_nome.clone(),
        tom: if concessao.cargo_base == "administrador" {
            "marca"
        } else {
            "neutro"
        },
        onde: concessao.onde.clone(),
        comeca: concessao.comeca.then(|| concessao.inicio_utc.clone()),
        fim: concessao.fim_utc.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn concessao(cargo_base: &str, comeca: bool) -> Concessao {
        Concessao {
            cargo_nome: "Cargo".to_owned(),
            cargo_base: cargo_base.to_owned(),
            onde: "Empresa inteira".to_owned(),
            inicio_utc: "2026-01-01T00:00:00Z".to_owned(),
            inicio_local: "01/01/2026".to_owned(),
            comeca,
            fim_utc: None,
        }
    }

    fn pessoa(ultimo: Option<&str>, concessoes: Vec<Concessao>) -> PessoaLinha {
        PessoaLinha {
            id: 5,
            nome: Some("Pessoa".to_owned()),
            email: Some("p@exemplo.test".to_owned()),
            deve_trocar_senha: false,
            ultimo_acesso: ultimo.map(str::to_owned),
            concessoes,
            situacao: "Ativo".to_owned(),
            conceder: true,
        }
    }

    // Quem não pode ver o último acesso não recebe a chave: a forma some, não vira `null`.
    #[test]
    fn sem_ver_ultimo_a_chave_nao_existe() {
        let saida = de_pessoa(&pessoa(Some("2026-01-02T03:04:05Z"), vec![]), false, false);
        let valor = serde_json::to_value(&saida).unwrap();
        assert!(valor.get("ultimo_acesso").is_none(), "{valor}");
    }

    // Quem pode ver recebe a data; quem nunca entrou recebe `null`, diferente de "não pode ver".
    #[test]
    fn com_ver_ultimo_nunca_entrou_vira_null() {
        let com_data = de_pessoa(&pessoa(Some("2026-01-02T03:04:05Z"), vec![]), false, true);
        let nunca = de_pessoa(&pessoa(None, vec![]), false, true);
        let valor_com = serde_json::to_value(&com_data).unwrap();
        let valor_nunca = serde_json::to_value(&nunca).unwrap();
        assert_eq!(valor_com["ultimo_acesso"], "2026-01-02T03:04:05Z");
        assert!(
            valor_nunca
                .get("ultimo_acesso")
                .is_some_and(|v| v.is_null())
        );
    }

    // `tom` marca o cargo Administrador e o resto fica neutro; `comeca` só quando a concessão ainda não começou.
    #[test]
    fn tom_e_comeca_seguem_o_cargo_e_a_data() {
        let admin = de_concessao(&concessao("administrador", false));
        let tecnico = de_concessao(&concessao("tecnico", true));
        assert_eq!(admin.tom, "marca");
        assert_eq!(admin.comeca, None);
        assert_eq!(tecnico.tom, "neutro");
        assert_eq!(tecnico.comeca.as_deref(), Some("2026-01-01T00:00:00Z"));
    }

    // Só id positivo passa; zero, negativo, vazio ou texto viram None.
    #[test]
    fn id_positivo_recusa_zero_negativo_e_texto() {
        assert_eq!(id_positivo(" 9 "), Some(9));
        assert_eq!(id_positivo("0"), None);
        assert_eq!(id_positivo("-1"), None);
        assert_eq!(id_positivo("abc"), None);
        assert_eq!(id_positivo(""), None);
    }

    // A forma da lista: os campos do contrato e nenhum de CPF ou hash.
    #[test]
    fn forma_da_lista_nao_expoe_cpf_nem_hash() {
        let lista = Lista {
            total: 1,
            pagina: 1,
            limite: 25,
            redefinir: true,
            ver_ultimo: false,
            pode_convidar: true,
            empresa_nome: "Empresa de teste".to_owned(),
            itens: vec![pessoa(None, vec![concessao("tecnico", false)])],
        };
        let valor = serde_json::to_value(de_lista(&lista)).unwrap();
        let texto = valor.to_string();
        assert!(!texto.contains("cpf"), "{texto}");
        assert!(!texto.contains("senha_hash"), "{texto}");
        assert_eq!(valor["total"], 1);
        assert_eq!(valor["pode_convidar"], true);
        assert_eq!(valor["empresa_nome"], "Empresa de teste");
        assert_eq!(valor["itens"][0]["tem_menu"], true);
        assert_eq!(valor["itens"][0]["redefinir"], true);
    }
}
