//! Importação one-shot do banco Django `phati` para o banco Rust (spec 020 R33, T5.13; plan.md
//! §"Decisão: paridade de dados Django → Rust").
//!
//! Lê o Django numa transação `READ ONLY` (só SELECT) e grava tudo numa transação única no Rust, com contexto
//! de plataforma assinado. A escrita roda como `phati_migracao` (BYPASSRLS), o mesmo caminho da semente de
//! homologação: a política por escopo de `concessao` só deixa a pessoa gravar a própria linha, então um papel
//! de app não consegue importar vínculos de outras pessoas. O contexto de plataforma continua obrigatório
//! (`importar_com_plataforma` recusa sem ele, antes de qualquer escrita).
//!
//! CPF: decifrado em memória com a chave Fernet legada (`PHATI_CHAVE_CPF_ORIGEM`) e recifrado com a chave Rust.
//! Senha: o prefixo `argon2` do Django sai; o restante é o hash PHC que o login Rust já verifica.
//! Nenhum valor de dado entra em erro, log ou relatório: só nomes de tabela, de coluna e contagens.

use std::collections::HashMap;
use std::fmt;

use argon2::PasswordHash;
use fernet::Fernet;
use serde_json::{Map, Value};
use sqlx::{AssertSqlSafe, PgPool, Postgres, Transaction};

use crate::{
    ChaveCpf, ErroBanco, conectar, conectar_migracao, segredo_rls_de_texto, transacao_com_contexto,
    valor_legado,
};

pub const VARIAVEL_URL_ORIGEM: &str = "PHATI_IMPORTAR_ORIGEM_URL";
pub const VARIAVEL_CHAVE_CPF_ORIGEM: &str = "PHATI_CHAVE_CPF_ORIGEM";
const PLATAFORMA: &str = "1";
const PREFIXO_HASH_DJANGO: &str = "argon2";
const HASH_ARGON2ID: &str = "$argon2id$";

/// Tabela do Django copiada para o Rust. A ordem da lista é a ordem de gravação: pai antes de filho.
/// Converte o hash do Django (`argon2$argon2id$…`) no PHC que o login Rust verifica (`$argon2id$…`): sai só o
/// prefixo `argon2`. Usada pela importação e pelos testes de login com senha importada (T5.14).
pub fn hash_django_para_rust(senha: &str) -> Result<String, ErroBanco> {
    let phc = senha
        .strip_prefix(PREFIXO_HASH_DJANGO)
        .filter(|resto| resto.starts_with(HASH_ARGON2ID))
        .ok_or(ErroBanco::HashSemPrefixoArgon2)?;
    PasswordHash::new(phc).map_err(|_| ErroBanco::HashSemPrefixoArgon2)?;
    Ok(phc.to_owned())
}

/// Tabela do Django copiada para o Rust. A ordem da lista é a ordem de gravação: pai antes de filho.
struct Tabela {
    origem: &'static str,
    destino: &'static str,
    /// Coluna de origem que identifica o registro (texto em `importacao_origem.fonte_id`).
    chave: &'static str,
    /// `ORDER BY` da leitura, com o alias `t`.
    ordem: &'static str,
    /// Colunas copiadas como estão: (coluna de origem, coluna de destino).
    copias: &'static [(&'static str, &'static str)],
    /// Colunas de referência (mesmo nome no destino): valor trocado pelo id novo da tabela de origem indicada.
    fks: &'static [(&'static str, &'static str)],
    /// Colunas de origem que precisam estar nulas: sem destino nesta entrega; dado presente recusa a importação.
    sem_destino: &'static [&'static str],
    /// Com id gerado no destino (falso: PK composta, sem linha em `importacao_origem`).
    tem_id: bool,
}

/// Entrada padrão: id gerado no destino, chave `id`, ordem por `id`, sem coluna de origem sem destino.
const fn tabela(
    origem: &'static str,
    destino: &'static str,
    copias: &'static [(&'static str, &'static str)],
    fks: &'static [(&'static str, &'static str)],
) -> Tabela {
    Tabela {
        origem,
        destino,
        chave: "id",
        ordem: "t.id",
        copias,
        fks,
        sem_destino: &[],
        tem_id: true,
    }
}

