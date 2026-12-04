"""Listagens de território autorizadas (R14, R12): só o que a pessoa pode ver, pelo escopo de cada concessão ativa."""

from dataclasses import dataclass, replace
from datetime import datetime

from django.core.exceptions import PermissionDenied
from django.core.paginator import Page, Paginator
from django.db.models import Count, Exists, F, Max, OuterRef, Q

from catalogo.alcance import alcance_de_feicoes, camadas_visiveis, filtro_de_alcance, revisoes_atuais, revisoes_atuais_q
from catalogo.models import Feicao, ItemRevisao, VersaoCamada
from permissao.pode import com_permissao, escopos_da_acao, pode
from territorio.models import Empresa, Fazenda, SubArea
from territorio.niveis import nome_do_nivel

# Mesmo valor de `projeto/territorio_paginas.py`; não importado de lá, porque `projeto` importa `territorio` (ciclo).
ITENS_POR_PAGINA = 25
TAMANHO_MAXIMO_BUSCA = 100
NIVEL_TALHAO = 2
# Situação do segmentado (telas.md §3): valor ausente ou desconhecido cai em "todas" (None).
SITUACOES = {'todas': None, 'ativas': False, 'arquivadas': True}


def _filtrar_arquivadas(consulta, arquivadas):
    """`arquivadas`: False (padrão) só as de trabalho, True só as arquivadas, None todas (leitura por URL direta, R11)."""
    if arquivadas is None:
        return consulta
    return consulta.filter(arquivada_em__isnull=not arquivadas)


def _consulta_fazendas(escopos, pk=None, empresa_id=None, arquivadas: bool | None = False):
    """Fazendas da empresa inteira, da fazenda concedida ou da fazenda que contém a sub-área concedida (sem abrir bloco de RLS)."""
    if escopos.plataforma:
        consulta = Fazenda.objects.all()
    else:
        consulta = Fazenda.objects.filter(
            Q(empresa_id__in=escopos.empresas) | Q(pk__in=escopos.fazendas | escopos.fazendas_das_sub_areas)
        )
    consulta = _filtrar_arquivadas(consulta, arquivadas)
    if pk is not None:
        consulta = consulta.filter(pk=pk)
    if empresa_id is not None:
        consulta = consulta.filter(empresa_id=empresa_id)
    return consulta


def fazendas_autorizadas(pessoa, pk=None, empresa_id=None, arquivadas: bool | None = False):
    """Fazendas da empresa inteira, da fazenda concedida ou da fazenda que contém a sub-área concedida.

    Com `pk`, só a fazenda pedida (se autorizada): a URL de escopo não carrega a lista inteira (Qodo e Sourcery, PR #19).
    Com `empresa_id`, só as dela, filtradas na consulta e não depois de carregar tudo (Sourcery, PR #21)."""
    escopos = escopos_da_acao(pessoa, 'ver')
    # Avaliada dentro de `com_permissao`: o papel `app` não vê fazenda sem as variáveis, e a lista preguiçosa
    # só consultaria o banco depois de o bloco terminar.
    with com_permissao(pessoa, 'ver'):
        # `select_related('empresa')`: quem decide arquivamento por fazenda (pendências, 012 T7.2) lê a empresa sem consulta por linha.
        return list(_consulta_fazendas(escopos, pk, empresa_id, arquivadas).select_related('empresa').order_by('nome', 'pk'))


def empresas_autorizadas(pessoa, pk=None, arquivadas: bool | None = False):
    """Empresas em que a pessoa tem acesso de leitura, inclusive as que só contêm uma fazenda ou sub-área concedida.

    Com `pk`, só a empresa pedida (se autorizada)."""
    escopos = escopos_da_acao(pessoa, 'ver')
    if escopos.plataforma:
        consulta = Empresa.objects.all()
    else:
        consulta = Empresa.objects.filter(pk__in=escopos.empresas | escopos.empresas_das_fazendas)
    consulta = _filtrar_arquivadas(consulta, arquivadas)
    if pk is not None:
        consulta = consulta.filter(pk=pk)
    with com_permissao(pessoa, 'ver'):
        return list(consulta.order_by('nome', 'pk'))


def _tem_acesso_total(escopos, fazenda):
    """Vê todas as sub-áreas da fazenda: plataforma, empresa dela ou a própria fazenda concedida."""
    return escopos.plataforma or fazenda.empresa_id in escopos.empresas or fazenda.pk in escopos.fazendas


