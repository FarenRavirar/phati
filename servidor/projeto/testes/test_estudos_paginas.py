"""Aba Estudos, Novo estudo e janela do estudo (014 R5, R6, R10; T3.2 e T3.3).

A aba e a janela leem com `ver`; criar, arquivar e restaurar pedem `criar_estudo` na fazenda e respondem 404 sem ela, por
URL direta. O checklist vem de `catalogo.estudos.checklist_do_estudo`; "faltando" só aparece na janela, e raster não tem
link de envio.
"""

import re

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.urls import reverse

from catalogo import estudos
from catalogo.models import Camada, CamadaEsperada, Estudo, Feicao, Tema, VersaoCamada
from permissao.pode import com_permissao

pytestmark = pytest.mark.django_db
ACAO_ESCRITA = 'criar_estudo'
QUADRADO = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)


@pytest.fixture
def gestor(conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    return conta


@pytest.fixture
def leitor(conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    return conta


@pytest.fixture
def tipo(gestor, cenario):
    return estudos.criar_tipo_estudo(gestor.pessoa, cenario.x, 'Uso do Solo', 'Descrição')


@pytest.fixture
def estudo(gestor, cenario, tipo):
    return estudos.criar_estudo(gestor.pessoa, cenario.f1, tipo, 'Estudo do APP')


def _fazenda_url(cenario, aba='estudos'):
    return f"{reverse('fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})}?aba={aba}"


def _estudo_url(cenario, estudo):
    return reverse('estudo', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk})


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
    return camada


def _mensagem_no_alerta(html):
    return [m.group(1) for m in re.finditer(r'role="alert".*?<p class="ag-aviso-texto">(.*?)</p>', html, re.S)]


def _porta(cenario, tipo=None):
    kwargs = {'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk}
    if tipo is not None:
        kwargs['tema_id'] = tipo.pk
    return kwargs


# --- aba Estudos ---


def test_aba_estudos_mostra_nome_tipo_e_contagem(cliente_logado, gestor, cenario, tipo, estudo):
    esperada = estudos.criar_camada_esperada(gestor.pessoa, tipo, 'APP', 'Área de Preservação', ['poligono'], 'obrigatoria', 1, 1)
    Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, nome='APP publicada', camada_esperada=esperada)
    html = cliente_logado.get(_fazenda_url(cenario)).content.decode()
    abas = html.split('<nav class="ag-abas"')[1].split('</nav>')[0]
    assert 'href="?aba=estudos" aria-current="page"' in abas
    assert abas.count('aria-current="page"') == 1
    assert f'href="{_estudo_url(cenario, estudo)}">Estudo do APP</a>' in html
    assert '<td>Uso do Solo</td>' in html
    assert '<td data-alinhar="direita">1 / 1</td>' in html
    assert 'Novo estudo' in html
    assert 'Faltando' not in html  # o "faltando" é só da janela


def test_aba_estudos_sem_estudo_mostra_o_vazio(cliente_logado, gestor, cenario, tipo):
    html = cliente_logado.get(_fazenda_url(cenario)).content.decode()
    assert 'Sem estudos ainda' in html
    assert 'Crie um estudo para usar o checklist das camadas esperadas.' in html


def test_aba_estudos_para_quem_so_le_nao_oferece_novo_nem_arquivar(cliente_logado, leitor, cenario):
    tipo = Tema.objects.create(empresa=cenario.x, nome='Tipo existente')
    Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tipo, nome='Estudo do APP')
    html = cliente_logado.get(_fazenda_url(cenario)).content.decode()
    assert 'Estudo do APP' in html
    assert 'Novo estudo' not in html
    assert 'Arquivar' not in html