const TABELAS: &[Tabela] = &[
    tabela(
        "pessoa",
        "pessoa",
        &[
            ("nome", "nome"),
            ("email", "email"),
            ("ultimo_acesso", "ultimo_acesso"),
            ("senha_temporaria_ate", "senha_temporaria_ate"),
            ("deve_trocar_senha", "deve_trocar_senha"),
            ("falhas_consecutivas", "falhas_login"),
            ("bloqueada_ate", "bloqueado_ate"),
            ("administrador_plataforma", "administrador_plataforma"),
        ],
        &[],
    ),
    tabela(
        "empresa",
        "empresa",
        &[
            ("nome", "nome"),
            ("criada_em", "criada_em"),
            ("arquivada_em", "arquivada_em"),
            ("arquivamento", "arquivamento"),
        ],
        &[("titular_id", "pessoa"), ("arquivada_por_id", "pessoa")],
    ),
    tabela(
        "categoria_dado",
        "categoria_dado",
        &[
            ("nome", "nome"),
            ("chave", "chave"),
            ("arquivada_em", "arquivada_em"),
            ("arquivamento", "arquivamento"),
        ],
        &[("empresa_id", "empresa"), ("arquivada_por_id", "pessoa")],
    ),
    tabela(
        "fazenda",
        "fazenda",
        &[
            ("nome", "nome"),
            ("municipio", "municipio"),
            ("criada_em", "criada_em"),
            ("arquivada_em", "arquivada_em"),
            ("arquivamento", "arquivamento"),
        ],
        &[("empresa_id", "empresa"), ("arquivada_por_id", "pessoa")],
    ),
    tabela(
        "nivel_divisao",
        "nivel_divisao",
        &[("nivel", "nivel"), ("nome", "nome")],
        &[("empresa_id", "empresa")],
    ),
    // Pai tem nível menor: ordenar por nível garante que o pai já foi gravado (o caminho usa o id do pai no destino).
    Tabela {
        ordem: "t.nivel, t.id",
        ..tabela(
            "sub_area",
            "sub_area",
            &[
                ("nivel", "nivel"),
                ("nome", "nome"),
                ("arquivada_em", "arquivada_em"),
                ("arquivamento", "arquivamento"),
            ],
            &[
                ("empresa_id", "empresa"),
                ("fazenda_id", "fazenda"),
                ("pai_id", "sub_area"),
                ("arquivada_por_id", "pessoa"),
            ],
        )
    },
    tabela(
        "cargo",
        "cargo",
        &[
            ("nome", "nome"),
            ("base", "base"),
            ("versao", "versao"),
            ("de_base", "de_base"),
        ],
        &[("empresa_id", "empresa")],
    ),
    Tabela {
        chave: "codigo",
        ordem: "t.codigo",
        ..tabela(
            "permissao",
            "permissao",
            &[
                ("codigo", "chave"),
                ("descricao", "descricao"),
                ("delegavel", "delegavel"),
            ],
            &[],
        )
    },
    // Sem id (PK composta): idempotência pela PK, sem linha em `importacao_origem`.
    Tabela {
        tem_id: false,
        ..tabela(
            "cargo_permissao",
            "cargo_permissao",
            &[],
            &[("cargo_id", "cargo"), ("permissao_id", "permissao")],
        )
    },
    tabela(
        "concessao",
        "concessao",
        &[
            ("inicio", "inicio"),
            ("fim", "fim"),
            ("revogada_em", "revogada_em"),
        ],
        &[
            ("pessoa_id", "pessoa"),
            ("cargo_id", "cargo"),
            ("empresa_id", "empresa"),
            ("fazenda_id", "fazenda"),
            ("sub_area_id", "sub_area"),
            ("concedida_por_id", "pessoa"),
            ("revogada_por_id", "pessoa"),
        ],
    ),
    // Categorias da concessão: `categoria_id` (categoria_dado) vira o texto que `app.autorizado` compara: o `chave`
    // da categoria, ou `id:<id>` quando ela não tem chave (ver `texto_da_categoria`).
    Tabela {
        tem_id: false,
        ..tabela(
            "concessao_categoria",
            "concessao_categoria",
            &[],
            &[("concessao_id", "concessao")],
        )
    },
    tabela(
        "convite",
        "convite",
        &[
            ("inicio", "inicio"),
            ("fim", "fim"),
            ("empresa_nome", "empresa_nome"),
            ("cargo_nome", "cargo_nome"),
            ("criado_em", "criado_em"),
            ("expira_em", "expira_em"),
            ("aceito_em", "aceito_em"),
            ("recusado_em", "recusado_em"),
            ("cancelado_em", "cancelado_em"),
            ("enviado_em", "enviado_em"),
            ("envios", "envios"),
        ],
        &[
            ("pessoa_id", "pessoa"),
            ("convidado_por_id", "pessoa"),
            ("cargo_id", "cargo"),
            ("empresa_id", "empresa"),
            ("fazenda_id", "fazenda"),
            ("sub_area_id", "sub_area"),
        ],
    ),
    tabela(
        "pedido_redefinicao",
        "pedido_redefinicao",
        &[
            ("hash_segredo", "hash_segredo"),
            ("expira_em", "expira_em"),
            ("usado_em", "usado_em"),
            ("tentativas", "tentativas"),
        ],
        &[("pessoa_id", "pessoa"), ("solicitado_por_id", "pessoa")],
    ),
    tabela(
        "uso_acao",
        "uso_acao",
        &[
            ("acao", "acao"),
            ("contagem", "contagem"),
            ("ultimo_uso", "ultimo_uso"),
            ("fixado", "fixado"),
            ("oculto", "oculto"),
        ],
        &[("pessoa_id", "pessoa")],
    ),
    tabela(
        "catalogo_tema",
        "tema",
        &[
            ("nome", "nome"),
            ("descricao", "descricao"),
            ("arquivada_em", "arquivada_em"),
            ("arquivamento", "arquivamento"),
        ],
        &[("empresa_id", "empresa"), ("arquivada_por_id", "pessoa")],
    ),
    tabela(
        "catalogo_estudo",
        "estudo",
        &[
            ("publico_id", "publico_id"),
            ("nome", "nome"),
            ("arquivada_em", "arquivada_em"),
            ("arquivamento", "arquivamento"),
        ],
        &[
            ("empresa_id", "empresa"),
            ("fazenda_id", "fazenda"),
            ("tema_id", "catalogo_tema"),
            ("arquivada_por_id", "pessoa"),
        ],
    ),
    tabela(
        "catalogo_regra",
        "regra",
        &[
            ("codigo", "codigo"),
            ("versao", "versao"),
            ("tipo", "tipo"),
            ("parametros", "parametros"),
            ("severidade", "severidade"),
            ("mensagem", "mensagem"),
            ("criado_em", "criado_em"),
            ("arquivada_em", "arquivada_em"),
        ],
        &[("empresa_id", "empresa"), ("criado_por_id", "pessoa")],
    ),
    tabela(
        "catalogo_camada_esperada",
        "camada_esperada",
        &[
            ("sigla", "sigla"),
            ("nome", "nome"),
            ("descricao", "descricao"),
            ("geometrias", "geometrias"),
            ("obrigatoriedade", "obrigatoriedade"),
            ("ordem_cadastro", "ordem_cadastro"),
            ("ordem_desenho", "ordem_desenho"),
            ("arquivada_em", "arquivada_em"),
            ("arquivamento", "arquivamento"),
        ],
        &[
            ("empresa_id", "empresa"),
            ("tema_id", "catalogo_tema"),
            ("arquivada_por_id", "pessoa"),
        ],
    ),
    tabela(
        "catalogo_esquema_camada",
        "esquema_camada",
        &[("versao", "versao"), ("criado_em", "criado_em")],
        &[
            ("empresa_id", "empresa"),
            ("camada_esperada_id", "catalogo_camada_esperada"),
            ("criado_por_id", "pessoa"),
        ],
    ),
    tabela(
        "catalogo_atributo_esperado",
        "atributo_esperado",
        &[
            ("nome", "nome"),
            ("rotulo", "rotulo"),
            ("tipo", "tipo"),
            ("unidade", "unidade"),
            ("obrigatoriedade", "obrigatoriedade"),
            ("dominio", "dominio"),
            ("faixa_minima", "faixa_minima"),
            ("faixa_maxima", "faixa_maxima"),
            ("formato", "formato"),
            ("dependencias", "dependencias"),
            ("valor_padrao", "valor_padrao"),
            ("somente_leitura", "somente_leitura"),
            ("mensagem_erro", "mensagem_erro"),
            ("fonte", "fonte"),
            ("metodo", "metodo"),
            ("derivado", "derivado"),
            ("ordem", "ordem"),
            ("arquivado_em", "arquivado_em"),
        ],
        &[
            ("empresa_id", "empresa"),
            ("esquema_id", "catalogo_esquema_camada"),
        ],
    ),
    tabela(
        "catalogo_marca_atributo",
        "marca_atributo",
        &[
            ("nome", "nome"),
            ("rotulo_do_mapa", "rotulo_do_mapa"),
            ("definida_em", "definida_em"),
        ],
        &[
            ("empresa_id", "empresa"),
            ("camada_esperada_id", "catalogo_camada_esperada"),
            ("categoria_dado_id", "categoria_dado"),
            ("definida_por_id", "pessoa"),
        ],
    ),
    tabela(
        "catalogo_categoria_documento",
        "categoria_documento",
        &[
            ("nome", "nome"),
            ("validade_usual_dias", "validade_usual_dias"),
            ("criada_em", "criada_em"),
            ("arquivada_em", "arquivada_em"),
            ("arquivamento", "arquivamento"),
        ],
        &[("empresa_id", "empresa"), ("arquivada_por_id", "pessoa")],
    ),
    // `revisao_id` não tem destino: revisão de estudo ainda não existe no Rust (0 linhas medidas).
    Tabela {
        sem_destino: &["revisao_id"],
        ..tabela(
            "catalogo_documento",
            "documento",
            &[
                ("publico_id", "publico_id"),
                ("origem", "origem"),
                ("link_url", "link_url"),
                ("nome_exibicao", "nome_exibicao"),
                ("extensao", "extensao"),
                ("mime", "mime"),
                ("tamanho_bytes", "tamanho_bytes"),
                ("sha256", "sha256"),
                ("cloud_public_id", "cloud_public_id"),
                ("cloud_resource_type", "cloud_resource_type"),
                ("cloud_type", "cloud_type"),
                ("cloud_format", "cloud_format"),
                ("cloud_tag", "cloud_tag"),
                ("validade_em", "validade_em"),
                ("estado", "estado"),
                ("criado_em", "criado_em"),
                ("arquivado_em", "arquivado_em"),
                ("eliminado_em", "eliminado_em"),
                ("justificativa_eliminacao", "justificativa_eliminacao"),
                ("chave_envio", "chave_envio"),
            ],
            &[
                ("empresa_id", "empresa"),
                ("fazenda_id", "fazenda"),
                ("estudo_id", "catalogo_estudo"),
                ("categoria_documento_id", "catalogo_categoria_documento"),
                ("categoria_dado_id", "categoria_dado"),
                ("criado_por_id", "pessoa"),
                ("arquivado_por_id", "pessoa"),
                ("eliminado_por_id", "pessoa"),
            ],
        )
    },
    // `camada_id` aponta para camada/versão, que não são importadas (0 linhas medidas no Django).
    Tabela {
        sem_destino: &["camada_id"],
        ..tabela(
            "catalogo_envio_camada",
            "envio_camada",
            &[
                ("publico_id", "publico_id"),
                ("arquivo_temporario", "arquivo_temporario"),
                ("expira_em", "expira_em"),
                ("criado_em", "criado_em"),
                ("hash_original", "hash_original"),
                ("nome_original", "nome_original"),
                ("nome_camada", "nome_camada"),
                ("tipo", "tipo"),
            ],
            &[
                ("criado_por_id", "pessoa"),
                ("empresa_id", "empresa"),
                ("fazenda_id", "fazenda"),
                ("estudo_id", "catalogo_estudo"),
                ("camada_esperada_id", "catalogo_camada_esperada"),
            ],
        )
    },
    // Auditoria por último: o alvo do evento pode apontar para qualquer tabela já gravada.
    tabela(
        "evento_auditoria",
        "evento_auditoria",
        &[
            ("acao", "acao"),
            ("alvo_tipo", "alvo_tipo"),
            ("hora_servidor", "criado_em"),
        ],
        &[
            ("pessoa_id", "pessoa"),
            ("empresa_id", "empresa"),
            ("fazenda_id", "fazenda"),
            ("sub_area_id", "sub_area"),
        ],
    ),
];

