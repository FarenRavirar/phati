"""Telas de tipos de estudo e camadas esperadas (014 R1, R2, R10; T3.1 e T3.1a).

Entrada no menu Gestão e em "Mais ações" da empresa, com `gerenciar_tipo_estudo` na empresa inteira. Sem a ação, a URL
direta de qualquer tela responde 404, como alvo inexistente (D063). Arquivar e restaurar são confirmações; colisão de
nome/sigla no restaurar volta com erro, sem gravar.
"""

import re

import pytest
from django.urls import reverse

from catalogo import estudos
from catalogo.models import Camada, CamadaEsperada, Tema, VersaoCamada
from catalogo.testes.suporte_revisao import na_revisao_vigente
from permissao.pode import com_permissao, permissoes_efetivas
from projeto.menu import itens_do_menu
from projeto.territorio_paginas import acoes_do_alvo
from territorio.models import Empresa

pytestmark = pytest.mark.django_db
ACAO_LIDA = 'gerenciar_tipo_estudo'


@pytest.fixture
def gestor(conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    return conta


@pytest.fixture
def tipo(gestor, cenario):
    return estudos.criar_tipo_estudo(gestor.pessoa, cenario.x, 'Uso do Solo', 'Descrição sintética')


@pytest.fixture
def esperada(gestor, tipo):
    return estudos.criar_camada_esperada(gestor.pessoa, tipo, 'APP', 'Área de Preservação', ['poligono'], 'obrigatoria', 1, 2, 'Descrição')


def _url(nome, cenario, tipo=None, camada=None):
    kwargs = {'empresa_id': cenario.x.pk}
    if tipo is not None:
        kwargs['tema_id'] = tipo.pk
    if camada is not None:
        kwargs['camada_esperada_id'] = camada.pk
    return reverse(nome, kwargs=kwargs)


def _html(cliente, url):
    return cliente.get(url).content.decode()


def _mensagem_no_alerta(html):
    return [m.group(1) for m in re.finditer(r'role="alert".*?<p class="ag-aviso-texto">(.*?)</p>', html, re.S)]


# --- lista, detalhe, vazio e arquivados ---


def test_lista_mostra_tipo_ativo_com_contagem_e_o_botao_de_criar(cliente_logado, gestor, cenario, tipo, esperada):
    html = _html(cliente_logado, _url('tipos_de_estudo', cenario))
    assert '<h1>Tipos de estudo</h1>' in html
    assert f'href="{_url("tipo_estudo", cenario, tipo)}">Uso do Solo</a>' in html
    assert 'Camadas esperadas: 1' in html  # uma camada esperada ativa
    assert f'href="{_url("tipo_estudo_novo", cenario)}"' in html
    assert 'Criar tipo de estudo' in html


def test_lista_sem_tipo_mostra_o_vazio(cliente_logado, gestor, cenario):
    html = _html(cliente_logado, _url('tipos_de_estudo', cenario))
    assert 'Nenhum tipo de estudo' in html
    assert 'Crie o primeiro tipo para organizar as camadas do acervo.' in html


def test_tipo_arquivado_aparece_com_selo_e_restaurar(cliente_logado, gestor, cenario, tipo):
    estudos.arquivar_tipo_estudo(gestor.pessoa, tipo)
    html = _html(cliente_logado, _url('tipos_de_estudo', cenario))
    assert 'Arquivados' in html
    assert 'Arquivada' in html
    assert f'href="{_url("tipo_estudo_desarquivar", cenario, tipo)}"' in html
    assert 'aria-label="Restaurar o tipo Uso do Solo">Restaurar</a>' in html
    assert 'Uso do Solo' in html


def test_detalhe_mostra_as_camadas_esperadas_na_ordem(cliente_logado, gestor, cenario, tipo):
    estudos.criar_camada_esperada(gestor.pessoa, tipo, 'TALH', 'Talhonamento', ['poligono'], 'opcional', 2, 1)
    estudos.criar_camada_esperada(gestor.pessoa, tipo, 'APP', 'Área de Preservação', ['poligono'], 'obrigatoria', 1, 2)
    html = _html(cliente_logado, _url('tipo_estudo', cenario, tipo))
    assert '<h1>Uso do Solo</h1>' in html
    assert html.index('Área de Preservação') < html.index('Talhonamento')
    assert 'APP ·' in html and 'TALH ·' in html
    assert 'Talhonamento' in html
    assert 'Nova camada esperada' in html


def test_detalhe_do_tipo_usa_o_nome_da_empresa_no_subtitulo(cliente_logado, gestor, cenario, tipo):
    html = _html(cliente_logado, _url('tipo_estudo', cenario, tipo))
    assert '<p class="ag-cabecalho-descricao">Empresa X</p>' in html


def test_detalhe_de_tipo_arquivado_mostra_camadas_em_leitura_sem_botoes_de_edicao(cliente_logado, gestor, cenario, tipo, esperada):
    estudos.arquivar_tipo_estudo(gestor.pessoa, tipo)
    html = _html(cliente_logado, _url('tipo_estudo', cenario, tipo))
    assert 'Área de Preservação' in html
    assert 'Nova camada esperada' not in html
    assert f'href="{_url("camada_esperada_editar", cenario, tipo, esperada)}"' not in html
    assert f'href="{_url("camada_esperada_arquivar", cenario, tipo, esperada)}"' not in html
    assert f'href="{_url("tipo_estudo_editar", cenario, tipo)}"' not in html
    assert f'href="{_url("tipo_estudo_arquivar", cenario, tipo)}"' not in html


def test_tipo_ativo_mostra_restaurar_das_camadas_arquivadas(cliente_logado, gestor, cenario, tipo, esperada):
    estudos.arquivar_camada_esperada(gestor.pessoa, esperada)
    html = _html(cliente_logado, _url('tipo_estudo', cenario, tipo))
    assert f'href="{_url("camada_esperada_desarquivar", cenario, tipo, esperada)}"' in html
    assert 'aria-label="Restaurar: APP · Área de Preservação">Restaurar</a>' in html


def test_lista_acao_da_linha_abre_o_detalhe_em_vez_de_editar(cliente_logado, gestor, cenario, tipo):
    html = _html(cliente_logado, _url('tipos_de_estudo', cenario))
    assert f'href="{_url("tipo_estudo", cenario, tipo)}"' in html
    assert 'aria-label="Abrir o tipo Uso do Solo">Abrir</a>' in html
    assert f'href="{_url("tipo_estudo_editar", cenario, tipo)}"' not in html


# --- criar, editar, arquivar e restaurar o tipo ---


def test_criar_tipo_sem_nome_volta_com_erro_no_campo(cliente_logado, gestor, cenario):
    resposta = cliente_logado.post(_url('tipo_estudo_novo', cenario), {'nome': '  ', 'descricao': ''})
    assert resposta.status_code == 400
    assert 'Informe um nome de 1 a 200 caracteres.' in resposta.content.decode()


def test_criar_tipo_duplicado_volta_com_erro_no_campo(cliente_logado, gestor, cenario, tipo):
    resposta = cliente_logado.post(_url('tipo_estudo_novo', cenario), {'nome': 'uso do solo', 'descricao': ''})
    assert resposta.status_code == 400
    assert 'Já existe um tipo de estudo com esse nome nesta empresa.' in resposta.content.decode()


def test_criar_e_editar_tipo_redirecionam_para_o_detalhe(cliente_logado, gestor, cenario):
    resposta = cliente_logado.post(_url('tipo_estudo_novo', cenario), {'nome': 'Topografia', 'descricao': 'Relevo'})
    novo = Tema.objects.get(empresa=cenario.x, nome='Topografia')
    assert resposta.status_code == 302
    assert resposta['Location'] == _url('tipo_estudo', cenario, novo) + '?feito=tipo_estudo_criado'
    resposta = cliente_logado.post(_url('tipo_estudo_editar', cenario, novo), {'nome': 'Topografia Nova', 'descricao': 'Relevo'})
    novo.refresh_from_db()
    assert resposta.status_code == 302
    assert novo.nome == 'Topografia Nova'


def test_arquivar_e_restaurar_tipo_pelas_telas(cliente_logado, gestor, cenario, tipo):
    assert cliente_logado.get(_url('tipo_estudo_arquivar', cenario, tipo)).status_code == 200
    resposta = cliente_logado.post(_url('tipo_estudo_arquivar', cenario, tipo))
    tipo.refresh_from_db()
    assert resposta.status_code == 302
    assert tipo.arquivada_em is not None
    resposta = cliente_logado.post(_url('tipo_estudo_desarquivar', cenario, tipo))
    tipo.refresh_from_db()
    assert resposta.status_code == 302
    assert tipo.arquivada_em is None


def test_restaurar_tipo_com_nome_ocupado_mostra_o_erro_e_nao_grava(cliente_logado, gestor, cenario, tipo):
    estudos.arquivar_tipo_estudo(gestor.pessoa, tipo)
    estudos.criar_tipo_estudo(gestor.pessoa, cenario.x, 'Uso do Solo')
    resposta = cliente_logado.post(_url('tipo_estudo_desarquivar', cenario, tipo))
    tipo.refresh_from_db()
    assert resposta.status_code == 400
    corpo = resposta.content.decode()
    assert 'Já existe um tipo de estudo com esse nome nesta empresa.' in corpo
    assert any('Já existe um tipo de estudo com esse nome nesta empresa.' in texto for texto in _mensagem_no_alerta(corpo))
    assert tipo.arquivada_em is not None


# --- camadas esperadas: criar, editar, arquivar e restaurar ---


def test_criar_camada_esperada_com_geometria_vazia_volta_com_erro(cliente_logado, gestor, cenario, tipo):
    resposta = cliente_logado.post(_url('camada_esperada_nova', cenario, tipo), {
        'sigla': 'APP', 'nome': 'Área', 'descricao': '', 'obrigatoriedade': 'obrigatoria',
        'ordem_cadastro': '1', 'ordem_desenho': '1',
    })
    assert resposta.status_code == 400
    assert 'Escolha pelo menos uma geometria.' in resposta.content.decode()


def test_criar_camada_esperada_sem_sigla_e_com_sigla_repetida(cliente_logado, gestor, cenario, tipo, esperada):
    campos = {'sigla': '', 'nome': 'Área', 'descricao': '', 'geometrias': ['poligono'], 'obrigatoriedade': 'obrigatoria',
              'ordem_cadastro': '1', 'ordem_desenho': '1'}
    resposta = cliente_logado.post(_url('camada_esperada_nova', cenario, tipo), campos)
    assert resposta.status_code == 400
    assert 'Informe uma sigla de 1 a 30 caracteres.' in resposta.content.decode()
    campos['sigla'] = 'app'
    resposta = cliente_logado.post(_url('camada_esperada_nova', cenario, tipo), campos)
    assert resposta.status_code == 400
    assert 'Já existe uma camada esperada com essa sigla neste tipo.' in resposta.content.decode()


def test_criar_e_editar_camada_esperada_redirecionam_para_o_tipo(cliente_logado, gestor, cenario, tipo, esperada):
    campos = {'sigla': 'TALH', 'nome': 'Talhonamento', 'descricao': 'Talhões', 'geometrias': ['poligono', 'raster'],
              'obrigatoriedade': 'quando_aplicavel', 'ordem_cadastro': '3', 'ordem_desenho': '4'}
    resposta = cliente_logado.post(_url('camada_esperada_nova', cenario, tipo), campos)
    nova = CamadaEsperada.objects.get(tema=tipo, sigla='TALH')
    assert resposta.status_code == 302
    assert resposta['Location'] == _url('tipo_estudo', cenario, tipo) + '?feito=camada_esperada_criada'
    assert nova.geometrias == ['poligono', 'raster']
    resposta = cliente_logado.post(_url('camada_esperada_editar', cenario, tipo, nova), {**campos, 'sigla': 'TALH2'})
    nova.refresh_from_db()
    assert resposta.status_code == 302
    assert nova.sigla == 'TALH2'


def test_arquivar_e_restaurar_camada_esperada_pelas_telas(cliente_logado, gestor, cenario, tipo, esperada):
    assert cliente_logado.get(_url('camada_esperada_arquivar', cenario, tipo, esperada)).status_code == 200
    resposta = cliente_logado.post(_url('camada_esperada_arquivar', cenario, tipo, esperada))
    esperada.refresh_from_db()
    assert resposta.status_code == 302
    assert esperada.arquivada_em is not None
    resposta = cliente_logado.post(_url('camada_esperada_desarquivar', cenario, tipo, esperada))
    esperada.refresh_from_db()
    assert resposta.status_code == 302
    assert esperada.arquivada_em is None


def test_restaurar_camada_esperada_com_sigla_ocupada_mostra_o_erro(cliente_logado, gestor, cenario, tipo, esperada):
    estudos.arquivar_camada_esperada(gestor.pessoa, esperada)
    estudos.criar_camada_esperada(gestor.pessoa, tipo, 'APP', 'Outra APP', ['poligono'], 'obrigatoria', 1, 1)
    resposta = cliente_logado.post(_url('camada_esperada_desarquivar', cenario, tipo, esperada))
    esperada.refresh_from_db()
    assert resposta.status_code == 400
    corpo = resposta.content.decode()
    assert 'Já existe uma camada esperada com essa sigla neste tipo.' in corpo
    assert any('Já existe uma camada esperada com essa sigla neste tipo.' in texto for texto in _mensagem_no_alerta(corpo))
    assert esperada.arquivada_em is not None


def test_camada_publicada_no_item_arquivado_continua_no_checklist(cliente_logado, gestor, cenario, tipo, esperada):
    estudo = estudos.criar_estudo(gestor.pessoa, cenario.f1, tipo, 'Estudo do APP')
    camada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, nome='APP publicada', camada_esperada=esperada)
    VersaoCamada.objects.create(camada=camada, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, numero=1, sistema_original='EPSG:4674',
                                origem='Levantamento sintetico', hash_original='a' * 64, caminho_original='x.bin',
                                enviada_por=gestor.pessoa, estudo=estudo)
    na_revisao_vigente(camada, gestor.pessoa)  # spec 015, R9: a leitura só vê camada com item na revisão atual
    estudos.arquivar_camada_esperada(gestor.pessoa, esperada)
    html = _html(cliente_logado, reverse('estudo', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk}))
    assert 'Área de Preservação' in html  # a linha da camada esperada arquivada continua no checklist
    assert 'Item arquivado' in html  # marcada como camada de item arquivado (R3)


