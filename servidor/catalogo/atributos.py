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

from catalogo.models import Feicao, ItemRevisao, MarcaAtributo
from catalogo.padroes_pessoais import casa_algum_padrao, padroes_vivos
from permissao.categorias_dado import CHAVE_CATEGORIA_PESSOAL
from permissao.models import BASES_COM_CATEGORIA, CategoriaDado
from permissao.pode import Alvo, memoria_de
from territorio.models import SubArea

ACAO_DE_LEITURA = 'ver'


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