def _alcance_sub_areas(escopos, fazendas):
    """Filtro de `SubArea` que a pessoa alcança nas `fazendas`: todas nas que têm acesso total; nas outras, só as
    concedidas e as descendentes (D121). Única regra de alcance de sub-área: a usam `sub_areas_da_fazenda` e as leituras em lote.
    Vazio (`Q()`) quando a plataforma vê tudo."""
    if escopos.plataforma:
        return Q()
    inteiras = [fazenda.pk for fazenda in fazendas if _tem_acesso_total(escopos, fazenda)]
    filtro = Q(fazenda_id__in=inteiras) | Q(pk__in=escopos.sub_areas)
    for sub_area_id in escopos.sub_areas:
        filtro |= Q(caminho__contains=f'/{sub_area_id}/')
    return filtro


def sub_areas_da_fazenda(pessoa, fazenda, arquivadas: bool | None = False):
    """Sub-áreas da `fazenda` que a pessoa alcança: todas, se o acesso é da plataforma, da empresa ou da fazenda;
    com acesso só a sub-áreas, cada uma delas e as descendentes (o pai de uma raiz concedida não vem: monte a árvore
    tratando sub-área sem pai na lista como raiz)."""
    escopos = escopos_da_acao(pessoa, 'ver')
    consulta = _filtrar_arquivadas(SubArea.objects.filter(fazenda_id=fazenda.pk), arquivadas)
    with com_permissao(pessoa, 'ver'):
        return list(consulta.filter(_alcance_sub_areas(escopos, [fazenda])).order_by('nivel', 'nome', 'pk'))


def area_da_fazenda(_fazenda):
    """Área (ha) da fazenda. Sem vigência ainda: `None` = "Sem dados", nunca 0.
    shortcut: área vem da revisão vigente quando a spec de vigência existir (spec 012, plan.md, Dados novos)."""
    return None


@dataclass(frozen=True)
class LinhaVersao:
    camada: str
    numero: int
    feicoes: int
    estado: str
    enviada_em: datetime
    enviada_por: str | None


def camadas_no_alcance(pessoa, fazenda) -> int:
    """Contador da aba Camadas (spec 012, R21): as camadas que `catalogo.alcance.camadas_visiveis` deixa a pessoa ler,
    a mesma regra da API e da tabela. Zero é contagem real."""
    with com_permissao(pessoa, 'ver'):
        return camadas_visiveis(pessoa, fazenda).count()


def versoes_da_fazenda(pessoa, fazenda) -> list[LinhaVersao]:
    """Tabela da aba Camadas (spec 015, R9): uma linha por item de revisão atual das camadas visíveis, com a situação da
    revisão do item e as feições que a pessoa lê nele. Duas consultas, sem consulta por linha. Zero é contagem real;
    quem enviou sem nome vira None ("Sem informação")."""
    with com_permissao(pessoa, 'ver'):
        alcance = alcance_de_feicoes(pessoa, fazenda)
        itens = list(
            ItemRevisao.objects.filter(revisao__in=revisoes_atuais(pessoa, fazenda), camada_id__in=camadas_visiveis(pessoa, fazenda).values('pk'))
            .select_related('camada', 'versao', 'versao__enviada_por', 'revisao').order_by('camada__nome', 'camada_id', '-versao__numero')
        )
        contagem = dict(
            Feicao.objects.filter(versao_id__in=[i.versao_id for i in itens]).filter(filtro_de_alcance(alcance))
            .order_by().values('versao_id').annotate(n=Count('pk')).values_list('versao_id', 'n')
        )
        return [
            LinhaVersao(camada=i.camada.nome, numero=i.versao.numero, feicoes=contagem.get(i.versao_id, 0), estado=i.revisao.estado,
                        enviada_em=i.versao.criada_em, enviada_por=i.versao.enviada_por.nome or None)
            for i in itens
        ]


def linha_da_fazenda(pessoa, fazenda) -> 'LinhaFazenda':  # a classe fica abaixo, no módulo
    """Linha de uma fazenda que a pessoa vê (área, talhões e última atualização), a mesma da listagem."""
    escopos = escopos_da_acao(pessoa, 'ver')
    with com_permissao(pessoa, 'ver'):
        return _linhas(pessoa, escopos, [fazenda])[0]


def _texto_da_busca(bruto):
    """Texto da busca: sem NUL (o PostgreSQL recusa), aparado e limitado. Valor que não é texto vira busca vazia."""
    if not isinstance(bruto, str):
        return ''
    return bruto.replace('\x00', '')[:TAMANHO_MAXIMO_BUSCA].strip()


def _situacao(bruta):
    return SITUACOES.get(bruta) if isinstance(bruta, str) else None


@dataclass(frozen=True)
class LinhaFazenda:
    fazenda: Fazenda
    area: float | None
    talhoes: int
    atualizado: datetime


@dataclass(frozen=True)
class PaginaDeFazendas:
    linhas: list[LinhaFazenda]
    pagina: Page
    total_filtrado: int
    total: int
    rotulo_talhoes: str


