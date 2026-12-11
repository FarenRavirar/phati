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
import unicodedata
from datetime import date
from decimal import Decimal

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from catalogo.models import (ESTADOS_PROPOSTA_ABERTA, AtributoVersao, Feicao, ItemRevisao, LoteEdicao, MarcaAtributo,
                             PropostaAtributo, ValorAtributoValidado)
from catalogo.padroes_pessoais import casa_algum_padrao, padroes_vivos
from comum.auditoria import auditar
from permissao.categorias_dado import CHAVE_CATEGORIA_PESSOAL
from permissao.models import BASES_COM_CATEGORIA, CategoriaDado
from permissao.pode import Alvo, age_em_algum_escopo, memoria_de, pode
from territorio.models import SubArea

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
ITEM_FORA_DO_LOTE = 'proposta fora deste lote'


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
    def __init__(self, erros):
        super().__init__(erros)
        self.erros = list(erros)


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
    """Texto de usuário: não vazio, até `TAMANHO_TEXTO` e sem `<` nem `>` (HTML é hostil; AGENTS §Código). (valor, erros)."""
    if not isinstance(texto, str) or not texto.strip():
        return None, [f'{rotulo} vazio ou fora do tipo']
    if len(texto) > TAMANHO_TEXTO:
        return None, [f'{rotulo} longo demais']
    if '<' in texto or '>' in texto:
        return None, [f'{rotulo} com caractere não permitido']
    return texto.strip(), []


def _valor_do_tipo(atributo, valor):
    """Valor pronto para gravar e erros, pelo tipo do atributo da versão. Ausente (`None`) não vira padrão (ausente ≠ zero).
    Faixa e domínio vêm do atributo esperado quando a versão tem esquema (`esquema_atributo`)."""
    if valor is None:
        return None, ['valor não informado']
    tipo = atributo.tipo
    esquema = atributo.esquema_atributo
    if tipo == 'texto':
        return _texto_livre(valor, 'texto')
    if tipo == 'numero':
        if isinstance(valor, bool) or not isinstance(valor, (int, float)) or not math.isfinite(valor):
            return None, ['número fora do tipo']
        if esquema is not None:
            if esquema.faixa_minima is not None and Decimal(str(valor)) < esquema.faixa_minima:
                return None, ['número abaixo da faixa do atributo']
            if esquema.faixa_maxima is not None and Decimal(str(valor)) > esquema.faixa_maxima:
                return None, ['número acima da faixa do atributo']
        return valor, []
    if tipo == 'booleano':
        return (valor, []) if isinstance(valor, bool) else (None, ['booleano fora do tipo'])
    if tipo == 'data':
        try:
            return date.fromisoformat(valor).isoformat(), []
        except (TypeError, ValueError):
            return None, ['data fora do tipo: use AAAA-MM-DD']
    if tipo == 'escolha':
        dominio = esquema.dominio if esquema is not None else None
        if not dominio:
            return None, ['escolha sem domínio definido']
        return (valor, []) if isinstance(valor, str) and valor in dominio else (None, ['valor fora do domínio'])
    return None, ['atributo sem tipo definido: edição indisponível']


def propor_valor(pessoa, feicao_id, nome, valor, *, chave_envio=None):
    """Proposta nova de valor para `nome` na feição (R36, R37). Exige `propor_alteracao_atributo` no nó. Com proposta aberta
    no mesmo atributo, a nova e a anterior viram `conflito` (nenhuma sobrescreve). A chave de envio repetida pela mesma
    pessoa devolve a proposta gravada, sem linha nova."""
    feicao = feicao_da_pessoa(pessoa, ACAO_PROPOR, feicao_id)
    with transaction.atomic():
        Feicao.objects.select_for_update().get(pk=feicao.pk)  # ALTO-3: a feição fica travada até o fim da gravação
        if chave_envio is not None:
            ja_gravada = PropostaAtributo.objects.filter(empresa_id=feicao.empresa_id, chave_envio=chave_envio,
                                                         proposto_por_id=pessoa.pk).first()
            if ja_gravada is not None:
                return ja_gravada
        atributo = _le_na_feicao(pessoa, feicao, nome)
        if atributo is None:
            raise RecusaAtributo([NAO_ENCONTRADO])
        valor_pronto, erros = _valor_do_tipo(atributo, valor)
        if erros:
            raise RecusaAtributo(erros)
        proposta = _gravar_proposta(pessoa, feicao, nome, valor_pronto, chave_envio=chave_envio)
        auditar('atributo_proposto', pessoa=pessoa, alvo=proposta, empresa_id=feicao.empresa_id,
                detalhes={'feicao_id': feicao.pk, 'atributo_id': atributo.pk, 'versao': feicao.versao.numero})
    return proposta


