"""Telas de camadas do Administrador (008 T4.1; R12, R18, R21): envio, prévia e publicação, na casca da 003.

Nenhuma regra de domínio aqui. As telas montam o molde e entregam a `camadas.js` as URLs da API do catálogo
(`catalogo/api.py`), que decide envio, prévia e publicação com a mesma regra das rotas. A checagem de acesso da página é
uma só, `_fazenda_que_publica`: sem `publicar_camada` na fazenda da URL (inclusive em fazenda arquivada, que a regra nega),
404, igual ao de fazenda inexistente, por URL direta inclusive (A5).

A geometria sobre o mapa-base (R12) entra só com `mapa_ativo()`, pelo endpoint `catalogo_geometria`. A troca de nó por
feição (R7) não tem endpoint: a prévia mostra o resumo, os avisos, as colunas e a contagem de nós sugeridos; a publicação usa
a sugestão ou a divisão por coluna.
"""

import json
import re
from uuid import UUID

from django.http import Http404
from django.urls import reverse
from django.utils import timezone
from django.views.decorators.http import require_GET

from catalogo.alcance import camadas_do_estudo_para_publicar
from catalogo.atributos import marcas_lidas
from catalogo.ingestao import LIMITES_PADRAO
from catalogo.models import Camada, CamadaEsperada, EnvioCamada, Estudo
from catalogo.pendencias import fazendas_que_publicam, pendencias_da_pessoa
from catalogo.revisao import camada_esperada_para_link, itens_de_trabalho, revisao_de_trabalho
from permissao.pode import age_em_algum_escopo, com_permissao, permissoes_efetivas
from projeto.ficha import SEM_INFORMACAO
from projeto.mapa import com_politica_do_mapa, mapa_ativo
from projeto.paginas_autenticadas import campo, exige_acao, exige_entrada, exigir, renderizar_na_casca
from projeto.tipos_estudo_paginas import ROTULOS_DA_GEOMETRIA
from territorio.models import Fazenda

ACAO = 'publicar_camada'
EMPRESA_DA_LISTA = re.compile(r'\d{1,18}')  # `?empresa=` da escolha de fazenda: só dígitos, como `EMPRESA_DO_SELETOR`
# Id do envio no molde das URLs: `camadas.js` troca pelo id real. Igual ao de `camadas.js` (ENVIO_MODELO).
ENVIO_MODELO = '00000000-0000-0000-0000-000000000000'
# Valor dos selects de marca que mantém a do item anterior (R15/T5.3): `camadas.js` omite a chave nesse caso.
MANTER_MARCA = '__manter__'
# Texto e `accept` da zona de envio saem daqui e vão ao template; o limite vem de `LIMITES_PADRAO` (o mesmo da ingestão).
ACEITA_NO_ENVIO = '.zip,.kml,.kmz,.geojson,.json'
FORMATOS_DO_ENVIO = 'Shapefile em .zip (com .prj), KML, KMZ ou GeoJSON'  # telas.md §5, linha 174 (troca o texto de camadas_envio.html, linha 290)
ETAPAS = ('Enviar arquivo', 'Conferir prévia', 'Publicar')  # telas.md §5: a etapa da tela é o índice nesta lista


def _fazenda_que_publica(requisicao, empresa_id, fazenda_id):
    """Única checagem de acesso das telas: fazenda da URL, na empresa da URL, em que a pessoa pode `publicar_camada`. A regra
    é a de `exigir` (a mesma `pode` das rotas); inexistente, de outra empresa e sem permissão dão o mesmo 404 (R11)."""
    fazenda = Fazenda.objects.filter(pk=fazenda_id, empresa_id=empresa_id).first()
    if fazenda is None:
        raise Http404
    exigir(requisicao, ACAO, fazenda, nao_encontrado=True)
    return fazenda


def _envio_da_fazenda(fazenda, envio_id):
    """Envio da fazenda da URL. Envio de outra fazenda ou inexistente: 404, o mesmo da permissão negada."""
    envio = EnvioCamada.objects.filter(publico_id=envio_id, fazenda=fazenda).select_related('camada').first()
    if envio is None:
        raise Http404
    return envio


