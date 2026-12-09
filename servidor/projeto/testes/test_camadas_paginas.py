"""Telas de camadas (008 T4.1; R11, R12, R18, R21; A5, A6, A8): envio, prévia e publicação na casca da 003.

Sem `publicar_camada` na fazenda, a página responde 404 por URL direta, igual ao de envio ou fazenda inexistente. A prévia e
a publicação em si são da API (`catalogo/testes/test_api.py`); aqui se confere a página e o molde que a `camadas.js` usa.
"""

import re
import uuid
from datetime import timedelta

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from catalogo.models import (Camada, CamadaEsperada, Estudo, EnvioCamada, Feicao, ItemRevisao, RevisaoEstudo, Tema,
                             VersaoCamada)
from catalogo.testes.suporte_revisao import na_revisao_vigente
from permissao.models import Cargo, CargoPermissao
from territorio.models import Fazenda

pytestmark = pytest.mark.django_db

PAGINAS = ('camadas_novo', 'camadas_previa', 'camadas_confirmacao')


@pytest.fixture
def publicador(conta, cenario, conceder_direto):
    """Cargo com `ver`, `publicar_camada` e `ver_revisao_em_analise` (R18), concedido a `conta` na fazenda F1."""
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Publicador sintético', base='curador')
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'publicar_camada', 'ver_revisao_em_analise'))
    conceder_direto(conta.pessoa, cargo, cenario.f1)
    return conta


@pytest.fixture
def so_ver(conta, cenario, conceder_direto):
    """Cargo só com `ver` na fazenda F1: ver a fazenda não basta para publicar."""
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Leitor sintético', base='usuario')
    CargoPermissao.objects.create(cargo=cargo, permissao_id='ver')
    conceder_direto(conta.pessoa, cargo, cenario.f1)
    return conta


@pytest.fixture
def envio(conta, cenario):
    return EnvioCamada.objects.create(
        criado_por=conta.pessoa, empresa=cenario.x, fazenda=cenario.f1, arquivo_temporario='camada-sintetica.bin',
        hash_original='0' * 64, expira_em=timezone.now() + timedelta(hours=1),
    )


@pytest.fixture
def estudo(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome='Tema sintético')
    return Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')


def _url(nome, cenario, envio_id=None):
    kwargs = {'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk}
    if nome != 'camadas_novo':
        kwargs['envio_id'] = envio_id if envio_id is not None else uuid.UUID(int=1)
    return reverse(nome, kwargs=kwargs)


# --- caminho feliz ---


def test_envio_mostra_formulario_com_token_csrf_e_script_com_nonce(cliente_logado, publicador, cenario):
    resposta = cliente_logado.get(_url('camadas_novo', cenario))
    html = resposta.content.decode()
    assert resposta.status_code == 200
    assert 'id="formulario-envio"' in html
    assert 'name="csrfmiddlewaretoken"' in html
    assert f'data-api-criar="/api/v1/fazendas/{cenario.f1.pk}/envios"' in html
    assert '<script src="/static/projeto/camadas.js" nonce=' in html


def test_previa_leva_a_api_do_envio_e_mostra_carregamento(cliente_logado, publicador, cenario, envio):
    resposta = cliente_logado.get(_url('camadas_previa', cenario, envio.publico_id))
    html = resposta.content.decode()
    assert resposta.status_code == 200
    assert f'data-api-previa="/api/v1/envios/{envio.publico_id}"' in html
    assert 'Carregando a prévia' in html
    assert '<output id="previa-carregando">' in html  # o aviso de carregamento é <output>, o de status (T4.8)
    assert 'Nada foi publicado' in html


def test_previa_tem_titulo_da_secao_de_avisos_no_html_servido(cliente_logado, publicador, cenario, envio):
    html = cliente_logado.get(_url('camadas_previa', cenario, envio.publico_id)).content.decode()
    assert '<h2 id="previa-avisos-titulo">Avisos de leitura</h2>' in html  # o título tem texto antes do JS (camadas.js) rodar


def test_previa_sem_heading_vazio_no_html_servido(cliente_logado, publicador, cenario, envio):
    html = cliente_logado.get(_url('camadas_previa', cenario, envio.publico_id)).content.decode()
    assert re.search(r'<h[1-6][^>]*>\s*</h[1-6]>', html) is None  # heading sem texto não tem nome acessível para o leitor de tela


def test_publicacao_lista_estudo_e_leva_a_api_de_publicar(cliente_logado, publicador, cenario, envio, estudo):
    resposta = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id))
    html = resposta.content.decode()
    assert resposta.status_code == 200
    assert f'<option value="{estudo.pk}">Estudo sintético</option>' in html
    assert f'data-api-publicar="/api/v1/envios/{envio.publico_id}/publicar"' in html
    assert re.search(r'id="formulario-publicacao"[^>]* hidden', html)  # aparece depois que a prévia carrega (camadas.js)
    assert '<output id="publicacao-carregando">' in html
    assert 'id="revisao-nos"' in html  # lista de revisão de nós, preenchida pelo camadas.js
    # Texto fiel ao comportamento: sugestão pré-selecionada, fora de nó fica na fazenda, e 'Própria fazenda' é a escolha explícita.
    for trecho in ('já vêm com o nó de maior área escolhido', 'Feições fora de todos os nós ficam na própria fazenda', "escolha 'Própria fazenda'", 'precisam de escolha'):
        assert trecho in html, trecho
    assert 'id="publicacao-final" hidden' in html  # o sucesso é a tela final (012 T7.3), não um aviso


def test_previa_com_mapa_ligado_leva_o_mapa_a_geometria_do_envio(cliente_logado, publicador, cenario, envio, settings):
    settings.MAPA_TESTE_ATIVO = True
    html = cliente_logado.get(_url('camadas_previa', cenario, envio.publico_id)).content.decode()
    assert '<section class="mapa" data-mapa' in html
    assert f'data-camadas-url="/api/v1/envios/{envio.publico_id}/geometria"' in html
    # O mapa.js e o CSS do MapLibre entram junto: sem o script, o aviso "não foi possível abrir o mapa" fica na tela (T4.8).
    assert '<script type="module" src="/static/projeto/mapa.js"' in html
    assert 'projeto/terceiros/maplibre/maplibre-gl.css' in html
    assert 'data-mapa-truncado' in html  # aviso de geometria cortada (T4.8, P2): fica escondido até o mapa dizer que cortou
    # As regiões que o mapa.js procura (camadas, consulta, ficha): sem elas, `replaceChildren` cai em null (T4.8).
    for regiao in ('camadas', 'consulta', 'ficha'):
        assert f'data-conteudo-de="{regiao}"' in html


# --- caminho infeliz ---


@pytest.mark.parametrize('nome', PAGINAS)
def test_sem_permissao_por_url_direta_e_404(cliente_logado, cenario, envio, nome):
    assert cliente_logado.get(_url(nome, cenario, envio.publico_id)).status_code == 404


@pytest.mark.parametrize('nome', PAGINAS)
def test_ver_a_fazenda_nao_basta_para_publicar(cliente_logado, so_ver, cenario, envio, nome):
    assert cliente_logado.get(_url(nome, cenario, envio.publico_id)).status_code == 404


@pytest.mark.parametrize('nome', PAGINAS)
def test_fazenda_de_outra_empresa_e_404_mesmo_com_permissao(cliente_logado, publicador, cenario, envio, nome):
    kwargs = {'empresa_id': cenario.y.pk, 'fazenda_id': cenario.f1.pk}
    if nome != 'camadas_novo':
        kwargs['envio_id'] = envio.publico_id
    assert cliente_logado.get(reverse(nome, kwargs=kwargs)).status_code == 404


