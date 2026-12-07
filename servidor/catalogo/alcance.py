"""Alcance de leitura das camadas (spec 012, R23; 008 R11; spec 015, R9): a única regra de quais camadas, versões e feições a pessoa lê.

Usada pela API do catálogo (acesso à camada, lista e filtro das feições), pelo contador e pela tabela da aba Camadas,
pelo checklist, pela confirmação do envio e pela atividade recente. Antes havia duas cópias (`catalogo.api` e
`territorio.listagem`) que divergiam em detalhe; não existe mais a segunda.

Situação (spec 015, R9, E7): a revisão atual é a vigente e, com `ver_revisao_em_analise`, a em análise. A consultável
acrescenta a substituída (com alcance de leitura) e a arquivada (com `ver_revisao_em_analise`). Nenhum outro módulo
decide por situação; quem precisa de lista em lote usa `revisoes_atuais_q` com o mesmo filtro.
"""

from django.db.models import Q

from catalogo.models import (ESTADO_ARQUIVADA, ESTADO_EM_ANALISE, ESTADO_SUBSTITUIDA, ESTADO_VIGENTE, Camada, ItemRevisao,
                             RevisaoEstudo, VersaoCamada)
from permissao.pode import escopos_da_acao, memo_da_requisicao, pode
from territorio.models import Fazenda, SubArea

ACAO_REVISAO_EM_ANALISE = 'ver_revisao_em_analise'


def alcance_de_feicoes(pessoa, fazenda):
    """`None`: todas as feições (`ver` na fazenda). Senão, os ids dos nós em que `pode(ver)` vale (descendentes incluídos
    pela regra de `pode`); lista vazia: nenhuma. Feição da fazenda (nó None) só com `ver` na fazenda.
    Nó arquivado entra: `ver` é ação de leitura e vale em escopo arquivado (003 R11, `ACOES_DE_LEITURA`).
    Sem pessoa identificada, a lista é vazia (como `pode`, que nega). A versão de uma fazenda é esta com `[fazenda]`."""
    return alcance_de_feicoes_em_lote(pessoa, [fazenda])[fazenda.pk]


def alcance_de_feicoes_em_lote(pessoa, fazendas):
    """`{fazenda pk: alcance}` com a regra de `alcance_de_feicoes`, em número fixo de consultas: as sub-áreas de todas as
    fazendas parciais saem numa consulta só (não uma por fazenda). Memo da requisição (`memo_da_requisicao`): a lista da
    rota e a do decorador saem do mesmo cálculo, sem um `pode` por sub-área a cada chamada (PR #131, Sourcery, médio)."""
    fazendas = list(fazendas)
    if pessoa is None or not pessoa.is_authenticated:
        return {f.pk: [] for f in fazendas}
    memo = memo_da_requisicao(pessoa)
    pendentes = [f for f in fazendas if f.pk not in memo]
    parciais = []
    for fazenda in pendentes:
        if pode(pessoa, 'ver', fazenda):
            memo[fazenda.pk] = None
        else:
            parciais.append(fazenda.pk)
    if parciais:
        por_fazenda = {pk: [] for pk in parciais}
        for no in SubArea.objects.filter(fazenda_id__in=parciais).order_by('pk'):
            if pode(pessoa, 'ver', no):
                por_fazenda[no.fazenda_id].append(no.pk)
        memo.update(por_fazenda)
    return {f.pk: memo[f.pk] for f in fazendas}


def tem_acesso_integral(escopos, fazenda):
    """`ver` na fazenda inteira (plataforma, empresa ou a própria fazenda concedida); concessão só de sub-área não conta.
    Regra única de "vê a fazenda inteira" (spec 015, R13): a listagem e a área usam esta função."""
    return escopos.plataforma or fazenda.empresa_id in escopos.empresas or fazenda.pk in escopos.fazendas


def filtro_de_alcance(alcance):
    """Filtro de `Feicao` que a pessoa lê: nenhum para `None` (todas), senão só as feições dos nós do alcance."""
    return Q() if alcance is None else Q(sub_area_id__in=alcance)