/// Tabelas do Django que não são dado de usuário: sessão, framework, PostGIS e o segredo da RLS (gerado no Rust).
fn ignorada(tabela: &str) -> bool {
    tabela.starts_with("django_")
        || tabela.starts_with("auth_")
        || tabela == "spatial_ref_sys"
        || tabela == "rls_segredo"
}

/// Tabela de origem do alvo de um evento de auditoria (`alvo_tipo` do Django).
fn tabela_do_alvo(alvo_tipo: &str) -> Option<&'static str> {
    Some(match alvo_tipo {
        "Pessoa" => "pessoa",
        "Empresa" => "empresa",
        "Fazenda" => "fazenda",
        "SubArea" => "sub_area",
        "NivelDivisao" => "nivel_divisao",
        "Cargo" => "cargo",
        "Concessao" => "concessao",
        "Convite" => "convite",
        "Documento" => "catalogo_documento",
        "CategoriaDocumento" => "catalogo_categoria_documento",
        "CategoriaDado" => "categoria_dado",
        "Estudo" => "catalogo_estudo",
        "Tema" => "catalogo_tema",
        "CamadaEsperada" => "catalogo_camada_esperada",
        "Regra" => "catalogo_regra",
        "MarcaAtributo" => "catalogo_marca_atributo",
        "EsquemaCamada" => "catalogo_esquema_camada",
        "AtributoEsperado" => "catalogo_atributo_esperado",
        _ => return None,
    })
}

