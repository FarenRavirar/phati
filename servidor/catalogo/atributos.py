"""Restrição de atributo no servidor (spec 017, R33 a R35; C1 a C3; plan.md §"Restrição de atributo").

A leitura é por feição, no nó dela (PR 149, P1 e P2): concessão só na sub-área A não libera coluna restrita de uma feição
da sub-área B, mesmo que a pessoa tenha `ver` na fazenda por outra concessão. `nomes_lidos` decide um lugar (um nó, ou a
fazenda quando `no` é None); `lidos_por_no` faz isso para cada nó com feição na versão, e é o que decide o valor de cada
feição. `atributos_visiveis` é a união dos nós: dá só o nome da coluna (metadado). Filtro e busca casam só feição de nó que
lê a coluna (`nos_que_leem`); a feição de outro nó não casa, não aparece e não entra em contagem.

Regra, por nome, nesta ordem:
1. Marca de (camada esperada, nome) com categoria: vale essa categoria (`catalogo_marca_atributo`, lida a cada chamada: C3).
2. Sem marca com categoria: o padrão pessoal vivo que casa o nome restringe pela categoria pessoal (C2). A categoria é
   achada pela chave estável `CHAVE_CATEGORIA_PESSOAL`, nunca pelo nome editável (PR 149, P2).
3. Sem nenhum dos dois: sem restrição.
Atributo restrito exige categoria efetiva. Sem categoria (C1), só a base que não tem categoria (administrador e curador)
lê: técnico e usuário ficam de fora. A marca `visivel` de publicação continua valendo somada à restrição.
"""

import math
import time
import unicodedata
from datetime import date
from types import SimpleNamespace
from decimal import Decimal

from django.conf import settings
from django.db import DatabaseError, IntegrityError, connection, transaction
from django.db.models import Aggregate, DateTimeField, Exists, F, Func, JSONField, OuterRef, Subquery, TextField, Value
from django.db.models.functions import Cast, Coalesce
from django.utils import timezone
from psycopg import sql

from catalogo.alcance import versoes_visiveis
from catalogo.esquema import _erros_de_atributo, tem_caractere_proibido
from catalogo.models import (ESTADOS_PROPOSTA_ABERTA, AtributoVersao, Feicao, ItemRevisao, LoteEdicao, MarcaAtributo,
                             PropostaAtributo, ValorAtributoValidado)
from catalogo.padroes_pessoais import casa_algum_padrao, padroes_vivos
from comum.auditoria import auditar
from permissao.categorias_dado import CHAVE_CATEGORIA_PESSOAL
from permissao.models import BASES_COM_CATEGORIA, CategoriaDado
from permissao.pode import Alvo, escopos_da_acao, memoria_de, pode
from territorio.models import Empresa, Fazenda, SubArea

ACAO_DE_LEITURA = 'ver'
ACAO_PROPOR = 'propor_alteracao_atributo'  # cargos_base.py:13 (técnico e acima)
ACAO_VALIDAR = 'validar_atributo'  # cargos_base.py:19 (Curador e Administrador); `aprovar_atributo` não entra (MÉDIO-4)
# C5: atributo inexistente, oculto e restrito sem categoria respondem com esta mesma mensagem (422 na edição, 404 na leitura).
NAO_ENCONTRADO = 'atributo não encontrado nesta feição'
TAMANHO_TEXTO = 2000  # limite do valor texto e da justificativa (molde de `catalogo.metadados.LIMITE_TEXTO`)
# Edição em massa (R47 a R50, fase 7b). R49c: feição fora do alcance e inexistente dão esta mesma mensagem, sem dizer qual.
FEICAO_NAO_ENCONTRADA = 'feição não encontrada nesta fazenda'
LOTE_VAZIO = 'lote sem feição'
LOTE_REPETIDO = 'feição repetida no lote'
LOTE_MISTO = 'lote com feições de camadas diferentes'
LOTE_ACIMA = 'lote acima do limite de {} feições'
ITEM_REPETIDO = 'proposta repetida no lote'
QUEM_PROPOS = 'quem propôs não valida a própria proposta'  # mesma mensagem por item e por lote
ITEM_FORA_DO_LOTE = 'proposta fora deste lote'
ATRIBUTO_SOMENTE_LEITURA = 'atributo somente leitura: edição não permitida'
CHAVE_EM_USO = 'chave de envio já usada nesta operação'
TRAVA_OCUPADA = 'feição em edição por outra operação: tente de novo em instantes'
NOME_INVALIDO = 'nome do atributo com caractere não permitido'  # NUL: o PostgreSQL recusa e o driver levanta ValueError (500)
# Limite de inteiro para o JSON e o front (RFC 8259 §6, interoperabilidade IEEE 754): acima disso, `json.dumps` recusa com
# ValueError (medido: `json.dumps(10**5000)` dá "Exceeds the limit (4300 digits)") e a gravação do valor viraria 500.
LIMITE_INTEIRO_SEGURO = 2**53 - 1
# 55P03 `lock_not_available` (estouro de `lock_timeout`), 57014 `query_canceled` (estouro de `statement_timeout`). Molde: documentos.py.
SQLSTATES_DE_ESPERA = frozenset({'55P03', '57014'})
# Prazo total do lote de decisão (achado 7 da PR 172): o orçamento é `ATRIBUTO_ESPERA_TRAVA_MS`, e esta margem fica para gravar,
# desfazer e responder antes de o worker (GUNICORN_TIMEOUT_S) estourar. O valor é o de `settings` (piso da espera, 500 ms).
MARGEM_PRAZO_LOTE_MS = settings.MARGEM_PRAZO_LOTE_MS


def _relogio_monotonico():
    """Relógio do prazo do lote; função própria para o teste trocar por um relógio falso."""
    return time.monotonic()