def _urls(empresa_id, fazenda_id, envio_id=ENVIO_MODELO):
    """Links das telas e endpoints da API, por `reverse`: nenhuma URL escrita à mão."""
    return {
        'api_criar': reverse('api_v1:catalogo_criar_envio', kwargs={'fazenda_id': fazenda_id}),
        'api_previa': reverse('api_v1:catalogo_previa', kwargs={'envio_id': envio_id}),
        'api_publicar': reverse('api_v1:catalogo_publicar', kwargs={'envio_id': envio_id}),
        'geometria': reverse('api_v1:catalogo_geometria', kwargs={'envio_id': envio_id}),
        'novo': reverse('camadas_novo', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda_id}),
        'previa': reverse('camadas_previa', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda_id, 'envio_id': envio_id}),
        'confirmacao': reverse('camadas_confirmacao', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda_id, 'envio_id': envio_id}),
        # "Ver camadas" da tela final: a aba Camadas da fazenda (telas.md §5), não a lista de pendências.
        'fazenda': reverse('fazenda', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda_id}),
        'camadas_fazenda': f"{reverse('fazenda', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda_id})}?aba=camadas",
    }


def _pagina(requisicao, modelo, fazenda, contexto):
    # envio, prévia e publicação levam a etapa "Enviar camada" na trilha (telas.md §0)
    return renderizar_na_casca(requisicao, modelo, contexto, empresa=fazenda.empresa, fazenda=fazenda, etapa='Enviar camada')


def _pk(bruto):
    """Id inteiro de `?estudo=`/`?camada_esperada=`; texto, negativo e número grande demais não passam."""
    if not isinstance(bruto, str) or not bruto.isascii() or not bruto.isdigit() or len(bruto) > 18:
        return None
    return int(bruto)


def _estudo_pedido(fazenda, estudo_bruto):
    """Estudo ativo da fazenda do `?estudo=`; id inválido ou de outra fazenda vira None, sem erro."""
    estudo_id = _pk(estudo_bruto)
    return Estudo.objects.filter(pk=estudo_id, fazenda=fazenda, arquivada_em__isnull=True).first() if estudo_id else None


def _camada_esperada_pedida(estudo, camada_bruta):
    """Camada esperada ativa do tema do estudo; id inválido ou de outro tema vira None."""
    camada_id = _pk(camada_bruta)
    return CamadaEsperada.objects.filter(pk=camada_id, tema_id=estudo.tema_id, arquivada_em__isnull=True).first() if camada_id else None


def _camada_publicada_do_link(pessoa, fazenda, estudo, camada, camada_publica_bruta):
    """Camada publicada do link, se visível à pessoa e vinculada à mesma camada esperada; senão None."""
    try:
        publico_id = UUID(camada_publica_bruta)
    except (TypeError, ValueError, AttributeError):
        return None
    candidata = camadas_do_estudo_para_publicar(pessoa, estudo).filter(publico_id=publico_id).first()
    if candidata is None:
        return None
    atual = camada_esperada_para_link(candidata, estudo, pessoa)
    if atual is not None and atual.pk == camada.pk:
        return candidata
    return None


def _contexto_pedido(pessoa, fazenda, estudo_bruto, camada_bruta, camada_publica_bruta):
    """Estudo ativo da fazenda, a camada esperada do tema e, se o link a trouxe, a camada publicada visível à pessoa e
    vinculada à mesma camada esperada. Estudo inválido é ignorado (sem erro e sem vazar nome), como o `?area=` da
    Divisão; o servidor confere de novo na criação do envio e na confirmação (R7/R8). A camada do link que não existe
    mais, saiu do alcance ou mudou de vínculo é recusada com aviso (R7): sem isso ela viraria um link sem camada e a
    confirmação pré-selecionaria outra pela camada esperada."""
    estudo = _estudo_pedido(fazenda, estudo_bruto)
    if estudo is None:
        return None, None, None, False
    camada = _camada_esperada_pedida(estudo, camada_bruta)
    publicada = _camada_publicada_do_link(pessoa, fazenda, estudo, camada, camada_publica_bruta) if camada is not None else None
    camada_do_link_invalida = bool(camada_publica_bruta) and publicada is None
    return estudo, camada, publicada, camada_do_link_invalida