/// Tabela de origem apontada por uma chave do detalhe: por ação quando a chave não tem sufixo `_id`
/// (`titularidade_transferida` guarda `de` e `para` como ids de pessoa, medido na allowlist da R29).
fn tabela_da_referencia(acao: &str, chave: &str) -> Option<&'static str> {
    if acao == "titularidade_transferida" && matches!(chave, "de" | "para") {
        return Some("pessoa");
    }
    tabela_da_chave_de_detalhe(chave)
}

/// Chave de referência dentro do detalhe da auditoria (`*_id`) e a tabela de origem que ela aponta.
fn tabela_da_chave_de_detalhe(chave: &str) -> Option<&'static str> {
    Some(match chave {
        "pessoa_id" | "alvo_pessoa_id" => "pessoa",
        "tema_id" => "catalogo_tema",
        "empresa_id" => "empresa",
        "fazenda_id" => "fazenda",
        "sub_area_id" => "sub_area",
        "cargo_id" => "cargo",
        "concessao_id" => "concessao",
        "convite_id" => "convite",
        "nivel_divisao_id" => "nivel_divisao",
        "categoria_dado_id" => "categoria_dado",
        "estudo_id" => "catalogo_estudo",
        "categoria_documento_id" => "catalogo_categoria_documento",
        "documento_id" => "catalogo_documento",
        "camada_esperada_id" => "catalogo_camada_esperada",
        "esquema_id" => "catalogo_esquema_camada",
        "regra_id" => "catalogo_regra",
        "atributo_id" => "catalogo_atributo_esperado",
        _ => return None,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Contagem {
    pub origem_tabela: String,
    pub destino_tabela: String,
    pub origem: i64,
    pub importadas: i64,
    pub ja_importadas: i64,
    pub destino: i64,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Relatorio {
    pub tabelas: Vec<Contagem>,
    /// Chaves do detalhe de auditoria fora da allowlist da R29 (descartadas).
    pub detalhes_descartados: usize,
    /// Referências do detalhe ou do alvo sem linha importada (valor zerado/removido, contado).
    pub referencias_sem_destino: usize,
}

impl fmt::Display for Relatorio {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for c in &self.tabelas {
            writeln!(
                f,
                "{} -> {}: origem={} importadas={} ja_importadas={} destino={}",
                c.origem_tabela,
                c.destino_tabela,
                c.origem,
                c.importadas,
                c.ja_importadas,
                c.destino
            )?;
        }
        writeln!(
            f,
            "detalhes_descartados={} referencias_sem_destino={}",
            self.detalhes_descartados, self.referencias_sem_destino
        )
    }
}

fn chave_texto(valor: &Value) -> Option<String> {
    match valor {
        Value::String(texto) => Some(texto.clone()),
        Value::Number(numero) => Some(numero.to_string()),
        _ => None,
    }
}

fn sql_inserir(destino: &str, colunas: &[&str], tem_id: bool) -> String {
    let lista = colunas.join(", ");
    let fim = if tem_id {
        "RETURNING id"
    } else {
        "ON CONFLICT DO NOTHING"
    };
    // Identificadores vêm das constantes `TABELAS` (nunca de dado); os valores vão por parâmetro.
    format!(
        "INSERT INTO app.{destino} ({lista}) SELECT {lista} FROM jsonb_populate_record(NULL::app.{destino}, $1::jsonb) {fim}"
    )
}

/// Estado de uma execução: chaves de origem já gravadas, pendências e relatório.
struct Importador<'a> {
    chave_origem: &'a ChaveCpf,
    chave_destino: &'a ChaveCpf,
    mapa: HashMap<(String, String), i64>,
    rel: Relatorio,
    /// `pessoa.empresa_origem_id`: a empresa ainda não existe quando a pessoa é gravada.
    empresa_origem_pendente: Vec<(i64, String)>,
    /// Caminho de cada sub-área gravada, por id do destino (o pai precisa estar aqui antes do filho).
    caminhos: HashMap<i64, String>,
    /// Chave de texto de cada categoria gravada, por id do destino (`concessao_categoria` grava o texto).
    categorias: HashMap<i64, String>,
}

/// Texto da categoria que `concessao_categoria.categoria` grava: a chave de fábrica quando há. Sem chave (Geral e as
/// criadas pelo Administrador, `servidor/permissao/models.py:75-77`), `id:<id>`: não colide com chave de fábrica e não
/// depende do nome, que é editável.
fn texto_da_categoria(id: i64, chave: Option<&str>) -> String {
    chave.map_or_else(|| format!("id:{id}"), str::to_owned)
}

/// Município: ausente ou vazio na origem vira nulo no destino (ausente é nulo, não texto vazio).
fn municipio_destino(valor: Value) -> Value {
    match valor {
        Value::String(texto) if texto.is_empty() => Value::Null,
        outro => outro,
    }
}

impl Importador<'_> {
    fn id_de(&self, tabela_origem: &str, valor: &Value) -> Result<Option<i64>, ErroBanco> {
        if valor.is_null() {
            return Ok(None);
        }
        let chave = chave_texto(valor)
            .ok_or_else(|| ErroBanco::ReferenciaSemDestino(tabela_origem.to_owned()))?;
        self.mapa
            .get(&(tabela_origem.to_owned(), chave))
            .copied()
            .map(Some)
            .ok_or_else(|| ErroBanco::ReferenciaSemDestino(tabela_origem.to_owned()))
    }

    fn campo_texto<'v>(
        linha: &'v Map<String, Value>,
        tabela: &str,
        campo: &str,
    ) -> Result<&'v str, ErroBanco> {
        linha
            .get(campo)
            .and_then(Value::as_str)
            .ok_or_else(|| ErroBanco::CampoOrigemInvalido {
                tabela: tabela.to_owned(),
                campo: campo.to_owned(),
            })
    }

    /// Hash do Django (`argon2$argon2id$…`) para o formato PHC que o login Rust verifica (`$argon2id$…`).
    fn hash_para_rust(linha: &Map<String, Value>) -> Result<String, ErroBanco> {
        hash_django_para_rust(Self::campo_texto(linha, "pessoa", "senha")?)
    }

    /// CPF da origem: decifra a cifra Fernet do Django em memória e devolve o CPF normalizado.
    fn cpf_da_origem(&self, linha: &Map<String, Value>) -> Result<String, ErroBanco> {
        let cifrado = Self::campo_texto(linha, "pessoa", "cpf_cifrado")?;
        let chave =
            Fernet::new(&self.chave_origem.chave_fernet()).ok_or(ErroBanco::CifraOrigemInvalida)?;
        let claro = chave
            .decrypt(cifrado)
            .map_err(|_| ErroBanco::CifraOrigemInvalida)?;
        let texto = String::from_utf8(claro).map_err(|_| ErroBanco::CifraOrigemInvalida)?;
        dominio::cpf_normalizado(&texto).ok_or(ErroBanco::CpfOrigemInvalido)
    }

    /// Detalhe da auditoria pela allowlist da R29 (ação desconhecida recusa) e referências remapeadas.
    fn detalhe_destino(
        &mut self,
        acao: &str,
        detalhes: Map<String, Value>,
    ) -> Result<Map<String, Value>, ErroBanco> {
        let antes = detalhes.len();
        let mut filtrado = dominio::auditoria::detalhe_filtrado(acao, detalhes)?;
        self.rel.detalhes_descartados += antes - filtrado.len();
        let referencias: Vec<String> = filtrado
            .keys()
            .filter(|chave| chave.ends_with("_id") || tabela_da_referencia(acao, chave).is_some())
            .cloned()
            .collect();
        for chave in referencias {
            let valor = filtrado.remove(&chave).unwrap_or(Value::Null);
            // Referência nula não aponta para nada: sai do detalhe sem contar como perdida.
            if valor.is_null() {
                continue;
            }
            let novo = tabela_da_referencia(acao, &chave)
                .and_then(|tabela| self.id_de(tabela, &valor).ok().flatten());
            match novo {
                Some(id) => {
                    filtrado.insert(chave, Value::from(id));
                }
                None => self.rel.referencias_sem_destino += 1,
            }
        }
        Ok(filtrado)
    }

    /// Caminho da sub-área no destino (`/` na raiz; filho: caminho do pai + id do pai + `/`), como o gatilho do Django.
    fn caminho_destino(&self, linha: &Map<String, Value>) -> Result<String, ErroBanco> {
        let pai = linha.get("pai_id").unwrap_or(&Value::Null);
        match self.id_de("sub_area", pai)? {
            None => Ok("/".to_owned()),
            Some(id_pai) => {
                let caminho_pai = self
                    .caminhos
                    .get(&id_pai)
                    .ok_or_else(|| ErroBanco::ReferenciaSemDestino("sub_area".to_owned()))?;
                Ok(format!("{caminho_pai}{id_pai}/"))
            }
        }
    }

    /// Texto da categoria da concessão: o `categoria_id` da origem vira o `chave` da categoria no destino, ou `id:<id>`
    /// quando a categoria não tem chave (ver `texto_da_categoria`).
    fn categoria_texto(&self, linha: &Map<String, Value>) -> Result<String, ErroBanco> {
        let referencia = linha.get("categoria_id").unwrap_or(&Value::Null);
        let id = self.id_de("categoria_dado", referencia)?.ok_or_else(|| {
            ErroBanco::CampoOrigemInvalido {
                tabela: "concessao_categoria".to_owned(),
                campo: "categoria_id".to_owned(),
            }
        })?;
        self.categorias
            .get(&id)
            .cloned()
            .ok_or_else(|| ErroBanco::ReferenciaSemDestino("categoria_dado".to_owned()))
    }

    /// Campos de CPF e senha da pessoa de origem: hash, busca cifrada, cifrado e marcador provisório do `cpf`.
    fn preencher_pessoa(
        &mut self,
        linha: &Map<String, Value>,
        fonte_id: &str,
        destino: &mut Map<String, Value>,
    ) -> Result<(), ErroBanco> {
        let cpf = self.cpf_da_origem(linha)?;
        destino.insert(
            "senha_hash".to_owned(),
            Value::String(Self::hash_para_rust(linha)?),
        );
        destino.insert(
            "cpf_busca".to_owned(),
            Value::String(self.chave_destino.busca(&cpf)),
        );
        let cifrado = self.chave_destino.cifrar(&cpf)?;
        destino.insert(
            "cpf_cifrado".to_owned(),
            Value::String(format!("\\x{}", hex::encode(cifrado))),
        );
        // Marcador provisório: a coluna legada recebe `removido:<id>` logo após o INSERT (ver `gravar`).
        destino.insert(
            "cpf".to_owned(),
            Value::String(format!("importado-{fonte_id}")),
        );
        Ok(())
    }

    fn preparar(
        &mut self,
        tabela: &Tabela,
        linha: &Map<String, Value>,
        fonte_id: &str,
    ) -> Result<Map<String, Value>, ErroBanco> {
        let mut destino = Map::new();
        for (coluna_origem, coluna_destino) in tabela.copias {
            destino.insert(
                (*coluna_destino).to_owned(),
                linha.get(*coluna_origem).cloned().unwrap_or(Value::Null),
            );
        }
        for (coluna, pai) in tabela.fks {
            let valor = linha.get(*coluna).cloned().unwrap_or(Value::Null);
            let id = self.id_de(pai, &valor)?;
            destino.insert((*coluna).to_owned(), id.map_or(Value::Null, Value::from));
        }
        match tabela.origem {
            "pessoa" => self.preencher_pessoa(linha, fonte_id, &mut destino)?,
            "fazenda" => {
                if let Some(municipio) = destino.get_mut("municipio") {
                    *municipio = municipio_destino(municipio.take());
                }
            }
            "sub_area" => {
                let caminho = self.caminho_destino(linha)?;
                destino.insert("caminho".to_owned(), Value::String(caminho));
            }
            "concessao_categoria" => {
                let texto = self.categoria_texto(linha)?;
                destino.insert("categoria".to_owned(), Value::String(texto));
            }
            "evento_auditoria" => {
                let acao = Self::campo_texto(linha, "evento_auditoria", "acao")?.to_owned();
                let detalhes = linha
                    .get("detalhes")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let detalhe = self.detalhe_destino(&acao, detalhes)?;
                destino.insert("detalhe".to_owned(), Value::Object(detalhe));
                let novo = self.alvo_destino(linha)?;
                destino.insert("alvo_id".to_owned(), novo);
            }
            _ => {}
        }
        Ok(destino)
    }

    /// Alvo do evento no destino: o id novo da tabela do alvo. Alvo que não acha destino, ou tipo sem tabela
    /// mapeada com id preenchido, sai nulo e conta como referência sem destino.
    fn alvo_destino(&mut self, linha: &Map<String, Value>) -> Result<Value, ErroBanco> {
        let alvo_tipo = Self::campo_texto(linha, "evento_auditoria", "alvo_tipo")?;
        let alvo_id = linha.get("alvo_id").cloned().unwrap_or(Value::Null);
        if alvo_id.is_null() {
            return Ok(Value::Null);
        }
        match tabela_do_alvo(alvo_tipo) {
            Some(alvo) => {
                let id = self.id_de(alvo, &alvo_id).ok().flatten();
                if id.is_none() {
                    self.rel.referencias_sem_destino += 1;
                }
                Ok(id.map_or(Value::Null, Value::from))
            }
            None => {
                self.rel.referencias_sem_destino += 1;
                Ok(Value::Null)
            }
        }
    }

    /// Depois do INSERT da pessoa: troca o `cpf` provisório pelo valor legado do id e guarda a empresa de origem para
    /// ligar depois (ver `gravar`).
    async fn finalizar_pessoa(
        tx: &mut Transaction<'_, Postgres>,
        id: i64,
        empresa_origem: Option<String>,
        pendentes: &mut Vec<(i64, String)>,
    ) -> Result<(), ErroBanco> {
        sqlx::query("UPDATE app.pessoa SET cpf = $1 WHERE id = $2")
            .bind(valor_legado(id))
            .bind(id)
            .execute(&mut **tx)
            .await?;
        if let Some(empresa) = empresa_origem {
            pendentes.push((id, empresa));
        }
        Ok(())
    }

    /// Grava uma linha. Devolve `false` quando ela já existia (só tabelas sem id: a PK segura a repetição).
    async fn inserir_linha(
        &mut self,
        tx: &mut Transaction<'_, Postgres>,
        tabela: &Tabela,
        linha: &Map<String, Value>,
        fonte_id: &str,
    ) -> Result<bool, ErroBanco> {
        let mut destino = self.preparar(tabela, linha, fonte_id)?;
        let caminho = destino
            .get("caminho")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let chave_categoria = destino
            .get("chave")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let empresa_origem = if tabela.origem == "pessoa" {
            destino.remove("empresa_origem_id");
            linha.get("empresa_origem_id").and_then(chave_texto)
        } else {
            None
        };
        let colunas: Vec<String> = destino.keys().cloned().collect();
        let colunas_ref: Vec<&str> = colunas.iter().map(String::as_str).collect();
        let sql = AssertSqlSafe(sql_inserir(tabela.destino, &colunas_ref, tabela.tem_id));
        let corpo = Value::Object(destino).to_string();
        if !tabela.tem_id {
            // Sem id, a idempotência é a PK (ON CONFLICT DO NOTHING): inserida = 1, já existia = 0.
            let inseridas = sqlx::query(sql)
                .bind(corpo)
                .execute(&mut **tx)
                .await?
                .rows_affected();
            return Ok(inseridas == 1);
        }
        let id: i64 = sqlx::query_scalar(sql)
            .bind(corpo)
            .fetch_one(&mut **tx)
            .await?;
        if let Some(caminho) = caminho {
            self.caminhos.insert(id, caminho);
        }
        if tabela.origem == "categoria_dado" {
            self.categorias
                .insert(id, texto_da_categoria(id, chave_categoria.as_deref()));
        }
        if tabela.origem == "pessoa" {
            Self::finalizar_pessoa(tx, id, empresa_origem, &mut self.empresa_origem_pendente)
                .await?;
        }
        let registrado = sqlx::query(
            "INSERT INTO app.importacao_origem (fonte_tabela, fonte_id, destino_tabela, destino_id)
             VALUES ($1, $2, $3, $4) ON CONFLICT (fonte_tabela, fonte_id) DO NOTHING",
        )
        .bind(tabela.origem)
        .bind(fonte_id)
        .bind(tabela.destino)
        .bind(id)
        .execute(&mut **tx)
        .await?;
        if registrado.rows_affected() != 1 {
            return Err(ErroBanco::ImportacaoConflito);
        }
        self.mapa
            .insert((tabela.origem.to_owned(), fonte_id.to_owned()), id);
        Ok(true)
    }

    async fn gravar(
        &mut self,
        tx: &mut Transaction<'_, Postgres>,
        tabela: &Tabela,
        linhas: &[Map<String, Value>],
    ) -> Result<Contagem, ErroBanco> {
        let origem = i64::try_from(linhas.len()).unwrap_or(i64::MAX);
        let mut importadas = 0_i64;
        let mut ja_importadas = 0_i64;
        for linha in linhas {
            for coluna in tabela.sem_destino {
                if !linha.get(*coluna).is_none_or(Value::is_null) {
                    return Err(ErroBanco::ColunaSemDestino {
                        tabela: tabela.origem.to_owned(),
                        coluna: (*coluna).to_owned(),
                    });
                }
            }
            let fonte_id = linha
                .get(tabela.chave)
                .and_then(chave_texto)
                .ok_or_else(|| ErroBanco::CampoOrigemInvalido {
                    tabela: tabela.origem.to_owned(),
                    campo: tabela.chave.to_owned(),
                })?;
            if tabela.tem_id
                && self
                    .mapa
                    .contains_key(&(tabela.origem.to_owned(), fonte_id.clone()))
            {
                ja_importadas += 1;
                continue;
            }
            if self.inserir_linha(tx, tabela, linha, &fonte_id).await? {
                importadas += 1;
            } else {
                ja_importadas += 1;
            }
        }
        Ok(Contagem {
            origem_tabela: tabela.origem.to_owned(),
            destino_tabela: tabela.destino.to_owned(),
            origem,
            importadas,
            ja_importadas,
            destino: 0,
        })
    }
}

