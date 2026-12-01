"""Telas de camadas do Administrador (008 T4.1; R12, R18, R21): envio, prévia e publicação, na casca da 003.

Nenhuma regra de domínio aqui. As telas montam o molde e entregam a `camadas.js` as URLs da API do catálogo
(`catalogo/api.py`), que decide envio, prévia e publicação com a mesma regra das rotas. A checagem de acesso da página é
uma só, `_fazenda_que_publica`: sem `publicar_camada` na fazenda da URL (inclusive em fazenda arquivada, que a regra nega),
404, igual ao de fazenda inexistente, por URL direta inclusive (A5).

A geometria sobre o mapa-base (R12) entra só com `mapa_ativo()`, pelo endpoint `catalogo_geometria`. A troca de nó por
feição (R7) não tem endpoint: a prévia mostra o resumo, os avisos, as colunas e a contagem de nós sugeridos; a publicação usa
a sugestão ou a divisão por coluna.
"""

import re

from django.http import Http404
from django.urls import reverse
from django.utils import timezone
from django.views.decorators.http import require_GET

from catalogo.ingestao import LIMITES_PADRAO
from catalogo.models import TIPOS_DA_CAMADA, Camada, EnvioCamada, Estudo
from catalogo.pendencias import fazendas_que_publicam, pendencias_da_pessoa
from permissao.pode import age_em_algum_escopo, com_permissao
from projeto.ficha import SEM_INFORMACAO
from projeto.mapa import com_politica_do_mapa, mapa_ativo
from projeto.paginas_autenticadas import campo, exige_acao, exige_entrada, exigir, renderizar_na_casca
from territorio.models import Fazenda

ACAO = 'publicar_camada'
EMPRESA_DA_LISTA = re.compile(r'\d{1,18}')  # `?empresa=` da escolha de fazenda: só dígitos, como `EMPRESA_DO_SELETOR`
# Id do envio no molde das URLs: `camadas.js` troca pelo id real. Igual ao de `camadas.js` (ENVIO_MODELO).
ENVIO_MODELO = '00000000-0000-0000-0000-000000000000'
# Texto e `accept` da zona de envio saem daqui e vão ao template; o limite vem de `LIMITES_PADRAO` (o mesmo da ingestão).
ACEITA_NO_ENVIO = '.zip,.kml,.kmz,.geojson,.json'
FORMATOS_DO_ENVIO = 'Shapefile em .zip (com .prj), KML, KMZ ou GeoJSON'  # telas.md §5, linha 174 (troca o texto de camadas_envio.html, linha 290)
ETAPAS = ('Enviar arquivo', 'Conferir prévia', 'Publicar')  # telas.md §5: a etapa da tela é o índice nesta lista
ROTULOS_DO_TIPO = {'Divisão': 'Divisão (talhões)'}  # telas.md §5, Q22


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
    envio = EnvioCamada.objects.filter(publico_id=envio_id, fazenda=fazenda).first()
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


@require_GET
@exige_entrada
@exige_acao(ACAO)
def envio(requisicao, empresa_id, fazenda_id):
    """Passo 1: escolher o arquivo. `camadas.js` envia à API e segue para a prévia com o id do envio."""
    with com_permissao(requisicao.user, ACAO):
        fazenda = _fazenda_que_publica(requisicao, empresa_id, fazenda_id)
        limite_mb = LIMITES_PADRAO.tamanho_bytes // (1024 * 1024)
        contexto = {
            'urls': _urls(empresa_id, fazenda.pk), 'etapas': ETAPAS, 'atual': 0, 'aceita': ACEITA_NO_ENVIO,
            'formatos': FORMATOS_DO_ENVIO, 'limite_mb': limite_mb,
            'limite_bytes': LIMITES_PADRAO.tamanho_bytes, 'ajuda_zona': f'{FORMATOS_DO_ENVIO} · até {limite_mb} MB',
            # Tipo (Q22): o valor é o de `TIPOS_DA_CAMADA` (a API recusa o resto); o rótulo do protótipo só enfeita o primeiro.
            'opcoes_tipo': [{'valor': '', 'rotulo': 'Sem tipo'}, *({'valor': t, 'rotulo': ROTULOS_DO_TIPO.get(t, t)} for t in TIPOS_DA_CAMADA)],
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
        estudos = list(Estudo.objects.filter(fazenda=fazenda).order_by('nome', 'pk'))
        camadas = Camada.objects.filter(fazenda=fazenda).order_by('nome', 'pk')
        campos = [
            campo('estudo_id', 'Estudo', tipo='select', obrigatorio=True,
                  opcoes=[{'valor': e.pk, 'rotulo': e.nome} for e in estudos]),
            campo('camada_id', 'Camada', tipo='select',
                  opcoes=[{'valor': '', 'rotulo': 'Nova camada'}, *({'valor': str(c.publico_id), 'rotulo': c.nome} for c in camadas)]),
            # Nome e Tipo vêm do envio (Q22): o Tipo preenche o Tema, e os dois seguem corrigíveis.
            campo('nome', 'Nome da camada', valor=envio.nome_camada or '', obrigatorio=True),
            campo('tema', 'Tema', valor=envio.tipo or '', obrigatorio=True),
            campo('origem', 'Origem', obrigatorio=True),
            # As colunas do arquivo entram depois, por `camadas.js`, da prévia; aqui só a opção "sem divisão".
            campo('coluna_no', 'Divisão da fazenda por coluna', tipo='select', opcoes=[{'valor': '', 'rotulo': 'Sem divisão por coluna'}]),
        ]
        contexto = {'urls': _urls(empresa_id, fazenda.pk, envio.publico_id), 'vencido': envio.expira_em <= timezone.now(),
                    'sem_estudo': not estudos, 'campos': campos, 'etapas': ETAPAS, 'atual': 2}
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