@require_GET
@exige_entrada
@exige_acao(ACAO)
def envio(requisicao, empresa_id, fazenda_id):
    """Passo 1: escolher o arquivo. `camadas.js` envia à API e segue para a prévia com o id do envio."""
    with com_permissao(requisicao.user, ACAO):
        fazenda = _fazenda_que_publica(requisicao, empresa_id, fazenda_id)
        limite_mb = LIMITES_PADRAO.tamanho_bytes // (1024 * 1024)
        estudo, camada_esperada, camada_publicada, camada_do_link_invalida = _contexto_pedido(
            requisicao.user, fazenda, requisicao.GET.get('estudo'), requisicao.GET.get('camada_esperada'),
            requisicao.GET.get('camada'),
        )
        if camada_do_link_invalida:
            # O vínculo do link não vale mais: o envio segue com o estudo, mas sem a camada esperada e a camada do link.
            # Sem a esperada, a confirmação não pré-seleciona outra camada por fallback; a pessoa escolhe de novo (R7).
            camada_esperada = None
            camada_publicada = None
        urls = _urls(empresa_id, fazenda.pk)
        contexto = {
            'urls': urls, 'etapas': ETAPAS, 'atual': 0, 'aceita': ACEITA_NO_ENVIO,
            'formatos': FORMATOS_DO_ENVIO, 'limite_mb': limite_mb,
            'limite_bytes': LIMITES_PADRAO.tamanho_bytes, 'ajuda_zona': f'{FORMATOS_DO_ENVIO} · até {limite_mb} MB',
            # Contexto da janela do estudo (R7): o `camadas.js` leva os dois à criação do envio.
            'estudo_id': estudo.pk if estudo is not None else '', 'camada_esperada_id': camada_esperada.pk if camada_esperada is not None else '',
            # A camada publicada do link só segue quando é visível e está vinculada à camada esperada (R7).
            'camada_id': str(camada_publicada.publico_id) if camada_publicada is not None else '',
            'camada_do_link_invalida': camada_do_link_invalida,
            # L5: aberto pela janela, o envio mostra o estudo e a camada esperada; Cancelar volta à janela.
            'estudo_contexto': estudo.nome if estudo is not None else '',
            'camada_contexto': f'{camada_esperada.sigla} · {camada_esperada.nome}' if camada_esperada is not None else '',
            'geometrias_contexto': ', '.join(ROTULOS_DA_GEOMETRIA[g] for g in camada_esperada.geometrias) if camada_esperada is not None else '',
            'cancelar': reverse('estudo', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda.pk, 'estudo_id': estudo.pk}) if estudo is not None else urls['fazenda'],
        }
        return _pagina(requisicao, 'camadas_envio.html', fazenda, contexto)


@require_GET
@exige_entrada
@exige_acao(ACAO)
def previa(requisicao, empresa_id, fazenda_id, envio_id):
    """Passo 2: a prévia vem da API (`catalogo_previa`). Envio vencido vira aviso, sem formulário de publicação.
    Vencimento: a mesma regra de `publicacao.publicar_envio` (`expira_em <= agora`)."""
    with com_permissao(requisicao.user, ACAO):
        fazenda = _fazenda_que_publica(requisicao, empresa_id, fazenda_id)
        envio = _envio_da_fazenda(fazenda, envio_id)
        contexto = {'urls': _urls(empresa_id, fazenda.pk, envio.publico_id), 'vencido': envio.expira_em <= timezone.now(),
                    'mapa': mapa_ativo(), 'etapas': ETAPAS, 'atual': 1}
        # A política do mapa (R3) só vai à prévia, e só com a flag ligada (`com_politica_do_mapa` confere a flag).
        return com_politica_do_mapa(_pagina(requisicao, 'camadas_previa.html', fazenda, contexto))


