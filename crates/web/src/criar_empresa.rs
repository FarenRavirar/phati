//! Criar empresa com o Administrador titular (spec 021 Fase 2, F1, T2.1; Django `territorio.cadastro.criar_empresa` e a
//! rota `POST empresas` de `servidor/territorio/api.py:112`). Só o Administrador da plataforma cria: quem não pode recebe
//! a mesma resposta de rota inexistente (404 sem corpo, como o roteador do axum; decisão 2026-12-26), e não há autocadastro.
//!
//! Ordem da rota (decisão da revisão, 2026-12-26): sessão, autoridade de plataforma (consulta ao banco), só então o corpo,
//! a validação e o hash da senha. Quem não é da plataforma não gasta Argon2 nem recebe erro de validação.
//!
//! O titular não recebe senha: recebe por e-mail, depois do commit, um link de criar senha (24 h, uso único, só o hash no
//! banco). A resposta não traz senha nem segredo. Falha de SMTP só vai para o log e não desfaz a empresa. CPF, senha e link
//! nunca entram em log.

use crate::catalogo::sessao_pessoa;
use crate::{EstadoWeb, envio, redefinicao};
use axum::{
    Json,
    body::Bytes,
    extract::{OriginalUri, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use banco::empresa::{ErroCriarEmpresa, NovaEmpresa};
use rand::RngCore;
use serde::Deserialize;
use serde_json::json;
use tower_sessions::Session;

/// Alfabeto do valor de 16 símbolos (Django `senha.ALFABETO_TEMPORARIA`): 32 símbolos, então `byte & 31` não tem viés.
const ALFABETO_TEMPORARIA: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const TAMANHO_TEMPORARIA: usize = 16;
const LIMITE_NOME: usize = 200;
/// Teto de bytes do CPF digitado (o formato completo tem 14 com máscara); acima disso nem chega à checagem.
const LIMITE_CPF: usize = 32;

// Sem `Debug`: a entrada leva CPF e não pode aparecer em log nem em erro de depuração.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaEmpresa {
    nome: String,
    nome_administrador: String,
    email_administrador: String,
    cpf_administrador: String,
}

/// Entrada já validada: nome aparado, e-mail aceito e CPF com os 11 dígitos.
struct Validada {
    nome: String,
    nome_administrador: String,
    email_administrador: String,
    cpf: String,
}

/// Regra de entrada da criação: nome da empresa pela regra única de território (`nome_de_territorio`), nome da pessoa
/// e demais campos pela regra do Django (`nome_valido`, `validate_email`, `normalizar_cpf`). Devolve o código do erro.
fn validar(entrada: &EntradaEmpresa) -> Result<Validada, &'static str> {
    let nome =
        dominio::territorio::nome_de_territorio(&entrada.nome).map_err(|erro| match erro {
            dominio::territorio::ErroTerritorio::NomeComMarcacao => "nome_com_marcacao",
            _ => "nome_invalido",
        })?;
    let nome_administrador =
        dominio::nome_valido(&entrada.nome_administrador, LIMITE_NOME).ok_or("nome_invalido")?;
    if !envio::endereco_valido(&entrada.email_administrador) {
        return Err("email_invalido");
    }
    if entrada.cpf_administrador.len() > LIMITE_CPF {
        return Err("cpf_invalido");
    }
    let cpf = dominio::cpf_normalizado(&entrada.cpf_administrador).ok_or("cpf_invalido")?;
    Ok(Validada {
        nome,
        nome_administrador,
        email_administrador: entrada.email_administrador.clone(),
        cpf,
    })
}

/// Valor de 16 símbolos do alfabeto do Django. O convite só o passa ao hash, para gastar o mesmo custo nos dois casos
/// (R6); não é guardado nem enviado, a senha de quem entra nasce pelo link.
pub(crate) fn senha_temporaria() -> String {
    let mut bytes = [0u8; TAMANHO_TEMPORARIA];
    rand::rng().fill_bytes(&mut bytes);
    bytes
        .iter()
        .map(|byte| char::from(ALFABETO_TEMPORARIA[usize::from(byte & 31)]))
        .collect()
}

/// Hash da senha com o mesmo limite de verificações simultâneas do login (Argon2 é CPU-bound, `login.rs`).
pub(crate) async fn hash_com_limite(senha: String) -> Option<String> {
    let permit = crate::login::obter_permit(&crate::login::SEMAFORO_VERIFICACOES)
        .await
        .ok()?;
    let hash = redefinicao::hash_senha(senha).await.ok();
    drop(permit);
    hash
}

