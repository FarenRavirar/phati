"""Serviço único de auditoria (R16): toda ação administrativa relevante chama `auditar()` na mesma transação da ação."""

from comum.models import EventoAuditoria

# Ações auditadas (R16). Uma lista fechada: nome novo é decisão consciente, e o teste confere o uso.
ACOES = frozenset({
    'empresa_criada', 'fazenda_criada', 'sub_area_criada', 'pessoa_criada',
    'concessao_criada', 'concessao_revogada', 'titularidade_transferida',
    'redefinicao_pedida', 'redefinicao_confirmada', 'conta_bloqueada', 'acesso_reutilizado',
    'cargo_alterado', 'convite_criado', 'convite_aceito', 'convite_recusado', 'convite_cancelado',
    'empresa_renomeada', 'fazenda_renomeada', 'sub_area_renomeada', 'territorio_arquivado', 'territorio_desarquivado',
    'nivel_definido', 'pacote_gerado', 'auditoria_consultada', 'dados_exportados',
    # Catálogo de camadas (008 R14): nunca leva valor de atributo nem dado pessoal no detalhe.
    'camada_publicada', 'sistema_confirmado', 'no_trocado', 'atributo_ocultado',
    # Estudos por fazenda (014 R10): tipo de estudo, camada esperada e estudo, com o desarquivar em ação própria.
    'tipo_estudo_criado', 'tipo_estudo_alterado', 'tipo_estudo_arquivado', 'tipo_estudo_desarquivado',
    'camada_esperada_criada', 'camada_esperada_alterada', 'camada_esperada_arquivada', 'camada_esperada_desarquivada',
    'estudo_criado', 'estudo_alterado', 'estudo_arquivado', 'estudo_desarquivado',
    # Revisão de estudo (015 R17): detalhe só com ids, número, nome e edição; nunca justificativa nem valor de atributo.
    'revisao_aberta', 'revisao_alterada', 'revisao_item_retirado', 'revisao_tornada_vigente', 'revisao_recusada',
    'revisao_conferida',
    # Anexos de fazenda (016 R3, R7, R9, R16, R24): nunca nome original, URL, hash, conteúdo nem segredo no detalhe.
    'documento_enviado', 'documento_baixado', 'documento_arquivado', 'documento_desarquivado', 'documento_validade_alterada',
    'documento_categoria_criada', 'documento_categoria_alterada', 'documento_categoria_arquivada',
    'documento_categoria_desarquivada', 'documento_eliminado', 'cota_armazenamento_alterada',
    # Categoria de dado (spec 016, decisão de 2026-12-08): só o id no detalhe, como a de documento.
    'categoria_dado_criada', 'categoria_dado_alterada', 'categoria_dado_arquivada', 'categoria_dado_desarquivada',
    # Esquema, regras, validação e atributo (017 R42): só ids, tipo, versão e contagem; nunca valor de atributo.
    'esquema_alterado', 'regra_alterada', 'validacao_executada', 'excecao_registrada', 'quadro_alterado',
    'certificacao_registrada', 'cruzamento_executado', 'atributo_proposto', 'atributo_validado', 'atributo_recusado',
    'lote_proposto', 'lote_decidido', 'mapeamento_salvo', 'restricao_alterada', 'rotulo_alterado',
    'data_referencia_alterada',
})

