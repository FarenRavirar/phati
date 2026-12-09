"""Restrição de atributo no servidor (spec 017, R33 a R35; C1 a C3; plan.md §"Restrição de atributo").

`nomes_lidos` é a única decisão de quais nomes de atributo uma pessoa lê num lugar (empresa, fazenda e camada esperada).
`atributos_visiveis(pessoa, versao)` aplica a mesma decisão às linhas de `AtributoVersao` de uma versão, e a prévia de um
envio (sem versão) chama `nomes_lidos` direto. Regra, por nome, nesta ordem:
1. Marca de (camada esperada, nome) com categoria: vale essa categoria (`catalogo_marca_atributo`, lida a cada chamada: C3).
2. Sem marca com categoria: o padrão pessoal vivo que casa o nome restringe pela categoria "Dado pessoal" (C2).
3. Sem nenhum dos dois: sem restrição.
Atributo restrito exige categoria efetiva. Sem categoria (C1), só a base que não tem categoria (administrador e curador)
lê: técnico e usuário ficam de fora. A marca `visivel` de publicação continua valendo somada à restrição (só em `atributos_visiveis`).
"""

from catalogo.models import Feicao, ItemRevisao, MarcaAtributo
from catalogo.padroes_pessoais import casa_algum_padrao, padroes_vivos
from permissao.categorias_dado import NOME_CATEGORIA_PESSOAL
from permissao.models import BASES_COM_CATEGORIA, CategoriaDado
from permissao.pode import Alvo, memoria_de
from territorio.models import SubArea

ACAO_DE_LEITURA = 'ver'


def atributos_visiveis(pessoa, versao):
    """Atributos de `versao` (`AtributoVersao`, em ordem de id) que `pessoa` lê. Pessoa sem identidade lê nada."""
    if pessoa is None or not pessoa.is_authenticated:
        return []
    atributos = list(versao.atributos.filter(visivel=True).order_by('id'))
    lidos = nomes_lidos(pessoa, versao.empresa_id, versao.fazenda_id, _camadas_esperadas_da_versao(versao),
                        [atributo.nome for atributo in atributos], subareas=_subareas_da_versao(versao))
    return [atributo for atributo in atributos if atributo.nome in lidos]


def _camadas_esperadas_da_versao(versao):
    """Camadas esperadas da versão: a da camada e a gravada nos itens da revisão na publicação (`ItemRevisao`). Uma
    versão publicada como prevista nasce com `Camada.camada_esperada` nulo; a marca vale pelo item (C3, achado do PR 149).
    União, não escolha: a marca de qualquer uma delas restringe."""
    ids = {versao.camada.camada_esperada_id} - {None}
    ids.update(ItemRevisao.objects.filter(versao=versao, camada_esperada__isnull=False).values_list('camada_esperada_id', flat=True))
    return ids


def _subareas_da_versao(versao):
    """Sub-áreas com feição nesta versão. Cada uma vira um alvo de `pode()`, como o alcance da versão (`alcance_de_feicoes`):
    quem tem concessão só em sub-área lê a coluna restrita se a versão tem feição na sua sub-área."""
    return SubArea.objects.filter(pk__in=Feicao.objects.filter(versao=versao, sub_area__isnull=False).values('sub_area_id'))


def nomes_lidos(pessoa, empresa_id, fazenda_id, camadas_esperadas_ids, nomes, subareas=()):
    """Conjunto dos `nomes` que `pessoa` lê no lugar dado. Sem identidade, lê nada; a plataforma lê tudo (mesmo critério
    de `pode()`). Serve às versões (`atributos_visiveis`) e às prévias, que não têm versão (017 R34, C5). O alvo é a
    fazenda e cada sub-área de `subareas`: `pode()` decide em cada um, sem regra própria."""
    if pessoa is None or not pessoa.is_authenticated:
        return set()
    if pessoa.administrador_plataforma:
        return set(nomes)
    if not nomes:
        return set()
    alvos = [Alvo(empresa_id, fazenda_id)] + [Alvo(empresa_id, fazenda_id, no.pk, no.caminho) for no in subareas]
    vinculos = memoria_de(pessoa).vinculos
    marcas = _categorias_das_marcas(empresa_id, camadas_esperadas_ids)
    padroes = padroes_vivos(empresa_id)
    categoria_pessoal = CategoriaDado.objects.filter(empresa_id=empresa_id, nome=NOME_CATEGORIA_PESSOAL).first()
    lidos = set()
    for nome in nomes:
        restrito, categoria = _restricao(nome, marcas, padroes, categoria_pessoal)
        if not restrito or any(_le(vinculo, alvo, categoria) for vinculo in vinculos for alvo in alvos):
            lidos.add(nome)
    return lidos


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