def test_envio_de_outra_fazenda_e_404(cliente_logado, publicador, cenario, conta):
    de_outra = EnvioCamada.objects.create(
        criado_por=conta.pessoa, empresa=cenario.x, fazenda=cenario.f2, arquivo_temporario='outra-sintetica.bin',
        hash_original='1' * 64, expira_em=timezone.now() + timedelta(hours=1),
    )
    assert cliente_logado.get(_url('camadas_previa', cenario, de_outra.publico_id)).status_code == 404


def test_envio_inexistente_e_404(cliente_logado, publicador, cenario):
    assert cliente_logado.get(_url('camadas_previa', cenario, uuid.uuid4())).status_code == 404


def test_envio_expirado_mostra_aviso_e_nao_o_formulario(cliente_logado, publicador, cenario, envio):
    EnvioCamada.objects.filter(pk=envio.pk).update(expira_em=timezone.now() - timedelta(minutes=1))
    previa = cliente_logado.get(_url('camadas_previa', cenario, envio.publico_id)).content.decode()
    confirmacao = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()
    assert 'Este envio expirou. Envie o arquivo de novo.' in previa
    assert 'data-api-previa' not in previa  # sem prévia nem publicação para um envio vencido
    assert 'Este envio expirou. Envie o arquivo de novo.' in confirmacao
    assert 'id="formulario-publicacao"' not in confirmacao


def test_fazenda_sem_estudo_mostra_estado_vazio(cliente_logado, publicador, cenario, envio):
    resposta = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id))
    assert resposta.status_code == 200
    assert 'não tem estudo cadastrado' in resposta.content.decode()
    assert 'id="formulario-publicacao"' not in resposta.content.decode()


def test_nome_de_estudo_com_marcacao_aparece_escapado(cliente_logado, publicador, cenario, envio, estudo):
    Estudo.objects.filter(pk=estudo.pk).update(nome='<script>alert("x")</script>')
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()
    assert '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;' in html
    assert '<script>alert' not in html


def test_previa_com_mapa_desligado_segue_sem_mapa_e_diz_isso(cliente_logado, publicador, cenario, envio, settings):
    settings.MAPA_TESTE_ATIVO = False
    html = cliente_logado.get(_url('camadas_previa', cenario, envio.publico_id)).content.decode()
    assert '<section class="mapa" data-mapa' not in html
    assert 'não está disponível neste ambiente' in html
    assert 'projeto/mapa.js' not in html  # sem a flag, nenhum script do mapa vai à página
    assert 'data-api-previa=' in html  # o resumo continua na tela


@pytest.mark.parametrize('nome', PAGINAS)
def test_metodo_errado_e_405(cliente_logado, publicador, cenario, envio, nome):
    assert cliente_logado.post(_url(nome, cenario, envio.publico_id)).status_code == 405


@pytest.mark.parametrize('nome', PAGINAS)
def test_trilha_das_telas_de_envio_leva_a_etapa_enviar_camada(cliente_logado, publicador, cenario, envio, nome):
    resposta = cliente_logado.get(_url(nome, cenario, envio.publico_id))
    assert resposta.status_code == 200
    trilha = resposta.content.decode().split('<ol class="ag-trilha"')[1].split('</ol>')[0]
    assert re.findall(r'<li(?: aria-current="page")?>([^<]+)</li>', trilha) == ['Fazendas', 'F1', 'Enviar camada']


def test_deslogado_vai_para_a_entrada(cenario):
    resposta = Client().get(_url('camadas_novo', cenario))
    assert resposta.status_code == 302
    assert resposta['Location'].startswith('/entrar')


# --- lista de camadas aguardando publicação (012 T7.2; R25, Q11) ---

PENDENCIAS = 'camadas_pendencias'


def _url_pendencias():
    return reverse(PENDENCIAS)


def _autora(fabrica_pessoa, nome='Autora Sintetica'):
    return fabrica_pessoa(nome)


def _envio_em(pessoa, fazenda, nome_camada: str | None = 'APP 2026', expira_em=None):
    return EnvioCamada.objects.create(
        criado_por=pessoa, empresa=fazenda.empresa, fazenda=fazenda, arquivo_temporario=f'{uuid.uuid4().hex}.bin',
        hash_original='0' * 64, expira_em=expira_em or timezone.now() + timedelta(hours=1), nome_camada=nome_camada,
    )


def _publica_na_empresa_x(conta, cenario, conceder_direto):
    """Cargo com `ver` e `publicar_camada` na empresa X inteira: vale para F1 e F2 (sintéticas)."""
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Publicador da empresa', base='curador')
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'publicar_camada'))
    conceder_direto(conta.pessoa, cargo, cenario.x)


def test_lista_mostra_fazenda_autor_nome_prazo_e_retomar_que_leva_a_previa(cliente_logado, publicador, cenario, fabrica_pessoa):
    envio = _envio_em(_autora(fabrica_pessoa), cenario.f1)
    resposta = cliente_logado.get(_url_pendencias())
    html = resposta.content.decode()
    assert resposta.status_code == 200
    assert '<caption>Camadas aguardando publicação</caption>' in html
    assert '<td>APP 2026</td>' in html
    assert '<td>F1</td>' in html
    assert '<td>Autora Sintetica</td>' in html
    assert f'href="{_url_pendencias_previa(cenario, envio)}"' in html  # Retomar leva à prévia, não à lista
    assert '>Retomar</a>' in html
    assert '<time datetime=' in html  # enviada em e vence em, com a data completa no `title`


def _url_pendencias_previa(cenario, envio):
    return reverse('camadas_previa', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'envio_id': envio.publico_id})


def test_envio_sem_nome_mostra_sem_informacao(cliente_logado, publicador, cenario, fabrica_pessoa):
    _envio_em(_autora(fabrica_pessoa), cenario.f1, nome_camada=None)
    assert '<td>Sem informação</td>' in cliente_logado.get(_url_pendencias()).content.decode()


def test_com_uma_fazenda_publicavel_a_pagina_oferece_enviar_camada(cliente_logado, publicador, cenario):
    html = cliente_logado.get(_url_pendencias()).content.decode()
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/camadas/novo"' in html
    assert '>Enviar camada</a>' in html


def test_com_varias_fazendas_publicaveis_leva_a_escolha_da_fazenda_antes_do_envio(cliente_logado, conta, cenario, conceder_direto):
    _publica_na_empresa_x(conta, cenario, conceder_direto)
    html = cliente_logado.get(_url_pendencias()).content.decode()
    assert 'href="/camadas/nova/"' in html  # T8.4a: a escolha da fazenda vem antes do envio
    assert '>Enviar camada</a>' in html
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/camadas/novo"' not in html


# --- Escolha da fazenda antes do envio (012 T8.4a): `camadas_escolher_fazenda` ---------------------------------------

ESCOLHER = 'camadas_escolher_fazenda'


def _url_escolher(query=''):
    return reverse(ESCOLHER) + (f'?{query}' if query else '')


def _destino_do_envio(cenario, fazenda):
    return f'href="/empresa/{cenario.x.pk}/fazenda/{fazenda.pk}/camadas/novo"'


def test_escolha_lista_so_as_fazendas_que_a_pessoa_publica(cliente_logado, conta, cenario, conceder_direto):
    _publica_na_empresa_x(conta, cenario, conceder_direto)
    resposta = cliente_logado.get(_url_escolher())
    html = resposta.content.decode()
    assert resposta.status_code == 200
    assert _destino_do_envio(cenario, cenario.f1) in html
    assert _destino_do_envio(cenario, cenario.f2) in html
    assert f'/fazenda/{cenario.fy.pk}/' not in html  # fazenda de outra empresa não aparece (negativo)