@require_GET
@exige_entrada
@exige_acao(ACAO)
def confirmacao(requisicao, empresa_id, fazenda_id, envio_id):
    """Passo 3: estudo, camada, metadados obrigatórios (R8), colunas a ocultar (R9) e divisão por coluna (D119). Quem publica
    é `catalogo_publicar`, com a permissão e os nós refeitos sob trava (R13)."""
    with com_permissao(requisicao.user, ACAO):
        fazenda = _fazenda_que_publica(requisicao, empresa_id, fazenda_id)
        envio = _envio_da_fazenda(fazenda, envio_id)
        # Só estudo ativo entra na publicação (014 R5); estudo arquivado depois do envio não volta à lista.
        estudos = list(Estudo.objects.filter(fazenda=fazenda, arquivada_em__isnull=True).select_related('tema').order_by('nome', 'pk'))
        # L4: só as camadas que a pessoa alcança (`catalogo.alcance`), sem vazar camada de outra sub-área.
        por_estudo_camadas = {
            estudo.pk: list(camadas_do_estudo_para_publicar(requisicao.user, estudo).select_related('camada_esperada').order_by('nome', 'pk'))
            for estudo in estudos
        }
        esperadas = list(
            CamadaEsperada.objects.filter(tema_id__in={e.tema_id for e in estudos}, arquivada_em__isnull=True)
            .order_by('tema_id', 'ordem_cadastro', 'pk')
        )
        por_tema = {}
        for esperada in esperadas:
            por_tema.setdefault(esperada.tema_id, []).append({'valor': str(esperada.pk), 'rotulo': f'{esperada.sigla} · {esperada.nome}'})
        # Lista de camadas esperadas, as camadas existentes de cada estudo e o tema por estudo (R7/L4): o `camadas.js`
        # troca as opções e o tema quando o estudo muda, sem rota nova.
        camadas_por_estudo = {}
        for estudo in estudos:
            itens = itens_de_trabalho(estudo, requisicao.user)
            tem_trabalho = revisao_de_trabalho(estudo, requisicao.user) is not None
            legiveis = {pk: marcas_lidas(requisicao.user, item) for pk, item in itens.items()}
            camadas_por_estudo[str(estudo.pk)] = {
                'tema': estudo.tema.nome,
                'camadas': por_tema.get(estudo.tema_id, []),
                'camadas_do_estudo': [
                    # Com revisão de trabalho, camada sem item foi retirada: não herda a reserva (achado de revisão).
                    {'valor': str(c.publico_id), 'rotulo': c.nome,
                     'camada_esperada': (itens[c.pk].camada_esperada_id if c.pk in itens
                                         else None if tem_trabalho else c.camada_esperada_id),
                     # Marcas atuais do item de trabalho: o JS abre em "Manter" e omite a chave, em vez de removê-la.
                     # Nome de coluna que a pessoa não lê não vai ao navegador (017 R34): sai vazio, e `tem_*` diz se há marca.
                     'coluna_no': legiveis[c.pk][0] if c.pk in itens else '',
                     'tem_divisao': bool(itens[c.pk].coluna_no) if c.pk in itens else False,
                     'coluna_cultura': legiveis[c.pk][1] if c.pk in itens else '',
                     'limite': bool(itens[c.pk].limite) if c.pk in itens else None,
                     'tem_item': c.pk in itens}
                     for c in por_estudo_camadas.get(estudo.pk, [])
                ],
                'url': reverse('estudo', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda.pk, 'estudo_id': estudo.pk}),
            }
        estudo_ativo = next((e for e in estudos if e.pk == envio.estudo_id), None)
        estudo_inicial = estudo_ativo or (estudos[0] if estudos else None)
        opcoes_camada = [{'valor': '', 'rotulo': 'Não prevista'},
                         *((camadas_por_estudo.get(str(estudo_inicial.pk), {}).get('camadas', [])) if estudo_inicial else [])]
        camada_do_envio = str(envio.camada_esperada_id) if envio.camada_esperada_id is not None else ''
        valor_camada = camada_do_envio if any(opcao['valor'] == camada_do_envio for opcao in opcoes_camada) else ''
        camadas_iniciais = camadas_por_estudo.get(str(estudo_inicial.pk), {}).get('camadas_do_estudo', []) if estudo_inicial else []
        # L4: aberto pela linha "Publicada", a camada existente daquela camada esperada já vem escolhida e com o mesmo nome.
        # Com a camada no link, vale a identidade que veio; se ela sumiu, saiu do alcance ou mudou de vínculo, nenhuma
        # camada é pré-selecionada (o aviso pede nova escolha; o JS não preenche sozinho).
        camada_existente = None
        camada_do_link_invalida = False
        if envio.camada_id is not None:
            camada_existente = next(
                (c for c in camadas_iniciais if str(c['valor']) == str(envio.camada.publico_id)), None,
            )
            if (envio.camada_esperada_id is None or camada_existente is None
                    or str(camada_existente['camada_esperada']) != str(envio.camada_esperada_id)):
                camada_existente = None
                camada_do_link_invalida = True
        elif valor_camada:
            camada_existente = next(
                (c for c in camadas_iniciais if str(c['camada_esperada']) == valor_camada), None,
            )
        valor_camada_id = str(camada_existente['valor']) if camada_existente is not None else ''
        opcoes_camada_id = [{'valor': '', 'rotulo': 'Nova camada'}, *camadas_iniciais]
        # Marcas (T5.3, R15): reenvio de item existente abre em "Manter" (o JS omite a chave); camada nova não tem
        # "Manter". As colunas reais de divisão e cultura entram pelo `camadas.js`, a partir da prévia.
        camada_tem_item = bool(camada_existente is not None and camada_existente.get('tem_item'))
        valor_limite = MANTER_MARCA if camada_tem_item else ''
        opcoes_limite = ([{'valor': MANTER_MARCA, 'rotulo': 'Manter limite atual'}] if camada_tem_item else []) + [
            {'valor': '', 'rotulo': 'Sem limite'}, {'valor': 'sim', 'rotulo': 'Marcar como limite'}]
        valor_cultura = MANTER_MARCA if camada_tem_item else ''
        opcoes_cultura = ([{'valor': MANTER_MARCA, 'rotulo': 'Manter coluna de cultura atual'}] if camada_tem_item else []) + [
            {'valor': '', 'rotulo': 'Sem coluna de cultura'}]
        campos = [
            campo('estudo_id', 'Estudo', valor=str(envio.estudo_id) if estudo_ativo is not None else '', tipo='select', obrigatorio=True,
                  opcoes=[{'valor': e.pk, 'rotulo': e.nome} for e in estudos]),
            campo('camada_esperada', 'Camada esperada', valor=valor_camada, tipo='select', opcoes=opcoes_camada),
            campo('camada_id', 'Camada', valor=valor_camada_id, tipo='select', opcoes=opcoes_camada_id),
            # O campo Tipo saiu do envio (spec 014, R7). O Tema segue corrigível e vem do estudo, quando já houver.
            campo('nome', 'Nome da camada', valor=camada_existente['rotulo'] if camada_existente is not None else (envio.nome_camada or ''), obrigatorio=True),
            campo('tema', 'Tema', valor=envio.estudo.tema.nome if envio.estudo_id else '', obrigatorio=True),
            campo('origem', 'Origem', obrigatorio=True),
            # As colunas do arquivo entram depois, por `camadas.js`, da prévia; aqui só a opção "sem divisão".
            campo('coluna_no', 'Divisão da fazenda por coluna', tipo='select', opcoes=[{'valor': '', 'rotulo': 'Sem divisão por coluna'}]),
            # Só para polígono: o `camadas.js` esconde em ponto ou linha, pela prévia (T5.3).
            campo('limite', 'Limite da fazenda', valor=valor_limite, tipo='select', opcoes=opcoes_limite,
                  ajuda='Só vale para camada de polígono.'),
            # Habilitada só com divisão efetiva: o `camadas.js` liga e desliga pela escolha da divisão (T5.3).
            campo('coluna_cultura', 'Coluna de cultura', valor=valor_cultura, tipo='select', opcoes=opcoes_cultura,
                  ajuda='Só vale no item que é divisão.'),
        ]
        contexto = {'urls': _urls(empresa_id, fazenda.pk, envio.publico_id), 'vencido': envio.expira_em <= timezone.now(),
                    'sem_estudo': not estudos, 'campos': campos, 'etapas': ETAPAS, 'atual': 2,
                    'estudo_inicial_url': camadas_por_estudo.get(str(estudo_inicial.pk), {}).get('url', '') if estudo_inicial else '',
                    'pode_criar_estudo': 'criar_estudo' in permissoes_efetivas(requisicao.user, fazenda),
                    'novo_estudo': reverse('estudo_novo', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda.pk}),
                    # Nome que a pessoa digitou no envio: o campo pode nascer com o nome da camada existente, e o JS
                    # devolve este nome quando a escolha volta a "Nova camada" (spec 014 V4).
                    'nome_camada_envio': envio.nome_camada or '',
                    'camada_do_link_invalida': camada_do_link_invalida,
                    'camadas_por_estudo': json.dumps(camadas_por_estudo, ensure_ascii=False)}
        return _pagina(requisicao, 'camadas_confirmacao.html', fazenda, contexto)


