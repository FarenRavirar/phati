"""Páginas da fazenda e da sub-área (003 R6, R9, R11; spec 012 R21, R23; telas.md §4): nome, empresa, as abas Mapa, Divisão e
Camadas, a árvore de sub-áreas com a ficha da área escolhida em `?area=`, a tabela de camadas e as ações que a permissão
efetiva da pessoa permite. Na Divisão, o nó escolhe a área; a página da sub-área abre pelo "Abrir" da ficha (telas.md §4).
O que cada pessoa pode fazer ali vem de `permissoes_efetivas`."""

from django.urls import reverse
from django.views.decorators.http import require_GET

from catalogo.area import fonte_e_data, item_do_limite_vigente, resolver_divisao
from catalogo.estudos import linhas_de_estudo
from pacote.pagina import fundo_da_pagina
from permissao.pode import com_permissao, permissoes_efetivas, pode
from projeto.escopo import resolver_escopo
from projeto.documentos_paginas import acoes_de_armazenamento, acoes_de_categorias, aviso_do_feito, contexto_dos_anexos
from projeto.ficha import SEM_INFORMACAO
from projeto.mapa import chave_google, com_politica_do_mapa, mapa_ativo
from projeto.paginas_autenticadas import exige_acao, exige_entrada, renderizar_na_casca
from projeto.territorio_paginas import acoes_do_alvo, resolver_sub_area
from territorio.listagem import camadas_no_alcance, linha_da_fazenda, sub_areas_da_fazenda, versoes_da_fazenda
from territorio.models import SubArea
from territorio.niveis import nome_do_nivel

# `?area=` com mais dígitos que isto não é id de sub-área, e `int()` nem deve tentar converter um texto assim (limite do Python).
TAMANHO_MAXIMO_AREA = 18
COLUNAS_CAMADAS = ['Camada', 'Versão', 'Feições', 'Situação', 'Enviada em', 'Por']


def _arvore(sub_areas, destino_de):
    """Aninha pela `pai`; sub-área cujo pai não veio na lista (acesso só a uma sub-área) é raiz. `id` marca o nó escolhido
    na Divisão. Área sem vigência é "Sem dados" (spec 012, R23), nunca zero."""
    nos = {s.pk: {'id': s.pk, 'nome': s.nome, 'filhos': [], 'destino': destino_de(s), 'meta': 'Sem dados'} for s in sub_areas}
    raizes = []
    for s in sub_areas:  # ordenadas por nível, então o pai já existe em `nos` quando vem
        (nos[s.pai_id]['filhos'] if s.pai_id in nos else raizes).append(nos[s.pk])
    return raizes