def test_escolha_filtra_pela_empresa_pedida_e_ignora_valor_hostil(cliente_logado, conta, cenario, conceder_direto):
    _publica_na_empresa_x(conta, cenario, conceder_direto)
    so_x = cliente_logado.get(_url_escolher(f'empresa={cenario.x.pk}')).content.decode()
    assert _destino_do_envio(cenario, cenario.f1) in so_x
    outra = cliente_logado.get(_url_escolher(f'empresa={cenario.y.pk}')).content.decode()
    assert _destino_do_envio(cenario, cenario.f1) not in outra  # empresa de outro lugar: nenhuma fazenda da lista
    assert 'Nenhuma fazenda disponível para enviar camada.' in outra
    hostil = cliente_logado.get(_url_escolher('empresa=<script>x</script>'))
    assert hostil.status_code == 200  # valor que não são dígitos é ignorado, a lista segue a da pessoa
    assert _destino_do_envio(cenario, cenario.f2) in hostil.content.decode()


def test_escolha_aceita_zeros_a_esquerda_no_empresa(cliente_logado, conta, cenario, conceder_direto):
    _publica_na_empresa_x(conta, cenario, conceder_direto)
    com_zeros = cliente_logado.get(_url_escolher(f'empresa=00{cenario.x.pk}')).content.decode()
    assert _destino_do_envio(cenario, cenario.f1) in com_zeros  # `007` é a empresa 7: a lista não some
    assert _destino_do_envio(cenario, cenario.f2) in com_zeros
    outra = cliente_logado.get(_url_escolher(f'empresa=00{cenario.y.pk}')).content.decode()
    assert _destino_do_envio(cenario, cenario.f1) not in outra  # zeros não mudam o lugar: outra empresa segue vazia
    assert 'Nenhuma fazenda disponível para enviar camada.' in outra


def test_escolha_com_digitos_demais_nao_filtra_e_nao_estoura(cliente_logado, conta, cenario, conceder_direto):
    _publica_na_empresa_x(conta, cenario, conceder_direto)
    resposta = cliente_logado.get(_url_escolher('empresa=' + '9' * 5000))
    assert resposta.status_code == 200  # mais de 18 dígitos é entrada inválida: ignorada, sem `int` gigante
    assert _destino_do_envio(cenario, cenario.f1) in resposta.content.decode()


@pytest.fixture
def publica_na_x_antes_do_app(conta, cenario, conceder_direto):
    """Concessão gravada como dono: depois de `como_app` a escrita passaria pela RLS."""
    _publica_na_empresa_x(conta, cenario, conceder_direto)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_escolha_e_pendencias_sob_o_papel_app_leem_empresa_e_fazenda(catalogo, cliente_logado, publica_na_x_antes_do_app, cenario, como_app):
    # Sob RLS, o rótulo "fazenda · empresa" e o link de cada linha saem sem consulta fora de `com_permissao` (PR 106, 2a).
    html = cliente_logado.get(_url_escolher()).content.decode()
    assert _destino_do_envio(cenario, cenario.f1) in html
    assert f'{cenario.f1.nome} · {cenario.x.nome}' in html
    resposta = cliente_logado.get(_url_pendencias())
    assert resposta.status_code == 200


def test_escolha_com_uma_fazenda_so_ainda_lista_a_dela(cliente_logado, publicador, cenario):
    html = cliente_logado.get(_url_escolher()).content.decode()
    assert _destino_do_envio(cenario, cenario.f1) in html


def test_escolha_sem_permissao_em_lugar_algum_e_404_por_url_direta(cliente_logado, cenario):
    assert cliente_logado.get(_url_escolher()).status_code == 404


def test_escolha_so_ver_a_fazenda_nao_basta(cliente_logado, so_ver, cenario):
    assert cliente_logado.get(_url_escolher()).status_code == 404


def test_escolha_concessao_so_em_subarea_nao_alcanca_o_envio(cliente_logado, conta, cenario, conceder_direto):
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Publicador de sub-area', base='curador')
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'publicar_camada'))
    conceder_direto(conta.pessoa, cargo, cenario.g1)
    resposta = cliente_logado.get(_url_escolher())
    assert resposta.status_code == 200  # como a lista de pendências: sub-área vê a página vazia
    html = resposta.content.decode()
    assert 'Nenhuma fazenda disponível para enviar camada.' in html
    assert '/camadas/novo"' not in html  # nenhuma fazenda, nenhum envio


def test_escolha_visitante_sem_sessao_vai_ao_login(cenario):
    resposta = Client().get(_url_escolher())
    assert resposta.status_code == 302
    assert resposta['Location'].startswith('/entrar')


# --- caminho infeliz ---


def test_sem_permissao_em_lugar_algum_e_404_por_url_direta(cliente_logado, cenario, fabrica_pessoa):
    _envio_em(_autora(fabrica_pessoa), cenario.f1)
    assert cliente_logado.get(_url_pendencias()).status_code == 404


def test_so_ver_a_fazenda_nao_basta_para_a_lista(cliente_logado, so_ver, cenario):
    assert cliente_logado.get(_url_pendencias()).status_code == 404


def test_visitante_sem_sessao_vai_ao_login(cenario):
    assert Client().get(_url_pendencias()).status_code == 302


def _telas_de_publicacao(cenario, envio):
    return [reverse(PENDENCIAS), reverse(ESCOLHER), _url('camadas_novo', cenario), _url('camadas_previa', cenario, envio.publico_id), _url('camadas_confirmacao', cenario, envio.publico_id)]


def _conferir_acesso_negado_as_telas(cliente_logado, cenario, envio, metodo):
    for url in _telas_de_publicacao(cenario, envio):
        resposta = getattr(cliente_logado, metodo)(url)
        assert resposta.status_code == (404 if metodo == 'get' else 405), url
        assert 'Publicar camada' not in resposta.content.decode(errors='ignore'), url


# GET de quem não publica dá o 404 de rota inexistente (A5). POST dá 405: `require_GET` roda antes da checagem de permissão
# dentro do corpo (medido: `exige_acao` só declara a ação). A negativa vale (nenhuma tela, nenhuma ação); o 405 que revela a
# rota fica registrado como resíduo, não como 404 (ver relatório 012, item 5).
@pytest.mark.parametrize('metodo', ['get', 'post'])
def test_sem_publicar_camada_por_url_direta_e_negado(cliente_logado, so_ver, cenario, envio, metodo):
    _conferir_acesso_negado_as_telas(cliente_logado, cenario, envio, metodo)


@pytest.mark.parametrize('metodo', ['get', 'post'])
def test_sem_nenhuma_concessao_por_url_direta_e_negado(cliente_logado, cenario, envio, metodo):
    _conferir_acesso_negado_as_telas(cliente_logado, cenario, envio, metodo)


def test_concessao_so_em_subarea_ve_a_pagina_vazia_sem_enviar(cliente_logado, conta, cenario, conceder_direto, fabrica_pessoa):
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Publicador de sub-area', base='curador')
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'publicar_camada'))
    conceder_direto(conta.pessoa, cargo, cenario.g1)
    _envio_em(_autora(fabrica_pessoa), cenario.f1)
    resposta = cliente_logado.get(_url_pendencias())
    html = resposta.content.decode()
    assert resposta.status_code == 200
    assert 'Nenhuma camada aguardando publicação' in html
    assert 'Autora Sintetica' not in html
    assert 'Enviar camada' not in html


