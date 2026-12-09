"""Rótulo e resumo em português de cada ação auditada (005 R5): o único lugar que dá texto ao registro.

O resumo recebe só os `detalhes` do evento e devolve uma frase curta; nunca o JSON cru e nunca CPF, e-mail, senha nem
token (R4). Ação de `ACOES` sem linha aqui reprova `test_auditoria_rotulos.py`; ação desconhecida, num registro
antigo, cai em `rotulo_e_resumo` com o nome da ação e resumo vazio.
"""

from datetime import datetime

from comum.auditoria import ACOES

_SEM_RESUMO = ''
# Filtros que `auditoria_consultada` guarda e a tela repete: só estas chaves, e `acao` só se for nome de `ACOES`.
_FILTROS = ('desde', 'ate', 'acao', 'pessoa_id', 'alvo_pessoa_id', 'empresa_id')


def _vazio(_):
    return _SEM_RESUMO


def _valor(detalhes, chave):
    """Texto do campo, ou vazio se ausente: dado ausente não vira zero nem 'None' na tela."""
    valor = detalhes.get(chave)
    return '' if valor is None else str(valor)


def _renomeado(detalhes):
    return f'De "{_valor(detalhes, "nome_antigo")}" para "{_valor(detalhes, "nome_novo")}".'


def _municipio(valor):
    """Município entre aspas; vazio é dado ausente, então 'Sem dados' sem aspas (não é um nome)."""
    return f'"{valor}"' if valor else 'Sem dados'


def _fazenda_editada(detalhes):
    """Evento da edição da fazenda (`fazenda_renomeada`): nome e município só aparecem se mudaram; sem mudança, 'Sem alteração.'."""
    partes = []
    if _valor(detalhes, 'nome_antigo') != _valor(detalhes, 'nome_novo'):
        partes.append(_renomeado(detalhes))
    antigo, novo = _valor(detalhes, 'municipio_antigo'), _valor(detalhes, 'municipio_novo')
    if 'municipio_novo' in detalhes and antigo != novo:
        partes.append(f'Município de {_municipio(antigo)} para {_municipio(novo)}.')
    return ' '.join(partes) or 'Sem alteração.'


def _nivel(detalhes):
    nivel, antigo, novo = _valor(detalhes, 'nivel'), _valor(detalhes, 'nome_antigo'), _valor(detalhes, 'nome_novo')
    if antigo and novo:
        return f'Nível {nivel}: de "{antigo}" para "{novo}".'
    if novo:
        return f'Nível {nivel} definido como "{novo}".'
    return f'Nível {nivel} removido (era "{antigo}").'


def _atributo_ocultado(detalhes):
    # R14: só o nome do atributo; o valor e qualquer dado pessoal que estejam no detalhe não aparecem.
    return f'Atributo "{_valor(detalhes, "nome_atributo")}" ocultado.'


def _camada_publicada(detalhes):
    return f'Camada "{_valor(detalhes, "nome_camada")}", versão {_valor(detalhes, "versao")}, em análise.'


def _tipo_de_estudo(detalhes):
    return f'Tipo de estudo "{_valor(detalhes, "nome")}".'


def _tipo_de_estudo_alterado(detalhes):
    antigo, novo = _valor(detalhes, 'nome_antigo'), _valor(detalhes, 'nome')
    return f'De "{antigo}" para "{novo}".' if antigo and antigo != novo else _tipo_de_estudo(detalhes)


def _camada_esperada(detalhes):
    sigla, nome = _valor(detalhes, 'sigla'), _valor(detalhes, 'nome')
    return f'Camada esperada "{sigla} · {nome}".' if sigla else f'Camada esperada "{nome}".'


def _estudo(detalhes):
    return f'Estudo "{_valor(detalhes, "nome")}".'


def _estudo_alterado(detalhes):
    antigo, novo = _valor(detalhes, 'nome_antigo'), _valor(detalhes, 'nome')
    return f'De "{antigo}" para "{novo}".' if antigo and antigo != novo else _estudo(detalhes)