# Chaves que cada ação pode gravar no detalhe. Chave fora da lista é descartada antes de gravar, então valor de atributo
# e CPF não chegam ao banco mesmo que o chamador os passe. Ação sem entrada nesta tabela grava detalhe vazio (fail-closed,
# 017 R42 e ALTO-7; antes gravava o que recebia). As entradas que vêm depois de `cota_armazenamento_alterada` listam
# exatamente as chaves que cada chamada já gravava (medido: grep de `auditar(` fora de testes), para não apagar detalhe
# existente. As da 017 (R42) são propostas e se confirmam quando o serviço delas existir (T1.x, T2.x, T4.x, T7.x).
CAMPOS_PERMITIDOS = {
    'camada_publicada': frozenset({'nome_camada', 'versao'}),
    'sistema_confirmado': frozenset({'camada', 'versao', 'sistema'}),
    'no_trocado': frozenset({'camada', 'versao', 'quantidade'}),
    'atributo_ocultado': frozenset({'nome_atributo', 'versao', 'camada'}),
    # 014 R10: só ids, sigla, nome e o identificador do ato; nunca valor de atributo nem dado pessoal.
    'tipo_estudo_criado': frozenset({'tema_id', 'nome'}),
    'tipo_estudo_alterado': frozenset({'tema_id', 'nome', 'nome_antigo'}),
    'tipo_estudo_arquivado': frozenset({'tema_id', 'nome', 'arquivamento'}),
    'tipo_estudo_desarquivado': frozenset({'tema_id', 'nome'}),
    'camada_esperada_criada': frozenset({'camada_esperada_id', 'tema_id', 'sigla', 'nome'}),
    'camada_esperada_alterada': frozenset({'camada_esperada_id', 'tema_id', 'sigla', 'nome'}),
    'camada_esperada_arquivada': frozenset({'camada_esperada_id', 'tema_id', 'sigla', 'nome', 'arquivamento'}),
    'camada_esperada_desarquivada': frozenset({'camada_esperada_id', 'tema_id', 'sigla', 'nome'}),
    'estudo_criado': frozenset({'estudo_id', 'fazenda_id', 'tema_id', 'nome'}),
    'estudo_alterado': frozenset({'estudo_id', 'fazenda_id', 'nome', 'nome_antigo'}),
    'estudo_arquivado': frozenset({'estudo_id', 'fazenda_id', 'nome', 'arquivamento'}),
    'estudo_desarquivado': frozenset({'estudo_id', 'fazenda_id', 'nome'}),
    # 015 R17: justificativa e resumo ficam na revisão, nunca no evento.
    'revisao_aberta': frozenset({'estudo_id', 'fazenda_id', 'numero', 'nome', 'base_numero', 'precedente_numero'}),
    'revisao_alterada': frozenset({'estudo_id', 'numero', 'edicao'}),
    'revisao_item_retirado': frozenset({'estudo_id', 'numero', 'camada', 'nome'}),
    'revisao_tornada_vigente': frozenset({'estudo_id', 'numero', 'numero_substituida'}),
    'revisao_recusada': frozenset({'estudo_id', 'numero'}),
    'revisao_conferida': frozenset({'estudo_id', 'numero', 'edicao_conferida'}),
    # 016 R16: `tamanho_bytes` mede a demanda real; o detalhe nunca leva nome original, URL, hash ou conteúdo.
    # 016 R16/R29: `origem` diz arquivo ou link; `link_url` nunca entra no evento (URL do Drive fica fora da auditoria).
    'documento_enviado': frozenset({'documento_id', 'fazenda_id', 'estudo_id', 'revisao_id', 'categoria_documento_id',
                                    'categoria_dado_id', 'origem', 'tamanho_bytes', 'formato'}),
    'documento_baixado': frozenset({'documento_id', 'origem', 'tamanho_bytes'}),
    'documento_arquivado': frozenset({'documento_id', 'categoria_documento_id'}),
    'documento_desarquivado': frozenset({'documento_id', 'categoria_documento_id'}),
    'documento_validade_alterada': frozenset({'documento_id'}),
    'documento_categoria_criada': frozenset({'categoria_documento_id'}),
    'documento_categoria_alterada': frozenset({'categoria_documento_id'}),
    'documento_categoria_arquivada': frozenset({'categoria_documento_id'}),
    'documento_categoria_desarquivada': frozenset({'categoria_documento_id'}),
    'categoria_dado_criada': frozenset({'categoria_dado_id'}),
    'categoria_dado_alterada': frozenset({'categoria_dado_id'}),
    'categoria_dado_arquivada': frozenset({'categoria_dado_id'}),
    'categoria_dado_desarquivada': frozenset({'categoria_dado_id'}),
    'documento_eliminado': frozenset({'documento_id', 'justificativa'}),
    # 016 R24: valores em bytes; nulo = sem limite (nunca zero).
    'cota_armazenamento_alterada': frozenset({'fazenda_id', 'cota_anterior_bytes', 'cota_nova_bytes'}),
    # Ações anteriores à 017 que já gravavam detalhe (chaves medidas em `auditar(...)`, fora de testes).
    'concessao_criada': frozenset({'pessoa_id', 'cargo_id', 'fazenda_id', 'sub_area_id'}),
    'concessao_revogada': frozenset({'pessoa_id'}),
    'titularidade_transferida': frozenset({'de', 'para', 'pessoa_id', 'justificativa'}),
    'conta_bloqueada': frozenset({'segundos'}),
    'cargo_alterado': frozenset({'nome', 'base', 'permissoes'}),
    'convite_criado': frozenset({'pessoa_id', 'cargo_id', 'reenvio'}),
    'convite_aceito': frozenset({'concessao_id', 'pessoa_id'}),
    'convite_recusado': frozenset({'pessoa_id'}),
    'convite_cancelado': frozenset({'pessoa_id', 'substituido'}),
    'empresa_renomeada': frozenset({'nome_antigo', 'nome_novo'}),
    # `municipio_*` só sai quando a edição muda o município (territorio/cadastro.py, `_renomear`).
    'fazenda_renomeada': frozenset({'nome_antigo', 'nome_novo', 'municipio_antigo', 'municipio_novo'}),
    'sub_area_renomeada': frozenset({'nome_antigo', 'nome_novo'}),
    'territorio_arquivado': frozenset({'arquivamento', 'convites_invalidados'}),
    'territorio_desarquivado': frozenset({'arquivamento'}),
    'nivel_definido': frozenset({'nivel', 'nome_antigo', 'nome_novo'}),
    'pacote_gerado': frozenset({'versao', 'origem', 'usuario_so'}),
    'auditoria_consultada': frozenset({'desde', 'ate', 'acao', 'pessoa_id', 'alvo_pessoa_id', 'empresa_id'}),
    'dados_exportados': frozenset({'quantidade', 'formato', 'tipo'}),
    # 017 R42 (propostas): ids, tipo, versão e contagem, nunca valor de atributo.
    'esquema_alterado': frozenset({'esquema_id', 'versao', 'contagem'}),
    'regra_alterada': frozenset({'regra_id', 'tipo', 'versao'}),
    'validacao_executada': frozenset({'execucao_id', 'versao', 'contagem'}),
    # 017 T2.8: `tipo` é a severidade do resultado (alerta_de_regra ou erro_grave); sem texto de justificativa nem valor.
    'excecao_registrada': frozenset({'excecao_id', 'tipo', 'resultado_id'}),
    'quadro_alterado': frozenset({'estudo_id', 'versao', 'contagem'}),
    'certificacao_registrada': frozenset({'certificacao_id', 'sistema'}),
    'cruzamento_executado': frozenset({'cruzamento_id', 'sistema', 'contagem'}),
    'atributo_proposto': frozenset({'feicao_id', 'atributo_id', 'versao'}),
    'atributo_validado': frozenset({'feicao_id', 'atributo_id', 'versao'}),
    'atributo_recusado': frozenset({'feicao_id', 'atributo_id', 'versao'}),
    'lote_proposto': frozenset({'lote_id', 'contagem'}),
    # Decisão em lote (achado 9): quantos foram decididos e quais itens ficaram em conflito (ids de proposta, sem valor).
    'lote_decidido': frozenset({'lote_id', 'contagem', 'conflitos', 'ids_em_conflito'}),
    'mapeamento_salvo': frozenset({'camada_esperada_id', 'versao', 'contagem'}),
    'restricao_alterada': frozenset({'camada_esperada_id', 'categoria_dado_id'}),
    'rotulo_alterado': frozenset({'camada_esperada_id', 'atributo_id'}),
    'data_referencia_alterada': frozenset({'revisao_id', 'numero'}),
}