def test_vazio_honesto_quando_nao_ha_envio(cliente_logado, publicador, cenario):
    html = cliente_logado.get(_url_pendencias()).content.decode()
    assert 'Nenhuma camada aguardando publicação' in html
    assert '<caption>Camadas aguardando publicação</caption>' not in html


def test_envio_vencido_e_de_outra_empresa_nao_aparecem(cliente_logado, publicador, cenario, fabrica_pessoa):
    _envio_em(_autora(fabrica_pessoa), cenario.f1, nome_camada='Vencida sintetica', expira_em=timezone.now() - timedelta(minutes=1))
    _envio_em(_autora(fabrica_pessoa), cenario.fy, nome_camada='Da outra empresa')
    html = cliente_logado.get(_url_pendencias()).content.decode()
    assert 'Vencida sintetica' not in html
    assert 'Da outra empresa' not in html
    assert 'Nenhuma camada aguardando publicação' in html


def test_empresa_escolhida_no_seletor_nao_filtra_a_lista(cliente_logado, conta, cenario, conceder_direto, fabrica_pessoa):
    cargo_x = Cargo.objects.create(empresa=cenario.x, nome='Publicador X', base='curador')
    cargo_y = Cargo.objects.create(empresa=cenario.y, nome='Publicador Y', base='curador')
    for cargo in (cargo_x, cargo_y):
        CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'publicar_camada'))
    conceder_direto(conta.pessoa, cargo_x, cenario.f1)
    conceder_direto(conta.pessoa, cargo_y, cenario.fy)
    _envio_em(_autora(fabrica_pessoa), cenario.f1, nome_camada='Camada de X')
    _envio_em(_autora(fabrica_pessoa), cenario.fy, nome_camada='Camada de Y')
    assert cliente_logado.post('/escolher-empresa', {'escolhida': cenario.y.pk}).status_code == 302
    html = cliente_logado.get(_url_pendencias()).content.decode()
    assert 'Camada de X' in html
    assert 'Camada de Y' in html  # Fazendas e busca cobrem todas; Camadas segue a mesma regra (Q11)


def test_consultas_da_pagina_nao_crescem_com_o_numero_de_fazendas(cliente_logado, conta, cenario, conceder_direto, fabrica_pessoa):
    _publica_na_empresa_x(conta, cenario, conceder_direto)
    _envio_em(_autora(fabrica_pessoa), cenario.f1)
    cliente_logado.get(_url_pendencias())  # aquece a sessão e a memória de permissão
    with CaptureQueriesContext(connection) as uma:
        cliente_logado.get(_url_pendencias())
    for indice in range(4):
        _envio_em(_autora(fabrica_pessoa), Fazenda.objects.create(empresa=cenario.x, nome=f'Extra {indice}'))
    with CaptureQueriesContext(connection) as varias:
        assert cliente_logado.get(_url_pendencias()).status_code == 200
    assert len(varias) == len(uma)


# --- 012 T7.3: três etapas, zona de envio, prévia com resumo e tela final ---


def _envio_com_nome(conta, cenario, nome_camada, estudo=None):
    return EnvioCamada.objects.create(
        criado_por=conta.pessoa, empresa=cenario.x, fazenda=cenario.f1, arquivo_temporario='camada-sintetica.bin',
        hash_original='0' * 64, expira_em=timezone.now() + timedelta(hours=1), nome_camada=nome_camada, estudo=estudo,
    )


def test_envio_traz_nome_formatos_e_limite_lidos_do_servidor(cliente_logado, publicador, cenario):
    html = cliente_logado.get(_url('camadas_novo', cenario)).content.decode()
    assert 'id="campo_nome_camada"' in html
    assert 'name="nome_camada"' in html
    assert 'placeholder="Ex.: APP 2026"' in html
    assert 'name="tipo"' not in html  # o campo Tipo saiu do envio (spec 014, R7)
    assert 'accept=".zip,.kml,.kmz,.geojson,.json"' in html  # o mesmo que a zona aceita
    assert 'Shapefile em .zip (com .prj), KML, KMZ ou GeoJSON · até 50 MB' in html  # telas.md §5, linha 174
    assert 'data-limite-bytes="52428800"' in html  # 50 MiB, lido de `LIMITES_PADRAO`
    assert 'data-estado="atual" aria-current="step"><span class="ag-etapa-num">1</span>Enviar arquivo' in html
    assert 'id="remover-arquivo"' in html
    assert 'id="arquivo-escolhido" hidden' in html


def test_envio_sem_arquivo_nasce_com_ler_arquivo_desabilitado(cliente_logado, publicador, cenario):
    html = cliente_logado.get(_url('camadas_novo', cenario)).content.decode()
    assert re.search(r'<button[^>]*id="enviar"[^>]* disabled', html), 'Ler arquivo nasce desabilitado'


def test_previa_mostra_as_tres_etapas_com_a_segunda_atual_e_o_voltar(cliente_logado, publicador, cenario, envio):
    html = cliente_logado.get(_url('camadas_previa', cenario, envio.publico_id)).content.decode()
    assert 'data-estado="feita"' in html  # a etapa 1 já foi
    assert 'data-estado="atual" aria-current="step"><span class="ag-etapa-num">2</span>Conferir prévia' in html
    assert 'data-estado="futura"><span class="ag-etapa-num">3</span>Publicar' in html
    assert 'Voltar</a>' in html
    assert 'Ir para a publicação' in html
    assert 'Em análise' in html  # selo do resumo (telas.md §5)


def test_publicacao_preenche_nome_pelo_envio_e_tema_pelo_estudo_segue_corrigivel(cliente_logado, publicador, cenario, estudo):
    envio = _envio_com_nome(publicador, cenario, 'APP 2026', estudo)
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()
    assert 'value="APP 2026"' in html  # Nome da camada vem do envio
    assert 'value="Tema sintético"' in html  # Tema vem do estudo (spec 014, R7)
    assert 'data-estado="atual" aria-current="step"><span class="ag-etapa-num">3</span>Publicar' in html
    assert 'id="publicar"' in html
    assert 'Publicar camada' in html
    assert 'Voltar à prévia' in html


def test_publicacao_de_envio_antigo_deixa_nome_e_tema_vazios(cliente_logado, publicador, cenario, envio, estudo):
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()

    def valor_do_campo(nome):
        """Valor do `<input>` com `name` dado, lido do próprio campo (não de qualquer `value=""` da página)."""
        tag = re.search(rf'<input\b[^>]*\bname="{nome}"[^>]*>', html)
        assert tag, f'campo {nome} não encontrado'
        valor = re.search(r'\bvalue="([^"]*)"', tag.group(0))
        return valor.group(1) if valor else None

    assert valor_do_campo('nome') == ''  # sem nome do envio, o campo nasce vazio
    assert valor_do_campo('tema') == ''  # envio antigo não tem estudo, então o tema nasce vazio
    assert 'APP 2026' not in html


def test_nome_do_envio_com_marcacao_aparece_escapado_no_campo(cliente_logado, publicador, cenario, estudo):
    envio = _envio_com_nome(publicador, cenario, '<img src=x onerror="alert(1)">')
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()
    assert '<img src=x' not in html
    assert '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;' in html