def _margem_do_prazo():
    """Margem para concluir e desfazer a transação: no máximo a margem configurada, e nunca mais que metade do orçamento.
    Com a margem fixa, o menor valor aceito de `ATRIBUTO_ESPERA_TRAVA_MS` (501 ms) deixaria 1 ms de prazo e a primeira
    decisão sem contenção recusaria só porque o relógio avançou (achado da revisão da PR 172)."""
    return min(MARGEM_PRAZO_LOTE_MS, settings.ATRIBUTO_ESPERA_TRAVA_MS // 2)


def _prazo_do_lote(inicio):
    """Prazo absoluto (relógio monotônico) do lote: início mais o orçamento, menos a margem para gravar e responder. Um prazo
    absoluto, e não um `espera_ms` fixo, porque cada aquisição (feição, empresa, fazenda, sub-áreas) desconta o que as
    anteriores gastaram (achado da revisão da PR 172)."""
    return inicio + (settings.ATRIBUTO_ESPERA_TRAVA_MS - _margem_do_prazo()) / 1000


def _restante_ms(prazo):
    """Milissegundos que sobram até o prazo absoluto; negativo quando ele já passou. `_travar` recusa abaixo de 1 ms."""
    return (prazo - _relogio_monotonico()) * 1000


def _espera_da_trava(prazo):
    """Espera (ms) desta aquisição, pelo prazo absoluto do lote; sem prazo (operação avulsa), `None` mantém o teto da
    configuração. O restante é recalculado a cada chamada, então a soma das travas não passa do orçamento."""
    return None if prazo is None else int(_restante_ms(prazo))


# ---------------------------------------------------------------- valor oficial na leitura (achado 2 da PR 172, decisão do mantenedor)
# O valor que a lista, o filtro, a busca, a cultura e a exportação mostram é o último validado da feição (R38), e o importado
# (`Feicao.valores`) só quando não há validado. Uma expressão só (`valor_oficial_json`) casa filtro, busca e cultura com o que é
# exibido. Ausente segue ausente: sem validado e sem importado, o resultado é NULL, nunca zero.


def valor_oficial_json(nome):
    """Expressão jsonb: último `ValorAtributoValidado` da coluna `nome` na feição (`OuterRef('pk')`), ou `Feicao.valores -> nome`."""
    validado = Subquery(ValorAtributoValidado.objects.filter(feicao=OuterRef('pk'), nome_atributo=nome).order_by('-id')
                        .values('valor')[:1], output_field=JSONField())
    # `valores -> nome` com o nome como texto: KeyTransform converte chave numérica ("2026") em índice de array (regressão do teste
    # test_coluna_com_nome_numerico_filtra_e_entra_na_busca, medida em 2026-12-11).
    importado = Func(F('valores'), Cast(Value(nome), output_field=TextField()), template='(%(expressions)s)', arg_joiner=' -> ',
                     output_field=JSONField())
    return Coalesce(validado, importado, output_field=JSONField())


def valor_oficial_texto(nome):
    """Mesma escolha de `valor_oficial_json`, como texto (`#>> '{}'`): filtro e busca comparam texto, como antes do achado 2."""
    return Func(valor_oficial_json(nome), template="(%(expressions)s #>> '{}')", output_field=TextField())


class _JsonObjetoAgregado(Aggregate):
    """`jsonb_object_agg(chave, valor)`: monta o objeto `{nome: {...}}` num agregado só, sem SQL escrito à mão."""
    function = 'jsonb_object_agg'


def valores_validados_da_feicao():
    """Expressão jsonb `{nome: {'valor', 'validado_em'}}` com o último validado de cada nome da feição (`OuterRef` implícito na
    linha de `catalogo_feicao`). Vem numa subconsulta da mesma instrução que lê a feição: a página da lista e o motor de regras
    leem o mesmo instantâneo, sem consulta separada (achado 2 da PR 172 para a página; achado 1 para o motor). "Último" é o de
    maior id por nome: sem outro validado da mesma feição e nome com id maior (`NOT EXISTS`), o mesmo que o DISTINCT ON fazia.
    Sem validado, o resultado é `{}` (vazio, não ausente de zero)."""
    mais_novo = ValorAtributoValidado.objects.filter(feicao=OuterRef('feicao'), nome_atributo=OuterRef('nome_atributo'),
                                                     id__gt=OuterRef('id'))
    ultimos = ValorAtributoValidado.objects.filter(feicao=OuterRef('pk')).filter(~Exists(mais_novo)).order_by()
    par = Func(Cast(Value('valor'), output_field=TextField()), F('valor'), Cast(Value('validado_em'), output_field=TextField()),
               F('validado_em'), function='jsonb_build_object', output_field=JSONField())
    agregado = ultimos.values('feicao').annotate(_objeto=_JsonObjetoAgregado(F('nome_atributo'), par, output_field=JSONField())) \
        .values('_objeto')
    return Coalesce(Subquery(agregado, output_field=JSONField()), Value({}, output_field=JSONField()), output_field=JSONField())


def valores_oficiais(*, versao_id=None, feicao_ids=None):
    """{feicao_id: {nome: último ValorAtributoValidado}}: uma consulta em lote (DISTINCT ON por feição e atributo, mais recente
    por id), para a página da lista ou a versão inteira da exportação. Sem validado, a feição não aparece no mapa."""
    consulta = ValorAtributoValidado.objects.all()
    if versao_id is not None:
        consulta = consulta.filter(feicao__versao_id=versao_id)
    if feicao_ids is not None:
        consulta = consulta.filter(feicao_id__in=list(feicao_ids))
    mapa = {}
    for validado in consulta.order_by('feicao_id', 'nome_atributo', '-id').distinct('feicao_id', 'nome_atributo'):
        mapa.setdefault(validado.feicao_id, {})[validado.nome_atributo] = validado
    return mapa


def atributos_visiveis(pessoa, versao):
    """Atributos de `versao` (`AtributoVersao`, em ordem de id) que `pessoa` lê em pelo menos um nó com feição da versão.
    Só dá o nome da coluna (metadado): o valor sai por feição, com `lidos_por_no`. Filtro, busca e opções de cultura usam
    esta lista, e a restrição por nó vale na hora de casar (`nos_que_leem`), para ninguém casar valor que não lê."""
    if pessoa is None or not pessoa.is_authenticated:
        return []
    atributos = list(versao.atributos.filter(visivel=True).order_by('id'))
    lidos = set().union(*(set(nomes) for nomes in lidos_por_no(pessoa, versao).values()))
    return [atributo for atributo in atributos if atributo.nome in lidos]


def lidos_por_no(pessoa, versao, nomes=None):
    """{sub_area_id ou None: nomes visíveis lidos} para cada nó com feição na versão (None: feição sem nó). A restrição de
    cada nome é calculada uma vez; cada nó decide só com as concessões que o cobrem. Sempre tem ao menos uma chave.
    `nomes` (colunas da versão, visíveis ou não): troca o conjunto visível pelos nomes dados, com a mesma decisão por nó
    e a união das camadas esperadas da versão (`lidas_com_vinculo`, fail-closed)."""
    restricoes = _restricoes(versao) if nomes is None else _restricoes_de(
        versao.empresa_id, _camadas_esperadas_da_versao(versao), list(nomes))
    ids = _nos_com_feicao(versao)
    nos = SubArea.objects.in_bulk(ids - {None})
    return {chave: frozenset(_lidos(pessoa, versao.empresa_id, versao.fazenda_id, nos.get(chave), restricoes))
            for chave in ids}


def nos_que_leem(lidos, nome):
    """Chaves de `lidos_por_no` (nós e None) em que `nome` é lido. Filtro e busca só casam feição desses nós."""
    return [chave for chave, nomes in lidos.items() if nome in nomes]


def lidos_no(pessoa, versao, no):
    """Nomes visíveis da versão lidos na feição do nó `no` (`SubArea`, ou None para feição sem nó)."""
    return frozenset(_lidos(pessoa, versao.empresa_id, versao.fazenda_id, no, _restricoes(versao)))


def nomes_lidos(pessoa, empresa_id, fazenda_id, camadas_esperadas_ids, nomes, no=None):
    """Conjunto dos `nomes` que `pessoa` lê no lugar dado. Sem identidade, lê nada; a plataforma lê tudo (mesmo critério
    de `pode()`). Serve às prévias, que não têm versão (017 R34, C5). O alvo é o nó `no` (ou a fazenda, se `no` é None)."""
    restricoes = _restricoes_de(empresa_id, camadas_esperadas_ids, nomes)
    return _lidos(pessoa, empresa_id, fazenda_id, no, restricoes)


def lidas_com_vinculo(pessoa, versao, nomes, camada_esperada_id, item_pk):
    """Nomes de `nomes` (colunas da versão, visíveis ou não) que `pessoa` lê em algum nó com feição, com o vínculo PROPOSTO
    (`camada_esperada_id`, ou None) no lugar do vínculo do item `item_pk`, que está sendo trocado. Os vínculos dos demais
    itens e o da camada seguem valendo. Coluna que a pessoa não lê fica de fora: como inexistente, sem revelar que existe.
    Coluna sem restrição sempre entra (oculta ou não); a restrição de cada uma sai do mesmo `_restricoes_de`."""
    camadas = _camadas_esperadas_da_versao(versao, excluir_item=item_pk)
    if camada_esperada_id is not None:
        camadas.add(camada_esperada_id)
    restricoes = _restricoes_de(versao.empresa_id, camadas, list(nomes))
    ids = _nos_com_feicao(versao)
    nos = SubArea.objects.in_bulk(ids - {None})
    return set().union(*(_lidos(pessoa, versao.empresa_id, versao.fazenda_id, nos.get(chave), restricoes) for chave in ids))


def marcas_lidas(pessoa, item):
    """(coluna de divisão, coluna de cultura) do item de trabalho que `pessoa` lê; a que ela não lê sai como ''. Mesma
    decisão de `lidas_com_vinculo`, com o vínculo do próprio item. Nome restrito não vai à tela nem ao navegador (017 R34)."""
    nomes = {nome for nome in (item.coluna_no, item.coluna_cultura) if nome}
    if not nomes:
        return '', ''
    lidos = lidas_com_vinculo(pessoa, item.versao, nomes, item.camada_esperada_id, None)
    return (item.coluna_no if item.coluna_no in lidos else ''), (item.coluna_cultura if item.coluna_cultura in lidos else '')


def _camadas_esperadas_da_versao(versao, excluir_item=None):
    """Camadas esperadas da versão: a da camada e a gravada nos itens da revisão na publicação (`ItemRevisao`). Uma
    versão publicada como prevista nasce com `Camada.camada_esperada` nulo; a marca vale pelo item (C3, achado do PR 149).
    União, não escolha: a marca de qualquer uma delas restringe. `excluir_item`: o vínculo desse item não conta (troca)."""
    ids = {versao.camada.camada_esperada_id} - {None}
    itens = ItemRevisao.objects.filter(versao=versao, camada_esperada__isnull=False)
    if excluir_item is not None:
        itens = itens.exclude(pk=excluir_item)
    ids.update(itens.values_list('camada_esperada_id', flat=True))
    return ids


def _nos_com_feicao(versao):
    """Nós (ids) com feição na versão; sem feição, `{None}`, para a decisão ter ao menos um lugar."""
    ids = set(Feicao.objects.filter(versao=versao).order_by().values_list('sub_area_id', flat=True).distinct())
    return ids or {None}


def _restricoes(versao):
    """{nome visível: (restrito?, categoria efetiva)} da versão. Nome sem restrição fica (False, None)."""
    nomes = [atributo.nome for atributo in versao.atributos.filter(visivel=True).order_by('id')]
    return _restricoes_de(versao.empresa_id, _camadas_esperadas_da_versao(versao), nomes)


def _restricoes_de(empresa_id, camadas_esperadas_ids, nomes):
    if not nomes:
        return {}
    marcas = _categorias_das_marcas(empresa_id, camadas_esperadas_ids)
    padroes = padroes_vivos(empresa_id)
    categoria_pessoal = CategoriaDado.objects.filter(empresa_id=empresa_id, chave=CHAVE_CATEGORIA_PESSOAL).first()
    return {nome: _restricao(nome, marcas, padroes, categoria_pessoal) for nome in nomes}


def _lidos(pessoa, empresa_id, fazenda_id, no, restricoes):
    """Nomes de `restricoes` que `pessoa` lê no lugar: o nó `no` (ou a fazenda, se None). Sem identidade lê nada."""
    if pessoa is None or not pessoa.is_authenticated:
        return set()
    if pessoa.administrador_plataforma:
        return set(restricoes)
    alvo = Alvo(empresa_id, fazenda_id, no.pk, no.caminho) if no is not None else Alvo(empresa_id, fazenda_id)
    vinculos = memoria_de(pessoa).vinculos
    return {
        nome for nome, (restrito, categorias) in restricoes.items()
        if not restrito or all(any(_le(vinculo, alvo, categoria) for vinculo in vinculos) for categoria in categorias)
    }


def _categorias_das_marcas(empresa_id, camadas_esperadas_ids):
    """{nome: categorias de TODAS as marcas com categoria desse nome nas camadas dadas}. Vínculos diferentes da mesma versão
    (ItemRevisao) podem marcar o mesmo nome com categorias distintas: nenhuma some (PR 149, P1 de 500549e)."""
    if not camadas_esperadas_ids:
        return {}
    marcas = MarcaAtributo.objects.filter(
        empresa_id=empresa_id, camada_esperada_id__in=camadas_esperadas_ids, categoria_dado__isnull=False,
    ).select_related('categoria_dado')
    categorias = {}
    for marca in marcas:
        lista = categorias.setdefault(marca.nome, [])
        if all(existente.pk != marca.categoria_dado.pk for existente in lista):
            lista.append(marca.categoria_dado)
    return categorias


def _restricao(nome, marcas, padroes, categoria_pessoal):
    """(restrito?, categorias exigidas). Quem lê precisa de TODAS (regra mais restritiva, fail-closed). Categoria `None` na
    lista significa que a empresa não tem a categoria pessoal: só a base sem categoria lê."""
    if nome in marcas:
        return True, tuple(marcas[nome])
    if casa_algum_padrao(nome, padroes):
        return True, (categoria_pessoal,)
    return False, ()


def _le(vinculo, alvo, categoria):
    # C1: sem categoria efetiva, técnico e usuário não leem atributo restrito. `permite()` com categoria `None` devolveria
    # verdadeiro para eles (checagem pulada), então a negativa é explícita aqui e não depende do chamador.
    if categoria is None and vinculo.base in BASES_COM_CATEGORIA:
        return False
    return vinculo.permite(ACAO_DE_LEITURA, alvo, categoria)


# ---------------------------------------------------------------- edição, proposta, validação e histórico (017, fase 7a)
# R36 a R40 e C5 (plan.md §"Edição e histórico"). Quem propôs não valida (R36). Proposta e decisão travam a feição com
# `SELECT FOR UPDATE` (ALTO-3). Atributo inexistente, oculto ou restrito sem categoria dá a mesma resposta (C5).


class RecusaAtributo(Exception):
    status = 422  # erro de regra ou de entrada; a rota responde com este código

    def __init__(self, erros):
        super().__init__(erros)
        self.erros = list(erros)


class TravaOcupada(RecusaAtributo):
    """Feição travada por outra operação além de `ATRIBUTO_ESPERA_TRAVA_MS`: 409, nova tentativa (molde de documentos.py)."""
    status = 409

    def __init__(self):
        super().__init__([TRAVA_OCUPADA])


def _travar(consulta, espera_ms=None):
    """Executa a consulta de trava da feição (`SELECT ... FOR UPDATE`) com espera limitada (achado 7). `lock_timeout` limita cada
    aquisição de trava; `statement_timeout` limita o comando inteiro, porque o lote trava uma linha por vez e o teto por trava
    sozinho não limita a soma. Estouro vira `TravaOcupada`. Chamar dentro de `transaction.atomic()`. `espera_ms`: teto desta
    aquisição (o lote passa o que sobrou do prazo total); sem ele, o teto da configuração.
    Restauração (molde de `catalogo/documentos.py`, `_travar_consultiva`): o valor anterior volta depois da consulta, para o
    resto da transação não herdar o teto curto. Justificativa: `set_config(..., true)` vale só até o fim da transação, mas
    dentro de um bloco que continua (lote, decisão em lote) a espera curta vazaria para os comandos seguintes. Medido em
    `test_trava_restaura_o_timeout_anterior`. Em erro a transação está abortada e volta inteira: não há o que restaurar."""
    if espera_ms is not None and espera_ms < 1:  # 0 no PostgreSQL é sem limite: orçamento abaixo de 1 ms recusa, não espera
        raise TravaOcupada()
    espera = f'{settings.ATRIBUTO_ESPERA_TRAVA_MS if espera_ms is None else espera_ms}ms'
    with connection.cursor() as cursor:
        cursor.execute("SELECT current_setting('lock_timeout'), current_setting('statement_timeout')")
        anteriores = list(cursor.fetchone())
        cursor.execute("SELECT set_config('lock_timeout', %s, true), set_config('statement_timeout', %s, true)", [espera, espera])
    try:
        linhas = list(consulta)
    except DatabaseError as erro:
        if getattr(erro.__cause__, 'sqlstate', None) in SQLSTATES_DE_ESPERA:
            raise TravaOcupada() from None
        raise
    with connection.cursor() as cursor:
        cursor.execute("SELECT set_config('lock_timeout', %s, true), set_config('statement_timeout', %s, true)", anteriores)
    return linhas


def alvo_da_feicao(feicao):
    """Lugar que a permissão vê: o nó da feição, ou a fazenda quando ela não tem nó (como `_camada_visivel` na API)."""
    return feicao.sub_area if feicao.sub_area_id is not None else feicao.fazenda


def feicao_da_pessoa(pessoa, acao, feicao_id):
    """Feição que `pessoa` pode `acao` no nó dela (ou na fazenda). Sem a ação, inexistente ou de outra empresa: a mesma
    `DoesNotExist` (404, R11)."""
    feicao = Feicao.objects.select_related('sub_area', 'fazenda', 'versao__camada').filter(pk=feicao_id).first()
    if feicao is None or not pode(pessoa, acao, alvo_da_feicao(feicao)):
        raise Feicao.DoesNotExist()
    return feicao


def age_exercivel(pessoa, acao):
    """A pessoa exerce `acao` em algum lugar onde `pode()` diz sim, com o arquivamento contado (R11). Concessão só em escopo
    arquivado não conta: `age_em_algum_escopo` ignora o arquivamento e deixava a guarda do corpo passar (422 em vez de 404)."""
    escopos = escopos_da_acao(pessoa, acao)
    if escopos.plataforma:
        return True
    alvos = [*Empresa.objects.filter(pk__in=escopos.empresas), *Fazenda.objects.filter(pk__in=escopos.fazendas),
             *SubArea.objects.filter(pk__in=escopos.sub_areas)]
    return any(pode(pessoa, acao, alvo) for alvo in alvos)


class _TravaCompartilhada:
    """Consulta `SELECT ... FOR SHARE` por SQL. O ORM só oferece `FOR UPDATE` e `FOR NO KEY UPDATE` (`select_for_update`,
    Django 6.1.3, medido: não existe `select_for_share`). `FOR SHARE` é a única trava de linha que não conflita com ela
    mesma e conflita com o `FOR NO KEY UPDATE` do arquivamento (PostgreSQL 18, "Conflicting Row-Level Locks",
    https://www.postgresql.org/docs/18/explicit-locking.html#ROW-LOCK-CONFLICTS): gravações concorrentes não se bloqueiam
    e o arquivamento, que trava as mesmas linhas, serializa com a revalidação. `_travar` a executa, com a espera limitada."""

    def __init__(self, modelo, ids):
        self.model = modelo  # usado pelos testes que distinguem a trava da feição da trava da cadeia
        self._ids = ids

    def __iter__(self):
        tabela = sql.Identifier(self.model._meta.db_table)
        with connection.cursor() as cursor:
            cursor.execute(sql.SQL('SELECT id FROM {tabela} WHERE id = ANY(%s) ORDER BY id FOR SHARE').format(tabela=tabela),
                           [self._ids])
            yield from cursor.fetchall()


def _travar_cadeia(feicoes, prazo=None):
    """Trava compartilhada (`FOR SHARE`) da cadeia de escopo das feições: empresa, fazenda e sub-áreas com ancestrais, nessa
    ordem. O arquivamento trava as mesmas linhas com `FOR NO KEY UPDATE` (`territorio/cadastro.py`, `_travar_arvore`): a
    gravação espera o arquivamento em curso e depois lê o estado confirmado. Gravações concorrentes não se bloqueiam entre si.
    `prazo` (absoluto, do lote): antes de cada aquisição o restante é recalculado; sem ele, cada trava usa o teto da
    configuração, como antes."""
    empresas = sorted({feicao.empresa_id for feicao in feicoes})
    fazendas = sorted({feicao.fazenda_id for feicao in feicoes})
    sub_areas = sorted({pk for feicao in feicoes if feicao.sub_area_id is not None for pk in _caminho_da_sub_area(feicao.sub_area)})
    for modelo, ids in ((Empresa, empresas), (Fazenda, fazendas), (SubArea, sub_areas)):
        if ids:
            _travar(_TravaCompartilhada(modelo, ids), _espera_da_trava(prazo))


def _caminho_da_sub_area(sub_area):
    return [int(pk) for pk in sub_area.caminho.split('/') if pk] + [sub_area.pk]


def _confere_alcance_travado(pessoa, acao, feicoes, prazo=None):
    """Revalida o alcance depois de travar as feições e a cadeia de escopo. A checagem anterior à trava não faz alvo negado
    esperar; esta é a que vale para a gravação, porque o arquivamento pode ter confirmado enquanto a feição estava em espera.
    `prazo`: o absoluto do lote, repassado para a cadeia recalcular o restante a cada aquisição."""
    _travar_cadeia(feicoes, prazo)
    return all(_pode_na_feicao(pessoa, acao, feicao) for feicao in feicoes)


def _confere_nome(nome):
    """`nome` vem do corpo ou da URL. NUL não chega ao banco: recusa antes de qualquer consulta, como entrada inválida."""
    if '\x00' in nome:
        raise RecusaAtributo([NOME_INVALIDO])


def _le_na_feicao(pessoa, feicao, nome):
    """Atributo visível `nome` da versão da feição, lido por `pessoa` no nó dela (R34). None se não existe, está oculto ou
    é restrito sem categoria: a mesma resposta para os três (C5)."""
    atributo = AtributoVersao.objects.select_related('esquema_atributo').filter(versao_id=feicao.versao_id, nome=nome, visivel=True).first()
    if atributo is None:
        return None
    restricoes = _restricoes_de(feicao.empresa_id, _camadas_esperadas_da_versao(feicao.versao), [nome])
    lidos = _lidos(pessoa, feicao.empresa_id, feicao.fazenda_id, feicao.sub_area, restricoes)
    return atributo if nome in lidos else None


def _texto_livre(texto, rotulo):
    """Texto de usuário: não vazio, até `TAMANHO_TEXTO` e sem abertura de tag HTML nem NUL (HTML é hostil; AGENTS §Código). (valor, erros)."""
    if not isinstance(texto, str) or not texto.strip():
        return None, [f'{rotulo} vazio ou fora do tipo']
    if len(texto) > TAMANHO_TEXTO:
        return None, [f'{rotulo} longo demais']
    if tem_caractere_proibido(texto):  # HTML e NUL: a mesma regra do domínio (`esquema.tem_caractere_proibido`)
        return None, [f'{rotulo} com caractere não permitido']
    return texto.strip(), []


def _numero(valor, esquema):
    """Número pronto para gravar. Inteiro é checado antes de qualquer conversão (sem `float`, sem `str`), com o limite seguro
    (`LIMITE_INTEIRO_SEGURO`); float precisa ser finito. Faixa do esquema compara em `Decimal`."""
    if isinstance(valor, bool) or not isinstance(valor, (int, float)):
        return None, ['número fora do tipo']
    if isinstance(valor, int):
        if abs(valor) > LIMITE_INTEIRO_SEGURO:
            return None, ['número inteiro fora do intervalo seguro']
        exato = Decimal(valor)
    else:
        if not math.isfinite(valor):
            return None, ['número fora do tipo']
        exato = Decimal(str(valor))
    if esquema is not None:
        if esquema.faixa_minima is not None and exato < esquema.faixa_minima:
            return None, ['número abaixo da faixa do atributo']
        if esquema.faixa_maxima is not None and exato > esquema.faixa_maxima:
            return None, ['número acima da faixa do atributo']
    return valor, []


def _escolha(valor, esquema):
    dominio = esquema.dominio if esquema is not None else None
    if not dominio:
        return None, ['escolha sem domínio definido']
    if not isinstance(valor, str):
        return None, ['valor fora do domínio']
    if tem_caractere_proibido(valor):
        return None, ['valor com caractere não permitido']
    return (valor, []) if valor in dominio else (None, ['valor fora do domínio'])


def _valor_do_tipo(atributo, valor):
    """Valor pronto para gravar e erros, pelo tipo do atributo da versão. Atributo somente leitura recusa antes de olhar o valor.
    Ausente (`None`) não vira padrão (ausente ≠ zero). Depois do tipo, o que o esquema manda (formato, faixa, domínio e
    obrigatoriedade) fecha pela mesma validação da importação (`esquema._erros_de_atributo`): a edição individual e a em massa
    recusam o mesmo valor que a publicação recusaria (achado da revisão da PR 172)."""
    esquema = atributo.esquema_atributo
    if esquema is not None and esquema.somente_leitura:
        return None, [ATRIBUTO_SOMENTE_LEITURA]
    if valor is None:
        return None, ['valor não informado']
    pronto, erros = _valor_por_tipo(atributo, valor, esquema)
    if erros:
        return None, erros
    return pronto, _erros_do_esquema(esquema, pronto)


def _valor_por_tipo(atributo, valor, esquema):
    """Conversão pelo tipo do atributo da versão. A checagem do esquema fica em `_valor_do_tipo`, depois da conversão."""
    tipo = atributo.tipo
    if tipo == 'texto':
        return _texto_livre(valor, 'texto')
    if tipo == 'numero':
        return _numero(valor, esquema)
    if tipo == 'booleano':
        return (valor, []) if isinstance(valor, bool) else (None, ['booleano fora do tipo'])
    if tipo == 'data':
        try:
            return date.fromisoformat(valor).isoformat(), []
        except (TypeError, ValueError):
            return None, ['data fora do tipo: use AAAA-MM-DD']
    if tipo == 'escolha':
        return _escolha(valor, esquema)
    return None, ['atributo sem tipo definido: edição indisponível']


def _erros_do_esquema(esquema, valor_pronto):
    """Formato, faixa, domínio e obrigatoriedade do atributo esperado, pela mesma regra da importação
    (`esquema._erros_de_atributo`). Sem esquema, nada a conferir; o tipo já foi conferido antes daqui."""
    if esquema is None:
        return []
    return _erros_de_atributo(esquema, {esquema.nome: valor_pronto}, 1)


def _forma_canonica(valor):
    """Número na representação decimal canônica (`Decimal` a partir do texto), para comparar o valor lido do JSONB com o
    pronto. O inteiro não passa por `float`: acima de 2**53 o float arredonda e dois valores diferentes virariam iguais.
    Booleano, texto e o resto voltam como estão (bool não é número aqui)."""
    if isinstance(valor, bool) or not isinstance(valor, (int, float, Decimal)):
        return valor
    return Decimal(str(valor))


def _mesmo_valor(gravado, novo):
    """Mesmo valor entre o que voltou do JSONB e o pronto para gravar: número compara pela forma decimal (`12`, `12.0` e
    `Decimal('12')` são o mesmo valor); o resto, por igualdade. A chave de envio repetida com valor diferente segue
    recusada (CHAVE_EM_USO)."""
    return _forma_canonica(gravado) == _forma_canonica(novo)


def propor_valor(pessoa, feicao_id, nome, valor, *, chave_envio=None):
    """Proposta nova de valor para `nome` na feição (R36, R37). Exige `propor_alteracao_atributo` no nó. Com proposta aberta
    no mesmo atributo, a nova e a anterior viram `conflito` (nenhuma sobrescreve). A chave de envio repetida pela mesma
    pessoa devolve a proposta gravada, sem linha nova."""
    _confere_nome(nome)
    feicao = feicao_da_pessoa(pessoa, ACAO_PROPOR, feicao_id)
    prazo = _prazo_do_lote(_relogio_monotonico())  # antes da primeira trava; cada uma espera só o que sobra (achado da PR 172)
    with transaction.atomic():
        _travar(Feicao.objects.select_for_update().filter(pk=feicao.pk), _espera_da_trava(prazo))  # ALTO-3: travada até o fim
        if not _confere_alcance_travado(pessoa, ACAO_PROPOR, [feicao], prazo):
            raise Feicao.DoesNotExist()
        atributo = _le_na_feicao(pessoa, feicao, nome)
        if atributo is None:
            raise RecusaAtributo([NAO_ENCONTRADO])
        valor_pronto, erros = _valor_do_tipo(atributo, valor)
        if erros:
            raise RecusaAtributo(erros)
        if chave_envio is not None:
            ja_gravada = PropostaAtributo.objects.filter(empresa_id=feicao.empresa_id, chave_envio=chave_envio,
                                                         proposto_por_id=pessoa.pk).first()
            if ja_gravada is not None:  # reenvio idêntico devolve a gravada; a mesma chave para outra operação recusa
                if (ja_gravada.feicao_id == feicao.pk and ja_gravada.nome_atributo == nome
                        and _mesmo_valor(ja_gravada.valor_proposto, valor_pronto)):
                    return ja_gravada
                raise RecusaAtributo([CHAVE_EM_USO])
        proposta = _gravar_proposta(pessoa, feicao, nome, valor_pronto, chave_envio=chave_envio)
        auditar('atributo_proposto', pessoa=pessoa, alvo=proposta, empresa_id=feicao.empresa_id,
                detalhes={'feicao_id': feicao.pk, 'atributo_id': atributo.pk, 'versao': feicao.versao.numero})
    return proposta


CHAVES_DE_ENVIO = frozenset({'proposta_chave_envio_unica', 'lote_chave_envio_unica'})  # nomes das UniqueConstraint (models.py)


def _colisao_de_chave(erro):
    """A violação veio da unicidade da chave de envio? Confere o nome da constraint no diagnóstico do psycopg."""
    return getattr(getattr(erro.__cause__, 'diag', None), 'constraint_name', None) in CHAVES_DE_ENVIO


def _gravar_proposta(pessoa, feicao, nome, valor_pronto, *, lote=None, chave_envio=None):
    """Grava a proposta da feição. Com proposta aberta no mesmo atributo, a nova e as abertas viram `conflito` (R37).
    Quem chama já travou a feição (`SELECT FOR UPDATE`) e validou o valor."""
    ha_aberta = PropostaAtributo.objects.filter(feicao=feicao, nome_atributo=nome, estado__in=ESTADOS_PROPOSTA_ABERTA).exists()
    try:
        with transaction.atomic():  # savepoint: a colisão da chave (outra feição, mesma pessoa) não derruba a transação
            proposta = PropostaAtributo.objects.create(
                empresa_id=feicao.empresa_id, fazenda_id=feicao.fazenda_id, feicao=feicao, nome_atributo=nome,
                valor_proposto=valor_pronto, estado='conflito' if ha_aberta else 'proposto', proposto_por_id=pessoa.pk,
                chave_envio=chave_envio, lote_id=lote.pk if lote is not None else None,
            )
    except IntegrityError as erro:
        if chave_envio is None or not _colisao_de_chave(erro):
            raise  # outra constraint (FK composta, por exemplo) não vira recusa de chave
        raise RecusaAtributo([CHAVE_EM_USO]) from None
    if ha_aberta:  # só as 'proposto' viram conflito; as já em conflito não são regravadas (achado 6)
        PropostaAtributo.objects.filter(feicao=feicao, nome_atributo=nome, estado='proposto').exclude(pk=proposta.pk) \
            .update(estado='conflito')
    return proposta


def _pode_na_feicao(pessoa, acao, feicao):
    """`pode(acao)` no nó da feição (ou na fazenda, sem nó): mesma regra de `feicao_da_pessoa`, sem consultar de novo."""
    return pode(pessoa, acao, alvo_da_feicao(feicao))


def _feicoes_do_lote(pessoa, acao, ids, prazo=None):
    """Feições do lote. Lê sem trava e checa o alcance; só então trava (`SELECT FOR UPDATE OF feição`, ALTO-3) as autorizadas
    (achado 8 da PR 172). Inexistente ou fora do alcance: o lote inteiro é recusado com a mesma mensagem (R49, C5), sem
    trava nem 409 para quem não pode ver a feição. Feição de outra camada: recusa do lote. `prazo`: o absoluto do lote,
    repassado às travas e à cadeia de escopo (achado da revisão da PR 172)."""
    lidas = list(Feicao.objects.select_related('sub_area', 'fazenda', 'versao__camada').filter(pk__in=ids))
    if len(lidas) != len(ids) or not all(_pode_na_feicao(pessoa, acao, feicao) for feicao in lidas):
        raise RecusaAtributo([FEICAO_NAO_ENCONTRADA])
    feicoes = _travar(Feicao.objects.select_related('sub_area', 'fazenda', 'versao__camada').select_for_update(of=('self',))
                      .filter(pk__in=[feicao.pk for feicao in lidas]).order_by('pk'), _espera_da_trava(prazo))
    if len(feicoes) != len(ids):  # apagada entre a leitura e a trava: como inexistente
        raise RecusaAtributo([FEICAO_NAO_ENCONTRADA])
    if not _confere_alcance_travado(pessoa, acao, feicoes, prazo):  # arquivada enquanto esperava: fora do alcance
        raise RecusaAtributo([FEICAO_NAO_ENCONTRADA])
    if len({feicao.versao_id for feicao in feicoes}) != 1:
        raise RecusaAtributo([LOTE_MISTO])
    return feicoes


def _confere_forma_do_lote(ids):
    """Lote vazio, repetido ou acima de `LOTE_EDICAO_MAXIMO` recusa antes de olhar feição (ALTO-4). Repetido vem antes do teto."""
    if not ids:
        raise RecusaAtributo([LOTE_VAZIO])
    if len(set(ids)) != len(ids):
        raise RecusaAtributo([LOTE_REPETIDO])


def _atributo_lido_no_lote(pessoa, feicoes, nome):
    """Atributo visível `nome` da versão (definição e restrições carregadas uma vez, não por feição) que `pessoa` lê em cada
    nó distinto do lote; None quando não existe/está oculto ou algum nó não lê. As feições do lote compartilham a versão
    (`_feicoes_do_lote`), então o atributo é um só; a leitura continua decidida por nó (C5, R49b)."""
    versao = feicoes[0].versao
    atributo = AtributoVersao.objects.select_related('esquema_atributo').filter(
        versao=versao, nome=nome, visivel=True).first()
    if atributo is None:
        return None
    restricoes = _restricoes_de(versao.empresa_id, _camadas_esperadas_da_versao(versao), [nome])
    lidos_por_no = {}
    for feicao in feicoes:
        chave = feicao.sub_area_id
        if chave not in lidos_por_no:
            lidos_por_no[chave] = _lidos(pessoa, versao.empresa_id, feicao.fazenda_id, feicao.sub_area, restricoes)
        if nome not in lidos_por_no[chave]:
            return None
    return atributo


def _valor_do_lote(pessoa, feicoes, nome, valor):
    """Valor pronto do lote. O atributo tem de ser lido por `pessoa` em cada feição (C5, R49b: restrito sem categoria no nó de
    uma delas derruba o lote) e o valor tem de passar no tipo do atributo da versão."""
    atributo = _atributo_lido_no_lote(pessoa, feicoes, nome)
    if atributo is None:
        raise RecusaAtributo([NAO_ENCONTRADO])
    valor_pronto, erros = _valor_do_tipo(atributo, valor)
    if erros:
        raise RecusaAtributo(erros)
    return valor_pronto


def _recupera_lote(pessoa, ja_gravado, ids, nome, valor, prazo=None):
    """Reenvio com chave já usada pela pessoa: devolve o lote gravado se o pedido é o mesmo, mesmo com o teto reduzido depois
    da gravação (achado 5 da PR 172). Autorização e alcance são checados antes; lote diferente recusa (CHAVE_EM_USO).
    `prazo`: o absoluto do lote, repassado às travas."""
    feicoes = _feicoes_do_lote(pessoa, ACAO_PROPOR, ids, prazo)
    valor_pronto = _valor_do_lote(pessoa, feicoes, nome, valor)
    if _mesmo_lote(ja_gravado, feicoes, nome, valor_pronto):
        return ja_gravado
    raise RecusaAtributo([CHAVE_EM_USO])


def _cria_lote(pessoa, feicoes, nome, valor_pronto, chave_envio):
    """Grava o `LoteEdicao`, uma proposta por feição e a auditoria. Quem chama já travou as feições e validou o lote."""
    versao = feicoes[0].versao
    try:
        with transaction.atomic():  # savepoint: a unicidade é por proponente; a colisão não derruba a transação
            lote = LoteEdicao.objects.create(
                empresa_id=versao.empresa_id, fazenda_id=versao.fazenda_id, versao=versao, nome_atributo=nome,
                total_feicoes=len(feicoes), criado_por_id=pessoa.pk, chave_envio=chave_envio,
            )
    except IntegrityError as erro:
        if chave_envio is None or not _colisao_de_chave(erro):
            raise  # só a unicidade da chave de envio vira recusa; o resto relança
        # Reenvio concorrente da mesma pessoa: a outra sessão gravou o lote antes desta (ela segurava a trava das feições).
        # Mesmo conteúdo devolve o gravado, como o reenvio depois do commit; conteúdo diferente segue recusado.
        gravado = _lote_da_chave_na_empresa(pessoa, chave_envio, versao.empresa_id)
        if gravado is not None and _mesmo_lote(gravado, feicoes, nome, valor_pronto):
            return gravado
        raise RecusaAtributo([CHAVE_EM_USO]) from None
    for feicao in feicoes:
        _gravar_proposta(pessoa, feicao, nome, valor_pronto, lote=lote)
    auditar('lote_proposto', pessoa=pessoa, alvo=lote, empresa_id=versao.empresa_id,
            detalhes={'lote_id': lote.pk, 'contagem': len(feicoes)})
    return lote


def propor_em_massa(pessoa, feicao_ids, nome, valor, *, chave_envio=None):
    """Edição em massa (R47 a R50, fase 7b): uma proposta por feição, agrupadas num `LoteEdicao`. Tudo ou nada: lote vazio,
    repetido, acima de `LOTE_EDICAO_MAXIMO` (validado antes de gravar; ALTO-4), de camadas diferentes, com feição fora do
    alcance ou inexistente, atributo que a pessoa não lê em alguma feição ou valor fora do tipo recusa o lote inteiro (422) e
    nada é gravado. Sem `propor_alteracao_atributo` em nenhum alcance da pessoa: 404 (R49a). Cada feição tem a própria linha
    de histórico e de conflito (R50). A chave de envio repetida pela mesma pessoa devolve o lote gravado, mesmo com o teto
    reduzido depois da gravação (achado 5): a recuperação vem antes do teto."""
    ids = list(feicao_ids)
    if not age_exercivel(pessoa, ACAO_PROPOR):
        raise Feicao.DoesNotExist()
    _confere_forma_do_lote(ids)
    _confere_nome(nome)
    prazo = _prazo_do_lote(_relogio_monotonico())  # antes da primeira trava; cada uma espera só o que sobra (achado da PR 172)
    with transaction.atomic():
        if chave_envio is not None:
            ja_gravado = _lote_da_chave(pessoa, chave_envio, ids)
            if ja_gravado is not None:
                return _recupera_lote(pessoa, ja_gravado, ids, nome, valor, prazo)
        if len(ids) > settings.LOTE_EDICAO_MAXIMO:
            raise RecusaAtributo([LOTE_ACIMA.format(settings.LOTE_EDICAO_MAXIMO)])
        feicoes = _feicoes_do_lote(pessoa, ACAO_PROPOR, ids, prazo)
        valor_pronto = _valor_do_lote(pessoa, feicoes, nome, valor)
        return _cria_lote(pessoa, feicoes, nome, valor_pronto, chave_envio)


def _lote_da_chave(pessoa, chave_envio, ids):
    """Lote gravado com a chave, pela mesma pessoa, na empresa das feições pedidas: `lote_chave_envio_unica` é por empresa, então
    a mesma chave em outra empresa é outro envio. Só pede feições (`pk__in`) quando há lote com o mesmo tamanho, para o lote
    não montar consulta grande antes do teto. A autorização fica em `_recupera_lote`."""
    candidatos = LoteEdicao.objects.filter(chave_envio=chave_envio, criado_por_id=pessoa.pk, total_feicoes=len(ids))
    if not candidatos.exists():
        return None
    empresas = Feicao.objects.filter(pk__in=ids).order_by().values_list('empresa_id', flat=True).distinct()
    return candidatos.filter(empresa_id__in=list(empresas)).first()


def _lote_da_chave_na_empresa(pessoa, chave_envio, empresa_id):
    """Lote gravado com a chave, pela mesma pessoa, na empresa dada (recuperação depois de colisão de unicidade)."""
    return LoteEdicao.objects.filter(chave_envio=chave_envio, criado_por_id=pessoa.pk, empresa_id=empresa_id).first()


def _mesmo_lote(lote, feicoes, nome, valor):
    """Reenvio idêntico: o lote gravado tem as mesmas feições, o mesmo atributo e o mesmo valor normalizado."""
    gravadas = list(PropostaAtributo.objects.filter(lote_id=lote.pk).values_list('feicao_id', 'nome_atributo', 'valor_proposto'))
    return (lote.nome_atributo == nome and {feicao for feicao, _, _ in gravadas} == {feicao.pk for feicao in feicoes}
            and all(nome_gravado == nome and _mesmo_valor(valor_gravado, valor) for _, nome_gravado, valor_gravado in gravadas))


def propostas_do_lote(lote):
    """Id da proposta de cada feição do lote (`feicao_id`, `proposta_id`), em ordem de feição. É o que a decisão em lote pede."""
    return [{'feicao_id': feicao_id, 'proposta_id': proposta_id} for feicao_id, proposta_id in
            PropostaAtributo.objects.filter(lote_id=lote.pk).order_by('feicao_id').values_list('feicao_id', 'pk')]


def decidir_proposta(pessoa, proposta_id, *, aceitar, justificativa='', em_lote=False):
    """Valida (`aceitar=True`) ou recusa a proposta (R36, R37, C5). Exige `validar_atributo` no nó. Quem propôs não decide a
    própria proposta (422). Proposta já decidida devolve a decisão gravada, sem gravar de novo (ALTO-3). Validar grava o valor
    oficial e recusa as outras propostas abertas do mesmo atributo. `em_lote`: item em conflito não entra na aceitação e
    fica pendente, devolvido como está (R48); a checagem de quem propôs vale antes disso. O prazo monotônico começa antes da
    primeira trava, como no lote (achado da revisão da PR 172)."""
    return _decidir(pessoa, proposta_id, aceitar=aceitar, justificativa=justificativa, em_lote=em_lote,
                    prazo=_prazo_do_lote(_relogio_monotonico()))[0]


def _decidir(pessoa, proposta_id, *, aceitar, justificativa='', em_lote=False, prazo=None):
    """Corpo de `decidir_proposta`. Devolve (proposta, decidiu): `decidiu` é falso quando a proposta já estava decidida ou ficou
    em conflito no lote (pendente), para o lote contar só o que gravou. `prazo`: o absoluto do lote; antes de cada aquisição
    (a feição e cada linha da cadeia de escopo) o restante é recalculado, para a soma não passar do orçamento total."""
    proposta = PropostaAtributo.objects.select_related('feicao__sub_area', 'feicao__fazenda', 'feicao__versao__camada').filter(
        pk=proposta_id).first()
    if proposta is None:
        raise PropostaAtributo.DoesNotExist()
    feicao = feicao_da_pessoa(pessoa, ACAO_VALIDAR, proposta.feicao_id)
    with transaction.atomic():
        _travar(Feicao.objects.select_for_update().filter(pk=feicao.pk), _espera_da_trava(prazo))  # ALTO-3: decide depois de travar
        if not _confere_alcance_travado(pessoa, ACAO_VALIDAR, [feicao], prazo):
            raise Feicao.DoesNotExist()  # arquivada enquanto esperava a trava: a decisão não grava (como fora do alcance)
        proposta.refresh_from_db()
        if proposta.estado not in ESTADOS_PROPOSTA_ABERTA:
            return proposta, False
        if proposta.proposto_por_id == pessoa.pk:
            raise RecusaAtributo(['quem propôs não valida a própria proposta'])
        if em_lote and proposta.estado == 'conflito':
            return proposta, False
        atributo = _le_na_feicao(pessoa, feicao, proposta.nome_atributo)
        if atributo is None:
            raise RecusaAtributo([NAO_ENCONTRADO])
        justificativa_limpa = ''
        if (justificativa or '').strip():  # o texto de usuário passa pela mesma checagem, aceite ou recusa
            justificativa_limpa, erros = _texto_livre(justificativa, 'justificativa')
            if erros:
                raise RecusaAtributo(erros)
        elif not aceitar:
            raise RecusaAtributo(['recusa exige justificativa'])
        campos = {'decidido_por_id': pessoa.pk, 'decidido_em': timezone.now(), 'justificativa': justificativa_limpa}
        for campo, valor_decidido in campos.items():
            setattr(proposta, campo, valor_decidido)
        if aceitar:
            proposta.estado = 'validado'
            proposta.save(update_fields=['estado', *campos])
            ValorAtributoValidado.objects.create(
                empresa_id=feicao.empresa_id, fazenda_id=feicao.fazenda_id, feicao=feicao, nome_atributo=proposta.nome_atributo,
                valor=proposta.valor_proposto, fonte=_texto_do_esquema(atributo, 'fonte'),
                metodo=_texto_do_esquema(atributo, 'metodo'), proposta=proposta, validado_por_id=pessoa.pk,
            )
            PropostaAtributo.objects.filter(feicao=feicao, nome_atributo=proposta.nome_atributo, estado__in=ESTADOS_PROPOSTA_ABERTA) \
                .exclude(pk=proposta.pk).update(estado='recusado', **campos)
            acao_de_auditoria = 'atributo_validado'
        else:
            proposta.estado = 'recusado'
            proposta.save(update_fields=['estado', *campos])
            # Recusa não grava valor oficial; as demais abertas continuam para outra decisão.
            acao_de_auditoria = 'atributo_recusado'
        auditar(acao_de_auditoria, pessoa=pessoa, alvo=proposta, empresa_id=feicao.empresa_id,
                detalhes={'feicao_id': feicao.pk, 'atributo_id': atributo.pk, 'versao': feicao.versao.numero})
    return proposta, True


def _pode_validar_no_lote(pessoa, lote):
    """O lote existe para quem pode `validar_atributo` na fazenda dele ou no nó de alguma feição dele. Sem lista fixa: o
    `pode` de cada alvo decide (achado 3 da rodada de 2026-12-11)."""
    if pode(pessoa, ACAO_VALIDAR, lote.fazenda):
        return True
    feicoes = Feicao.objects.select_related('sub_area', 'fazenda').filter(
        pk__in=PropostaAtributo.objects.filter(lote_id=lote.pk).values('feicao_id'))
    return any(_pode_na_feicao(pessoa, ACAO_VALIDAR, feicao) for feicao in feicoes)


def _lote_e_propostas_do_lote(pessoa, lote_id, itens):
    """Validações do lote antes de qualquer trava (R48): lote visível para a pessoa, quem propôs não valida, lista não vazia e
    dentro do limite, sem item repetido e todo item do lote. Devolve (lote, {proposta_id: proposta}); recusa com a mensagem certa."""
    lote = LoteEdicao.objects.select_related('fazenda').filter(pk=lote_id).first()
    # Lote de outra fazenda ou inexistente: a mesma resposta (404, C5), sem revelar que existe.
    if lote is None or not age_exercivel(pessoa, ACAO_VALIDAR) or not _pode_validar_no_lote(pessoa, lote):
        raise LoteEdicao.DoesNotExist()
    if lote.criado_por_id == pessoa.pk:  # quem propôs o lote não valida nenhum item (R48), antes de olhar os itens
        raise RecusaAtributo([QUEM_PROPOS])
    if not itens:
        raise RecusaAtributo([LOTE_VAZIO])
    if len(itens) > settings.LOTE_EDICAO_MAXIMO:  # antes de montar a consulta de `pk__in` (achado 12)
        raise RecusaAtributo([LOTE_ACIMA.format(settings.LOTE_EDICAO_MAXIMO)])
    ids = [item['proposta_id'] for item in itens]
    if len(set(ids)) != len(ids):
        raise RecusaAtributo([ITEM_REPETIDO])
    propostas = {proposta.pk: proposta for proposta in PropostaAtributo.objects.filter(lote_id=lote.pk, pk__in=ids)}
    if len(propostas) != len(ids):
        raise RecusaAtributo([ITEM_FORA_DO_LOTE])
    return lote, propostas


def _decidir_itens_do_lote(pessoa, ordem, prazo):
    """Decide os itens já ordenados por feição (ALTO-3), dentro da transação do lote. `prazo` é o absoluto do lote (achado 7):
    cada item e cada trava dentro dele esperam só o que sobrou dele, recalculado antes da aquisição. Devolve (resultados,
    decididas, conflitos)."""
    resultados, decididas, conflitos = [], [], []
    for item in ordem:
        if _restante_ms(prazo) < 1:  # menos de 1 ms de orçamento: recusa, sem travar (0 no PostgreSQL seria sem limite)
            raise TravaOcupada()
        try:
            decidida, decidiu = _decidir(pessoa, item['proposta_id'], aceitar=item['aceitar'],
                                         justificativa=item.get('justificativa', ''), em_lote=True, prazo=prazo)
        except Feicao.DoesNotExist:  # fora do alcance ou inexistente: o item não existe para quem decide (sem vazar existência)
            raise RecusaAtributo([ITEM_FORA_DO_LOTE])
        resultados.append({'proposta_id': decidida.pk, 'estado': decidida.estado})
        if decidiu:
            decididas.append(decidida.pk)
        elif decidida.estado == 'conflito':
            conflitos.append(decidida.pk)
    return resultados, decididas, conflitos


def decidir_lote(pessoa, lote_id, itens):
    """Validação em lote (R48, fase 7b): cada item é `decidir_proposta` com `validar_atributo` na própria feição, travada por
    `SELECT FOR UPDATE` na ordem da feição (ALTO-3). `itens`: dicts com `proposta_id`, `aceitar` e `justificativa`. Itens em
    conflito ficam pendentes. Quem propôs o lote não valida nenhum item (422 do lote). Tudo ou nada: qualquer recusa desfaz o
    lote inteiro. Sem `validar_atributo` em nenhum alcance da pessoa: 404. Reenviar o lote não duplica decisão: item já decidido
    devolve a decisão gravada."""
    lote, propostas = _lote_e_propostas_do_lote(pessoa, lote_id, itens)
    ordem = sorted(itens, key=lambda item: (propostas[item['proposta_id']].feicao_id, item['proposta_id']))
    prazo = _prazo_do_lote(_relogio_monotonico())
    with transaction.atomic():
        resultados, decididas, conflitos = _decidir_itens_do_lote(pessoa, ordem, prazo)
        if decididas:  # lote sem decisão gravada (tudo já decidido ou em conflito) não gera evento
            auditar('lote_decidido', pessoa=pessoa, alvo=lote, empresa_id=lote.empresa_id,
                    detalhes={'lote_id': lote.pk, 'contagem': len(decididas), 'conflitos': len(conflitos),
                              'ids_em_conflito': conflitos})
    return {'lote_id': lote.pk, 'itens': resultados}


def _texto_do_esquema(atributo, campo):
    """Fonte ou método do atributo esperado; vazio quando a versão não tem esquema ou o campo não foi informado (ausente)."""
    esquema = atributo.esquema_atributo
    return getattr(esquema, campo) if esquema is not None else ''


def _valor_exibido(validado, abertas):
    """Valor oficial = último validado sobre a feição (R38). A proposta em aberto sai à parte, em `proposta_aberta` (a mais
    recente, RF-14): nunca vira `valor`, mesmo com valor validado. Sem nada, 'sem_valor_validado' (ausente, não zero).
    `abertas` vem em ordem de id, então a última é a mais recente (validar recusa as abertas, logo toda aberta é posterior)."""
    pendente = None
    if abertas:
        ultima = abertas[-1]
        pendente = {'proposta_id': ultima.pk, 'estado': ultima.estado, 'valor_proposto': ultima.valor_proposto}
    if validado is not None:
        return {'situacao': 'validado', 'valor': validado.valor, 'validado_em': validado.validado_em.isoformat(),
                'proposta_aberta': pendente}
    if pendente is not None:
        return {'situacao': 'nao_validado', 'valor': None, 'valor_proposto': pendente['valor_proposto'], 'proposta_aberta': pendente}
    return {'situacao': 'sem_valor_validado', 'valor': None, 'proposta_aberta': None}


def proveniencia(atributo, validado=None):
    """Fonte, data, unidade e método do atributo (R40). Ausente sai como None, nunca como vazio ou zero. Atributo derivado
    (interpolação, raster, sensoriamento) leva o rótulo 'estimativa', nunca medição de campo (DEFINICAO §8.2)."""
    return {
        'fonte': _texto_do_esquema(atributo, 'fonte') or None,
        'metodo': _texto_do_esquema(atributo, 'metodo') or None,
        'unidade': atributo.unidade or None,
        'data': validado.validado_em.isoformat() if validado is not None else None,
        'rotulo': 'estimativa' if atributo.derivado else None,
    }


def valor_exibido(feicao, nome):
    """Valor exibido de `nome` na feição, lido sem instantâneo (uso fora do histórico). O histórico usa `_valor_exibido` no
    mesmo estado travado (achado 8)."""
    validado = ValorAtributoValidado.objects.filter(feicao=feicao, nome_atributo=nome).order_by('-id').first()
    abertas = list(PropostaAtributo.objects.filter(feicao=feicao, nome_atributo=nome, estado__in=ESTADOS_PROPOSTA_ABERTA).order_by('id'))
    return _valor_exibido(validado, abertas)


def _feicao_consultavel(pessoa, feicao_id):
    """Feição que `pessoa` lê com a versão numa revisão consultável (achado 15, A42): versão só em análise ou arquivada, sem
    `ver_revisao_em_analise`, responde como feição inexistente (C5). Mesma regra da rota de feições, `versoes_visiveis`."""
    feicao = feicao_da_pessoa(pessoa, ACAO_DE_LEITURA, feicao_id)
    if not versoes_visiveis(pessoa, feicao.fazenda, consultaveis=True).filter(pk=feicao.versao_id).exists():
        raise Feicao.DoesNotExist()
    return feicao


def historico(pessoa, feicao_id, nome):
    """Histórico de um atributo da feição, com valor exibido e proveniência (R38, R40; ALTO-7). Exige `ver` no nó e atributo
    lido por `pessoa`; senão, 404 igual ao de atributo inexistente (C5)."""
    _confere_nome(nome)
    feicao = _feicao_consultavel(pessoa, feicao_id)
    atributo = _le_na_feicao(pessoa, feicao, nome)
    if atributo is None:
        raise AtributoVersao.DoesNotExist()
    # Um comando só, sem trava (achado 1 da rodada de 2026-12-11): sem `FOR UPDATE`, a leitura não espera decisão nem gera 409.
    # Em READ COMMITTED cada comando enxerga um instantâneo do início dele (PostgreSQL 18, "Transaction Isolation",
    # https://www.postgresql.org/docs/18/transaction-iso.html): o validado e as propostas saem do mesmo comando. O validado é
    # o da proposta mais recente que tem `ValorAtributoValidado` (a validação grava os dois juntos, e validar recusa as
    # abertas, então a validada mais recente tem o maior id).
    validado_da_proposta = ValorAtributoValidado.objects.filter(proposta=OuterRef('pk'))
    propostas = list(PropostaAtributo.objects.filter(feicao=feicao, nome_atributo=nome).annotate(
        _validado_valor=Subquery(validado_da_proposta.values('valor')[:1], output_field=JSONField()),
        _validado_em=Subquery(validado_da_proposta.values('validado_em')[:1], output_field=DateTimeField()),
    ).order_by('id'))
    # Anotações do próprio comando (não campos do modelo): valor e data da validação de cada proposta.
    com_validado = [(getattr(proposta, '_validado_valor', None), getattr(proposta, '_validado_em', None)) for proposta in propostas]
    com_validado = [(valor, em) for valor, em in com_validado if em is not None]
    validado = SimpleNamespace(valor=com_validado[-1][0], validado_em=com_validado[-1][1]) if com_validado else None
    abertas = [proposta for proposta in propostas if proposta.estado in ESTADOS_PROPOSTA_ABERTA]
    return {
        'atributo': nome,
        'proveniencia': proveniencia(atributo, validado),
        'valor_exibido': _valor_exibido(validado, abertas),
        'historico': [
            {
                'proposta_id': proposta.pk, 'estado': proposta.estado, 'valor_proposto': proposta.valor_proposto,
                'proposto_por_id': proposta.proposto_por_id, 'proposto_em': proposta.proposto_em.isoformat(),
                'decidido_por_id': proposta.decidido_por_id,
                'decidido_em': proposta.decidido_em.isoformat() if proposta.decidido_em else None,
                'justificativa': proposta.justificativa,
            }
            for proposta in propostas
        ],
    }
