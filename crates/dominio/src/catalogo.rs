//! Regras puras do catálogo mínimo, atributos e alertas (spec 020, R5/R6/R8/R10; 027 R10/R13).

pub const SEM_INFORMACAO: &str = "Sem informação";
pub const SEM_DADOS: &str = "Sem dados";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErroOrigem {
    OrigemDesconhecida,
    EstimativaSemMetodo,
}

/// Rótulo de origem exibido na ficha; derivado nunca se rotula como medição (D158, R8).
pub fn rotulo_origem(origem: &str) -> Option<&'static str> {
    match origem {
        "medicao" => Some("Medição de campo"),
        "estimativa" => Some("Estimativa"),
        _ => None,
    }
}

/// Valida a origem e exige método em estimativa (AGENTS.md §Código; `ficha.py:41-42`).
pub fn validar_origem_metodo(
    origem: &str,
    metodo: Option<&str>,
) -> Result<&'static str, ErroOrigem> {
    let rotulo = rotulo_origem(origem).ok_or(ErroOrigem::OrigemDesconhecida)?;
    if origem == "estimativa" && !metodo.is_some_and(|texto| !texto.trim().is_empty()) {
        return Err(ErroOrigem::EstimativaSemMetodo);
    }
    Ok(rotulo)
}

/// R8: "Estimativa" exige unidade, fonte, data e método presentes; sem eles o rótulo vira
/// ausência ("Sem informação"), nunca "Medição de campo" (plan.md §"Raster, tiles e buscas").
/// Na exibição a estimativa incompleta não derruba a camada; a recusa explícita de método
/// continua em `validar_origem_metodo` para seed e escrita (T3.1).
pub fn origem_para_exibicao(
    origem: &str,
    metodo: Option<&str>,
    unidade: Option<&str>,
    fonte: Option<&str>,
    data: Option<&str>,
) -> Result<&'static str, ErroOrigem> {
    let rotulo = rotulo_origem(origem).ok_or(ErroOrigem::OrigemDesconhecida)?;
    if origem == "estimativa"
        && [metodo, unidade, fonte, data]
            .iter()
            .any(|campo| !campo.is_some_and(|texto| !texto.trim().is_empty()))
    {
        return Ok(SEM_INFORMACAO);
    }
    Ok(rotulo)
}

pub fn texto_ou_ausente(valor: Option<&str>) -> String {
    match valor.map(str::trim) {
        Some(texto) if !texto.is_empty() => texto.to_owned(),
        _ => SEM_INFORMACAO.to_owned(),
    }
}

/// Item ausente em lista/indicador nunca vira zero (R5, R16; D102 A4).
pub fn valor_ou_sem_dados(valor: Option<&str>) -> String {
    match valor {
        Some(texto) if !texto.is_empty() => texto.to_owned(),
        _ => SEM_DADOS.to_owned(),
    }
}

pub fn valor_exibido(valor: Option<&str>, unidade: Option<&str>) -> String {
    let Some(valor) = valor.map(str::trim).filter(|texto| !texto.is_empty()) else {
        return SEM_INFORMACAO.to_owned();
    };
    match unidade.map(str::trim).filter(|texto| !texto.is_empty()) {
        Some(unidade) => format!("{valor} {unidade}"),
        None => valor.to_owned(),
    }
}