/// Lê cada tabela de origem em JSON (`row_to_json`), numa transação só de leitura.
async fn ler_origem(
    origem: &PgPool,
) -> Result<HashMap<&'static str, Vec<Map<String, Value>>>, ErroBanco> {
    // Transação de leitura: o Postgres recusa qualquer escrita nesta conexão, mesmo se o papel tiver permissão.
    let mut tx = origem
        .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await?;
    let contagens: Vec<(String, i64)> = sqlx::query_as(
        "SELECT table_name::text, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', table_name), false, true, '')))[1]::text::bigint
         FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
         ORDER BY 1",
    )
    .fetch_all(&mut *tx)
    .await?;
    let mut por_tabela = HashMap::new();
    for (nome, total) in &contagens {
        if ignorada(nome) {
            continue;
        }
        match TABELAS.iter().find(|t| t.origem == nome.as_str()) {
            None if *total > 0 => return Err(ErroBanco::TabelaSemDestino(nome.clone())),
            None => {}
            Some(tabela) => {
                let sql = format!(
                    "SELECT row_to_json(t)::text FROM public.{} AS t ORDER BY {}",
                    tabela.origem, tabela.ordem
                );
                let textos: Vec<String> = sqlx::query_scalar(AssertSqlSafe(sql))
                    .fetch_all(&mut *tx)
                    .await?;
                let linhas = textos
                    .iter()
                    .map(|texto| {
                        serde_json::from_str::<Map<String, Value>>(texto).map_err(|_| {
                            ErroBanco::CampoOrigemInvalido {
                                tabela: tabela.origem.to_owned(),
                                campo: "row_to_json".to_owned(),
                            }
                        })
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                por_tabela.insert(tabela.origem, linhas);
            }
        }
    }
    for tabela in TABELAS {
        if !contagens
            .iter()
            .any(|(nome, _)| nome.as_str() == tabela.origem)
        {
            return Err(ErroBanco::OrigemIncompleta(tabela.origem.to_owned()));
        }
    }
    tx.rollback().await?;
    Ok(por_tabela)
}

/// Importa o Django para o Rust. Recusa sem contexto de plataforma e sem gravar nada em qualquer falha.
pub async fn importar(
    origem: &PgPool,
    destino: &PgPool,
    chave_origem: &ChaveCpf,
    chave_destino: &ChaveCpf,
    segredo: &[u8],
) -> Result<Relatorio, ErroBanco> {
    importar_com_plataforma(
        origem,
        destino,
        chave_origem,
        chave_destino,
        segredo,
        PLATAFORMA,
    )
    .await
}

/// Mesma importação com a plataforma explícita. Só `"1"` grava; outro valor recusa antes de qualquer escrita.
pub async fn importar_com_plataforma(
    origem: &PgPool,
    destino: &PgPool,
    chave_origem: &ChaveCpf,
    chave_destino: &ChaveCpf,
    segredo: &[u8],
    plataforma: &str,
) -> Result<Relatorio, ErroBanco> {
    if plataforma != PLATAFORMA {
        return Err(ErroBanco::ImportacaoContextoAusente);
    }
    let mut linhas = ler_origem(origem).await?;
    let mut tx = transacao_com_contexto(destino, 0, plataforma, "", "", "", segredo).await?;
    sqlx::query("SET LOCAL ROLE phati_migracao")
        .execute(&mut *tx)
        .await?;
    let de_plataforma: bool =
        sqlx::query_scalar("SELECT COALESCE((SELECT de_plataforma FROM app.contexto()), false)")
            .fetch_one(&mut *tx)
            .await?;
    if !de_plataforma {
        return Err(ErroBanco::ImportacaoContextoAusente);
    }
    // Destino com linha que não veio da importação (ex.: semente da homologação) recusa antes de gravar.
    // Reexecução do mesmo Django passa: as linhas já têm origem em `importacao_origem`.
    let (pessoas_sem_origem, empresas_sem_origem): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM app.pessoa) - (SELECT count(*) FROM app.importacao_origem WHERE fonte_tabela = 'pessoa'),
                (SELECT count(*) FROM app.empresa) - (SELECT count(*) FROM app.importacao_origem WHERE fonte_tabela = 'empresa')",
    )
    .fetch_one(&mut *tx)
    .await?;
    if pessoas_sem_origem > 0 || empresas_sem_origem > 0 {
        return Err(ErroBanco::DestinoNaoVazio);
    }
    let mapa_inicial: Vec<(String, String, i64)> =
        sqlx::query_as("SELECT fonte_tabela, fonte_id, destino_id FROM app.importacao_origem")
            .fetch_all(&mut *tx)
            .await?;
    let caminhos: Vec<(i64, String)> = sqlx::query_as("SELECT id, caminho FROM app.sub_area")
        .fetch_all(&mut *tx)
        .await?;
    let categorias: Vec<(i64, Option<String>)> =
        sqlx::query_as("SELECT id, chave FROM app.categoria_dado")
            .fetch_all(&mut *tx)
            .await?;
    let mut imp = Importador {
        chave_origem,
        chave_destino,
        mapa: mapa_inicial
            .into_iter()
            .map(|(tabela, fonte, id)| ((tabela, fonte), id))
            .collect(),
        rel: Relatorio::default(),
        empresa_origem_pendente: Vec::new(),
        caminhos: caminhos.into_iter().collect(),
        categorias: categorias
            .into_iter()
            .map(|(id, chave)| (id, texto_da_categoria(id, chave.as_deref())))
            .collect(),
    };
    for tabela in TABELAS {
        let linhas_tabela = linhas.remove(tabela.origem).unwrap_or_default();
        let contagem = imp.gravar(&mut tx, tabela, &linhas_tabela).await?;
        imp.rel.tabelas.push(contagem);
    }
    concluir(&mut tx, &mut imp).await?;
    tx.commit().await?;
    Ok(imp.rel)
}