def fazendas_com_revisao_em_analise(pessoa, fazendas):
    """Ids das `fazendas` em que `pessoa` tem `ver_revisao_em_analise` no alvo da fazenda ou da empresa. Sub-área não
    conta (a revisão é da fazenda, E7). Uma consulta de escopo, sem consulta por fazenda."""
    escopos = escopos_da_acao(pessoa, ACAO_REVISAO_EM_ANALISE)
    return {f.pk for f in fazendas if escopos.plataforma or f.empresa_id in escopos.empresas or f.pk in escopos.fazendas}


def revisoes_atuais_q(pessoa, fazendas, prefixo=''):
    """Filtro de situação atual (R9) sobre `prefixo` (`''` para a própria revisão; `'revisao__'` para o item): a vigente
    sempre, e a em análise só onde a pessoa tem `ver_revisao_em_analise`. Usado em lote pelas listas."""
    analise = fazendas_com_revisao_em_analise(pessoa, fazendas)
    return (Q(**{f'{prefixo}estado': ESTADO_VIGENTE})
            | Q(**{f'{prefixo}estado': ESTADO_EM_ANALISE, f'{prefixo}fazenda_id__in': analise}))


def revisoes_atuais(pessoa, fazenda):
    """Revisões atuais da fazenda: a vigente e, se a pessoa tem `ver_revisao_em_analise`, a em análise (R9).
    Substituída e arquivada não entram: são só consultáveis."""
    return RevisaoEstudo.objects.filter(fazenda_id=fazenda.pk).filter(revisoes_atuais_q(pessoa, [fazenda]))


def revisoes_consultaveis_em_lote(pessoa, fazendas):
    """`revisoes_consultaveis` de várias fazendas numa consulta só (a contagem de anexos da lista, sem uma por fazenda).
    É a única regra: a versão de uma fazenda é esta com `[fazenda]`."""
    fazendas = list(fazendas)
    filtro = revisoes_atuais_q(pessoa, fazendas)
    com_alcance = [pk for pk, nos in alcance_de_feicoes_em_lote(pessoa, fazendas).items() if nos != []]
    if com_alcance:
        filtro |= Q(estado=ESTADO_SUBSTITUIDA, fazenda_id__in=com_alcance)
    em_analise = fazendas_com_revisao_em_analise(pessoa, fazendas)
    if em_analise:
        filtro |= Q(estado=ESTADO_ARQUIVADA, fazenda_id__in=list(em_analise))
    return RevisaoEstudo.objects.filter(fazenda_id__in=[f.pk for f in fazendas]).filter(filtro)


def revisoes_consultaveis(pessoa, fazenda):
    """Revisões atuais, mais a substituída (com alcance de leitura na fazenda ou em algum nó) e a arquivada (com
    `ver_revisao_em_analise`). Usada pelo histórico e pela leitura de versão pedida pelo número (R9, A42)."""
    return revisoes_consultaveis_em_lote(pessoa, [fazenda])


def versoes_visiveis(pessoa, fazenda, consultaveis=False):
    """Versões de itens das revisões atuais (ou consultáveis, com `consultaveis=True`) da fazenda."""
    revisoes = revisoes_consultaveis(pessoa, fazenda) if consultaveis else revisoes_atuais(pessoa, fazenda)
    return VersaoCamada.objects.filter(fazenda_id=fazenda.pk, pk__in=ItemRevisao.objects.filter(revisao__in=revisoes).values('versao_id'))


def _camadas(pessoa, fazenda, revisoes):
    """Camadas com item nas `revisoes`; sem alcance de fazenda inteira, só as com feição no alcance de nó. Camada sem item
    na revisão (retirada, ou nunca publicada) não existe para a leitura."""
    alcance = alcance_de_feicoes(pessoa, fazenda)
    itens = ItemRevisao.objects.filter(revisao__in=revisoes)
    if alcance is not None:
        itens = itens.filter(versao__feicoes__sub_area_id__in=alcance)
    return Camada.objects.filter(fazenda_id=fazenda.pk, pk__in=itens.values('camada_id'))