def _revisao_aberta(detalhes):
    return f'Revisão {_valor(detalhes, "numero")} do estudo "{_valor(detalhes, "nome")}".'


def _revisao_alterada(detalhes):
    return f'Revisão {_valor(detalhes, "numero")}, edição {_valor(detalhes, "edicao")}.'


def _revisao_item_retirado(detalhes):
    return f'Camada "{_valor(detalhes, "nome")}" retirada da revisão {_valor(detalhes, "numero")}.'


def _revisao_tornada_vigente(detalhes):
    return f'Revisão {_valor(detalhes, "numero")} tornada vigente.'


def _revisao_recusada(detalhes):
    return f'Revisão {_valor(detalhes, "numero")} recusada.'


def _revisao_conferida(detalhes):
    return f'Revisão {_valor(detalhes, "numero")} conferida.'


def _documento_enviado(detalhes):
    # Link não tem tamanho (ausente ≠ zero): o texto não cita bytes, senão sairia "Documento de  bytes".
    if detalhes.get('origem') == 'link_drive':
        return 'Link do Google Drive enviado.'
    return f'Documento de {_valor(detalhes, "tamanho_bytes")} bytes enviado.'


def _documento_baixado(detalhes):
    if detalhes.get('origem') == 'link_drive':
        return 'Link do Google Drive aberto.'
    return f'Documento de {_valor(detalhes, "tamanho_bytes")} bytes baixado.'


def _documento_eliminado(detalhes):
    return f'Documento eliminado. Justificativa: {_valor(detalhes, "justificativa")}.'


def _cota_armazenamento_alterada(detalhes):
    anterior, nova = detalhes.get('cota_anterior_bytes'), detalhes.get('cota_nova_bytes')
    de = 'sem limite' if anterior is None else f'{anterior} bytes'
    para = 'sem limite' if nova is None else f'{nova} bytes'
    return f'Cota de armazenamento de {de} para {para}.'


def _bloqueio(detalhes):
    return f'Bloqueada por {_valor(detalhes, "segundos")} segundos.' if 'segundos' in detalhes else _SEM_RESUMO


def _cargo(detalhes):
    permissoes = detalhes.get('permissoes')
    quantas = f' com {len(permissoes)} permissões' if isinstance(permissoes, list) else ''
    return f'Cargo "{_valor(detalhes, "nome")}"{quantas}.'


def _concessao(detalhes):
    if detalhes.get('sub_area_id'):
        onde = 'sub-área'
    elif detalhes.get('fazenda_id'):
        onde = 'fazenda'
    else:
        onde = 'empresa'
    return f'Acesso na {onde}.'


def _convite(detalhes):
    return 'Convite reenviado.' if detalhes.get('reenvio') else _SEM_RESUMO


def _cancelado(detalhes):
    return 'Substituído por um convite igual.' if detalhes.get('substituido') else _SEM_RESUMO


def _arquivamento(detalhes):
    invalidados = detalhes.get('convites_invalidados')
    return f'{len(invalidados)} convites invalidados.' if invalidados else _SEM_RESUMO


def _pacote(detalhes):
    return f'Versão {_valor(detalhes, "versao")}, origem {_valor(detalhes, "origem")}.'


def _e_data_com_fuso(valor):
    """O que a rota grava é `AwareDatetime.isoformat()`: data e hora com fuso. Dígitos soltos (CPF, telefone) não passam."""
    if not isinstance(valor, str) or len(valor) > 40:
        return False
    try:
        return datetime.fromisoformat(valor).tzinfo is not None
    except ValueError:
        return False