def _gravar_proposta(pessoa, feicao, nome, valor_pronto, *, lote=None, chave_envio=None):
    """Grava a proposta da feição. Com proposta aberta no mesmo atributo, a nova e as abertas viram `conflito` (R37).
    Quem chama já travou a feição (`SELECT FOR UPDATE`) e validou o valor."""
    abertas = list(PropostaAtributo.objects.filter(feicao=feicao, nome_atributo=nome, estado__in=ESTADOS_PROPOSTA_ABERTA))
    proposta = PropostaAtributo.objects.create(
        empresa_id=feicao.empresa_id, fazenda_id=feicao.fazenda_id, feicao=feicao, nome_atributo=nome,
        valor_proposto=valor_pronto, estado='conflito' if abertas else 'proposto', proposto_por_id=pessoa.pk,
        chave_envio=chave_envio, lote_id=lote.pk if lote is not None else None,
    )
    if abertas:
        PropostaAtributo.objects.filter(pk__in=[aberta.pk for aberta in abertas]).update(estado='conflito')
    return proposta


def _pode_na_feicao(pessoa, acao, feicao):
    """`pode(acao)` no nó da feição (ou na fazenda, sem nó): mesma regra de `feicao_da_pessoa`, sem consultar de novo."""
    return pode(pessoa, acao, alvo_da_feicao(feicao))


def _feicoes_do_lote(pessoa, acao, ids):
    """Feições do lote travadas por id (ALTO-3, `SELECT FOR UPDATE OF feição`). Inexistente, fora do alcance ou de outra
    camada: o lote inteiro é recusado (R49, C5), com a mesma mensagem para inexistente e fora do alcance."""
    feicoes = list(Feicao.objects.select_related('sub_area', 'fazenda', 'versao__camada').select_for_update(of=('self',))
                   .filter(pk__in=ids).order_by('pk'))
    if len(feicoes) != len(ids) or not all(_pode_na_feicao(pessoa, acao, feicao) for feicao in feicoes):
        raise RecusaAtributo([FEICAO_NAO_ENCONTRADA])
    if len({feicao.versao_id for feicao in feicoes}) != 1:
        raise RecusaAtributo([LOTE_MISTO])
    return feicoes