def _destino_da_sub_area(empresa, fazenda, nome_da_url):
    return lambda s: reverse(nome_da_url, kwargs={'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'sub_area_id': s.pk})


def _destino_da_escolha(empresa, fazenda):
    """Nó da Divisão: escolhe a área na própria aba (`?aba=divisao&area=`), sem trocar de página."""
    return lambda s: f'{reverse("fazenda", kwargs={"empresa_id": empresa.pk, "fazenda_id": fazenda.pk})}?aba=divisao&area={s.pk}'


def _area_escolhida(bruto, sub_areas):
    """Sub-área de `?area=`, só se a pessoa a alcança nesta fazenda (`sub_areas`, de `sub_areas_da_fazenda`). Texto, número
    de outra fazenda ou de outra empresa, ou fora do alcance não escolhe nada: a aba segue sem ficha e sem erro."""
    if not isinstance(bruto, str) or not bruto.isdecimal() or len(bruto) > TAMANHO_MAXIMO_AREA:
        return None
    pk = int(bruto)
    return next((s for s in sub_areas if s.pk == pk), None)


def _valor_da_fonte(fonte, data, calculada):
    if fonte is None:
        return SEM_INFORMACAO
    data_formatada = data.strftime('%d/%m/%Y') if data else SEM_INFORMACAO
    metodo = f' · {calculada.metodo}' if calculada is not None else ''
    return f'{fonte} · {data_formatada}{metodo}'


def _ficha_da_area(empresa, fazenda, area, todas, pessoa):
    """Linhas da ficha e o item da divisão vigente (telas.md §4 Divisão). Área e cultura vêm da divisão vigente
    (`catalogo/area.py`), com fonte e data; sem dado, "Sem dados" e "Sem informação", nunca zero. Na raiz, o nível pai é
    a fazenda; o pai de um nó só aparece se a pessoa o alcança (`todas`). Chamar com `com_permissao(..., 'ver')` aberto,
    porque lê o nome do nível."""
    if area.pai_id is None:
        rotulo_pai, pai = 'Fazenda', fazenda.nome
    else:
        visivel = next((s for s in todas if s.pk == area.pai_id), None)
        rotulo_pai, pai = nome_do_nivel(empresa, area.nivel - 1), visivel.nome if visivel else SEM_INFORMACAO
    # Uma resolução só do item vigente para a área e a cultura: as duas leem a mesma revisão.
    calculada, cultura, item = resolver_divisao(pessoa, area)
    valor_area = 'Sem dados' if calculada is None else f'{calculada.formatada} ha (calculada)'
    valor_cultura = SEM_INFORMACAO if cultura is None else ', '.join(cultura.valores)
    fonte, data = fonte_e_data(calculada, cultura)
    valor_fonte = _valor_da_fonte(fonte, data, calculada)
    return [('Área', valor_area), ('Cultura', valor_cultura), (rotulo_pai, pai), ('Fonte', valor_fonte)], item


def _urls_da_divisao(requisicao, empresa, fazenda, item):
    """Atalhos da ficha para o histórico e a exportação do estudo da divisão vigente (R11, R16). O histórico exige `ver`
    na fazenda inteira; a exportação, `exportar_dados`, como a rota que responde 404 sem ela. O limite vigente pode estar
    em estudo diferente da divisão: o link aponta para o estudo do próprio item de limite."""
    if not pode(requisicao.user, 'ver', fazenda):
        return None, None, None
    kwargs = {'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': item.revisao.estudo_id} if item is not None else None
    historico = reverse('estudo_historico', kwargs=kwargs) if kwargs is not None else None
    exportar_divisao = exportar_limite = None
    if pode(requisicao.user, 'exportar_dados', fazenda):
        if kwargs is not None:
            exportar_divisao = reverse('estudo_exportar', kwargs=kwargs) + '?tipo=divisao'
        limite = item_do_limite_vigente(requisicao.user, fazenda)
        if limite is not None:
            kwargs_limite = {'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': limite.revisao.estudo_id}
            exportar_limite = reverse('estudo_exportar', kwargs=kwargs_limite) + '?tipo=limite'
    return historico, exportar_divisao, exportar_limite


ABAS = ('mapa', 'divisao', 'camadas', 'estudos')  # spec 012, R21 e 014 R5: a desconhecida cai na primeira, como o filtro de situação


def _arquivadas(requisicao, empresa, escopo, arquivada):
    """Sub-áreas arquivadas da fazenda. "Restaurar" só vale quando o pai não segue arquivado (`ancestral_arquivado`): sem botão que falha.
    Fazenda arquivada não tem seção separada (R11): a árvore já mostra tudo, então a lista sai vazia."""
    consultar = _destino_da_sub_area(empresa, escopo, 'sub_area')
    desarquivar = _destino_da_sub_area(empresa, escopo, 'sub_area_desarquivar')
    arquivadas_da_fazenda = [] if arquivada else sub_areas_da_fazenda(requisicao.user, escopo, arquivadas=True)
    ids_arquivados = {s.pk for s in arquivadas_da_fazenda}
    return [
        {'nome': s.nome, 'consulta': consultar(s), 'destino': desarquivar(s) if s.pai_id not in ids_arquivados and pode(requisicao.user, 'desarquivar', s) else None}
        for s in arquivadas_da_fazenda
    ]


def _secao_divisao(requisicao, empresa, escopo, sub_areas):
    """Área escolhida em `?area=`, a ficha dela, o subtítulo da Divisão e os atalhos do estudo da divisão. A escolha vale
    para a árvore e para as arquivadas, por isso usa todas as sub-áreas que a pessoa alcança."""
    todas = sub_areas_da_fazenda(requisicao.user, escopo, arquivadas=None)
    area = _area_escolhida(requisicao.GET.get('area'), todas)
    item = None
    with com_permissao(requisicao.user, 'ver'):
        nivel_um = nome_do_nivel(empresa, 1)
        ficha = None
        if area is not None:
            ficha, item = _ficha_da_area(empresa, escopo, area, todas, requisicao.user)
    nas_areas = len(sub_areas)
    subtitulo = f'{sum(1 for s in sub_areas if s.nivel == 1)} {nivel_um} · {nas_areas} {"área" if nas_areas == 1 else "áreas"}'
    url_historico, url_exportar_divisao, url_exportar_limite = _urls_da_divisao(requisicao, empresa, escopo, item)
    return area, ficha, subtitulo, url_historico, url_exportar_divisao, url_exportar_limite


def _abas(requisicao, escopo, sub_areas):
    return [
        {'valor': 'mapa', 'rotulo': 'Mapa', 'icone': 'map'},
        {'valor': 'divisao', 'rotulo': 'Divisão', 'icone': 'git-fork', 'contador': len(sub_areas)},
        {'valor': 'camadas', 'rotulo': 'Camadas', 'icone': 'layers', 'contador': camadas_no_alcance(requisicao.user, escopo)},
        {'valor': 'estudos', 'rotulo': 'Estudos', 'icone': 'grid-2x2'},
    ]


def _opcoes_de_fundo(pacote):
    """Segmentado "Fundo do mapa" (spec 012, R22): o fundo de base é o da fazenda, ou o neutro sem pacote; o satélite só com chave."""
    return [{'valor': 'base', 'rotulo': 'Fazenda' if pacote else 'Neutro', 'icone': 'map'},
            {'valor': 'satelite', 'rotulo': 'Satélite', 'icone': 'satellite'}]


def _linhas_da_aba_estudos(requisicao, empresa, escopo, pode_criar_estudo):
    """Linhas da aba Estudos com os links de consultar/arquivar/restaurar; a leitura roda dentro da RLS de `ver`.

    Estudo arquivado continua consultável pela janela em leitura, inclusive para quem não tem `criar_estudo`; restaurar
    só aparece com a ação."""
    with com_permissao(requisicao.user, 'ver'):
        linhas_estudos = linhas_de_estudo(requisicao.user, escopo)
        linhas_estudos_arquivados = linhas_de_estudo(requisicao.user, escopo, arquivados=True)
    for linha in linhas_estudos:
        linha['consulta'] = reverse('estudo', kwargs={'empresa_id': empresa.pk, 'fazenda_id': escopo.pk, 'estudo_id': linha['estudo'].pk})
        linha['arquivar'] = reverse('estudo_arquivar', kwargs={'empresa_id': empresa.pk, 'fazenda_id': escopo.pk, 'estudo_id': linha['estudo'].pk}) if pode_criar_estudo else None
    for linha in linhas_estudos_arquivados:
        linha['consulta'] = reverse('estudo', kwargs={'empresa_id': empresa.pk, 'fazenda_id': escopo.pk, 'estudo_id': linha['estudo'].pk})
        linha['restaurar'] = reverse('estudo_desarquivar', kwargs={'empresa_id': empresa.pk, 'fazenda_id': escopo.pk, 'estudo_id': linha['estudo'].pk}) if pode_criar_estudo else None
    return linhas_estudos, linhas_estudos_arquivados


def _dados_dos_estudos(requisicao, empresa, escopo, *, pode_criar_estudo, aba):
    """Linhas da aba Estudos e as ações de criar/arquivar (014 R5)."""
    if aba == 'estudos':
        linhas_estudos, linhas_estudos_arquivados = _linhas_da_aba_estudos(
            requisicao, empresa, escopo, pode_criar_estudo,
        )
    else:
        linhas_estudos, linhas_estudos_arquivados = [], []
    acoes = [{'rotulo': 'Novo estudo', 'destino': reverse('estudo_novo', kwargs={'empresa_id': empresa.pk, 'fazenda_id': escopo.pk}),
              'icone': 'plus', 'variante': 'primario'}] if pode_criar_estudo else []
    texto_vazio = ('Crie um estudo para usar o checklist das camadas esperadas.' if pode_criar_estudo
                   else 'Nenhum estudo cadastrado nesta fazenda.')
    return linhas_estudos, linhas_estudos_arquivados, acoes, texto_vazio


def _dados_das_acoes(area, consultar, cadastrar, acao_enviar):
    """Ações de ficha, de divisão e de camadas, com o destino de envio (014 R5, 012 R22)."""
    return {
        'url_enviar': acao_enviar['destino'] if acao_enviar else None,
        'acoes_ficha': [{'rotulo': 'Abrir', 'destino': consultar(area), 'icone': 'arrow-right'}] if area is not None else [],
        'acoes_divisao': [{'rotulo': 'Sub-área', 'destino': cadastrar['destino'], 'icone': 'plus'}] if cadastrar else [],
        'acoes_camadas': [acao_enviar] if acao_enviar else [],
    }


@require_GET
@exige_entrada
@exige_acao('ver')
def fazenda(requisicao, empresa_id, fazenda_id):
    empresa, escopo = resolver_escopo(requisicao.user, empresa_id, fazenda_id)
    assert escopo is not None  # a URL traz o id da fazenda: `resolver_escopo` devolve a fazenda ou levanta 404
    efetivas = permissoes_efetivas(requisicao.user, escopo)
    # "Enviar camada" é botão próprio; o menu "Mais ações" não repete (telas.md §4). Arquivada: só "Desarquivar", pela tabela.
    acoes = acoes_do_alvo(escopo, efetivas, sem=('publicar_camada',), pessoa=requisicao.user)
    acoes += acoes_de_armazenamento(requisicao.user, empresa)  # telas §9: "Armazenamento" em Mais ações, só com a ação
    acoes += acoes_de_categorias(requisicao.user, empresa)  # telas §8: "Categorias de documento", só com a ação na empresa
    aba = requisicao.GET.get('aba', ABAS[0])
    aba = aba if aba in ABAS else ABAS[0]
    # Fazenda arquivada continua consultável por inteiro (R11): a árvore mostra tudo e não há seção separada.
    arquivada = escopo.arquivada_em is not None
    sub_areas = sub_areas_da_fazenda(requisicao.user, escopo, arquivadas=None if arquivada else False)
    arvore = _arvore(sub_areas, _destino_da_escolha(empresa, escopo))
    consultar = _destino_da_sub_area(empresa, escopo, 'sub_area')
    arquivadas = _arquivadas(requisicao, empresa, escopo, arquivada)
    cadastrar = next((a for a in acoes if a['rotulo'] == 'Cadastrar sub-área'), None)
    # Contadores das abas respeitam o alcance (R21): só o que a pessoa lê (`sub_areas` já vem filtrada; camadas por `catalogo.alcance`).
    abas = _abas(requisicao, escopo, sub_areas)
    area, ficha, subtitulo_divisao, url_historico_divisao, url_exportar_divisao, url_exportar_limite = (
        _secao_divisao(requisicao, empresa, escopo, sub_areas) if aba == 'divisao' else (None, None, None, None, None, None)
    )
    versoes = versoes_da_fazenda(requisicao.user, escopo) if aba == 'camadas' else []
    # Aba Estudos (014 R5): lista com nome, tipo e a contagem do checklist; criar/arquivar/restaurar exigem `criar_estudo`.
    pode_criar_estudo = pode(requisicao.user, 'criar_estudo', escopo) and not arquivada
    linhas_estudos, linhas_estudos_arquivados, acoes_estudos, texto_vazio_estudos = _dados_dos_estudos(
        requisicao, empresa, escopo, pode_criar_estudo=pode_criar_estudo, aba=aba,
    )
    # A área do cabeçalho vem de `catalogo.area` (limite vigente); sem limite vigente, `None` e a tela mostra "Sem dados", nunca zero.
    # shortcut: área numérica sai sem vírgula decimal nem separador de milhar (R6): formatar no template ou num filtro.
    pacote = fundo_da_pagina(requisicao.user, escopo) if mapa_ativo() and aba == 'mapa' else None
    opcoes_fundo = _opcoes_de_fundo(pacote)
    enviar_camada = 'publicar_camada' in efetivas
    acao_enviar = {'rotulo': 'Enviar camada', 'destino': reverse('camadas_novo', kwargs={'empresa_id': escopo.empresa_id, 'fazenda_id': escopo.pk}), 'icone': 'upload'} if enviar_camada else None
    contexto = {'arvore': arvore, 'acoes': acoes, 'arquivadas': arquivadas, 'cadastrar': cadastrar, 'mapa_ativo': mapa_ativo(),
                'chave_google': chave_google(), 'aba': aba, 'abas': abas, 'linha': linha_da_fazenda(requisicao.user, escopo),
                'enviar_camada': enviar_camada, 'acao_enviar': acao_enviar,
                'pacote': pacote, 'opcoes_fundo': opcoes_fundo,
                'area': area, 'area_id': area.pk if area is not None else None, 'ficha': ficha,
                'subtitulo_divisao': subtitulo_divisao,
                'url_historico_divisao': url_historico_divisao, 'url_exportar_divisao': url_exportar_divisao,
                'url_exportar_limite': url_exportar_limite,
                'colunas_camadas': COLUNAS_CAMADAS, 'versoes_camadas': versoes,
                'alinhar_camadas': [COLUNAS_CAMADAS.index('Feições')],
                **_dados_das_acoes(area, consultar, cadastrar, acao_enviar),
                'linhas_estudos': linhas_estudos, 'linhas_estudos_arquivados': linhas_estudos_arquivados,
                'acoes_estudos': acoes_estudos, 'texto_vazio_estudos': texto_vazio_estudos,
                'anexos': contexto_dos_anexos(requisicao, escopo), 'aviso_feito': aviso_do_feito(requisicao)}
    return com_politica_do_mapa(renderizar_na_casca(requisicao, 'fazenda.html', contexto, empresa=empresa, fazenda=escopo))


@require_GET
@exige_entrada
@exige_acao('ver')
def sub_area(requisicao, empresa_id, fazenda_id, sub_area_id):
    """Página da sub-área: nível, o que há dentro dela e as ações que a permissão efetiva da pessoa permite nela."""
    empresa, fazenda_do_endereco, alvo = resolver_sub_area(requisicao, empresa_id, fazenda_id, sub_area_id)
    assert fazenda_do_endereco is not None
    assert isinstance(alvo, SubArea)  # a URL traz os dois ids: `resolver_sub_area` devolve a sub-área ou levanta 404
    efetivas = permissoes_efetivas(requisicao.user, alvo)
    dentro = [
        s for s in sub_areas_da_fazenda(requisicao.user, fazenda_do_endereco, arquivadas=None) if f'/{alvo.pk}/' in s.caminho
    ]
    with com_permissao(requisicao.user, 'ver'):
        nivel = nome_do_nivel(empresa, alvo.nivel)
    contexto = {
        'sub_area': alvo, 'nivel': nivel, 'acoes': acoes_do_alvo(alvo, efetivas, pessoa=requisicao.user),
        'arvore': _arvore(dentro, _destino_da_sub_area(empresa, fazenda_do_endereco, 'sub_area')),
    }
    return renderizar_na_casca(requisicao, 'sub_area.html', contexto, empresa=empresa, fazenda=fazenda_do_endereco, sub_area=alvo)