def test_tela_final_tem_as_tres_etapas_feitas_enviar_outra_e_ver_camadas_na_aba(cliente_logado, publicador, cenario, envio, estudo):
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()
    assert 'id="publicacao-final" hidden' in html
    assert 'Camada publicada' in html
    assert 'A versão vigente não muda até a aprovação.' in html
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/?aba=camadas"' in html
    assert f'href="{_url("camadas_novo", cenario)}"' in html
    final = html[html.index('id="publicacao-final"'):]
    assert final.count('data-estado="feita"') == 3  # as três etapas feitas na tela final
    # Um `<a>` por link, com destino e rótulo no mesmo elemento: trocar os dois hrefs entre si tem que falhar (telas.md §5, a aba da fazenda).
    # O conteúdo pode trazer ícone (svg) antes do rótulo; só não pode passar do `</a>` deste link.
    def link(destino, rotulo):
        return rf'<a\b[^>]*href="{re.escape(destino)}"[^>]*>(?:(?!</a>).)*?{re.escape(rotulo)}</a>'

    assert re.search(link(_url('camadas_novo', cenario), 'Enviar outra'), final, re.S)
    assert re.search(link(f'/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/?aba=camadas', 'Ver camadas'), final, re.S)
    assert 'href="/camadas/"' not in final


def test_previa_ordena_avisos_resumo_colunas_nos_e_so_depois_as_acoes(cliente_logado, publicador, cenario, envio):
    html = cliente_logado.get(_url('camadas_previa', cenario, envio.publico_id)).content.decode()
    ordem = [html.index(trecho) for trecho in ('id="previa-avisos-bloco"', 'id="previa-resumo"', 'id="previa-colunas"', 'id="previa-nos"')]
    assert ordem == sorted(ordem)  # telas.md §5: avisos, Resumo, colunas e nós
    assert html.index('id="previa-nos"') < html.index('A geometria sobre o mapa') < html.index('Ir para a publicação')  # sem mapa, o texto fica no fim
    assert 'class="ag-painel"' in html
    assert 'class="camadas-etapas"' in html  # painéis e espaço das etapas (componentes)


def test_envio_e_publicacao_trazem_aviso_noscript_com_javascript(cliente_logado, publicador, cenario, envio, estudo):
    for nome, args in (('camadas_novo', {}), ('camadas_confirmacao', {'envio_id': envio.publico_id})):
        html = cliente_logado.get(_url(nome, cenario, **args)).content.decode()
        assert re.search(r'<noscript>.*JavaScript.*</noscript>', html, re.S), nome  # sem JS, a tela avisa em vez de falhar calada


def _tokens_de_class(html):
    """Um conjunto de tokens por atributo `class`: `acoes-pagina` só conta como classe se for um token exato."""
    return [set(valor.split()) for valor in re.findall(r'class="([^"]*)"', html)]


def test_acoes_das_telas_de_camadas_ficam_no_molde_do_painel_e_nao_no_estilo_antigo(cliente_logado, publicador, cenario, envio, estudo):
    # telas.md §5 e §7 (T10.3): as ações das etapas de envio, prévia e publicação usam o molde AgriOn, sem `acoes-pagina`.
    # Confirmação com envio vencido e com formulário de publicação (fazenda com estudo) são os ramos que sobram.
    envio.expira_em = timezone.now() - timedelta(minutes=1)
    envio.save(update_fields=['expira_em'])
    casos = (
        ('camadas_novo', {}),
        ('camadas_previa', {'envio_id': envio.publico_id}),
        ('camadas_confirmacao', {'envio_id': envio.publico_id}),  # envio vencido (ramo do aviso)
    )
    for nome, args in casos:
        html = cliente_logado.get(_url(nome, cenario, **args)).content.decode()
        assert not any('acoes-pagina' in tokens for tokens in _tokens_de_class(html)), nome
    envio.expira_em = timezone.now() + timedelta(hours=1)
    envio.save(update_fields=['expira_em'])
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio_id=envio.publico_id)).content.decode()
    assert 'id="formulario-publicacao"' in html  # formulário de publicação, com estudo
    assert not any('acoes-pagina' in tokens for tokens in _tokens_de_class(html))
    # A classe nova continua conferida nas telas que têm ações.
    for nome, args in (('camadas_novo', {}), ('camadas_previa', {'envio_id': envio.publico_id})):
        assert 'ag-painel-acoes' in cliente_logado.get(_url(nome, cenario, **args)).content.decode(), nome


def test_barra_de_acoes_da_confirmacao_so_existe_no_vencido_e_no_formulario(cliente_logado, publicador, cenario, envio, estudo):
    # Feliz: com estudo, a barra é a do formulário de publicação (Publicar + Voltar à prévia), com o molde AgriOn.
    def barras(html):
        return [tokens for tokens in _tokens_de_class(html) if 'ag-painel-acoes' in tokens]

    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio_id=envio.publico_id)).content.decode()
    assert 'id="formulario-publicacao"' in html
    assert barras(html) == [{'ag-painel-acoes', 'ag-acoes-corpo'}]  # exatamente o molde, sem classe extra
    assert 'Publicar camada' in html and 'Voltar à prévia' in html

    # Caminho do vencido: sem formulário, só a barra com "Enviar outro arquivo".
    envio.expira_em = timezone.now() - timedelta(minutes=1)
    envio.save(update_fields=['expira_em'])
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio_id=envio.publico_id)).content.decode()
    assert 'id="formulario-publicacao"' not in html
    assert barras(html) == [{'ag-painel-acoes', 'ag-acoes-corpo'}]  # exatamente o molde, sem classe extra
    assert 'Enviar outro arquivo' in html


def test_confirmacao_sem_estudo_nao_renderiza_barra_de_acoes(cliente_logado, publicador, cenario, envio):
    # Caminho infeliz: sem estudo, o ramo mostra só o vazio; nenhuma barra de ação, nem no molde novo nem no antigo.
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio_id=envio.publico_id)).content.decode()
    assert 'Esta fazenda não tem estudo cadastrado' in html
    assert 'id="formulario-publicacao"' not in html
    assert not any({'ag-painel-acoes', 'acoes-pagina'} & tokens for tokens in _tokens_de_class(html))


# --- 014 R7: Estudo e Camada esperada na confirmação da publicação ---


@pytest.fixture
def esperada(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome='Tema da camada esperada')
    return CamadaEsperada.objects.create(
        tema=tema, empresa=cenario.x, sigla='APP', nome='Área de Preservação', geometrias=['poligono'],
        obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1,
    )


def _envio_com_contexto(publicador, cenario, estudo=None, camada_esperada=None, camada=None, nome_camada='APP 2026'):
    return EnvioCamada.objects.create(
        criado_por=publicador.pessoa, empresa=cenario.x, fazenda=cenario.f1, arquivo_temporario='camada-sintetica.bin',
        hash_original='0' * 64, expira_em=timezone.now() + timedelta(hours=1), nome_camada=nome_camada,
        estudo=estudo, camada_esperada=camada_esperada, camada=camada,
    )


def test_envio_com_estudo_nasce_com_o_estudo_selecionado(cliente_logado, publicador, cenario, estudo):
    envio = _envio_com_contexto(publicador, cenario, estudo=estudo)
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()
    assert f'<option value="{estudo.pk}" selected>Estudo sintético</option>' in html


def test_envio_sem_estudo_nao_seleciona_nenhum(cliente_logado, publicador, cenario, estudo):
    envio = _envio_com_contexto(publicador, cenario)
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()
    assert f'<option value="{estudo.pk}" selected>' not in html
    assert f'<option value="{estudo.pk}">Estudo sintético</option>' in html  # a opção existe, só não selecionada