/// Fecha a importação: empresa de origem das pessoas (as empresas já existem) e contagem do destino por tabela.
async fn concluir(
    tx: &mut Transaction<'_, Postgres>,
    imp: &mut Importador<'_>,
) -> Result<(), ErroBanco> {
    for (pessoa, empresa) in std::mem::take(&mut imp.empresa_origem_pendente) {
        let id = imp.id_de("empresa", &Value::String(empresa))?;
        sqlx::query("UPDATE app.pessoa SET empresa_origem_id = $1 WHERE id = $2")
            .bind(id)
            .bind(pessoa)
            .execute(&mut **tx)
            .await?;
    }
    for contagem in &mut imp.rel.tabelas {
        let destino = TABELAS
            .iter()
            .find(|t| t.origem == contagem.origem_tabela)
            .map_or("", |t| t.destino);
        contagem.destino =
            sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM app.{destino}")))
                .fetch_one(&mut **tx)
                .await?;
    }
    Ok(())
}

/// Entrada do comando `banco importar`: URLs e chaves vêm do ambiente, nunca do repositório.
pub async fn importar_do_ambiente(
    valor: impl Fn(&str) -> Option<String>,
) -> Result<Relatorio, ErroBanco> {
    let url = valor(VARIAVEL_URL_ORIGEM)
        .ok_or(ErroBanco::ImportacaoVariavelAusente(VARIAVEL_URL_ORIGEM))?;
    let chave_origem_texto = valor(VARIAVEL_CHAVE_CPF_ORIGEM).ok_or(
        ErroBanco::ImportacaoVariavelAusente(VARIAVEL_CHAVE_CPF_ORIGEM),
    )?;
    let chave_origem = ChaveCpf::de_texto(&chave_origem_texto)?;
    let chave_destino = ChaveCpf::do_ambiente()?;
    let segredo_texto = valor("PHATI_SEGREDO_RLS")
        .ok_or(ErroBanco::ImportacaoVariavelAusente("PHATI_SEGREDO_RLS"))?;
    let segredo = segredo_rls_de_texto(&segredo_texto)
        .ok_or(ErroBanco::ImportacaoVariavelAusente("PHATI_SEGREDO_RLS"))?;
    let origem = conectar(&url).await?;
    let destino = conectar_migracao().await?;
    let relatorio = importar(&origem, &destino, &chave_origem, &chave_destino, &segredo).await;
    origem.close().await;
    destino.close().await;
    relatorio
}

