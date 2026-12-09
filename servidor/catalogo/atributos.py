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


def lidos_por_no(pessoa, versao):
    """{sub_area_id ou None: nomes visíveis lidos} para cada nó com feição na versão (None: feição sem nó). A restrição de
    cada nome é calculada uma vez; cada nó decide só com as concessões que o cobrem. Sempre tem ao menos uma chave."""
    restricoes = _restricoes(versao)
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


def _camadas_esperadas_da_versao(versao):
    """Camadas esperadas da versão: a da camada e a gravada nos itens da revisão na publicação (`ItemRevisao`). Uma
    versão publicada como prevista nasce com `Camada.camada_esperada` nulo; a marca vale pelo item (C3, achado do PR 149).
    União, não escolha: a marca de qualquer uma delas restringe."""
    ids = {versao.camada.camada_esperada_id} - {None}
    ids.update(ItemRevisao.objects.filter(versao=versao, camada_esperada__isnull=False).values_list('camada_esperada_id', flat=True))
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
        nome for nome, (restrito, categoria) in restricoes.items()
        if not restrito or any(_le(vinculo, alvo, categoria) for vinculo in vinculos)
    }


def _categorias_das_marcas(empresa_id, camadas_esperadas_ids):
    if not camadas_esperadas_ids:
        return {}
    marcas = MarcaAtributo.objects.filter(
        empresa_id=empresa_id, camada_esperada_id__in=camadas_esperadas_ids, categoria_dado__isnull=False,
    ).select_related('categoria_dado')
    return {marca.nome: marca.categoria_dado for marca in marcas}


def _restricao(nome, marcas, padroes, categoria_pessoal):
    """(restrito?, categoria efetiva). Categoria `None` com restrição significa que a empresa não tem a categoria pessoal."""
    if nome in marcas:
        return True, marcas[nome]
    if casa_algum_padrao(nome, padroes):
        return True, categoria_pessoal
    return False, None


def _le(vinculo, alvo, categoria):
    # C1: sem categoria efetiva, técnico e usuário não leem atributo restrito. `permite()` com categoria `None` devolveria
    # verdadeiro para eles (checagem pulada), então a negativa é explícita aqui e não depende do chamador.
    if categoria is None and vinculo.base in BASES_COM_CATEGORIA:
        return False
    return vinculo.permite(ACAO_DE_LEITURA, alvo, categoria)