def _lugar_do_alvo(alvo):
    """(fazenda_id, sub_area_id) do lugar que o alvo ocupa (012 R28). Tipo sem lugar (empresa, pessoa, cargo, nível) dá
    (None, None): o evento fica no escopo de empresa. Único ponto que deriva o lugar; os chamadores só passam o alvo."""
    tipo = type(alvo).__name__
    if tipo == 'Fazenda':
        return alvo.pk, None
    if tipo == 'SubArea':
        return alvo.fazenda_id, alvo.pk
    if tipo in ('Concessao', 'Convite', 'VersaoCamada', 'Estudo', 'RevisaoEstudo'):
        return alvo.fazenda_id, getattr(alvo, 'sub_area_id', None)
    if tipo in ('Documento', 'CotaArmazenamento'):  # 016: lugar da fazenda, sem sub-área
        return alvo.fazenda_id, None
    if tipo in ('CertificacaoFundiaria', 'CruzamentoGeometria', 'QuadroAreas'):  # 017 fases 4 e 5 (R42): lugar da fazenda, sem sub-área
        return alvo.fazenda_id, None
    if tipo == 'PropostaAtributo':  # 017 fase 7a (R42, R36): a proposta é da fazenda da feição, sem sub-área no evento
        return alvo.fazenda_id, None
    if tipo == 'LoteEdicao':  # 017 fase 7b (R42, R47): o lote é da fazenda, sem sub-área no evento
        return alvo.fazenda_id, None
    return None, None


def auditar(acao, pessoa=None, alvo=None, empresa_id=None, detalhes=None):
    """Grava o evento. `alvo` é o objeto afetado (tipo, id e lugar viram colunas); `detalhes` só com dado não secreto.

    Chame dentro da `transaction.atomic()` da ação: o evento e a ação valem juntos ou nenhum dos dois.
    """
    if acao not in ACOES:
        raise ValueError(f'Ação de auditoria desconhecida: {acao}')
    # Fail-closed (017 R42, ALTO-7): ação sem entrada em CAMPOS_PERMITIDOS grava detalhe vazio.
    permitidos = CAMPOS_PERMITIDOS.get(acao, frozenset())
    detalhes = {chave: valor for chave, valor in (detalhes or {}).items() if chave in permitidos}
    fazenda_id, sub_area_id = _lugar_do_alvo(alvo)
    return EventoAuditoria.objects.create(
        pessoa_id=pessoa.pk if pessoa is not None else None,
        acao=acao,
        alvo_tipo=type(alvo).__name__ if alvo is not None else '',
        alvo_id=alvo.pk if alvo is not None else None,
        empresa_id=empresa_id,
        fazenda_id=fazenda_id,
        sub_area_id=sub_area_id,
        detalhes=detalhes,
    )