def test_envio_com_camada_esperada_nasce_com_a_camada_selecionada(cliente_logado, publicador, cenario, estudo, esperada):
    # A camada esperada do envio é do tema do estudo.
    Estudo.objects.filter(pk=estudo.pk).update(tema=esperada.tema)
    estudo.refresh_from_db()
    envio = _envio_com_contexto(publicador, cenario, estudo=estudo, camada_esperada=esperada)
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()
    assert f'<option value="{esperada.pk}" selected>APP · Área de Preservação</option>' in html
    assert 'data-camadas-por-estudo=' in html
    assert f'&quot;{estudo.pk}&quot;' in html
    assert f'&quot;{esperada.pk}&quot;' in html  # JSON do estudo com a camada
    assert '&quot;tema&quot;: &quot;Tema da camada esperada&quot;' in html  # o tema vai por estudo no mesmo JSON


def test_confirmacao_mantem_o_tema_do_estudo(cliente_logado, publicador, cenario, estudo):
    envio = _envio_com_contexto(publicador, cenario, estudo=estudo)
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()
    assert 'name="tema"' in html
    assert 'value="Tema sintético"' in html
    assert 'name="camada_esperada"' in html


def test_estudo_arquivado_sai_do_select_da_confirmacao(cliente_logado, publicador, cenario, estudo):
    estudo.arquivada_em = timezone.now()
    estudo.arquivada_por = publicador.pessoa
    estudo.arquivamento = uuid.uuid4()
    estudo.save(update_fields=['arquivada_em', 'arquivada_por', 'arquivamento'])
    envio = _envio_com_contexto(publicador, cenario, estudo=estudo)
    html = cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()
    assert f'<option value="{estudo.pk}" selected>' not in html
    assert 'Esta fazenda não tem estudo cadastrado' in html  # sem estudo ativo, o formulário não abre


def test_envio_aberto_pela_janela_leva_estudo_camada_esperada_e_camada_nos_dados(cliente_logado, publicador, cenario, estudo, esperada):
    # R7: o "Enviar camada"/"Enviar nova versão" chega ao envio com estudo, camada esperada e a camada publicada do link;
    # o `camadas.js` leva os três à API.
    Estudo.objects.filter(pk=estudo.pk).update(tema=esperada.tema)
    estudo.refresh_from_db()
    camada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                   nome='APP 2026', camada_esperada=esperada)
    html = cliente_logado.get(
        f'{_url("camadas_novo", cenario)}?estudo={estudo.pk}&camada_esperada={esperada.pk}&camada={camada.publico_id}',
    ).content.decode()
    assert f'data-estudo="{estudo.pk}"' in html
    assert f'data-camada-esperada="{esperada.pk}"' in html
    assert f'data-camada="{camada.publico_id}"' in html
    assert 'A camada que abriu este envio não existe mais ou mudou de vínculo' not in html
    # Contexto inválido (estudo inexistente) é ignorado, como o `?area=` da Divisão.
    html = cliente_logado.get(f'{_url("camadas_novo", cenario)}?estudo=999999&camada_esperada=999999&camada={camada.publico_id}').content.decode()
    assert 'data-estudo=""' in html
    assert 'data-camada-esperada=""' in html
    assert 'data-camada=""' in html
    # Camada de outra empresa (ou inexistente) não passa: o id não chega ao envio nem o nome vaza, e o link é recusado.
    html = cliente_logado.get(
        f'{_url("camadas_novo", cenario)}?estudo={estudo.pk}&camada_esperada={esperada.pk}&camada={uuid.uuid4()}',
    ).content.decode()
    assert 'data-camada=""' in html
    assert 'data-camada-esperada=""' in html  # sem fallback para a camada esperada na confirmação
    assert str(camada.publico_id) not in html
    assert 'A camada que abriu este envio não existe mais ou mudou de vínculo' in html


def test_camada_com_vinculo_so_no_item_da_revisao_abre_o_envio_e_a_confirmacao(
        cliente_logado, publicador, cenario, estudo, esperada):
    # Regressão da Fase 2: a publicação grava o vínculo só no item; o link e a confirmação precisam ler o item.
    _estudo_no_tema_da_esperada(estudo, esperada)
    camada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, nome='APP 2026')
    _item_em_analise(estudo, camada, esperada, publicador.pessoa)
    html = cliente_logado.get(
        f'{_url("camadas_novo", cenario)}?estudo={estudo.pk}&camada_esperada={esperada.pk}&camada={camada.publico_id}',
    ).content.decode()
    assert f'data-camada="{camada.publico_id}"' in html
    assert f'data-camada-esperada="{esperada.pk}"' in html
    assert 'A camada que abriu este envio não existe mais ou mudou de vínculo' not in html
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo, camada_esperada=esperada)
    assert f'&quot;camada_esperada&quot;: {esperada.pk}' in html  # o vínculo vem do item, não da reserva nula


def test_confirmacao_leva_a_divisao_atual_da_camada_para_o_manter(cliente_logado, publicador, cenario, estudo, esperada):
    # R15/C2: o JS abre o select em "Manter" a partir da divisão atual do item, em vez de mandar nulo e retirar a marca.
    _estudo_no_tema_da_esperada(estudo, esperada)
    camada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, nome='APP 2026')
    _item_em_analise(estudo, camada, esperada, publicador.pessoa, coluna_no='no')
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo, camada_esperada=esperada)
    assert '&quot;coluna_no&quot;: &quot;no&quot;' in html


def test_confirmacao_leva_limite_e_cultura_do_item_para_o_manter(
        cliente_logado, publicador, cenario, estudo, esperada):
    # T5.3/R15: reenvio de item que é divisão abre limite e cultura em "Manter"; o JS omite as chaves.
    _estudo_no_tema_da_esperada(estudo, esperada)
    camada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, nome='APP 2026')
    _item_em_analise(estudo, camada, esperada, publicador.pessoa, coluna_no='no', coluna_cultura='cult', limite=True)
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo, camada_esperada=esperada)
    assert '&quot;limite&quot;: true' in html
    assert '&quot;coluna_cultura&quot;: &quot;cult&quot;' in html
    assert 'Manter limite atual' in html
    assert 'Manter coluna de cultura atual' in html
    assert 'id="campo_limite"' in html
    assert 'id="campo_coluna_cultura"' in html


def test_confirmacao_de_camada_nova_nao_oferece_manter_nas_marcas(
        cliente_logado, publicador, cenario, estudo, esperada):
    # T5.3: sem item anterior (camada nova), não há "Manter" para limite, divisão nem cultura.
    _estudo_no_tema_da_esperada(estudo, esperada)
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo, camada_esperada=esperada)
    assert 'Manter limite atual' not in html
    assert 'Manter coluna de cultura atual' not in html
    assert 'Marcar como limite' in html
    assert 'Sem coluna de cultura' in html


def test_camada_do_link_que_mudou_de_vinculo_e_recusada_no_envio(
        cliente_logado, publicador, cenario, estudo, esperada):
    # A camada mudou de vínculo antes do GET: o link não pode virar um envio "sem camada" e cair no fallback da
    # camada esperada na confirmação. O estudo segue, mas a camada esperada e a camada do link são recusadas.
    _estudo_no_tema_da_esperada(estudo, esperada)
    outra_esperada = CamadaEsperada.objects.create(
        tema=esperada.tema, empresa=cenario.x, sigla='OUT', nome='Outra', geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=2, ordem_desenho=2,
    )
    trocada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                    nome='APP 2026', camada_esperada=outra_esperada)
    resposta = cliente_logado.get(
        f'{_url("camadas_novo", cenario)}?estudo={estudo.pk}&camada_esperada={esperada.pk}&camada={trocada.publico_id}',
    )
    html = resposta.content.decode()
    assert resposta.status_code == 200
    assert 'A camada que abriu este envio não existe mais ou mudou de vínculo' in html
    assert 'id="formulario-envio"' in html  # o arquivo ainda pode ser enviado, para escolher a camada de novo
    assert f'data-estudo="{estudo.pk}"' in html
    assert 'data-camada-esperada=""' in html
    assert 'data-camada=""' in html
    assert f'<option value="{esperada.pk}"' not in html  # o contexto recusado não volta pela camada esperada