def linhas_de_pendencia(envios):
    """Linhas da lista de pendências, a mesma da tela e do sino (012 R25 e R32): nome, fazenda, autor, datas e a prévia."""
    return [
        {
            'nome': envio.nome_camada or SEM_INFORMACAO, 'fazenda': envio.fazenda.nome, 'autor': envio.criado_por.nome,
            'criado_em': envio.criado_em, 'expira_em': envio.expira_em,
            'url': reverse('camadas_previa', kwargs={'empresa_id': envio.empresa_id, 'fazenda_id': envio.fazenda_id, 'envio_id': envio.publico_id}),
        }
        for envio in envios
    ]


@require_GET
@exige_entrada
@exige_acao(ACAO)
def pendencias(requisicao):
    """Camadas aguardando publicação (012 R25, Q11): envios não publicados e não vencidos das fazendas em que a pessoa publica.
    Quem não publica em fazenda ou sub-área alguma recebe 404, por URL direta, como as telas de envio. Quem só tem sub-área vê a
    lista vazia. "Enviar camada" leva ao envio com uma fazenda que a pessoa publica, e à escolha (T8.4a) com mais de uma."""
    if not age_em_algum_escopo(requisicao.user, ACAO):
        raise Http404
    fazendas = fazendas_que_publicam(requisicao.user)
    linhas = linhas_de_pendencia(pendencias_da_pessoa(requisicao.user))
    url_enviar = None
    if len(fazendas) == 1:
        url_enviar = reverse('camadas_novo', kwargs={'empresa_id': fazendas[0].empresa_id, 'fazenda_id': fazendas[0].pk})
    elif fazendas:
        url_enviar = reverse('camadas_escolher_fazenda')
    return renderizar_na_casca(requisicao, 'camadas_pendencias.html', {'linhas': linhas, 'url_enviar': url_enviar})