def _consulta_filtrada(escopos, texto, arquivadas, empresa_id):
    """Fazendas que o escopo alcança, filtradas por texto (nome ou município sem acento), situação e empresa: a única
    consulta da listagem e da exportação. Devolve `(base, filtrada)`; a base sem filtro de texto e situação conta o total."""
    base = _consulta_fazendas(escopos, empresa_id=empresa_id, arquivadas=None)
    consulta = base
    if texto:
        consulta = consulta.filter(Q(nome__unaccent__icontains=texto) | Q(municipio__unaccent__icontains=texto))
    return base, _filtrar_arquivadas(consulta, arquivadas)


def _talhoes_contaveis():
    """Sub-áreas de trabalho, e as de fazenda arquivada que o próprio ato de arquivar fechou (o mesmo `arquivamento` da
    fazenda); as arquivadas antes, em outro ato, ficam fora (R11). Sem `arquivamento` nulo no ato: a restrição
    `sub_area_arquivamento_coerente` deixa `arquivamento` nulo só quando `arquivada_em` é nulo, e esse caso cai na primeira cláusula."""
    return Q(arquivada_em__isnull=True) | Q(fazenda__arquivada_em__isnull=False, arquivamento=F('fazenda__arquivamento'))


def _linhas(pessoa, escopos, fazendas):
    """Talhões e última atualização de cada fazenda, em duas leituras em lote (sem consulta por linha). A última atualização
    conta só as versões de itens das revisões atuais da pessoa (spec 015, R9)."""
    ids = [fazenda.pk for fazenda in fazendas]
    restritas = [f for f in fazendas if not _tem_acesso_total(escopos, f)]

    talhoes = dict(
        SubArea.objects.filter(fazenda_id__in=ids, nivel=NIVEL_TALHAO)
        .filter(_talhoes_contaveis(), _alcance_sub_areas(escopos, fazendas))
        .order_by()
        .values('fazenda_id').annotate(n=Count('pk')).values_list('fazenda_id', 'n')
    )
    # Versão é da fazenda; quem só alcança sub-áreas vê a versão que tem feição numa sub-área alcançada.
    alcance_versao = Q(fazenda_id__in=[f.pk for f in fazendas if _tem_acesso_total(escopos, f)])
    # `Exists` e não `feicoes__sub_area__in`: o JOIN com Feicao duplicaria a versão antes do Max.
    if restritas:
        alcanca_feicao = Feicao.objects.filter(
            versao=OuterRef('pk'), sub_area__in=SubArea.objects.filter(_alcance_sub_areas(escopos, restritas)).values('pk'),
        )
        alcance_versao |= Exists(alcanca_feicao)
    atuais = ItemRevisao.objects.filter(revisoes_atuais_q(pessoa, fazendas, prefixo='revisao__')).values('versao_id')
    ultimas = dict(
        VersaoCamada.objects.filter(fazenda_id__in=ids, pk__in=atuais).filter(alcance_versao)
        .order_by().values('fazenda_id').annotate(ultima=Max('criada_em')).values_list('fazenda_id', 'ultima')
    )
    return [
        LinhaFazenda(
            fazenda=fazenda,
            area=area_da_fazenda(fazenda),
            talhoes=talhoes.get(fazenda.pk, 0),
            atualizado=max(v for v in (fazenda.criada_em, ultimas.get(fazenda.pk)) if v is not None),
        )
        for fazenda in fazendas
    ]


def listar_fazendas(pessoa, busca: object = '', situacao: object = 'todas', empresa_id=None, pagina: int | str | None = None) -> PaginaDeFazendas:
    """Página da listagem de fazendas (R20): só as que a pessoa vê, filtradas por nome ou município sem acento, por
    situação e, se houver, por empresa. Número de consultas fixo por página: uma leitura em lote para os talhões e
    outra para a última atualização, sem consulta por linha."""
    escopos = escopos_da_acao(pessoa, 'ver')
    with com_permissao(pessoa, 'ver'):
        base, consulta = _consulta_filtrada(escopos, _texto_da_busca(busca), _situacao(situacao), empresa_id)
        total = base.count()
        paginador = Paginator(consulta.select_related('empresa').order_by('nome', 'pk'), ITENS_POR_PAGINA)
        pagina_pedida = paginador.get_page(pagina)
        linhas = _linhas(pessoa, escopos, list(pagina_pedida.object_list))
        rotulo = nome_do_nivel(Empresa(pk=empresa_id), NIVEL_TALHAO) if empresa_id is not None else 'Talhões'
        return PaginaDeFazendas(
            linhas=linhas, pagina=pagina_pedida, total_filtrado=paginador.count, total=total, rotulo_talhoes=rotulo,
        )