def _filtro_seguro(chave, valor):
    """O valor que a tela pode mostrar do filtro, ou vazio: só número inteiro, data em texto curto e nome de ação conhecido.
    Registro antigo ou de outra origem com texto livre, objeto ou segredo no filtro não chega à tela (Sourcery, PR #55)."""
    if chave == 'acao':
        return valor if isinstance(valor, str) and valor in ACOES else ''  # lista/dict não são hasheáveis: `in` levantaria
    if chave in ('desde', 'ate'):
        return valor if _e_data_com_fuso(valor) else ''
    return str(valor) if isinstance(valor, int) and not isinstance(valor, bool) else ''


def _consulta(detalhes):
    mostrados = {chave: _filtro_seguro(chave, detalhes.get(chave)) for chave in _FILTROS}
    partes = [f'{chave}={valor}' for chave, valor in mostrados.items() if valor]
    return 'Filtros: ' + ', '.join(partes) + '.' if partes else 'Sem filtros.'


def _exportacao(detalhes):
    quantidade = detalhes.get('quantidade')
    if quantidade is None:
        return _SEM_RESUMO
    if detalhes.get('formato') == 'geojson':
        return f'{quantidade} feições exportadas em GeoJSON.'
    return f'{quantidade} fazendas exportadas em CSV.'


def _titularidade(detalhes):
    return 'Titularidade da empresa transferida.' if detalhes.get('para') is not None else _SEM_RESUMO