def test_ordem_acima_do_limite_volta_com_erro_no_campo_sem_gravar(cliente_logado, gestor, cenario, tipo):
    resposta = cliente_logado.post(_url('camada_esperada_nova', cenario, tipo), {
        'sigla': 'APP', 'nome': 'Área', 'descricao': '', 'geometrias': ['poligono'],
        'obrigatoriedade': 'obrigatoria', 'ordem_cadastro': '2147483648', 'ordem_desenho': '1',
    })
    corpo = resposta.content.decode()
    assert resposta.status_code == 400
    assert 'Informe a ordem de cadastro como número inteiro positivo.' in corpo
    assert not CamadaEsperada.objects.filter(tema=tipo).exists()


def test_tipo_arquivado_recusa_editar_o_tipo_e_as_camadas_pela_tela(cliente_logado, gestor, cenario, tipo, esperada):
    estudos.arquivar_tipo_estudo(gestor.pessoa, tipo)
    nome_original = tipo.nome
    resposta = cliente_logado.post(_url('tipo_estudo_editar', cenario, tipo), {'nome': 'Outro nome', 'descricao': ''})
    assert resposta.status_code == 400
    assert 'Tipo de estudo arquivado' in resposta.content.decode()
    tipo.refresh_from_db()
    assert tipo.nome == nome_original

    campos = {'sigla': 'TALH', 'nome': 'Talhonamento', 'descricao': '', 'geometrias': ['poligono'],
              'obrigatoriedade': 'opcional', 'ordem_cadastro': '2', 'ordem_desenho': '2'}
    resposta = cliente_logado.post(_url('camada_esperada_nova', cenario, tipo), campos)
    assert resposta.status_code == 400
    assert 'Tipo de estudo arquivado' in resposta.content.decode()
    assert not CamadaEsperada.objects.filter(tema=tipo, sigla='TALH').exists()

    resposta = cliente_logado.post(_url('camada_esperada_editar', cenario, tipo, esperada), {**campos, 'sigla': 'APP2'})
    assert resposta.status_code == 400
    assert 'Tipo de estudo arquivado' in resposta.content.decode()
    esperada.refresh_from_db()
    assert esperada.sigla == 'APP'