def camadas_visiveis(pessoa, fazenda):
    """Camadas da fazenda que a pessoa lê nas revisões atuais: aba Camadas, contador, lista da API e checklist."""
    return _camadas(pessoa, fazenda, revisoes_atuais(pessoa, fazenda))


def classe_consultavel_da_camada(pessoa, camada):
    """Se a `camada` é lida pela rota de feições: tem item numa revisão consultável e feição no alcance da pessoa (A42).
    Versão pedida pelo número é conferida à parte, com `versoes_visiveis(consultaveis=True)`."""
    return _camadas(pessoa, camada.fazenda, revisoes_consultaveis(pessoa, camada.fazenda)).filter(pk=camada.pk).exists()


def versoes_aprovadas(versao_ids):
    """Ids das versões que têm item em revisão vigente ou substituída (já aprovada: consultável por `ver`, spec 015 R17).
    Uma consulta, em lote, para a atividade recente."""
    return set(ItemRevisao.objects.filter(versao_id__in=versao_ids, revisao__estado__in=(ESTADO_VIGENTE, ESTADO_SUBSTITUIDA))
               .values_list('versao_id', flat=True))


def estados_de_revisoes(revisao_ids):
    """{id da revisão: estado} em uma consulta, para a atividade recente."""
    return dict(RevisaoEstudo.objects.filter(pk__in=revisao_ids).values_list('pk', 'estado'))


def documentos_com_revisao_visivel(pessoa, documentos):
    """Pks dos documentos cuja revisão é consultável pela pessoa (016 R8/R16); documento sem revisão entra.
    `documentos` é um iterável de `(pk, revisao_id, fazenda_id)`. Usa a mesma regra de leitura do serviço
    (`revisoes_consultaveis`), em lote por fazenda: a atividade recente não abre caminho paralelo de visibilidade."""
    documentos = list(documentos)
    por_fazenda = {}
    for _pk, revisao_id, fazenda_id in documentos:
        if revisao_id is not None:
            por_fazenda.setdefault(fazenda_id, set()).add(revisao_id)
    consultaveis = {}
    for fazenda in Fazenda.objects.in_bulk(por_fazenda.keys()).values():
        ids_usados = por_fazenda[fazenda.pk]
        consultaveis[fazenda.pk] = set(revisoes_consultaveis(pessoa, fazenda).filter(pk__in=ids_usados)
                                       .values_list('pk', flat=True))
    return {pk for pk, revisao_id, fazenda_id in documentos
            if revisao_id is None or revisao_id in consultaveis.get(fazenda_id, set())}


def exige_ver_revisao_em_analise(alvo_tipo, alvo_id, versoes_aprovadas_, estados):
    """Se um evento de auditoria só existe para quem tem `ver_revisao_em_analise` (R17). Evento de versão exige a ação quando
    a versão não foi aprovada (só em análise, arquivada ou sem item); evento de revisão, quando ela está em análise ou
    arquivada. Outros alvos não exigem."""
    if alvo_tipo == 'VersaoCamada':
        return alvo_id not in versoes_aprovadas_
    if alvo_tipo == 'RevisaoEstudo':
        return estados.get(alvo_id) in (ESTADO_EM_ANALISE, ESTADO_ARQUIVADA)
    return False


def camadas_do_estudo_para_publicar(pessoa, estudo):
    """Camadas do estudo que quem tem `publicar_camada` na fazenda alcança, com ou sem item atual, para reenviar uma camada
    retirada pelo mesmo nome (A41). O alcance de nó vale sobre qualquer versão da camada (L4: sem vazar a de outra
    sub-área). Sem a ação, nenhuma."""
    if not pode(pessoa, 'publicar_camada', estudo.fazenda):
        return Camada.objects.none()
    consulta = Camada.objects.filter(estudo=estudo)
    alcance = alcance_de_feicoes(pessoa, estudo.fazenda)
    if alcance is not None:
        consulta = consulta.filter(pk__in=VersaoCamada.objects.filter(feicoes__sub_area_id__in=alcance).values('camada_id'))
    return consulta