pub async fn criar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    corpo: Bytes,
) -> Response {
    let solicitante = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    // Autoridade antes do corpo: sem plataforma, 404 igual ao inexistente, sem validar a entrada nem gastar hash.
    match banco::empresa::pode_criar_empresa(&estado.pool, solicitante, &estado.segredo_rls).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::NOT_FOUND.into_response(),
        Err(_) => {
            tracing::error!(
                evento = "criar_empresa",
                motivo = "banco",
                pessoa = solicitante
            );
            return erro(StatusCode::INTERNAL_SERVER_ERROR, "interno");
        }
    }
    let entrada: EntradaEmpresa = match serde_json::from_slice(&corpo) {
        Ok(entrada) => entrada,
        Err(_) => return erro(StatusCode::BAD_REQUEST, "entrada_invalida"),
    };
    let validada = match validar(&entrada) {
        Ok(validada) => validada,
        Err(codigo) => return erro(StatusCode::BAD_REQUEST, codigo),
    };
    let segredo = redefinicao::gerar_segredo();
    gravar(&estado, solicitante, &validada, &segredo).await
}

// `GET /empresas/pode-criar` (fatia 1 da Fase 4): `{"pode_criar": bool}` pela mesma função do banco que o `POST` usa
// antes de validar o corpo. Só leitura, sem corpo, com `no-store` pela lista de identidade. Sem sessão, o redirecionamento
// de login de qualquer rota protegida. Não diz nada além do booleano: quem não pode criar não recebe motivo.
pub async fn pode_criar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
) -> Response {
    let solicitante = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match banco::empresa::pode_criar_empresa(&estado.pool, solicitante, &estado.segredo_rls).await {
        Ok(pode) => (StatusCode::OK, Json(json!({"pode_criar": pode}))).into_response(),
        Err(_) => {
            tracing::error!(
                evento = "pode_criar_empresa",
                motivo = "banco",
                pessoa = solicitante
            );
            erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

// Grava a empresa com o titular e manda o link de criar senha por e-mail depois do commit.
async fn gravar(
    estado: &EstadoWeb,
    solicitante: i64,
    validada: &Validada,
    segredo: &str,
) -> Response {
    let busca = estado.chave_cpf.busca(&validada.cpf);
    let Ok(cifrado) = estado.chave_cpf.cifrar(&validada.cpf) else {
        return erro(StatusCode::INTERNAL_SERVER_ERROR, "interno");
    };
    let hash_segredo = redefinicao::hash_do_segredo(segredo);
    let nova = NovaEmpresa {
        nome: &validada.nome,
        nome_titular: &validada.nome_administrador,
        email_titular: &validada.email_administrador,
        cpf_busca: &busca,
        cpf_cifrado: &cifrado,
        hash_segredo: &hash_segredo,
    };
    let criada = match banco::empresa::criar_empresa_com_titular(
        &estado.pool,
        solicitante,
        &nova,
        &estado.segredo_rls,
    )
    .await
    {
        Ok(criada) => criada,
        // Corrida com a troca de permissão entre a consulta e a gravação: a função recusa e nada fica gravado.
        Err(ErroCriarEmpresa::SemAutoridade) => return StatusCode::NOT_FOUND.into_response(),
        Err(ErroCriarEmpresa::CpfDuplicado) => {
            return erro(StatusCode::BAD_REQUEST, "cpf_duplicado");
        }
        Err(ErroCriarEmpresa::NomeDuplicado) => {
            return erro(StatusCode::BAD_REQUEST, "nome_duplicado");
        }
        Err(ErroCriarEmpresa::Banco(_)) => {
            // Só o tipo: o erro do banco pode citar SQL ou dado.
            tracing::error!(
                evento = "criar_empresa",
                motivo = "banco",
                pessoa = solicitante
            );
            return erro(StatusCode::INTERNAL_SERVER_ERROR, "interno");
        }
    };
    tracing::info!(
        evento = "empresa_criada",
        empresa = criada.empresa_id,
        pessoa = solicitante
    );
    enviar_link_depois_do_commit(estado, validada, segredo, criada.titular_id);
    (
        StatusCode::CREATED,
        Json(json!({
            "id": criada.empresa_id,
            "nome": validada.nome,
            "administrador_id": criada.titular_id,
        })),
    )
        .into_response()
}

/// E-mail do link de criar senha, depois do commit e fora da resposta: falha só vai para o log, com o tipo do erro.
fn enviar_link_depois_do_commit(
    estado: &EstadoWeb,
    validada: &Validada,
    segredo: &str,
    titular_id: i64,
) {
    envio::enviar_depois_do_commit(
        estado.envio.as_ref(),
        Some(&validada.email_administrador),
        envio::mensagem_criacao_de_senha(
            &validada.nome_administrador,
            &redefinicao::link(&estado.origem_publica, segredo),
        ),
        titular_id,
    );
}

pub(crate) fn erro(status: StatusCode, codigo: &str) -> Response {
    (status, Json(json!({ "erro": codigo }))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn erro_de(entrada: &EntradaEmpresa) -> Option<&'static str> {
        validar(entrada).err()
    }

    fn entrada(nome: &str, admin: &str, email: &str, cpf: &str) -> EntradaEmpresa {
        EntradaEmpresa {
            nome: nome.to_owned(),
            nome_administrador: admin.to_owned(),
            email_administrador: email.to_owned(),
            cpf_administrador: cpf.to_owned(),
        }
    }

    #[test]
    fn senha_temporaria_tem_16_simbolos_do_alfabeto_e_muda() {
        let (primeira, segunda) = (senha_temporaria(), senha_temporaria());
        assert_eq!(primeira.len(), 16);
        assert!(primeira.bytes().all(|b| ALFABETO_TEMPORARIA.contains(&b)));
        assert_ne!(primeira, segunda);
    }

    #[test]
    fn entrada_valida_sai_aparada_e_com_cpf_normalizado() {
        let validada = validar(&entrada(
            " Empresa Sintetica ",
            "Admin Sintetico",
            "admin@exemplo.test",
            "529.982.247-25",
        ))
        .expect("válida");
        assert_eq!(validada.nome, "Empresa Sintetica");
        assert_eq!(validada.email_administrador, "admin@exemplo.test");
        assert_eq!(validada.cpf, "52998224725");
    }

    // Limite exato de nome (200 passa, 201 recusa) e o caminho infeliz de nome vazio ou com NUL.
    #[test]
    fn nome_no_limite_de_200_passa_e_201_ou_vazio_ou_com_nul_recusa() {
        assert!(
            erro_de(&entrada(
                &"a".repeat(200),
                "Admin",
                "a@exemplo.test",
                "52998224725"
            ))
            .is_none()
        );
        assert_eq!(
            erro_de(&entrada(
                &"a".repeat(201),
                "Admin",
                "a@exemplo.test",
                "52998224725"
            )),
            Some("nome_invalido")
        );
        assert_eq!(
            erro_de(&entrada("  ", "Admin", "a@exemplo.test", "52998224725")),
            Some("nome_invalido")
        );
        assert_eq!(
            erro_de(&entrada(
                "Emp\0resa",
                "Admin",
                "a@exemplo.test",
                "52998224725"
            )),
            Some("nome_invalido")
        );
    }

    #[test]
    fn nome_de_empresa_com_tag_html_recusa_e_menor_solto_passa() {
        assert_eq!(
            erro_de(&entrada(
                "Empresa <b>Sintetica</b>",
                "Admin",
                "a@exemplo.test",
                "52998224725"
            )),
            Some("nome_com_marcacao")
        );
        let validada = validar(&entrada(
            "  Área < 5 ha  ",
            "Admin",
            "a@exemplo.test",
            "52998224725",
        ))
        .expect("menor e maior soltos passam");
        assert_eq!(validada.nome, "Área < 5 ha");
    }

    #[test]
    fn campo_fora_do_contrato_recusa_a_entrada_e_o_corpo_certo_passa() {
        let com_extra = r#"{"nome":"Empresa","nome_administrador":"Admin","email_administrador":"a@exemplo.test","cpf_administrador":"52998224725","extra":1}"#;
        assert!(serde_json::from_str::<EntradaEmpresa>(com_extra).is_err());
        let certo = r#"{"nome":"Empresa","nome_administrador":"Admin","email_administrador":"a@exemplo.test","cpf_administrador":"52998224725"}"#;
        assert!(serde_json::from_str::<EntradaEmpresa>(certo).is_ok());
    }

    #[test]
    fn cpf_com_digito_verificador_errado_ou_longo_e_recusado() {
        assert_eq!(
            erro_de(&entrada(
                "Empresa",
                "Admin",
                "a@exemplo.test",
                "52998224726"
            )),
            Some("cpf_invalido")
        );
        let longo = "5".repeat(LIMITE_CPF + 1);
        assert_eq!(
            erro_de(&entrada("Empresa", "Admin", "a@exemplo.test", &longo)),
            Some("cpf_invalido")
        );
    }
}