@require_GET
@exige_entrada
@exige_acao(ACAO)
def escolher_fazenda(requisicao):
    """Escolha da fazenda antes do envio, com mais de uma que a pessoa publica (012 T8.4a; telas.md §2 e §5). Só lista fazendas
    de `fazendas_que_publicam`, então a fazenda de outra empresa nunca aparece nem é aceita pela rota do envio, que checa a
    permissão de novo. `?empresa=` só restringe essa lista (dígitos; outro valor é ignorado). Sem `publicar_camada` em lugar
    algum: 404; só com sub-área, a lista sai vazia (a mesma regra da lista de pendências)."""
    if not age_em_algum_escopo(requisicao.user, ACAO):
        raise Http404
    fazendas = fazendas_que_publicam(requisicao.user)
    escolhida = requisicao.GET.get('empresa', '')
    # Zeros à esquerda valem (`007` é a empresa 7); até 18 dígitos, para o `int` nunca estourar; outro texto não filtra.
    if EMPRESA_DA_LISTA.fullmatch(escolhida):
        fazendas = [fazenda for fazenda in fazendas if fazenda.empresa_id == int(escolhida)]
    itens = [
        {
            'rotulo': f'{fazenda.nome} · {fazenda.empresa.nome}',
            'destino': reverse('camadas_novo', kwargs={'empresa_id': fazenda.empresa_id, 'fazenda_id': fazenda.pk}),
        }
        for fazenda in fazendas
    ]
    contexto = {
        'titulo': 'Enviar camada', 'subtitulo': 'Escolha a fazenda da camada.', 'voltar': reverse('inicio'),
        'busca': None, 'pagina': None, 'consulta': '', 'itens': itens, 'vazio': 'Nenhuma fazenda disponível para enviar camada.',
    }
    return renderizar_na_casca(requisicao, 'escolher_lugar.html', contexto)