def _revisao_em_analise_sem_itens(estudo, pessoa):
    return RevisaoEstudo.objects.create(
        empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, estudo=estudo, numero=1,
        estado='em_analise', criada_por=pessoa,
    )


def test_camada_retirada_da_revisao_de_trabalho_nao_volta_pelo_link(
        cliente_logado, publicador, cenario, estudo, esperada):
    # Achado de revisão: retirada da revisão de trabalho, a camada não volta pela reserva no link do envio.
    _estudo_no_tema_da_esperada(estudo, esperada)
    retirada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                     nome='Retirada', camada_esperada=esperada)
    _revisao_em_analise_sem_itens(estudo, publicador.pessoa)
    html = cliente_logado.get(
        f'{_url("camadas_novo", cenario)}?estudo={estudo.pk}&camada_esperada={esperada.pk}&camada={retirada.publico_id}',
    ).content.decode()
    assert 'data-camada=""' in html
    assert 'data-camada-esperada=""' in html
    assert 'A camada que abriu este envio não existe mais ou mudou de vínculo' in html


def test_confirmacao_nao_pre_seleciona_camada_retirada_pela_reserva(
        cliente_logado, publicador, cenario, estudo, esperada):
    # Achado de revisão: com revisão de trabalho, camada sem item foi retirada; a reserva não a pré-seleciona.
    _estudo_no_tema_da_esperada(estudo, esperada)
    retirada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                     nome='Retirada', camada_esperada=esperada)
    _revisao_em_analise_sem_itens(estudo, publicador.pessoa)
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo, camada_esperada=esperada)
    opcoes = _pescoco_do_select(html, 'campo_camada_id')
    assert str(retirada.publico_id) in opcoes  # continua ofertada para o reenvio deliberado (A41)
    assert f'<option value="{retirada.publico_id}" selected>' not in html  # mas não pré-selecionada pela reserva


# --- 014 (lacunas de front): camada existente, contexto do envio, fim da publicação e saídas ---


QUADRADO = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)


def _camada_com_feicao(estudo, esperada, no, nome, enviou):
    camada = Camada.objects.create(estudo=estudo, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                                   nome=nome, camada_esperada=esperada)
    versao = VersaoCamada.objects.create(
        camada=camada, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, numero=1,
        sistema_original='EPSG:4674', origem='Levantamento sintetico', hash_original='a' * 64,
        caminho_original='x.bin', enviada_por=enviou,
    )
    Feicao.objects.create(versao=versao, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                          geometria=QUADRADO, sub_area=no, valores={})
    na_revisao_vigente(camada, enviou)  # spec 015, R9: a leitura só vê camada com item na revisão atual
    return camada


def _pescoco_do_select(html, id_campo):
    inicio = html.index(f'id="{id_campo}"')
    return html[inicio:html.index('</select>', inicio)]


def _estudo_no_tema_da_esperada(estudo, esperada):
    Estudo.objects.filter(pk=estudo.pk).update(tema=esperada.tema)
    estudo.refresh_from_db()


def _item_em_analise(estudo, camada, esperada, pessoa, coluna_no='', coluna_cultura='', limite=False):
    """Versão e item em análise: o vínculo só no item, como a publicação da Fase 2 grava."""
    versao = VersaoCamada.objects.create(
        camada=camada, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, numero=1,
        sistema_original='EPSG:4674', origem='Levantamento sintetico', hash_original='c' * 64,
        caminho_original='z.bin', enviada_por=pessoa,
    )
    revisao_estudo = RevisaoEstudo.objects.create(
        empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, estudo=estudo, numero=1,
        estado='em_analise', criada_por=pessoa,
    )
    ItemRevisao.objects.create(revisao=revisao_estudo, camada=camada, versao=versao, estudo=estudo,
                               camada_esperada=esperada, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                               coluna_no=coluna_no, coluna_cultura=coluna_cultura, limite=limite)
    return revisao_estudo


def _url_do_estudo(cenario, estudo):
    return reverse('estudo', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk})


def _abrir_confirmacao(cliente_logado, publicador, cenario, **contexto):
    envio = _envio_com_contexto(publicador, cenario, **contexto)
    return cliente_logado.get(_url('camadas_confirmacao', cenario, envio.publico_id)).content.decode()


@pytest.fixture
def camada_na_esperada(publicador, cenario, estudo, esperada):
    _estudo_no_tema_da_esperada(estudo, esperada)
    return Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                 nome='APP 2026', camada_esperada=esperada)


def test_linha_publicada_abre_a_confirmacao_com_a_camada_existente_e_o_nome_dela(
        cliente_logado, publicador, cenario, estudo, esperada, camada_na_esperada):
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo, camada_esperada=esperada)
    assert f'<option value="{camada_na_esperada.publico_id}" selected>APP 2026</option>' in html
    assert 'id="campo_nome"' in html and 'value="APP 2026"' in html
    assert '&quot;camadas_do_estudo&quot;' in html
    assert f'&quot;camada_esperada&quot;: {esperada.pk}' in html  # a ligação com a camada esperada


def test_confirmacao_usa_a_camada_do_link_mesmo_com_outra_na_mesma_esperada(
        cliente_logado, publicador, cenario, estudo, esperada):
    # Duas camadas na mesma esperada: a do link manda, não a primeira que o select encontraria pela ordem do nome.
    _estudo_no_tema_da_esperada(estudo, esperada)
    primeira = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                     nome='APP 2025', camada_esperada=esperada)
    do_link = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                    nome='APP 2026', camada_esperada=esperada)
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo, camada_esperada=esperada, camada=do_link)
    assert f'<option value="{do_link.publico_id}" selected>APP 2026</option>' in html
    assert f'<option value="{primeira.publico_id}" selected>' not in html
    assert 'data-camada-invalida="false"' in html


def test_camada_do_link_com_vinculo_trocado_nao_pre_seleciona_outra_e_pede_nova_escolha(
        cliente_logado, publicador, cenario, estudo, esperada):
    _estudo_no_tema_da_esperada(estudo, esperada)
    outra = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                  nome='APP 2025', camada_esperada=esperada)
    trocada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                    nome='APP 2026', camada_esperada=esperada)
    outra_esperada = CamadaEsperada.objects.create(
        tema=esperada.tema, empresa=cenario.x, sigla='OUT', nome='Outra', geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=2, ordem_desenho=2,
    )
    Camada.objects.filter(pk=trocada.pk).update(camada_esperada=outra_esperada)
    trocada.refresh_from_db()
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo, camada_esperada=esperada, camada=trocada)
    assert 'data-camada-invalida="true"' in html
    assert 'A camada que abriu este envio não existe mais ou mudou de vínculo' in html
    assert f'<option value="{trocada.publico_id}" selected>' not in html
    assert f'<option value="{outra.publico_id}">' in html  # a camada da esperada continua listada
    assert f'<option value="{outra.publico_id}" selected>' not in html  # mas nada é pré-selecionado no lugar