#[cfg(test)]
mod tests {
    use super::*;

    fn linha_com_senha(senha: &str) -> Map<String, Value> {
        let mut linha = Map::new();
        linha.insert("senha".to_owned(), Value::String(senha.to_owned()));
        linha
    }

    // Hash Argon2id sintético do seed (mesmo custo do login); só o formato importa aqui.
    const PHC: &str = "$argon2id$v=19$m=19456,t=2,p=1$7geYNo+Ct8ZRQsDY66gbDQ$WK7lmGH+p9Q6s+XZoWTXVoI3mJr+u9yFWabdyjypYxs";

    #[test]
    fn hash_do_django_perde_so_o_prefixo_argon2() {
        let saida = Importador::hash_para_rust(&linha_com_senha(&format!("argon2{PHC}"))).unwrap();
        assert_eq!(saida, PHC);
    }

    #[test]
    fn hash_sem_prefixo_argon2_ou_fora_do_phc_recusa() {
        for ruim in [
            PHC.to_owned(),
            format!(
                "argon2$argon2i$v=19$m=19456,t=2,p=1$7geYNo+Ct8ZRQsDY66gbDQ${}",
                "x"
            ),
            "argon2$argon2id$lixo".to_owned(),
            "pbkdf2_sha256$1000$sal$hash".to_owned(),
        ] {
            let erro = Importador::hash_para_rust(&linha_com_senha(&ruim)).unwrap_err();
            assert!(
                matches!(erro, ErroBanco::HashSemPrefixoArgon2),
                "entrada recusada: {erro}"
            );
        }
    }