def propor_em_massa(pessoa, feicao_ids, nome, valor, *, chave_envio=None):
    """Edição em massa (R47 a R50, fase 7b): uma proposta por feição, agrupadas num `LoteEdicao`. Tudo ou nada: lote vazio,
    acima de `LOTE_EDICAO_MAXIMO` (validado aqui, antes de gravar; ALTO-4), repetido, de camadas diferentes, com feição fora
    do alcance ou inexistente, atributo que a pessoa não lê em alguma feição ou valor fora do tipo recusa o lote inteiro (422)
    e nada é gravado. Sem `propor_alteracao_atributo` em nenhum alcance da pessoa: 404 (R49a). Cada feição tem a própria
    linha de histórico e de conflito (R50). A chave de envio repetida pela mesma pessoa devolve o lote gravado."""
    ids = list(feicao_ids)
    if not age_em_algum_escopo(pessoa, ACAO_PROPOR):
        raise Feicao.DoesNotExist()
    if not ids:
        raise RecusaAtributo([LOTE_VAZIO])
    if len(ids) > settings.LOTE_EDICAO_MAXIMO:
        raise RecusaAtributo([LOTE_ACIMA.format(settings.LOTE_EDICAO_MAXIMO)])
    if len(set(ids)) != len(ids):
        raise RecusaAtributo([LOTE_REPETIDO])
    with transaction.atomic():
        feicoes = _feicoes_do_lote(pessoa, ACAO_PROPOR, ids)
        versao = feicoes[0].versao
        if chave_envio is not None:
            ja_gravado = LoteEdicao.objects.filter(empresa_id=versao.empresa_id, chave_envio=chave_envio,
                                                   criado_por_id=pessoa.pk).first()
            if ja_gravado is not None:
                return ja_gravado
        atributos_lidos = []
        for feicao in feicoes:
            atributo = _le_na_feicao(pessoa, feicao, nome)
            if atributo is None:  # restrito sem categoria no nó desta feição: o lote inteiro cai (C5, R49b)
                raise RecusaAtributo([NAO_ENCONTRADO])
            atributos_lidos.append(atributo)
        valor_pronto, erros = _valor_do_tipo(atributos_lidos[0], valor)
        if erros:
            raise RecusaAtributo(erros)
        lote = LoteEdicao.objects.create(
            empresa_id=versao.empresa_id, fazenda_id=versao.fazenda_id, versao=versao, nome_atributo=nome,
            total_feicoes=len(feicoes), criado_por_id=pessoa.pk, chave_envio=chave_envio,
        )
        for feicao in feicoes:
            _gravar_proposta(pessoa, feicao, nome, valor_pronto, lote=lote)
        auditar('lote_proposto', pessoa=pessoa, alvo=lote, empresa_id=versao.empresa_id,
                detalhes={'lote_id': lote.pk, 'contagem': len(feicoes)})
    return lote


def decidir_proposta(pessoa, proposta_id, *, aceitar, justificativa='', em_lote=False):
    """Valida (`aceitar=True`) ou recusa a proposta (R36, R37, C5). Exige `validar_atributo` no nó. Quem propôs não decide a
    própria proposta (422). Proposta já decidida devolve a decisão gravada, sem gravar de novo (ALTO-3). Validar grava o valor
    oficial e recusa as outras propostas abertas do mesmo atributo. `em_lote`: item em conflito não entra na aceitação e
    fica pendente, devolvido como está (R48); a checagem de quem propôs vale antes disso."""
    proposta = PropostaAtributo.objects.select_related('feicao__sub_area', 'feicao__fazenda', 'feicao__versao__camada').filter(
        pk=proposta_id).first()
    if proposta is None:
        raise PropostaAtributo.DoesNotExist()
    feicao = feicao_da_pessoa(pessoa, ACAO_VALIDAR, proposta.feicao_id)
    with transaction.atomic():
        Feicao.objects.select_for_update().get(pk=feicao.pk)  # ALTO-3: a decisão trava a feição antes de ler o estado
        proposta.refresh_from_db()
        if proposta.estado not in ESTADOS_PROPOSTA_ABERTA:
            return proposta
        if proposta.proposto_por_id == pessoa.pk:
            raise RecusaAtributo(['quem propôs não valida a própria proposta'])
        if em_lote and proposta.estado == 'conflito':
            return proposta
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
    return proposta


