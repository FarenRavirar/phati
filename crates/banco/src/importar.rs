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
    /// Colunas copiadas como estão, em lista compacta (ver `par_da_lista`): `coluna` quando o nome é o mesmo no
    /// destino, `origem:destino` quando muda.
    copias: &'static str,
    /// Colunas de referência em lista compacta `coluna:tabela`: valor trocado pelo id novo da tabela de origem
    /// indicada.
    fks: &'static str,
    /// Colunas de origem que precisam estar nulas: sem destino nesta entrega; dado presente recusa a importação.
    sem_destino: &'static [&'static str],
    /// Com id gerado no destino (falso: PK composta, sem linha em `importacao_origem`).
    tem_id: bool,
    /// Coluna única do destino que já pode ter linha (ex.: `chave` de `permissao`, do catálogo da migração). Vazia: o
    /// INSERT falha se a linha existir. Preenchida: a linha existente é reaproveitada e o id dela vai para `importacao_origem`.
    conflito: &'static str,
}

/// Entrada padrão: id gerado no destino, chave `id`, ordem por `id`, sem coluna de origem sem destino.
const fn tabela(
    origem: &'static str,
    destino: &'static str,
    copias: &'static str,
    fks: &'static str,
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
        conflito: "",
    }
}

/// Um token de lista compacta: `a` vira `(a, a)`; `a:b` vira `(a, b)`. Recusa token vazio, com parte vazia ou com
/// mais de um `:` (erro de digitação na constante, pego pelo teste de `TABELAS`).
fn par_da_lista(token: &str) -> Option<(&str, &str)> {
    let mut partes = token.split(':');
    let primeira = partes.next()?;
    let segunda = partes.next().unwrap_or(primeira);
    if partes.next().is_some() || primeira.is_empty() || segunda.is_empty() {
        return None;
    }
    Some((primeira, segunda))
}

/// Tabela-pai de uma FK da lista: sufixo `?` marca FK opcional (coluna sem FK na origem e anulável no destino;
/// sem destino vira NULL e conta em `referencias_sem_destino`, em vez de recusar a importação).
fn fk_da_lista(pai: &'static str) -> (&'static str, bool) {
    match pai.strip_suffix('?') {
        Some(tabela) => (tabela, true),
        None => (pai, false),
    }
}

/// Pares de uma lista compacta (tokens separados por espaço), na ordem em que aparecem. Constante inválida
/// quebra o teste de `TABELAS`, nunca chega aqui em produção.
fn pares(lista: &'static str) -> impl Iterator<Item = (&'static str, &'static str)> {
    lista.split_whitespace().map(|token| {
        par_da_lista(token).expect("token de TABELAS inválido: o teste de TABELAS pega antes")
    })
}