def test_arquivado_aparece_em_painel_com_restaurar(cliente_logado, gestor, cenario, estudo):
    estudos.arquivar_estudo(gestor.pessoa, estudo)
    html = cliente_logado.get(_fazenda_url(cenario)).content.decode()
    assert 'Estudos arquivados' in html
    assert 'Arquivado' in html
    assert reverse('estudo_desarquivar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk}) in html


# --- criar, arquivar e restaurar ---


def test_criar_estudo_redireciona_para_a_janela(cliente_logado, gestor, cenario, tipo):
    resposta = cliente_logado.post(reverse('estudo_novo', kwargs=_porta(cenario)), {'nome': 'Estudo novo', 'tema_id': tipo.pk})
    estudo = Estudo.objects.get(fazenda=cenario.f1, nome='Estudo novo')
    assert resposta.status_code == 302
    assert resposta['Location'] == _estudo_url(cenario, estudo)


def test_criar_estudo_com_nome_repetido_volta_com_erro_no_campo(cliente_logado, gestor, cenario, tipo, estudo):
    resposta = cliente_logado.post(reverse('estudo_novo', kwargs=_porta(cenario)), {'nome': 'estudo do app', 'tema_id': tipo.pk})
    assert resposta.status_code == 400
    assert 'Já existe um estudo com esse nome nesta fazenda.' in resposta.content.decode()


def test_criar_estudo_sem_tipo_volta_com_erro_no_campo(cliente_logado, gestor, cenario, tipo):
    resposta = cliente_logado.post(reverse('estudo_novo', kwargs=_porta(cenario)), {'nome': 'Sem tipo', 'tema_id': ''})
    assert resposta.status_code == 400
    assert 'Escolha um tipo de estudo ativo.' in resposta.content.decode()


def test_tipo_restaurado_volta_a_aparecer_em_novo_estudo(cliente_logado, gestor, cenario, tipo):
    estudos.arquivar_tipo_estudo(gestor.pessoa, tipo)
    html = cliente_logado.get(reverse('estudo_novo', kwargs=_porta(cenario))).content.decode()
    assert 'Nenhum tipo de estudo ativo' in html
    estudos.desarquivar_tipo_estudo(gestor.pessoa, tipo)
    html = cliente_logado.get(reverse('estudo_novo', kwargs=_porta(cenario))).content.decode()
    assert f'<option value="{tipo.pk}">Uso do Solo</option>' in html


def test_arquivar_e_restaurar_estudo_pelas_telas(cliente_logado, gestor, cenario, estudo):
    assert cliente_logado.get(reverse('estudo_arquivar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk})).status_code == 200
    resposta = cliente_logado.post(reverse('estudo_arquivar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk}))
    estudo.refresh_from_db()
    assert resposta.status_code == 302
    assert estudo.arquivada_em is not None
    resposta = cliente_logado.post(reverse('estudo_desarquivar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk}))
    estudo.refresh_from_db()
    assert resposta.status_code == 302
    assert estudo.arquivada_em is None


def test_restaurar_estudo_com_nome_ocupado_mostra_o_erro_e_nao_grava(cliente_logado, gestor, cenario, tipo, estudo):
    estudos.arquivar_estudo(gestor.pessoa, estudo)
    estudos.criar_estudo(gestor.pessoa, cenario.f1, tipo, 'Estudo do APP')
    resposta = cliente_logado.post(reverse('estudo_desarquivar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk}))
    estudo.refresh_from_db()
    assert resposta.status_code == 400
    corpo = resposta.content.decode()
    assert 'Já existe um estudo com esse nome nesta fazenda.' in corpo
    assert any('Já existe um estudo com esse nome nesta fazenda.' in texto for texto in _mensagem_no_alerta(corpo))
    assert estudo.arquivada_em is not None


# --- janela e checklist ---


def test_janela_mostra_o_checklist_com_selos_e_link_de_envio(cliente_logado, gestor, cenario, tipo, estudo):
    esperada = estudos.criar_camada_esperada(gestor.pessoa, tipo, 'APP', 'Área de Preservação', ['poligono'], 'obrigatoria', 1, 1)
    estudos.criar_camada_esperada(gestor.pessoa, tipo, 'OPC', 'Opcional', ['poligono'], 'opcional', 2, 2)
    estudos.criar_camada_esperada(gestor.pessoa, tipo, 'QUA', 'Quando aplicável', ['poligono'], 'quando_aplicavel', 3, 3)
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert '<h1>Estudo do APP</h1>' in html
    assert 'Faltando' in html
    assert 'Opcional' in html
    assert 'Quando aplicável' in html
    assert f'?estudo={estudo.pk}&amp;camada_esperada={esperada.pk}' in html
    assert 'Enviar camada' in html
    assert '<li aria-current="page">Estudo do APP</li>' in html  # trilha: Fazendas / F1 / estudo


def test_janela_usa_a_fazenda_e_o_tipo_no_subtitulo(cliente_logado, gestor, cenario, tipo, estudo):
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert '<p class="ag-cabecalho-descricao">F1 · Uso do Solo</p>' in html


def test_janela_de_estudo_arquivado_e_leitura_sem_envio(cliente_logado, gestor, cenario, tipo, estudo):
    estudos.criar_camada_esperada(gestor.pessoa, tipo, 'APP', 'Área', ['poligono'], 'obrigatoria', 1, 1)
    estudos.arquivar_estudo(gestor.pessoa, estudo)
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert 'Estudo arquivado' in html
    assert 'Enviar camada' not in html


def test_raster_nao_tem_link_de_envio_e_mostra_o_aviso(cliente_logado, gestor, cenario, tipo, estudo):
    raster = estudos.criar_camada_esperada(gestor.pessoa, tipo, 'MDE', 'Modelo Digital', ['raster'], 'opcional', 1, 1)
    hips = estudos.criar_camada_esperada(gestor.pessoa, tipo, 'HIPS', 'Hipsometria', ['raster', 'poligono'], 'opcional', 2, 2)
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert 'raster ainda não aceito' in html
    assert 'data-tipo="info"' in html  # aviso do componente, não um texto solto na célula
    assert f'camada_esperada={raster.pk}' not in html  # só raster: sem envio
    assert f'camada_esperada={hips.pk}' in html  # raster + polígono: o vetor pode ser enviado


def test_janela_de_outra_fazenda_ou_sem_acesso_e_404(cliente_logado, gestor, cenario, estudo):
    assert cliente_logado.get(reverse('estudo', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f2.pk, 'estudo_id': estudo.pk})).status_code == 404
    assert cliente_logado.get(reverse('estudo', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': 999999})).status_code == 404


@pytest.mark.parametrize('nome', ['estudo_novo', 'estudo_arquivar', 'estudo_desarquivar'])
def test_sem_criar_estudo_as_acoes_por_url_direta_sao_404(cliente_logado, leitor, cenario, nome):
    tipo = Tema.objects.create(empresa=cenario.x, nome='Tipo existente')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tipo, nome='Estudo existente')
    kwargs = {'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk}
    if nome != 'estudo_novo':
        kwargs['estudo_id'] = estudo.pk
    assert cliente_logado.get(reverse(nome, kwargs=kwargs)).status_code == 404


def test_leitor_ve_a_janela_mas_nao_o_link_de_envio(cliente_logado, leitor, cenario):
    tipo = Tema.objects.create(empresa=cenario.x, nome='Tipo existente')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tipo, nome='Estudo existente')
    CamadaEsperada.objects.create(tema=tipo, empresa=cenario.x, sigla='APP', nome='Área', geometrias=['poligono'],
                                  obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1)
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert 'Faltando' in html
    assert 'Enviar camada' not in html


# --- fazenda arquivada, link de consulta e alcance por sub-área ---


def test_fazenda_arquivada_lista_estudos_arquivados_sem_acoes_de_escrita(cliente_logado, gestor, cenario, estudo):
    from territorio.cadastro import arquivar

    estudos.arquivar_estudo(gestor.pessoa, estudo)
    arquivar(gestor.pessoa, cenario.f1)
    html = cliente_logado.get(_fazenda_url(cenario)).content.decode()
    assert 'Estudos arquivados' in html
    assert estudo.nome in html
    assert 'Novo estudo' not in html
    assert reverse('estudo_desarquivar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk}) not in html
    assert reverse('estudo_novo', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk}) not in html


def test_estudo_arquivado_tem_link_de_consulta_para_leitor_sem_criar_estudo(
        cliente_logado, conta, cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    leitor = conta.pessoa
    conceder_direto(leitor, cenario.cargos_x['usuario'], cenario.f1)
    tipo = estudos.criar_tipo_estudo(admin, cenario.x, 'Uso do Solo')
    estudo = estudos.criar_estudo(admin, cenario.f1, tipo, 'Estudo arquivado')
    estudos.arquivar_estudo(admin, estudo)
    html = cliente_logado.get(_fazenda_url(cenario)).content.decode()
    assert f'href="{_estudo_url(cenario, estudo)}">Estudo arquivado</a>' in html
    assert reverse('estudo_desarquivar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk}) not in html
    janela = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert 'Só leitura. Restaure para enviar camada.' in janela
    assert 'Enviar camada' not in janela


def test_janela_e_contagem_respeitam_o_alcance_por_sub_area(cliente_logado, conta, cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    leitor = conta.pessoa
    conceder_direto(leitor, cenario.cargos_x['usuario'], cenario.g1)
    tipo = estudos.criar_tipo_estudo(admin, cenario.x, 'Uso do Solo')
    da_g1 = estudos.criar_camada_esperada(admin, tipo, 'G1', 'Área G1', ['poligono'], 'obrigatoria', 1, 1)
    da_g2 = estudos.criar_camada_esperada(admin, tipo, 'G2', 'Área G2', ['poligono'], 'obrigatoria', 2, 2)
    estudo = estudos.criar_estudo(admin, cenario.f1, tipo, 'Estudo do APP')
    _camada_com_feicao(estudo, da_g1, cenario.g1, 'Camada da G1', admin)
    _camada_com_feicao(estudo, da_g2, cenario.g2, 'Camada da G2', admin)
    _camada_com_feicao(estudo, None, cenario.g1, 'Solta da G1', admin)
    _camada_com_feicao(estudo, None, cenario.g2, 'Solta da G2', admin)
    janela = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert 'Solta da G1' in janela
    assert 'Solta da G2' not in janela  # a camada de outra sub-área não existe para ela
    html = cliente_logado.get(_fazenda_url(cenario)).content.decode()
    assert '<td data-alinhar="direita">1 / 2</td>' in html
    assert estudos.resumo_do_estudo(admin, estudo) == (2, 2)  # Administrador vê tudo


# --- RLS do processo web (papel `app`): leitura e gravação dentro de `com_permissao` ---


@pytest.fixture
def esperada_antes_do_app(gestor, tipo):
    return estudos.criar_camada_esperada(gestor.pessoa, tipo, 'APP', 'Área de Preservação', ['poligono'], 'obrigatoria', 1, 1)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_telas_de_estudo_sob_o_papel_app_abrem_criam_arquivam_e_restauram(
        catalogo_da_corrida, cliente_logado, gestor, cenario, tipo, esperada_antes_do_app, como_app):
    # Antes da correção, `_fazenda` lia Empresa/Fazenda fora de `com_permissao` e o papel `app` devolvia 404.
    assert cliente_logado.get(reverse('estudo_novo', kwargs=_porta(cenario))).status_code == 200

    resposta = cliente_logado.post(reverse('estudo_novo', kwargs=_porta(cenario)), {'nome': 'Estudo novo', 'tema_id': tipo.pk})
    assert resposta.status_code == 302
    with com_permissao(gestor.pessoa, ACAO_ESCRITA):
        estudo = Estudo.objects.get(fazenda=cenario.f1, nome='Estudo novo')

    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert '<h1>Estudo novo</h1>' in html
    assert 'Faltando' in html  # a camada esperada ainda não publicada aparece na janela

    url_arquivar = reverse('estudo_arquivar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk})
    url_desarquivar = reverse('estudo_desarquivar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk})
    assert cliente_logado.post(url_arquivar).status_code == 302
    with com_permissao(gestor.pessoa, ACAO_ESCRITA):
        estudo.refresh_from_db()
    assert estudo.arquivada_em is not None
    assert cliente_logado.post(url_desarquivar).status_code == 302
    with com_permissao(gestor.pessoa, ACAO_ESCRITA):
        estudo.refresh_from_db()
    assert estudo.arquivada_em is None


@pytest.fixture
def estudo_antes_do_app(cenario):
    """Gravado como dono, sem passar por `gestor`: o `leitor` não pode ganhar a concessão de Administrador junto."""
    tipo = Tema.objects.create(empresa=cenario.x, nome='Tipo existente')
    return Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tipo, nome='Estudo existente')


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_sem_criar_estudo_sob_o_papel_app_as_acoes_por_url_direta_sao_404(
        catalogo_da_corrida, cliente_logado, leitor, cenario, estudo_antes_do_app, como_app):
    estudo = estudo_antes_do_app
    for nome in ('estudo_novo', 'estudo_arquivar', 'estudo_desarquivar'):
        alvo = {'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk}
        if nome != 'estudo_novo':
            alvo['estudo_id'] = estudo.pk
        assert cliente_logado.get(reverse(nome, kwargs=alvo)).status_code == 404, alvo


@pytest.fixture
def arquivados_antes_do_app(conta, cenario, fabrica_pessoa, conceder_direto):
    from territorio.cadastro import arquivar

    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    tipo = estudos.criar_tipo_estudo(admin, cenario.x, 'Uso do Solo')
    estudo = estudos.criar_estudo(admin, cenario.f1, tipo, 'Estudo arquivado')
    estudos.arquivar_estudo(admin, estudo)
    arquivar(admin, cenario.f1)
    return estudo


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_estudos_arquivados_e_consulta_sob_o_papel_app(
        catalogo_da_corrida, cliente_logado, cenario, arquivados_antes_do_app, como_app):
    estudo = arquivados_antes_do_app
    html = cliente_logado.get(_fazenda_url(cenario)).content.decode()
    assert 'Estudos arquivados' in html
    assert f'href="{_estudo_url(cenario, estudo)}">Estudo arquivado</a>' in html
    janela = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert 'Só leitura. Restaure para enviar camada.' in janela