# ação → (rótulo, função do resumo). Uma linha por ação de `comum.auditoria.ACOES`.
ROTULOS = {
    'empresa_criada': ('Empresa criada', _vazio),
    'fazenda_criada': ('Fazenda criada', _vazio),
    'sub_area_criada': ('Sub-área criada', _vazio),
    'pessoa_criada': ('Pessoa criada', _vazio),
    'camada_publicada': ('Camada publicada', _camada_publicada),
    'sistema_confirmado': ('Sistema de referência confirmado', _vazio),
    'no_trocado': ('Nó trocado', _vazio),
    'atributo_ocultado': ('Atributo ocultado', _atributo_ocultado),
    'concessao_criada': ('Acesso concedido', _concessao),
    'concessao_revogada': ('Acesso revogado', _vazio),
    'titularidade_transferida': ('Titularidade transferida', _titularidade),
    'redefinicao_pedida': ('Redefinição de senha pedida', _vazio),
    'redefinicao_confirmada': ('Redefinição de senha confirmada', _vazio),
    'conta_bloqueada': ('Conta bloqueada', _bloqueio),
    'acesso_reutilizado': ('Token de acesso reutilizado', _vazio),
    'cargo_alterado': ('Cargo criado ou alterado', _cargo),
    'convite_criado': ('Convite criado', _convite),
    'convite_aceito': ('Convite aceito', _vazio),
    'convite_recusado': ('Convite recusado', _vazio),
    'convite_cancelado': ('Convite cancelado', _cancelado),
    'empresa_renomeada': ('Empresa renomeada', _renomeado),
    'fazenda_renomeada': ('Fazenda editada', _fazenda_editada),
    'sub_area_renomeada': ('Sub-área renomeada', _renomeado),
    'territorio_arquivado': ('Arquivado', _arquivamento),
    'territorio_desarquivado': ('Desarquivado', _vazio),
    'nivel_definido': ('Nível da divisão definido', _nivel),
    'pacote_gerado': ('Pacote offline gerado', _pacote),
    'auditoria_consultada': ('Auditoria consultada', _consulta),
    'dados_exportados': ('Dados exportados', _exportacao),
    'tipo_estudo_criado': ('Tipo de estudo criado', _tipo_de_estudo),
    'tipo_estudo_alterado': ('Tipo de estudo alterado', _tipo_de_estudo_alterado),
    'tipo_estudo_arquivado': ('Tipo de estudo arquivado', _tipo_de_estudo),
    'tipo_estudo_desarquivado': ('Tipo de estudo restaurado', _tipo_de_estudo),
    'camada_esperada_criada': ('Camada esperada criada', _camada_esperada),
    'camada_esperada_alterada': ('Camada esperada alterada', _camada_esperada),
    'camada_esperada_arquivada': ('Camada esperada arquivada', _camada_esperada),
    'camada_esperada_desarquivada': ('Camada esperada restaurada', _camada_esperada),
    'estudo_criado': ('Estudo criado', _estudo),
    'estudo_alterado': ('Estudo alterado', _estudo_alterado),
    'estudo_arquivado': ('Estudo arquivado', _estudo),
    'estudo_desarquivado': ('Estudo restaurado', _estudo),
    'revisao_aberta': ('Revisão aberta', _revisao_aberta),
    'revisao_alterada': ('Revisão alterada', _revisao_alterada),
    'revisao_item_retirado': ('Camada retirada da revisão', _revisao_item_retirado),
    'revisao_tornada_vigente': ('Revisão tornada vigente', _revisao_tornada_vigente),
    'revisao_recusada': ('Revisão recusada', _revisao_recusada),
    'revisao_conferida': ('Revisão conferida', _revisao_conferida),
    'documento_enviado': ('Documento enviado', _documento_enviado),
    'documento_baixado': ('Documento baixado', _documento_baixado),
    'documento_arquivado': ('Documento arquivado', _vazio),
    'documento_desarquivado': ('Documento desarquivado', _vazio),
    'documento_validade_alterada': ('Validade de documento alterada', _vazio),
    'documento_categoria_criada': ('Categoria de documento criada', _vazio),
    'documento_categoria_alterada': ('Categoria de documento alterada', _vazio),
    'documento_categoria_arquivada': ('Categoria de documento arquivada', _vazio),
    'documento_categoria_desarquivada': ('Categoria de documento desarquivada', _vazio),
    'categoria_dado_criada': ('Categoria de dado criada', _vazio),
    'categoria_dado_alterada': ('Categoria de dado alterada', _vazio),
    'categoria_dado_arquivada': ('Categoria de dado arquivada', _vazio),
    'categoria_dado_desarquivada': ('Categoria de dado desarquivada', _vazio),
    'documento_eliminado': ('Documento eliminado', _documento_eliminado),
    'cota_armazenamento_alterada': ('Cota de armazenamento alterada', _cota_armazenamento_alterada),
    # 017 R42: o detalhe só traz ids, tipo, versão e contagem; o resumo fica vazio para não trazer valor de atributo.
    'esquema_alterado': ('Esquema da camada alterado', _vazio),
    'regra_alterada': ('Regra de validação alterada', _vazio),
    'validacao_executada': ('Validação executada', _vazio),
    'excecao_registrada': ('Exceção registrada', _vazio),
    'quadro_alterado': ('Quadro de áreas alterado', _vazio),
    'certificacao_registrada': ('Certificação registrada', _vazio),
    'cruzamento_executado': ('Cruzamento executado', _vazio),
    'atributo_proposto': ('Valor de atributo proposto', _vazio),
    'atributo_validado': ('Valor de atributo validado', _vazio),
    'atributo_recusado': ('Valor de atributo recusado', _vazio),
    'lote_proposto': ('Lote de edição proposto', _vazio),
    'lote_decidido': ('Lote de edição decidido', _vazio),
    'mapeamento_salvo': ('Mapeamento de colunas salvo', _vazio),
    'restricao_alterada': ('Restrição de atributo alterada', _vazio),
    'rotulo_alterado': ('Rótulo do mapa alterado', _vazio),
    'data_referencia_alterada': ('Data de referência alterada', _vazio),
}


def rotulo_e_resumo(acao, detalhes):
    """(rótulo, resumo) da ação. Ação fora de `ROTULOS`: o nome da ação e resumo vazio, nunca o JSON nem erro."""
    if acao not in ROTULOS:
        return acao, _SEM_RESUMO
    rotulo, resumir = ROTULOS[acao]
    return rotulo, resumir(detalhes if isinstance(detalhes, dict) else {})