const TABELAS: &[Tabela] = &[
    tabela(
        "pessoa",
        "pessoa",
        "nome email ultimo_acesso senha_temporaria_ate deve_trocar_senha \
            falhas_consecutivas:falhas_login bloqueada_ate:bloqueado_ate \
            administrador_plataforma",
        "",
    ),
    tabela(
        "empresa",
        "empresa",
        "nome criada_em arquivada_em arquivamento",
        "titular_id:pessoa arquivada_por_id:pessoa",
    ),
    tabela(
        "categoria_dado",
        "categoria_dado",
        "nome chave arquivada_em arquivamento",
        "empresa_id:empresa arquivada_por_id:pessoa",
    ),
    tabela(
        "fazenda",
        "fazenda",
        "nome municipio criada_em arquivada_em arquivamento",
        "empresa_id:empresa arquivada_por_id:pessoa",
    ),
    tabela(
        "nivel_divisao",
        "nivel_divisao",
        "nivel nome",
        "empresa_id:empresa",
    ),
    // Pai tem nível menor: ordenar por nível garante que o pai já foi gravado (o caminho usa o id do pai no destino).
    Tabela {
        ordem: "t.nivel, t.id",
        ..tabela(
            "sub_area",
            "sub_area",
            "nivel nome arquivada_em arquivamento",
            "empresa_id:empresa fazenda_id:fazenda pai_id:sub_area arquivada_por_id:pessoa",
        )
    },
    tabela(
        "cargo",
        "cargo",
        "nome base versao de_base",
        "empresa_id:empresa",
    ),
    Tabela {
        chave: "codigo",
        ordem: "t.codigo",
        conflito: "chave",
        ..tabela(
            "permissao",
            "permissao",
            "codigo:chave descricao delegavel",
            "",
        )
    },
    // Sem id (PK composta): idempotência pela PK, sem linha em `importacao_origem`.
    Tabela {
        tem_id: false,
        ..tabela(
            "cargo_permissao",
            "cargo_permissao",
            "",
            "cargo_id:cargo permissao_id:permissao",
        )
    },
    tabela(
        "concessao",
        "concessao",
        "inicio fim revogada_em",
        "pessoa_id:pessoa cargo_id:cargo empresa_id:empresa fazenda_id:fazenda \
            sub_area_id:sub_area concedida_por_id:pessoa revogada_por_id:pessoa",
    ),
    // Categorias da concessão: `categoria_id` (categoria_dado) vira o texto que `app.autorizado` compara: o `chave`
    // da categoria, ou `id:<id>` quando ela não tem chave (ver `texto_da_categoria`).
    Tabela {
        tem_id: false,
        ..tabela(
            "concessao_categoria",
            "concessao_categoria",
            "",
            "concessao_id:concessao",
        )
    },
    tabela(
        "convite",
        "convite",
        "inicio fim empresa_nome cargo_nome criado_em expira_em aceito_em recusado_em \
            cancelado_em enviado_em envios",
        "pessoa_id:pessoa convidado_por_id:pessoa cargo_id:cargo empresa_id:empresa \
            fazenda_id:fazenda sub_area_id:sub_area",
    ),
    tabela(
        "pedido_redefinicao",
        "pedido_redefinicao",
        "hash_segredo expira_em usado_em tentativas",
        "pessoa_id:pessoa solicitado_por_id:pessoa",
    ),
    tabela(
        "uso_acao",
        "uso_acao",
        "acao contagem ultimo_uso fixado oculto",
        "pessoa_id:pessoa",
    ),
    tabela(
        "catalogo_tema",
        "tema",
        "nome descricao arquivada_em arquivamento",
        "empresa_id:empresa arquivada_por_id:pessoa",
    ),
    tabela(
        "catalogo_estudo",
        "estudo",
        "publico_id nome arquivada_em arquivamento",
        "empresa_id:empresa fazenda_id:fazenda tema_id:catalogo_tema \
            arquivada_por_id:pessoa",
    ),
    tabela(
        "catalogo_regra",
        "regra",
        "codigo versao tipo parametros severidade mensagem criado_em arquivada_em",
        // `criado_por_id` sem FK no Django (`servidor/catalogo/models.py`, carga de fábrica sem pessoa).
        "empresa_id:empresa criado_por_id:pessoa?",
    ),
    tabela(
        "catalogo_camada_esperada",
        "camada_esperada",
        "sigla nome descricao geometrias obrigatoriedade ordem_cadastro ordem_desenho \
            arquivada_em arquivamento",
        "empresa_id:empresa tema_id:catalogo_tema arquivada_por_id:pessoa",
    ),
    tabela(
        "catalogo_esquema_camada",
        "esquema_camada",
        "versao criado_em",
        "empresa_id:empresa camada_esperada_id:catalogo_camada_esperada \
            criado_por_id:pessoa?",
    ),
    tabela(
        "catalogo_atributo_esperado",
        "atributo_esperado",
        "nome rotulo tipo unidade obrigatoriedade dominio faixa_minima faixa_maxima \
            formato dependencias valor_padrao somente_leitura mensagem_erro fonte metodo \
            derivado ordem arquivado_em",
        "empresa_id:empresa esquema_id:catalogo_esquema_camada",
    ),
    tabela(
        "catalogo_marca_atributo",
        "marca_atributo",
        "nome rotulo_do_mapa definida_em",
        "empresa_id:empresa camada_esperada_id:catalogo_camada_esperada \
            categoria_dado_id:categoria_dado definida_por_id:pessoa?",
    ),
    tabela(
        "catalogo_categoria_documento",
        "categoria_documento",
        "nome validade_usual_dias criada_em arquivada_em arquivamento",
        "empresa_id:empresa arquivada_por_id:pessoa",
    ),
    // `revisao_id` não tem destino: revisão de estudo ainda não existe no Rust (0 linhas medidas).
    Tabela {
        sem_destino: &["revisao_id"],
        ..tabela(
            "catalogo_documento",
            "documento",
            "publico_id origem link_url nome_exibicao extensao mime tamanho_bytes sha256 \
                cloud_public_id cloud_resource_type cloud_type cloud_format cloud_tag \
                validade_em estado criado_em arquivado_em eliminado_em justificativa_eliminacao \
                chave_envio",
            "empresa_id:empresa fazenda_id:fazenda estudo_id:catalogo_estudo \
                categoria_documento_id:catalogo_categoria_documento \
                categoria_dado_id:categoria_dado criado_por_id:pessoa arquivado_por_id:pessoa \
                eliminado_por_id:pessoa",
        )
    },
    // `camada_id` aponta para camada/versão, que não são importadas (0 linhas medidas no Django).
    Tabela {
        sem_destino: &["camada_id"],
        ..tabela(
            "catalogo_envio_camada",
            "envio_camada",
            "publico_id arquivo_temporario expira_em criado_em hash_original nome_original \
                nome_camada tipo",
            "criado_por_id:pessoa empresa_id:empresa fazenda_id:fazenda \
                estudo_id:catalogo_estudo camada_esperada_id:catalogo_camada_esperada",
        )
    },
    // Auditoria por último: o alvo do evento pode apontar para qualquer tabela já gravada.
    tabela(
        "evento_auditoria",
        "evento_auditoria",
        "acao alvo_tipo hora_servidor:criado_em",
        // Sem FK no Django (`servidor/comum/models.py:9-23`): o registro sobrevive à pessoa/empresa apagadas.
        "pessoa_id:pessoa? empresa_id:empresa? fazenda_id:fazenda? sub_area_id:sub_area?",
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

/// Chave do corpo JSON que leva o texto cru das colunas `json`/`jsonb` (ver `preparar`). Não é coluna do destino:
/// `jsonb_populate_record` ignora a chave, e o SQL lê o valor dela com `->`/`->>` e converte com `::jsonb`.
const CHAVE_JSONB_TEXTO: &str = "__jsonb_texto";

/// `INSERT` a partir do corpo `$1`. Colunas comuns vêm do `jsonb_populate_record`; colunas `textos` (jsonb cru) são
/// convertidas no SQL, sem passar por `serde_json::Value` (que perderia dígitos de número acima de f64).
fn sql_inserir(
    destino: &str,
    colunas: &[String],
    textos: &[String],
    tem_id: bool,
    conflito: &str,
) -> String {
    let lista: Vec<&str> = colunas.iter().chain(textos).map(String::as_str).collect();
    let selecao: Vec<String> = colunas
        .iter()
        .cloned()
        .chain(
            textos
                .iter()
                .map(|t| format!("(($1::jsonb -> '{CHAVE_JSONB_TEXTO}') ->> '{t}')::jsonb")),
        )
        .collect();
    let fim = match (tem_id, conflito) {
        (true, "") => "RETURNING id".to_owned(),
        (true, coluna) => format!(
            "ON CONFLICT ({coluna}) DO UPDATE SET {coluna} = EXCLUDED.{coluna} RETURNING id"
        ),
        (false, _) => "ON CONFLICT DO NOTHING".to_owned(),
    };
    // Identificadores vêm das constantes `TABELAS` (nunca de dado); os valores vão por parâmetro.
    format!(
        "INSERT INTO app.{destino} ({}) SELECT {} FROM jsonb_populate_record(NULL::app.{destino}, $1::jsonb) {fim}",
        lista.join(", "),
        selecao.join(", ")
    )
}

/// INSERT e corpo JSON de uma linha preparada. Colunas jsonb (chave `CHAVE_JSONB_TEXTO`) saem da lista do populate.
fn sql_e_corpo(tabela: &Tabela, destino: Map<String, Value>) -> (AssertSqlSafe<String>, String) {
    let textos: Vec<String> = match destino.get(CHAVE_JSONB_TEXTO) {
        Some(Value::Object(mapa)) => mapa.keys().cloned().collect(),
        _ => Vec::new(),
    };
    let colunas: Vec<String> = destino
        .keys()
        .filter(|coluna| coluna.as_str() != CHAVE_JSONB_TEXTO)
        .cloned()
        .collect();
    let sql = sql_inserir(
        tabela.destino,
        &colunas,
        &textos,
        tabela.tem_id,
        tabela.conflito,
    );
    (AssertSqlSafe(sql), Value::Object(destino).to_string())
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

/// `detalhes` da auditoria chega como texto cru (jsonb, ver `expressao_linha`). Ausente ou nulo é objeto vazio; outro
/// tipo ou texto que não é objeto recusa. Parse por `Map<String, Value>`: a allowlist da R29 (`dominio::auditoria`,
/// `CAMPOS_PERMITIDOS`) só tem números de id, contagem, bytes, segundos e nível, sem campo decimal; ids e contagens
/// cabem em f64 exatos até 2^53.
/// shortcut: número acima de 2^53 dentro de `detalhes` perderia dígito, upgrade só com `arbitrary_precision`, que é
/// proibido (unifica o binário web e quebra a sessão PostgresStore/rmp_serde).
fn detalhes_da_origem(valor: Option<&Value>) -> Result<Map<String, Value>, ErroBanco> {
    let erro = || ErroBanco::CampoOrigemInvalido {
        tabela: "evento_auditoria".to_owned(),
        campo: "detalhes".to_owned(),
    };
    match valor {
        None | Some(Value::Null) => Ok(Map::new()),
        Some(Value::String(texto)) => serde_json::from_str(texto).map_err(|_| erro()),
        Some(_) => Err(erro()),
    }
}

/// Município: ausente ou vazio na origem vira nulo no destino (ausente é nulo, não texto vazio).
fn municipio_destino(valor: Value) -> Value {
    match valor {
        Value::String(texto) if texto.is_empty() => Value::Null,
        outro => outro,
    }
}

/// Regra única de território no domínio: nome aparado com 1 a 200 caracteres e sem marcação HTML, nível de 1 a 3.
/// O importador valida pela mesma regra, mas grava o nome como veio da origem: aparar aqui faria nomes distintos
/// na origem (ex.: "Boa Vista" e "Boa Vista ") colidirem no índice único do destino e derrubar a importação.
fn validar_territorio(tabela: &str, destino: &mut Map<String, Value>) -> Result<(), ErroBanco> {
    if matches!(tabela, "empresa" | "fazenda" | "sub_area" | "nivel_divisao") {
        let bruto = destino.get("nome").and_then(Value::as_str).ok_or_else(|| {
            ErroBanco::CampoOrigemInvalido {
                tabela: tabela.to_owned(),
                campo: "nome".to_owned(),
            }
        })?;
        dominio::territorio::nome_de_territorio(bruto).map_err(|_| {
            ErroBanco::ValorOrigemInvalido {
                tabela: tabela.to_owned(),
                campo: "nome".to_owned(),
            }
        })?;
    }
    if matches!(tabela, "sub_area" | "nivel_divisao") {
        let bruto = destino
            .get("nivel")
            .and_then(Value::as_i64)
            .ok_or_else(|| ErroBanco::CampoOrigemInvalido {
                tabela: tabela.to_owned(),
                campo: "nivel".to_owned(),
            })?;
        let nivel = i32::try_from(bruto).map_err(|_| ErroBanco::ValorOrigemInvalido {
            tabela: tabela.to_owned(),
            campo: "nivel".to_owned(),
        })?;
        let nivel = dominio::territorio::nivel_valido(nivel).map_err(|_| {
            ErroBanco::ValorOrigemInvalido {
                tabela: tabela.to_owned(),
                campo: "nivel".to_owned(),
            }
        })?;
        destino.insert("nivel".to_owned(), Value::from(i64::from(nivel)));
    }
    Ok(())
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
        jsonb: &[String],
    ) -> Result<Map<String, Value>, ErroBanco> {
        let mut destino = Map::new();
        let mut textos = Map::new();
        for (coluna_origem, coluna_destino) in pares(tabela.copias) {
            let valor = linha.get(coluna_origem).cloned().unwrap_or(Value::Null);
            // jsonb/json chega como texto cru (ver `expressao_linha`): vai ao SQL, sem Value.
            if valor.is_string() && jsonb.iter().any(|c| c == coluna_origem) {
                textos.insert(coluna_destino.to_owned(), valor);
            } else {
                destino.insert(coluna_destino.to_owned(), valor);
            }
        }
        if !textos.is_empty() {
            destino.insert(CHAVE_JSONB_TEXTO.to_owned(), Value::Object(textos));
        }
        for (coluna, pai_marcado) in pares(tabela.fks) {
            let (pai, opcional) = fk_da_lista(pai_marcado);
            let valor = linha.get(coluna).cloned().unwrap_or(Value::Null);
            let id = if opcional {
                // Sem FK na origem e coluna anulável no destino: sem destino vira NULL e conta (valor nulo não conta).
                self.id_de(pai, &valor).unwrap_or_else(|_| {
                    self.rel.referencias_sem_destino += 1;
                    None
                })
            } else {
                self.id_de(pai, &valor)?
            };
            destino.insert(coluna.to_owned(), id.map_or(Value::Null, Value::from));
        }
        validar_territorio(tabela.origem, &mut destino)?;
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
                let detalhes = detalhes_da_origem(linha.get("detalhes"))?;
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
    /// Regras de catálogo sem CHECK/índice único novo nas migrações aditivas (spec 009 R4/R5): a escrita do
    /// importador aplica a mesma função de domínio da regra.
    async fn conferir_regras_do_catalogo(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        tabela: &Tabela,
        linha: &Map<String, Value>,
    ) -> Result<(), ErroBanco> {
        match tabela.origem {
            "catalogo_camada_esperada" => Self::conferir_camada_esperada(linha)?,
            "catalogo_estudo" => self.conferir_nome_de_estudo(tx, linha).await?,
            _ => {}
        }
        Ok(())
    }

    fn conferir_camada_esperada(linha: &Map<String, Value>) -> Result<(), ErroBanco> {
        let tabela = "catalogo_camada_esperada";
        let geometrias = linha
            .get("geometrias")
            .and_then(Value::as_array)
            .and_then(|itens| {
                itens
                    .iter()
                    .map(|item| item.as_str().map(str::to_owned))
                    .collect::<Option<Vec<String>>>()
            })
            .ok_or_else(|| ErroBanco::ValorOrigemInvalido {
                tabela: tabela.to_owned(),
                campo: "geometrias".to_owned(),
            })?;
        let obrigatoriedade = linha
            .get("obrigatoriedade")
            .and_then(Value::as_str)
            .ok_or_else(|| ErroBanco::ValorOrigemInvalido {
                tabela: tabela.to_owned(),
                campo: "obrigatoriedade".to_owned(),
            })?;
        if !dominio::catalogo::camada_esperada_valida(&geometrias, obrigatoriedade) {
            let campo = if dominio::catalogo::geometrias_conhecidas(&geometrias) {
                "obrigatoriedade"
            } else {
                "geometrias"
            };
            return Err(ErroBanco::ValorOrigemInvalido {
                tabela: tabela.to_owned(),
                campo: campo.to_owned(),
            });
        }
        Ok(())
    }

    /// Nome de estudo compara com os ativos da fazenda no destino, incluindo linhas já gravadas nesta transação;
    /// estudo arquivado só precisa de nome não vazio.
    async fn conferir_nome_de_estudo(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        linha: &Map<String, Value>,
    ) -> Result<(), ErroBanco> {
        let tabela = "catalogo_estudo";
        let nome = Self::campo_texto(linha, tabela, "nome")?;
        let arquivado = linha
            .get("arquivada_em")
            .is_some_and(|valor| !valor.is_null());
        let ativos = if arquivado {
            Vec::new()
        } else {
            let empresa_origem = linha.get("empresa_id").cloned().unwrap_or(Value::Null);
            let empresa = self.id_de("empresa", &empresa_origem)?.ok_or_else(|| {
                ErroBanco::CampoOrigemInvalido {
                    tabela: tabela.to_owned(),
                    campo: "empresa_id".to_owned(),
                }
            })?;
            let fazenda_origem = linha.get("fazenda_id").cloned().unwrap_or(Value::Null);
            let fazenda = self.id_de("fazenda", &fazenda_origem)?.ok_or_else(|| {
                ErroBanco::CampoOrigemInvalido {
                    tabela: tabela.to_owned(),
                    campo: "fazenda_id".to_owned(),
                }
            })?;
            sqlx::query_scalar(
                "SELECT nome FROM app.estudo
                  WHERE empresa_id = $1 AND fazenda_id = $2 AND arquivada_em IS NULL",
            )
            .bind(empresa)
            .bind(fazenda)
            .fetch_all(&mut **tx)
            .await?
        };
        if !dominio::catalogo::nome_de_estudo_disponivel(nome, &ativos) {
            return Err(ErroBanco::ValorOrigemInvalido {
                tabela: tabela.to_owned(),
                campo: "nome".to_owned(),
            });
        }
        Ok(())
    }

    async fn inserir_linha(
        &mut self,
        tx: &mut Transaction<'_, Postgres>,
        tabela: &Tabela,
        linha: &Map<String, Value>,
        fonte_id: &str,
        jsonb: &[String],
    ) -> Result<bool, ErroBanco> {
        let mut destino = self.preparar(tabela, linha, fonte_id, jsonb)?;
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
        let (sql, corpo) = sql_e_corpo(tabela, destino);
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
        jsonb: &[String],
    ) -> Result<Contagem, ErroBanco> {
        let origem = i64::try_from(linhas.len()).unwrap_or(i64::MAX);
        let mut importadas = 0_i64;
        let mut ja_importadas = 0_i64;
        for linha in linhas {
            if tabela.origem == "catalogo_envio_camada"
                && !dominio::catalogo::camada_do_envio_valida(
                    linha.get("camada_id").and_then(Value::as_i64),
                    linha.get("camada_esperada_id").and_then(Value::as_i64),
                )
            {
                return Err(ErroBanco::ValorOrigemInvalido {
                    tabela: tabela.origem.to_owned(),
                    campo: "camada_id".to_owned(),
                });
            }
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
            self.conferir_regras_do_catalogo(tx, tabela, linha).await?;
            if self
                .inserir_linha(tx, tabela, linha, &fonte_id, jsonb)
                .await?
            {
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

/// Uma linha do JSON montado na origem. Colunas `numeric` e `json`/`jsonb` chegam como texto (ver `expressao_linha`),
/// senão `numeric(20,6)` passaria por f64 no serde_json e perderia dígitos. Sem feature `arbitrary_precision`: ela
/// unificaria no binário web e quebraria a sessão (PostgresStore grava Value com rmp_serde).
fn linha_de_texto(tabela: &str, texto: &str) -> Result<Map<String, Value>, ErroBanco> {
    serde_json::from_str::<Map<String, Value>>(texto).map_err(|_| ErroBanco::CampoOrigemInvalido {
        tabela: tabela.to_owned(),
        campo: "json_build_object".to_owned(),
    })
}

/// Tabela de origem lida: linhas em JSON e as colunas `json`/`jsonb` que vieram como texto cru.
#[derive(Default)]
struct Lida {
    linhas: Vec<Map<String, Value>>,
    jsonb: Vec<String>,
}

/// Expressão `json_build_object(...)` com as colunas da tabela de origem, descobertas no `information_schema`.
/// Coluna `numeric` vai como `::text` (preserva os dígitos); `json`/`jsonb` também, como texto cru, e a lista delas
/// volta junto (o SQL do destino converte com `::jsonb`, ver `sql_inserir`); as demais, como `row_to_json` as escreveria.
/// Limite do Postgres: 100 argumentos por função, ou seja, até 50 colunas por tabela (medido no fixture: ≤ 20).
async fn expressao_linha(
    tx: &mut Transaction<'_, Postgres>,
    tabela: &str,
) -> Result<(String, Vec<String>), ErroBanco> {
    let colunas: Vec<(String, String)> = sqlx::query_as(
        "SELECT column_name::text, data_type::text FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position",
    )
    .bind(tabela)
    .fetch_all(&mut **tx)
    .await?;
    let mut pares: Vec<String> = Vec::with_capacity(colunas.len());
    let mut jsonb: Vec<String> = Vec::new();
    for (nome, tipo) in &colunas {
        // Nomes vêm do catálogo do Postgres (não de dado): aspas duplas e literal escapados por garantia.
        let chave = nome.replace('\'', "''");
        let ident = nome.replace('"', "\"\"");
        if tipo == "json" || tipo == "jsonb" {
            jsonb.push(nome.clone());
        }
        if tipo == "numeric" || tipo == "json" || tipo == "jsonb" {
            pares.push(format!("'{chave}', t.\"{ident}\"::text"));
        } else {
            pares.push(format!("'{chave}', t.\"{ident}\""));
        }
    }
    Ok((format!("json_build_object({})", pares.join(", ")), jsonb))
}

/// Impressão da origem: sha256 de `system_identifier` (cluster) e nome do banco. `pg_control_system()` é executável
/// pelo papel de leitura (medido em 2026-12-20 com papel sem privilégio: `has_function_privilege` = t). Só o hash sai.
async fn identidade_da_origem(origem: &PgPool) -> Result<String, ErroBanco> {
    Ok(sqlx::query_scalar(
        "SELECT encode(sha256(convert_to(system_identifier::text || ':' || current_database(), 'UTF8')), 'hex')
         FROM pg_control_system()",
    )
    .fetch_one(origem)
    .await?)
}

/// Lê cada tabela de origem em JSON (um objeto por linha), numa transação só de leitura.
async fn ler_origem(origem: &PgPool) -> Result<HashMap<&'static str, Lida>, ErroBanco> {
    // Transação de leitura: o Postgres recusa qualquer escrita nesta conexão, mesmo se o papel tiver permissão.
    let mut tx = origem
        .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await?;
    // RLS desligado: papel sem BYPASSRLS lendo tabela com RLS falha (42501) em vez de importar menos linhas em silêncio.
    // Exige credencial de origem sem RLS para as tabelas lidas ou com BYPASSRLS (ver ajuda de `banco importar`).
    sqlx::query("SET LOCAL row_security = off")
        .execute(&mut *tx)
        .await?;
    let nomes: Vec<String> = sqlx::query_scalar(
        "SELECT table_name::text FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1",
    )
    .fetch_all(&mut *tx)
    .await?;
    // Tabela ignorada nem é olhada. Mapeada: só a presença na lista importa (o total não é usado; a contagem do
    // relatório vem das linhas lidas). Sem destino: só existência (0/1), que basta para recusar.
    let mut presentes: Vec<String> = Vec::new();
    for nome in nomes.into_iter().filter(|nome| !ignorada(nome)) {
        if TABELAS.iter().any(|t| t.origem == nome.as_str()) {
            presentes.push(nome);
            continue;
        }
        let existe: i64 = sqlx::query_scalar(
            "SELECT (xpath('/row/c/text()', query_to_xml(format('SELECT (EXISTS (SELECT 1 FROM public.%I LIMIT 1))::int AS c', $1::text), false, true, '')))[1]::text::bigint",
        )
        .bind(&nome)
        .fetch_one(&mut *tx)
        .await?;
        if existe > 0 {
            return Err(ErroBanco::TabelaSemDestino(nome));
        }
    }
    let mut por_tabela = HashMap::new();
    for nome in &presentes {
        let Some(tabela) = TABELAS.iter().find(|t| t.origem == nome.as_str()) else {
            continue;
        };
        let (linha, jsonb) = expressao_linha(&mut tx, tabela.origem).await?;
        let sql = format!(
            "SELECT {linha}::text FROM public.{} AS t ORDER BY {}",
            tabela.origem, tabela.ordem
        );
        let textos: Vec<String> = sqlx::query_scalar(AssertSqlSafe(sql))
            .fetch_all(&mut *tx)
            .await?;
        let linhas = textos
            .iter()
            .map(|texto| linha_de_texto(tabela.origem, texto))
            .collect::<Result<Vec<_>, _>>()?;
        por_tabela.insert(tabela.origem, Lida { linhas, jsonb });
    }
    for tabela in TABELAS {
        if !presentes.iter().any(|nome| nome == tabela.origem) {
            return Err(ErroBanco::OrigemIncompleta(tabela.origem.to_owned()));
        }
    }
    tx.rollback().await?;
    Ok(por_tabela)
}

/// Identidade da origem (migração 0005): a primeira importação grava a impressão; outra origem neste destino recusa
/// antes de gravar. Destino com importação anterior e sem identidade também recusa (não dá para provar a origem).
async fn conferir_identidade_origem(
    tx: &mut Transaction<'_, Postgres>,
    origem: &PgPool,
) -> Result<(), ErroBanco> {
    let identidade = identidade_da_origem(origem).await?;
    let gravada: Option<String> =
        sqlx::query_scalar("SELECT identidade FROM app.importacao_identidade_origem WHERE id = 1")
            .fetch_optional(&mut **tx)
            .await?;
    if gravada.is_none() {
        let com_mapa: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM app.importacao_origem)")
                .fetch_one(&mut **tx)
                .await?;
        if com_mapa {
            return Err(ErroBanco::OrigemDiferente);
        }
        // ON CONFLICT: uma gravação concorrente vence; a releitura abaixo compara com o que ficou.
        sqlx::query(
            "INSERT INTO app.importacao_identidade_origem (id, identidade) VALUES (1, $1) ON CONFLICT (id) DO NOTHING",
        )
        .bind(&identidade)
        .execute(&mut **tx)
        .await?;
    }
    let gravada: String =
        sqlx::query_scalar("SELECT identidade FROM app.importacao_identidade_origem WHERE id = 1")
            .fetch_one(&mut **tx)
            .await?;
    if gravada != identidade {
        return Err(ErroBanco::OrigemDiferente);
    }
    Ok(())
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
    let linhas = ler_origem(origem).await?;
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
    conferir_identidade_origem(&mut tx, origem).await?;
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
    gravar_tudo(&mut imp, &mut tx, linhas).await?;
    conferir_numeros_de_versao_do_destino(&mut tx).await?;
    // As ações ver_tabela_atributos (0011), lancar_matricula (0026), criar_estudo e gerenciar_tipo_estudo (0029) não
    // vêm do Django; as funções reaplicam as concessões aos cargos importados de forma idempotente.
    conceder_permissoes_cargos_importados(&mut tx).await?;
    concluir(&mut tx, &mut imp).await?;
    tx.commit().await?;
    Ok(imp.rel)
}

/// Versão de camada não é importada (0 linhas medidas no Django), mas a transação de escrita não pode confirmar um
/// destino com número repetido na mesma camada: a regra vive no domínio (spec 023 R6; sem índice único novo na 0027).
async fn conferir_numeros_de_versao_do_destino(
    tx: &mut Transaction<'_, Postgres>,
) -> Result<(), ErroBanco> {
    let linhas: Vec<(i64, Option<i32>)> =
        sqlx::query_as("SELECT camada_id, numero FROM app.versao_camada ORDER BY camada_id, id")
            .fetch_all(&mut **tx)
            .await?;
    let mut usados: HashMap<i64, Vec<i32>> = HashMap::new();
    for (camada_id, numero) in linhas {
        let lista = usados.entry(camada_id).or_default();
        if !dominio::catalogo::numero_de_versao_disponivel(numero, lista) {
            return Err(ErroBanco::ValorOrigemInvalido {
                tabela: "versao_camada".to_owned(),
                campo: "numero".to_owned(),
            });
        }
        if let Some(numero) = numero {
            lista.push(numero);
        }
    }
    Ok(())
}

/// Reaplica ações de catálogo que não vêm do Django aos cargos gravados pela importação.
async fn conceder_permissoes_cargos_importados(
    tx: &mut Transaction<'_, Postgres>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT app.conceder_ver_tabela_atributos(), app.conceder_lancar_matricula(),
                app.conceder_criar_estudo_e_gerenciar_tipo_estudo()",
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Grava cada tabela de origem na ordem de `TABELAS` (pai antes de filho) e guarda a contagem no relatório.
async fn gravar_tudo(
    imp: &mut Importador<'_>,
    tx: &mut Transaction<'_, Postgres>,
    mut linhas: HashMap<&'static str, Lida>,
) -> Result<(), ErroBanco> {
    for tabela in TABELAS {
        let lida = linhas.remove(tabela.origem).unwrap_or_default();
        let contagem = imp.gravar(tx, tabela, &lida.linhas, &lida.jsonb).await?;
        imp.rel.tabelas.push(contagem);
    }
    Ok(())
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
    fn decimal_de_numeric_chega_ao_destino_com_o_mesmo_texto() {
        // Feliz: numeric(20,6) sai da origem como texto (`::text`) e chega ao Value com os dígitos inteiros.
        // Infeliz: texto que não é objeto JSON vira erro de campo, não zero nem valor truncado.
        // A prova de precisão de ponta a ponta é o teste com banco em tests/importar_paridade.rs.
        let origem = r#"{"faixa_minima":"12345678901234.123456","faixa_maxima":"-0.000001","n":7}"#;
        let linha = linha_de_texto("atributo_esperado", origem).unwrap();
        assert_eq!(
            linha.get("faixa_minima"),
            Some(&Value::String("12345678901234.123456".to_owned()))
        );
        assert_eq!(
            linha.get("faixa_maxima"),
            Some(&Value::String("-0.000001".to_owned()))
        );
        assert_eq!(linha.get("n"), Some(&Value::from(7)));
        let erro = linha_de_texto("atributo_esperado", "[1,2]").unwrap_err();
        assert!(matches!(erro, ErroBanco::CampoOrigemInvalido { .. }));
    }

    #[test]
    fn jsonb_vai_ao_sql_como_texto_e_nao_passa_por_value() {
        // Feliz: a coluna jsonb entra no SELECT como conversão do texto cru; as comuns seguem pelo populate.
        let sql = sql_inserir(
            "catalogo_atributo",
            &["nome".to_owned()],
            &["valor_padrao".to_owned()],
            true,
            "",
        );
        assert!(
            sql.contains("(($1::jsonb -> '__jsonb_texto') ->> 'valor_padrao')::jsonb"),
            "sql: {sql}"
        );
        assert!(
            sql.contains("SELECT nome, ((") && sql.ends_with("RETURNING id"),
            "sql: {sql}"
        );
        // Sem colunas jsonb, o SQL é o mesmo de antes: nada de conversão.
        let simples = sql_inserir("pessoa", &["nome".to_owned()], &[], false, "");
        assert!(!simples.contains("__jsonb_texto"), "sql: {simples}");
        assert!(
            simples.ends_with("ON CONFLICT DO NOTHING"),
            "sql: {simples}"
        );
    }

    #[test]
    fn detalhes_ausentes_ou_nulos_viram_vazio_e_tipo_errado_recusa() {
        // Feliz: ausente e nulo são objeto vazio; texto de objeto vira mapa.
        assert!(detalhes_da_origem(None).unwrap().is_empty());
        assert!(detalhes_da_origem(Some(&Value::Null)).unwrap().is_empty());
        let texto = Value::String(r#"{"pessoa_id": 7}"#.to_owned());
        assert_eq!(
            detalhes_da_origem(Some(&texto)).unwrap().get("pessoa_id"),
            Some(&Value::from(7))
        );
        // Infeliz: texto que não é objeto e valor que não é texto recusam como campo inválido.
        for ruim in [Value::String("[1]".to_owned()), Value::from(3)] {
            let erro = detalhes_da_origem(Some(&ruim)).unwrap_err();
            assert!(matches!(erro, ErroBanco::CampoOrigemInvalido { .. }));
        }
    }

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
    fn lista_compacta_separa_nome_igual_e_par_renomeado() {
        // Feliz: `a` é o mesmo nome nos dois lados; `a:b` vira (origem, destino).
        assert_eq!(par_da_lista("nome"), Some(("nome", "nome")));
        assert_eq!(
            par_da_lista("falhas_consecutivas:falhas_login"),
            Some(("falhas_consecutivas", "falhas_login"))
        );
        let lista: Vec<_> = pares("nome codigo:chave  fim").collect();
        assert_eq!(
            lista,
            vec![("nome", "nome"), ("codigo", "chave"), ("fim", "fim")]
        );
    }

    #[test]
    fn lista_compacta_recusa_token_malformado() {
        // Infeliz: token vazio, com parte vazia ou com mais de um `:` não vira par.
        for ruim in ["a:b:c", ":x", "x:", ":"] {
            assert_eq!(par_da_lista(ruim), None, "token {ruim:?}");
        }
        assert_eq!(pares("").count(), 0, "lista vazia não tem pares");
    }

    #[test]
    fn listas_de_tabelas_sao_validas_e_preservam_renomeados() {
        // Todo token de TABELAS (copias e fks) é um par válido: constante com erro quebra aqui.
        for t in TABELAS {
            for token in t.copias.split_whitespace().chain(t.fks.split_whitespace()) {
                assert!(
                    par_da_lista(token).is_some(),
                    "{}: token {token:?}",
                    t.origem
                );
            }
            // FK sempre é `coluna:tabela_pai`; sem `:` o nome do pai fica implícito e o teste não pega.
            for token in t.fks.split_whitespace() {
                assert!(token.contains(':'), "{}: fk {token:?} sem ':'", t.origem);
            }
        }
        let pessoa = TABELAS.iter().find(|t| t.origem == "pessoa").unwrap();
        assert!(pares(pessoa.copias).any(|p| p == ("falhas_consecutivas", "falhas_login")));
        let permissao = TABELAS.iter().find(|t| t.origem == "permissao").unwrap();
        assert!(pares(permissao.copias).any(|p| p == ("codigo", "chave")));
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

    #[test]
    fn fk_com_marcador_opcional_separa_o_pai() {
        // Feliz: `?` marca FK opcional e sai do nome da tabela-pai. Infeliz: sem `?` continua obrigatória.
        assert_eq!(fk_da_lista("pessoa?"), ("pessoa", true));
        assert_eq!(fk_da_lista("pessoa"), ("pessoa", false));
    }

    #[test]
    fn fks_sem_fk_no_django_sao_opcionais() {
        // Os *_por_id e *_id sem FK no Django (e anuláveis no destino) têm de estar marcados com `?`.
        let marcadas = |tabela_origem: &str| {
            let t = TABELAS.iter().find(|t| t.origem == tabela_origem).unwrap();
            pares(t.fks)
                .filter(|(_, pai)| pai.ends_with('?'))
                .map(|(coluna, _)| coluna)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            marcadas("evento_auditoria"),
            vec!["pessoa_id", "empresa_id", "fazenda_id", "sub_area_id"]
        );
        assert_eq!(marcadas("catalogo_regra"), vec!["criado_por_id"]);
        assert_eq!(marcadas("catalogo_marca_atributo"), vec!["definida_por_id"]);
        assert_eq!(marcadas("catalogo_esquema_camada"), vec!["criado_por_id"]);
        // categoria_dado: `arquivada_por_id` é obrigatória. Órfão recusa com ReferenciaSemDestino (nomeia a tabela),
        // em vez de virar NULL com `arquivada_em` copiado e quebrar o CHECK categoria_dado_arquivamento_coerente (0003).
        assert!(marcadas("categoria_dado").is_empty());
        // Com FK no Django, a obrigatoriedade continua: `concedida_por_id` não é opcional.
        let concessao = TABELAS.iter().find(|t| t.origem == "concessao").unwrap();
        assert!(pares(concessao.fks).all(|(_, pai)| !pai.ends_with('?')));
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