def test_camada_do_link_de_outro_estudo_nao_pre_seleciona_nada(
        cliente_logado, publicador, cenario, estudo, esperada):
    _estudo_no_tema_da_esperada(estudo, esperada)
    outro = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=esperada.tema, nome='Outro estudo')
    de_outro = Camada.objects.create(estudo=outro, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                     nome='APP 2026', camada_esperada=esperada)
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo, camada_esperada=esperada, camada=de_outro)
    assert 'data-camada-invalida="true"' in html
    opcoes = _pescoco_do_select(html, 'campo_camada_id')
    assert str(de_outro.publico_id) not in opcoes  # nem a camada do outro estudo aparece
    assert 'APP 2026' not in opcoes  # e o nome dela não vaza para o select


def test_confirmacao_guarda_o_nome_do_envio_para_devolver_em_nova_camada(
        cliente_logado, publicador, cenario, estudo, esperada, camada_na_esperada):
    # O campo nasce com o nome da camada existente, mas o nome da pessoa (o do envio) fica no data- para o JS devolver.
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo, camada_esperada=esperada,
                              nome_camada='Nome digitado')
    assert 'id="campo_nome"' in html and 'value="APP 2026"' in html
    assert 'data-nome-camada="Nome digitado"' in html


def test_select_de_camada_lista_so_as_camadas_do_estudo_escolhido(
        cliente_logado, publicador, cenario, estudo, esperada, camada_na_esperada):
    outro = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=esperada.tema, nome='Outro estudo')
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=outro, camada_esperada=esperada)
    opcoes = _pescoco_do_select(html, 'campo_camada_id')
    assert 'Nova camada' in opcoes
    assert str(camada_na_esperada.publico_id) not in opcoes  # camada do outro estudo
    assert f'<option value="{outro.pk}" selected>Outro estudo</option>' in html


def test_camada_de_outra_sub_area_nao_vaza_para_a_confirmacao(
        cliente_logado, conta, cenario, conceder_direto, estudo, esperada):
    # Quem publica na fazenda mas só vê a G1: a camada publicada na G2 não pode aparecer no select.
    publica = Cargo.objects.create(empresa=cenario.x, nome='Publica sem ver tudo', base='curador')
    CargoPermissao.objects.create(cargo=publica, permissao_id='publicar_camada')
    conceder_direto(conta.pessoa, publica, cenario.f1)
    ve_g1 = Cargo.objects.create(empresa=cenario.x, nome='Vê só a G1', base='usuario')
    CargoPermissao.objects.create(cargo=ve_g1, permissao_id='ver')
    conceder_direto(conta.pessoa, ve_g1, cenario.g1)
    _estudo_no_tema_da_esperada(estudo, esperada)
    da_g1 = _camada_com_feicao(estudo, esperada, cenario.g1, 'Visível na G1', conta.pessoa)
    da_g2 = _camada_com_feicao(estudo, None, cenario.g2, 'Escondida na G2', conta.pessoa)
    html = _abrir_confirmacao(cliente_logado, conta, cenario, estudo=estudo, camada_esperada=esperada)
    assert str(da_g1.publico_id) in html
    assert str(da_g2.publico_id) not in html


def test_envio_aberto_pela_janela_mostra_estudo_e_camada_esperada_e_cancelar_volta(
        cliente_logado, publicador, cenario, estudo, esperada):
    _estudo_no_tema_da_esperada(estudo, esperada)
    html = cliente_logado.get(f'{_url("camadas_novo", cenario)}?estudo={estudo.pk}&camada_esperada={esperada.pk}').content.decode()
    assert 'Enviando para o estudo' in html
    assert 'Estudo sintético' in html
    assert 'Camada esperada: APP · Área de Preservação' in html
    assert 'Geometrias aceitas: Polígono' in html
    assert f'href="{_url_do_estudo(cenario, estudo)}"' in html  # L5: Cancelar volta à janela do estudo


def test_envio_solto_continua_sem_contexto_e_cancelar_volta_para_a_fazenda(cliente_logado, publicador, cenario):
    html = cliente_logado.get(_url('camadas_novo', cenario)).content.decode()
    assert 'Enviando para o estudo' not in html
    assert 'A camada que abriu este envio não existe mais ou mudou de vínculo' not in html  # link sem camada não é recusado
    fazenda = reverse('fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    assert f'href="{fazenda}"' in html


def test_final_da_publicacao_oferece_voltar_ao_estudo_escolhido(
        cliente_logado, publicador, cenario, estudo):
    html = _abrir_confirmacao(cliente_logado, publicador, cenario, estudo=estudo)
    assert 'id="final-estudo"' in html
    assert f'href="{_url_do_estudo(cenario, estudo)}"' in html
    assert 'Voltar ao estudo' in html


def test_sem_estudo_com_criar_estudo_oferece_novo_estudo(
        cliente_logado, publicador, cenario, conceder_direto):
    conceder_direto(publicador.pessoa, cenario.cargos_x['administrador'], cenario.f1)
    html = _abrir_confirmacao(cliente_logado, publicador, cenario)
    destino = reverse('estudo_novo', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    assert 'Novo estudo' in html
    assert f'href="{destino}"' in html


def test_sem_estudo_sem_criar_estudo_orienta_a_pedir_a_quem_administra(
        cliente_logado, publicador, cenario):
    html = _abrir_confirmacao(cliente_logado, publicador, cenario)
    assert 'Peça a quem administra a fazenda' in html
    assert 'Novo estudo' not in html
    assert reverse('estudo_novo', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk}) not in html


def test_envio_continua_retomavel_pelas_pendencias_depois_de_criar_o_estudo(
        cliente_logado, publicador, cenario, conceder_direto):
    _envio_com_contexto(publicador, cenario)
    pendencias = reverse('camadas_pendencias')
    html = cliente_logado.get(pendencias).content.decode()
    assert 'APP 2026' in html
    Tema.objects.create(empresa=cenario.x, nome='Tipo criado depois')
    Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=Tema.objects.get(nome='Tipo criado depois'),
                          nome='Estudo criado depois')
    html = cliente_logado.get(pendencias).content.decode()
    assert 'APP 2026' in html  # o envio não some ao criar o estudo


def test_marca_de_coluna_que_a_pessoa_nao_le_nao_vai_ao_navegador(publicador, cenario, estudo, esperada, fabrica_pessoa, conceder_direto):
    # 017 R34 (PR 149, P-camadas): a cultura restrita sai como '' para quem não tem a categoria (o JS mantém "Manter" sem
    # nome); quem tem a categoria vê o nome. A divisão 'no' não é restrita e sai para os dois.
    from catalogo.padroes_pessoais import carregar_padroes_pessoais
    from catalogo.atributos import marcas_lidas
    carregar_padroes_pessoais(cenario.x)
    _estudo_no_tema_da_esperada(estudo, esperada)
    camada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, nome='APP 2026')
    _item_em_analise(estudo, camada, esperada, publicador.pessoa, coluna_no='no', coluna_cultura='CPF do titular')
    item = ItemRevisao.objects.get(camada=camada)
    tecnica = fabrica_pessoa('Tecnica sem categoria')
    conceder_direto(tecnica, cenario.cargos_x['tecnico'], cenario.f1)
    assert marcas_lidas(tecnica, item) == ('no', '')
    assert marcas_lidas(publicador.pessoa, item) == ('no', 'CPF do titular')
    sem_marcas = ItemRevisao(versao=item.versao, camada_esperada=esperada, coluna_no='', coluna_cultura='')
    assert marcas_lidas(tecnica, sem_marcas) == ('', '')  # sem marca, nada a ler