pub fn situacao_exibida(situacao: Option<&str>) -> String {
    let Some(situacao) = situacao.filter(|texto| !texto.trim().is_empty()) else {
        return SEM_INFORMACAO.to_owned();
    };
    // Selo da ficha (R8, D189/D130): só o estado vigente vira "Ativo"; substituída e arquivada, "Inativo".
    // Estado em análise não entra nesse mapa e segue como texto próprio, nunca como Ativo.
    match situacao.trim().to_lowercase().as_str() {
        "vigente" => return "Ativo".to_owned(),
        "substituída" | "substituida" | "arquivada" => return "Inativo".to_owned(),
        _ => {}
    }
    let mut caracteres = situacao.trim().chars();
    let Some(primeiro) = caracteres.next() else {
        return SEM_INFORMACAO.to_owned();
    };
    let resto: String = caracteres.flat_map(char::to_lowercase).collect();
    format!("{}{resto}", primeiro.to_uppercase())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PerfilBase {
    Administrador,
    Curador,
    Tecnico,
    Usuario,
}

impl PerfilBase {
    pub fn de_texto(texto: &str) -> Option<Self> {
        match texto {
            "administrador" => Some(Self::Administrador),
            "curador" => Some(Self::Curador),
            "tecnico" => Some(Self::Tecnico),
            "usuario" => Some(Self::Usuario),
            _ => None,
        }
    }

    pub fn prioridade(self) -> u8 {
        match self {
            Self::Usuario => 1,
            Self::Tecnico => 2,
            Self::Curador => 3,
            Self::Administrador => 4,
        }
    }

    pub fn le_restrito_sempre(self) -> bool {
        matches!(self, Self::Administrador | Self::Curador)
    }
}

/// Regra única do atributo restrito/oculto (027 R10, D158, D187, D200): oculto é igual a restrito.
/// Administrador e Curador leem sempre; Técnico e Usuário só com a categoria efetiva do atributo.
/// Perfil desconhecido ou categoria exigida ausente nega por padrão.
pub fn atributo_visivel(
    perfil: PerfilBase,
    categorias: &[String],
    restrito: bool,
    oculto: bool,
    categoria_exigida: Option<&str>,
) -> bool {
    if !restrito && !oculto {
        return true;
    }
    if perfil.le_restrito_sempre() {
        return true;
    }
    match categoria_exigida.filter(|texto| !texto.is_empty()) {
        Some(categoria) => categorias.iter().any(|efetiva| efetiva == categoria),
        None => false,
    }
}

/// Regra única de visibilidade do alerta (027 R13, D156, D167): leitura para quem tem acesso ao
/// estudo; detalhe técnico só para quem enviou. Valor desconhecido nega por padrão.
pub fn alerta_visivel(visibilidade: &str, autor_envio_pessoa_id: i64, pessoa_id: i64) -> bool {
    match visibilidade {
        "leitura" => true,
        "detalhe_tecnico" => autor_envio_pessoa_id == pessoa_id,
        _ => false,
    }
}

/// Valores fechados de geometria das camadas esperadas (servidor/catalogo/models.py GEOMETRIAS).
pub const GEOMETRIAS_CONHECIDAS: [&str; 4] = ["ponto", "linha", "poligono", "raster"];

/// Valores fechados de obrigatoriedade (servidor/catalogo/models.py OBRIGATORIEDADES).
pub fn obrigatoriedade_conhecida(valor: &str) -> bool {
    matches!(valor, "obrigatoria" | "opcional" | "quando_aplicavel")
}

/// Lista de geometrias aceitas: não vazia e só valores conhecidos.
pub fn geometrias_conhecidas(geometrias: &[String]) -> bool {
    !geometrias.is_empty()
        && geometrias
            .iter()
            .all(|geometria| GEOMETRIAS_CONHECIDAS.contains(&geometria.as_str()))
}

/// Regra da camada esperada (spec 024 R2) no servidor/domínio, sem CHECK em coluna de tabela existente (spec 009 R4 e R5).
pub fn camada_esperada_valida(geometrias: &[String], obrigatoriedade: &str) -> bool {
    geometrias_conhecidas(geometrias) && obrigatoriedade_conhecida(obrigatoriedade)
}

/// Nome de estudo único entre os ativos da fazenda, sem diferenciar maiúscula (spec 024 R5), no servidor/domínio:
/// migração aditiva não cria índice único novo em tabela existente (spec 009 R4 e R5).
pub fn nome_de_estudo_disponivel(nome: &str, ativos_na_fazenda: &[String]) -> bool {
    let normalizado = nome.trim().to_lowercase();
    !normalizado.is_empty()
        && !ativos_na_fazenda
            .iter()
            .any(|outro| outro.trim().to_lowercase() == normalizado)
}

/// Número de versão único por camada (spec 023 R6), no servidor/domínio sem índice único novo em tabela existente:
/// None (versão antiga sem número) nunca conflita; Some precisa ser positivo e ainda não usado na mesma camada.
pub fn numero_de_versao_disponivel(numero: Option<i32>, usados_na_camada: &[i32]) -> bool {
    match numero {
        None => true,
        Some(valor) => valor >= 1 && !usados_na_camada.contains(&valor),
    }
}

/// Regra do envio de camada (spec 014 R7; spec 024 R7): camada informada exige camada esperada.
/// Validada no servidor, não por CHECK na 0029: `app.envio_camada` já existe e migração aditiva não estreita tabela.
pub fn camada_do_envio_valida(camada_id: Option<i64>, camada_esperada_id: Option<i64>) -> bool {
    camada_id.is_none() || camada_esperada_id.is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimativa_exige_metodo_e_rotulo_nunca_vira_medicao() {
        assert_eq!(
            validar_origem_metodo("medicao", None),
            Ok("Medição de campo")
        );
        assert_eq!(
            validar_origem_metodo("estimativa", Some("Interpolação sintética")),
            Ok("Estimativa")
        );
        for metodo in [None, Some(""), Some("   ")] {
            assert_eq!(
                validar_origem_metodo("estimativa", metodo),
                Err(ErroOrigem::EstimativaSemMetodo)
            );
        }
        assert_eq!(
            validar_origem_metodo("campo", Some("x")),
            Err(ErroOrigem::OrigemDesconhecida)
        );
    }

    #[test]
    fn estimativa_sem_os_quatro_campos_de_rastreabilidade_vira_ausencia() {
        assert_eq!(
            origem_para_exibicao(
                "estimativa",
                Some("Interpolação"),
                Some("%"),
                Some("Fonte"),
                Some("15/01/2026")
            ),
            Ok("Estimativa")
        );
        assert_eq!(
            origem_para_exibicao("medicao", None, None, None, None),
            Ok("Medição de campo")
        );
        for (metodo, unidade, fonte, data) in [
            (
                Some("Interpolação"),
                None,
                Some("Fonte"),
                Some("15/01/2026"),
            ),
            (
                Some("Interpolação"),
                Some("%"),
                Some("   "),
                Some("15/01/2026"),
            ),
            (Some("Interpolação"), Some("%"), Some("Fonte"), None),
            (None, Some("%"), Some("Fonte"), Some("15/01/2026")),
        ] {
            assert_eq!(
                origem_para_exibicao("estimativa", metodo, unidade, fonte, data),
                Ok(SEM_INFORMACAO),
                "estimativa incompleta não pode receber rótulo Estimativa"
            );
        }
        assert_eq!(
            origem_para_exibicao("campo", None, None, None, None),
            Err(ErroOrigem::OrigemDesconhecida)
        );
    }

    #[test]
    fn ausente_nao_vira_zero_em_ficha_e_indicador() {
        assert_eq!(valor_exibido(None, Some("ha")), "Sem informação");
        assert_eq!(valor_exibido(Some(""), Some("ha")), "Sem informação");
        assert_eq!(valor_exibido(Some("   "), Some("ha")), "Sem informação");
        assert_eq!(valor_exibido(Some("0"), Some("ha")), "0 ha");
        assert_eq!(valor_exibido(Some(" 0 "), Some(" ha ")), "0 ha");
        assert_eq!(
            valor_exibido(Some(" 32 "), Some(" % ")),
            "32 %",
            "espaços ao redor são normalizados em valor e unidade válidos"
        );
        assert_eq!(
            valor_exibido(Some("32"), Some("   ")),
            "32",
            "unidade em branco é omitida"
        );
        assert_eq!(valor_exibido(Some("32"), Some("")), "32");
        assert_eq!(valor_ou_sem_dados(None), "Sem dados");
        assert_eq!(valor_ou_sem_dados(Some("0")), "0");
        assert_eq!(situacao_exibida(Some("em análise")), "Em análise");
        assert_eq!(situacao_exibida(None), "Sem informação");
        assert_eq!(situacao_exibida(Some("vigente")), "Ativo");
        assert_eq!(situacao_exibida(Some(" Vigente ")), "Ativo");
        assert_eq!(situacao_exibida(Some("substituída")), "Inativo");
        assert_eq!(situacao_exibida(Some("substituida")), "Inativo");
        assert_eq!(situacao_exibida(Some("arquivada")), "Inativo");
        assert_ne!(situacao_exibida(Some("em análise")), "Ativo");
    }

    #[test]
    fn atributo_restrito_e_oculto_tem_a_mesma_regra_por_perfil_e_categoria() {
        let com_categoria = vec!["pesquisa".to_owned()];
        let sem_categoria: Vec<String> = Vec::new();
        for (perfil, categorias, esperado) in [
            (PerfilBase::Administrador, &sem_categoria, true),
            (PerfilBase::Curador, &sem_categoria, true),
            (PerfilBase::Tecnico, &com_categoria, true),
            (PerfilBase::Usuario, &com_categoria, true),
            (PerfilBase::Tecnico, &sem_categoria, false),
            (PerfilBase::Usuario, &sem_categoria, false),
        ] {
            assert_eq!(
                atributo_visivel(perfil, categorias, true, false, Some("pesquisa")),
                esperado,
                "restrito {perfil:?}"
            );
            assert_eq!(
                atributo_visivel(perfil, categorias, false, true, Some("pesquisa")),
                esperado,
                "oculto {perfil:?}"
            );
            assert!(atributo_visivel(perfil, categorias, false, false, None));
        }
        assert!(!atributo_visivel(
            PerfilBase::Tecnico,
            &com_categoria,
            true,
            false,
            None
        ));
        assert!(!atributo_visivel(
            PerfilBase::Tecnico,
            &com_categoria,
            true,
            false,
            Some("outra")
        ));
    }

    #[test]
    fn visibilidade_de_alerta_e_unica_para_leitura_e_detalhe_tecnico() {
        assert!(alerta_visivel("leitura", 7, 9));
        assert!(alerta_visivel("detalhe_tecnico", 7, 7));
        assert!(!alerta_visivel("detalhe_tecnico", 7, 9));
        assert!(!alerta_visivel("desconhecida", 7, 7));
    }

    #[test]
    fn envio_com_camada_exige_camada_esperada() {
        assert!(!camada_do_envio_valida(Some(42), None));
        assert!(camada_do_envio_valida(None, None));
        assert!(camada_do_envio_valida(None, Some(7)));
        assert!(camada_do_envio_valida(Some(42), Some(7)));
    }

    #[test]
    fn camada_esperada_recusa_geometria_e_obrigatoriedade_fora_da_lista() {
        let validas = vec!["ponto".to_owned(), "raster".to_owned()];
        assert!(camada_esperada_valida(&validas, "quando_aplicavel"));
        assert!(camada_esperada_valida(&validas, "obrigatoria"));
        for (geometrias, obrigatoriedade) in [
            (vec!["ponto".to_owned(), "xyz".to_owned()], "obrigatoria"),
            (vec![], "obrigatoria"),
            (vec!["ponto".to_owned()], "talvez"),
        ] {
            assert!(
                !camada_esperada_valida(&geometrias, obrigatoriedade),
                "devia recusar {geometrias:?} / {obrigatoriedade}"
            );
        }
    }

    #[test]
    fn nome_de_estudo_unico_sem_caixa_entre_ativos_da_fazenda() {
        let ativos = vec!["Estudo Sintetico".to_owned(), "Outro".to_owned()];
        assert!(!nome_de_estudo_disponivel("estudo sintetico", &ativos));
        assert!(!nome_de_estudo_disponivel(" ESTUDO SINTETICO ", &ativos));
        assert!(nome_de_estudo_disponivel("Estudo Novo", &ativos));
        assert!(!nome_de_estudo_disponivel("", &ativos));
        assert!(!nome_de_estudo_disponivel("   ", &ativos));
    }

    #[test]
    fn numero_de_versao_unico_por_camada_sem_conflito_para_ausente() {
        assert!(numero_de_versao_disponivel(None, &[1, 2]));
        assert!(numero_de_versao_disponivel(Some(3), &[1, 2]));
        assert!(!numero_de_versao_disponivel(Some(1), &[1, 2]));
        assert!(!numero_de_versao_disponivel(Some(0), &[1, 2]));
        assert!(numero_de_versao_disponivel(Some(1), &[2]));
    }
}