def fazendas_recentes(pessoa, empresa_id, limite=4) -> list[LinhaFazenda]:
    """Até `limite` fazendas de trabalho da empresa `empresa_id`, da mais recentemente atualizada (Início, telas.md §2).
    Ordena todas as da empresa em memória: a lista da tela já pagina por nome, então não serve para isso."""
    escopos = escopos_da_acao(pessoa, 'ver')
    with com_permissao(pessoa, 'ver'):
        fazendas = list(_consulta_fazendas(escopos, empresa_id=empresa_id, arquivadas=False).select_related('empresa'))
        linhas = _linhas(pessoa, escopos, fazendas)
    return sorted(linhas, key=lambda linha: (linha.atualizado, linha.fazenda.pk), reverse=True)[:limite]


def buscar_fazendas_e_areas(pessoa, texto, limite):
    """Fazendas e sub-áreas de trabalho que a pessoa vê e cujo nome contém `texto` (a fazenda também pelo município), até
    `limite` de cada (busca do topo, 012 R33). Sub-área segue o alcance de D121 (`_alcance_sub_areas`); arquivada fica de fora.
    `texto` já vem limpo por `_texto_da_busca`; vazio não consulta nada."""
    if not texto:
        return [], []
    escopos = escopos_da_acao(pessoa, 'ver')
    with com_permissao(pessoa, 'ver'):
        _, consulta = _consulta_filtrada(escopos, texto, False, None)
        fazendas = list(consulta.select_related('empresa').order_by('nome', 'pk')[:limite])
        # `_alcance_sub_areas` precisa das fazendas de acesso total (empresa ou fazenda inteira), não das que têm só sub-área.
        # Plataforma não precisa da lista: o alcance dela é tudo (`Q()`).
        # shortcut: carrega as fazendas de acesso total da pessoa para decidir a sub-área; subir para uma consulta de ids se a lista crescer.
        inteiras = [] if escopos.plataforma else list(_consulta_fazendas(replace(escopos, fazendas_das_sub_areas=frozenset()), arquivadas=False))
        areas = list(
            SubArea.objects.filter(
                _alcance_sub_areas(escopos, inteiras), arquivada_em__isnull=True, fazenda__arquivada_em__isnull=True,
                nome__unaccent__icontains=texto,
            ).select_related('fazenda').order_by('nome', 'pk')[:limite]
        )
        return fazendas, areas


def pode_exportar_fazendas(pessoa, empresa_id=None) -> bool:
    """Tem `exportar_dados` numa fazenda inteira da tela (`empresa_id`, ou todas as que vê): pela empresa ou pela própria
    fazenda concedida. Concessão só de sub-área não conta, como em `pode()`, que exige a fazenda inteira. Quem não tem
    não vê o botão Exportar nem a rota (R30). Uma consulta de existência, sem percorrer as fazendas."""
    escopos = replace(escopos_da_acao(pessoa, 'exportar_dados'), fazendas_das_sub_areas=frozenset())
    with com_permissao(pessoa, 'ver', 'exportar_dados'):
        return _consulta_fazendas(escopos, empresa_id=empresa_id, arquivadas=None).exists()


def empresas_com_nova_fazenda(pessoa) -> list[Empresa]:
    """Empresas em que a pessoa pode cadastrar fazenda, por `pode()` em cada uma (arquivada não entra, R11)."""
    with com_permissao(pessoa, 'ver', 'criar_fazenda'):
        return [empresa for empresa in empresas_autorizadas(pessoa) if pode(pessoa, 'criar_fazenda', empresa, arquivado=False)]


def exportar_fazendas(pessoa, busca: object = '', situacao: object = 'todas', empresa_id=None) -> list[LinhaFazenda]:
    """Todas as linhas filtradas que a pessoa vê e pode exportar (R30), sem paginação. Mesma consulta da listagem; a
    permissão de exportar entra por `pode()` em cada fazenda, em memória (ação de leitura, sem consulta extra).
    Sem exportar em fazenda nenhuma (plataforma, empresa ou fazenda concedida): `PermissionDenied`. Concessão só de
    sub-área não exporta a fazenda que a contém (`pode()` exige a fazenda inteira)."""
    if not pode_exportar_fazendas(pessoa, empresa_id):
        raise PermissionDenied
    escopos = escopos_da_acao(pessoa, 'ver')
    with com_permissao(pessoa, 'ver', 'exportar_dados'):
        _, consulta = _consulta_filtrada(escopos, _texto_da_busca(busca), _situacao(situacao), empresa_id)
        fazendas = [f for f in consulta.select_related('empresa').order_by('nome', 'pk') if pode(pessoa, 'exportar_dados', f)]
        return _linhas(pessoa, escopos, fazendas)