def decidir_lote(pessoa, lote_id, itens):
    """Validação em lote (R48, fase 7b): cada item é `decidir_proposta` com `validar_atributo` na própria feição, travada por
    `SELECT FOR UPDATE` na ordem da feição (ALTO-3). `itens`: dicts com `proposta_id`, `aceitar` e `justificativa`. Itens em
    conflito ficam pendentes. Quem propôs o lote não valida nenhum item (422 do lote). Tudo ou nada: qualquer recusa desfaz o
    lote inteiro. Sem `validar_atributo` em nenhum alcance da pessoa: 404. Reenviar o lote não duplica decisão: item já decidido
    devolve a decisão gravada."""
    lote = LoteEdicao.objects.filter(pk=lote_id).first()
    if lote is None or not age_em_algum_escopo(pessoa, ACAO_VALIDAR):
        raise LoteEdicao.DoesNotExist()
    if not itens:
        raise RecusaAtributo([LOTE_VAZIO])
    ids = [item['proposta_id'] for item in itens]
    if len(set(ids)) != len(ids):
        raise RecusaAtributo([ITEM_REPETIDO])
    propostas = {proposta.pk: proposta for proposta in PropostaAtributo.objects.filter(lote_id=lote.pk, pk__in=ids)}
    if len(propostas) != len(ids):
        raise RecusaAtributo([ITEM_FORA_DO_LOTE])
    ordem = sorted(itens, key=lambda item: (propostas[item['proposta_id']].feicao_id, item['proposta_id']))
    resultados = []
    with transaction.atomic():
        for item in ordem:
            try:
                decidida = decidir_proposta(pessoa, item['proposta_id'], aceitar=item['aceitar'],
                                            justificativa=item.get('justificativa', ''), em_lote=True)
            except Feicao.DoesNotExist:  # feição fora do alcance: o lote inteiro cai com a mesma mensagem da proposta (R49c)
                raise RecusaAtributo([FEICAO_NAO_ENCONTRADA])
            resultados.append({'proposta_id': decidida.pk, 'estado': decidida.estado})
        auditar('lote_decidido', pessoa=pessoa, alvo=lote, empresa_id=lote.empresa_id,
                detalhes={'lote_id': lote.pk, 'contagem': len(resultados)})
    return {'lote_id': lote.pk, 'itens': resultados}


def _texto_do_esquema(atributo, campo):
    """Fonte ou método do atributo esperado; vazio quando a versão não tem esquema ou o campo não foi informado (ausente)."""
    esquema = atributo.esquema_atributo
    return getattr(esquema, campo) if esquema is not None else ''


def valor_exibido(feicao, nome):
    """Valor oficial = último validado sobre a feição (R38). Proposta aberta aparece como 'nao_validado', com o valor proposto
    fora do campo `valor` (RF-14): nunca vira valor oficial. Sem nada, 'sem_valor_validado' (ausente, não zero)."""
    validado = ValorAtributoValidado.objects.filter(feicao=feicao, nome_atributo=nome).order_by('-id').first()
    if validado is not None:
        return {'situacao': 'validado', 'valor': validado.valor, 'validado_em': validado.validado_em.isoformat()}
    aberta = PropostaAtributo.objects.filter(feicao=feicao, nome_atributo=nome, estado__in=ESTADOS_PROPOSTA_ABERTA).order_by('-id').first()
    if aberta is not None:
        return {'situacao': 'nao_validado', 'valor': None, 'valor_proposto': aberta.valor_proposto}
    return {'situacao': 'sem_valor_validado', 'valor': None}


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


def historico(pessoa, feicao_id, nome):
    """Histórico de um atributo da feição, com valor exibido e proveniência (R38, R40; ALTO-7). Exige `ver` no nó e atributo
    lido por `pessoa`; senão, 404 igual ao de atributo inexistente (C5)."""
    feicao = feicao_da_pessoa(pessoa, ACAO_DE_LEITURA, feicao_id)
    atributo = _le_na_feicao(pessoa, feicao, nome)
    if atributo is None:
        raise AtributoVersao.DoesNotExist()
    validado = ValorAtributoValidado.objects.filter(feicao=feicao, nome_atributo=nome).order_by('-id').first()
    propostas = PropostaAtributo.objects.filter(feicao=feicao, nome_atributo=nome).order_by('id')
    return {
        'atributo': nome,
        'proveniencia': proveniencia(atributo, validado),
        'valor_exibido': valor_exibido(feicao, nome),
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