# --- menu, "Mais ações" e acesso negado ---


def test_menu_e_mais_acoes_so_mostram_tipos_com_a_acao(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    nomes = [item.nome for item in itens_do_menu(admin, cenario.x, empresa=cenario.x)]
    assert 'Tipos de estudo' in nomes
    assert 'Tipos de estudo' in [acao['rotulo'] for acao in acoes_do_alvo(cenario.x, permissoes_efetivas(admin, cenario.x))]
    curador = fabrica_pessoa('Curador')
    conceder_direto(curador, cenario.cargos_x['curador'], cenario.x)
    assert 'Tipos de estudo' not in [item.nome for item in itens_do_menu(curador, cenario.x, empresa=cenario.x)]
    assert 'Tipos de estudo' not in [acao['rotulo'] for acao in acoes_do_alvo(cenario.x, permissoes_efetivas(curador, cenario.x))]


@pytest.mark.parametrize('base', ['curador', 'tecnico', 'usuario'])
def test_sem_gerenciar_tipo_estudo_a_url_direta_e_404(cliente_logado, conta, cenario, conceder_direto, base):
    conceder_direto(conta.pessoa, cenario.cargos_x[base], cenario.x)
    tipo = Tema.objects.create(empresa=cenario.x, nome='Tipo existente')
    for url in (
        _url('tipos_de_estudo', cenario),
        _url('tipo_estudo', cenario, tipo),
        _url('tipo_estudo_novo', cenario),
        _url('tipo_estudo_editar', cenario, tipo),
        _url('tipo_estudo_arquivar', cenario, tipo),
        _url('tipo_estudo_desarquivar', cenario, tipo),
        _url('camada_esperada_nova', cenario, tipo),
    ):
        assert cliente_logado.get(url).status_code == 404, url


def test_tela_nao_aceita_post_onde_so_le(cliente_logado, gestor, cenario):
    assert cliente_logado.post(_url('tipos_de_estudo', cenario)).status_code == 405


# --- RLS do processo web (papel `app`): leitura e gravação dentro de `com_permissao` ---


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_telas_de_tipos_sob_o_papel_app_criam_editam_arquivam_e_restauram(
        catalogo_da_corrida, cliente_logado, gestor, cenario, como_app):
    # Antes da correção, a empresa era lida fora de `com_permissao` e o papel `app` devolvia 404 já na lista.
    html = _html(cliente_logado, _url('tipos_de_estudo', cenario))
    assert '<h1>Tipos de estudo</h1>' in html

    resposta = cliente_logado.post(_url('tipo_estudo_novo', cenario), {'nome': 'Uso do Solo', 'descricao': ''})
    assert resposta.status_code == 302
    with com_permissao(gestor.pessoa, ACAO_LIDA):
        tipo = Tema.objects.get(empresa=cenario.x, nome='Uso do Solo')

    resposta = cliente_logado.post(_url('tipo_estudo_editar', cenario, tipo), {'nome': 'Uso do Solo Novo', 'descricao': ''})
    assert resposta.status_code == 302
    with com_permissao(gestor.pessoa, ACAO_LIDA):
        tipo.refresh_from_db()
    assert tipo.nome == 'Uso do Solo Novo'

    campos = {'sigla': 'APP', 'nome': 'Área de Preservação', 'descricao': 'Descrição', 'geometrias': ['poligono'],
              'obrigatoriedade': 'obrigatoria', 'ordem_cadastro': '1', 'ordem_desenho': '2'}
    resposta = cliente_logado.post(_url('camada_esperada_nova', cenario, tipo), campos)
    assert resposta.status_code == 302
    with com_permissao(gestor.pessoa, ACAO_LIDA):
        esperada = CamadaEsperada.objects.get(tema=tipo, sigla='APP')

    resposta = cliente_logado.post(_url('camada_esperada_editar', cenario, tipo, esperada), {**campos, 'sigla': 'APP2'})
    assert resposta.status_code == 302
    with com_permissao(gestor.pessoa, ACAO_LIDA):
        esperada.refresh_from_db()
    assert esperada.sigla == 'APP2'

    assert cliente_logado.post(_url('camada_esperada_arquivar', cenario, tipo, esperada)).status_code == 302
    assert cliente_logado.post(_url('camada_esperada_desarquivar', cenario, tipo, esperada)).status_code == 302
    assert cliente_logado.post(_url('tipo_estudo_arquivar', cenario, tipo)).status_code == 302
    assert cliente_logado.post(_url('tipo_estudo_desarquivar', cenario, tipo)).status_code == 302
    with com_permissao(gestor.pessoa, ACAO_LIDA):
        tipo.refresh_from_db()
        esperada.refresh_from_db()
    assert (tipo.arquivada_em, esperada.arquivada_em) == (None, None)


@pytest.fixture(params=['curador', 'tecnico', 'usuario'])
def pessoa_sem_gerenciar_tipo(request, conta, cenario, conceder_direto):
    """Concessão gravada como dono, antes de `como_app`: a escrita sob o papel `app` passaria pela RLS."""
    conceder_direto(conta.pessoa, cenario.cargos_x[request.param], cenario.x)
    return conta


@pytest.fixture
def tipo_existente(cenario):
    return Tema.objects.create(empresa=cenario.x, nome='Tipo existente')


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_sem_gerenciar_tipo_estudo_sob_o_papel_app_a_url_direta_e_404(
        catalogo_da_corrida, cliente_logado, pessoa_sem_gerenciar_tipo, tipo_existente, cenario, como_app):
    for url in (
        _url('tipos_de_estudo', cenario),
        _url('tipo_estudo', cenario, tipo_existente),
        _url('tipo_estudo_novo', cenario),
        _url('tipo_estudo_editar', cenario, tipo_existente),
        _url('tipo_estudo_arquivar', cenario, tipo_existente),
        _url('tipo_estudo_desarquivar', cenario, tipo_existente),
        _url('camada_esperada_nova', cenario, tipo_existente),
    ):
        assert cliente_logado.get(url).status_code == 404, url


# --- 014 (lacunas de front): avisos de sucesso e rótulos acessíveis ---


def test_criar_e_editar_tipo_mostram_o_aviso_de_sucesso(cliente_logado, gestor, cenario):
    criado = cliente_logado.post(_url('tipo_estudo_novo', cenario), {'nome': 'Topografia', 'descricao': ''})
    assert 'Tipo de estudo criado.' in cliente_logado.get(criado['Location']).content.decode()
    tipo = Tema.objects.get(empresa=cenario.x, nome='Topografia')
    alterado = cliente_logado.post(_url('tipo_estudo_editar', cenario, tipo), {'nome': 'Topografia Nova', 'descricao': ''})
    assert 'Tipo de estudo alterado.' in cliente_logado.get(alterado['Location']).content.decode()
    # Arquivar e restaurar seguem sem aviso, como o território: a tela equivalente não mostra confirmação de sucesso.
    arquivado = cliente_logado.post(_url('tipo_estudo_arquivar', cenario, tipo))
    assert 'Tipo de estudo arquivado.' not in cliente_logado.get(arquivado['Location']).content.decode()


def test_criar_e_editar_camada_esperada_mostram_o_aviso_de_sucesso(cliente_logado, gestor, cenario, tipo):
    campos = {'sigla': 'TALH', 'nome': 'Talhonamento', 'descricao': '', 'geometrias': ['poligono'],
              'obrigatoriedade': 'opcional', 'ordem_cadastro': '2', 'ordem_desenho': '2'}
    criada = cliente_logado.post(_url('camada_esperada_nova', cenario, tipo), campos)
    assert 'Camada esperada criada.' in cliente_logado.get(criada['Location']).content.decode()
    nova = CamadaEsperada.objects.get(tema=tipo, sigla='TALH')
    alterada = cliente_logado.post(_url('camada_esperada_editar', cenario, tipo, nova), {**campos, 'sigla': 'TALH2'})
    assert 'Camada esperada alterada.' in cliente_logado.get(alterada['Location']).content.decode()


def test_links_repetidos_da_lista_e_do_detalhe_levam_o_nome_do_item(cliente_logado, gestor, cenario, tipo, esperada):
    lista = cliente_logado.get(_url('tipos_de_estudo', cenario)).content.decode()
    assert 'aria-label="Abrir o tipo Uso do Solo"' in lista
    assert 'aria-label="Arquivar o tipo Uso do Solo"' in lista
    detalhe = cliente_logado.get(_url('tipo_estudo', cenario, tipo)).content.decode()
    assert 'aria-label="Editar: APP · Área de Preservação"' in detalhe
    assert 'aria-label="Arquivar: APP · Área de Preservação"' in detalhe