    #[test]
    fn ignora_so_framework_sessao_e_segredo() {
        assert!(ignorada("django_session"));
        assert!(ignorada("auth_permission"));
        assert!(ignorada("spatial_ref_sys"));
        assert!(ignorada("rls_segredo"));
        assert!(!ignorada("pessoa"));
        assert!(!ignorada("convite_categoria"));
    }

    #[test]
    fn alvo_de_cada_tipo_do_django_mapeia_para_sua_tabela() {
        for (tipo, tabela) in [
            ("Documento", "catalogo_documento"),
            ("CategoriaDocumento", "catalogo_categoria_documento"),
            ("CategoriaDado", "categoria_dado"),
            ("Tema", "catalogo_tema"),
            ("CamadaEsperada", "catalogo_camada_esperada"),
            ("Regra", "catalogo_regra"),
            ("MarcaAtributo", "catalogo_marca_atributo"),
            ("EsquemaCamada", "catalogo_esquema_camada"),
            ("AtributoEsperado", "catalogo_atributo_esperado"),
        ] {
            assert_eq!(tabela_do_alvo(tipo), Some(tabela), "tipo {tipo}");
        }
    }

    #[test]
    fn alvo_desconhecido_nao_mapeia_para_tabela() {
        // Infeliz: tipo sem mapa, vazio ou com caixa diferente não aponta para tabela nenhuma.
        for tipo in ["Qualquer", "", "tema"] {
            assert_eq!(tabela_do_alvo(tipo), None, "tipo {tipo:?}");
        }
    }

    #[test]
    fn municipio_vazio_vira_nulo_e_texto_fica() {
        // Feliz: texto do município segue. Infeliz: vazio vira nulo; ausente (nulo na origem) continua nulo.
        assert_eq!(
            municipio_destino(Value::from("Cidade Sintetica")),
            Value::from("Cidade Sintetica")
        );
        assert_eq!(municipio_destino(Value::from("")), Value::Null);
        assert_eq!(municipio_destino(Value::Null), Value::Null);
    }

    #[tokio::test]
    async fn importar_do_ambiente_sem_url_falha_antes_de_conectar() {
        let erro = importar_do_ambiente(|_| None).await.unwrap_err();
        assert!(matches!(
            erro,
            ErroBanco::ImportacaoVariavelAusente(VARIAVEL_URL_ORIGEM)
        ));
    }

    #[tokio::test]
    async fn importar_do_ambiente_chave_de_origem_invalida_falha_antes_de_conectar() {
        let erro = importar_do_ambiente(|nome| match nome {
            VARIAVEL_URL_ORIGEM => Some("postgres://nao-conecta.invalido/x".to_owned()),
            VARIAVEL_CHAVE_CPF_ORIGEM => Some("nao-base64-canonico".to_owned()),
            _ => None,
        })
        .await
        .unwrap_err();
        assert!(matches!(erro, ErroBanco::ChaveCpfInvalida), "erro: {erro}");
    }
}
