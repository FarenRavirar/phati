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
from catalogo.testes.suporte_area import item as item_de_revisao
from catalogo.testes.suporte_area import revisao as revisao_de
from catalogo.testes.suporte_revisao import na_revisao_vigente, pessoa_sintetica
from permissao.models import CategoriaDado
from permissao.pode import com_permissao

pytestmark = pytest.mark.django_db
ACAO_ESCRITA = 'criar_estudo'
QUADRADO = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)


def _celula_de_estado_do_checklist(html, nome):
    """Célula de estado da linha do checklist: o segundo `<td>` do `<tr>` da camada esperada `nome`."""
    linha = html.split(f'<div class="ag-celula-principal">{nome}</div>', 1)[1].split('</tr>', 1)[0]
    return linha.split('<td>', 1)[1].split('</td>', 1)[0]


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
    na_revisao_vigente(camada, enviou)  # spec 015, R9: a leitura só vê camada com item na revisão atual
    return camada


def _camada_publicada(cenario, estudo, esperada, nome):
    """Camada com versão e item na revisão vigente: a janela só mostra "publicada" quando a leitura a vê (spec 015, R9)."""
    camada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, nome=nome, camada_esperada=esperada)
    VersaoCamada.objects.create(
        camada=camada, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintetico', hash_original='a' * 64, caminho_original='x.bin', enviada_por=pessoa_sintetica(),
        estudo=estudo,
    )
    na_revisao_vigente(camada)
    return camada


def _mensagem_no_alerta(html):
    return [m.group(1) for m in re.finditer(r'role="alert".*?<p class="ag-aviso-texto">(.*?)</p>', html, re.S)]


def _sem_tokens(html):
    """Remove CSRF e nonce aleatórios antes de afirmar ausência de texto curto (E012)."""
    return re.sub(r'name="csrfmiddlewaretoken" value="[^"]+"| nonce="[^"]*"', '', html)


def _porta(cenario, tipo=None):
    kwargs = {'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk}
    if tipo is not None:
        kwargs['tema_id'] = tipo.pk
    return kwargs


# --- aba Estudos ---


def test_aba_estudos_mostra_nome_tipo_e_contagem(cliente_logado, gestor, cenario, tipo, estudo):
    esperada = estudos.criar_camada_esperada(gestor.pessoa, tipo, 'APP', 'Área de Preservação', ['poligono'], 'obrigatoria', 1, 1)
    _camada_publicada(cenario, estudo, esperada, 'APP publicada')
    html = cliente_logado.get(_fazenda_url(cenario)).content.decode()
    abas = html.split('<nav class="ag-abas"')[1].split('</nav>')[0]
    assert 'href="?aba=estudos" aria-current="page"' in abas
    assert abas.count('aria-current="page"') == 1
    assert f'href="{_estudo_url(cenario, estudo)}">Estudo do APP</a>' in html
    assert '<div class="ag-celula-sub">Uso do Solo</div>' in html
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
    assert resposta['Location'] == _estudo_url(cenario, estudo) + '?feito=estudo_criado'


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


def test_linha_publicada_leva_a_camada_publica_no_link_de_envio(cliente_logado, gestor, cenario, tipo, estudo):
    esperada = estudos.criar_camada_esperada(gestor.pessoa, tipo, 'APP', 'Área de Preservação', ['poligono'], 'obrigatoria', 1, 1)
    camada = _camada_publicada(cenario, estudo, esperada, 'APP 2026')
    vazia = estudos.criar_camada_esperada(gestor.pessoa, tipo, 'OPC', 'Opcional', ['poligono'], 'opcional', 2, 2)
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert f'?estudo={estudo.pk}&amp;camada_esperada={esperada.pk}&amp;camada={camada.publico_id}' in html
    assert f'camada_esperada={vazia.pk}&amp;camada=' not in html  # sem camada publicada, o link não leva identidade


def test_janela_usa_a_fazenda_e_o_tipo_no_subtitulo(cliente_logado, gestor, cenario, tipo, estudo):
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert '<p class="ag-cabecalho-descricao">F1 · Uso do Solo</p>' in html


def test_ficha_e_mapa_nao_mostram_faltando_nem_a_camada_esperada(cliente_logado, gestor, cenario, tipo, estudo):
    # A5 (R6): obrigatória sem camada aparece só na janela; a ficha (Divisão) e o mapa da fazenda não mudam.
    esperada = estudos.criar_camada_esperada(
        gestor.pessoa, tipo, 'OBRIGSEMCAMADA', 'Área obrigatória sem envio', ['poligono'], 'obrigatoria', 1, 1,
    )
    janela = cliente_logado.get(_estudo_url(cenario, estudo))
    assert janela.status_code == 200
    assert 'Faltando' in janela.content.decode()  # o cenário do A5 existe de fato

    for aba in ('mapa', 'divisao'):
        resposta = cliente_logado.get(_fazenda_url(cenario, aba))
        assert resposta.status_code == 200
        html = _sem_tokens(resposta.content.decode())
        assert 'Faltando' not in html
        assert esperada.nome not in html
        assert esperada.sigla not in html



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
    assert 'data-tom="info"' in html  # selo do componente, não o aviso grande dentro da célula (L9c)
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
    # A9 (R10, R12): sem vigente e sem ver a em análise, o aviso aparece e nenhuma linha sai como publicada.
    assert 'Sem revisão vigente' in html
    assert 'Publicada' not in html
    assert reverse('estudo_historico', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk}) in html


def test_janela_mostra_selo_e_atalhos_da_revisao_em_analise(cliente_logado, gestor, cenario, tipo, estudo):
    esperada = estudos.criar_camada_esperada(gestor.pessoa, tipo, 'APP', 'Área', ['poligono'], 'obrigatoria', 1, 1)
    camada = Camada.objects.create(estudo=estudo, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk,
                                   nome='Camada em análise', camada_esperada=esperada)
    versao = VersaoCamada.objects.create(
        camada=camada, empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintetico', hash_original='a' * 64, caminho_original='x.bin',
        enviada_por=pessoa_sintetica(), estudo=estudo,
    )
    revisao_em_analise = revisao_de(estudo, gestor.pessoa, estado='em_analise')
    item_de_revisao(revisao_em_analise, camada, versao, camada_esperada=esperada)

    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    url_revisao = reverse('estudo_revisao', kwargs={
        'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk, 'numero': revisao_em_analise.numero,
    })
    assert 'Em análise' in html  # selo da revisão de trabalho
    assert url_revisao in html
    assert 'Ver revisão em análise' in html
    assert 'Aprovar revisão' in html
    # O selo "em análise" tem de estar na célula de estado do checklist, não no texto do atalho da revisão.
    assert ('<span class="ag-selo" data-tom="aviso">'
            '<span class="ag-selo-ponto" aria-hidden="true"></span>em análise</span>') in _celula_de_estado_do_checklist(html, 'Área')
    assert 'Sem revisão vigente' not in html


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


# --- 014 (lacunas de front): editar, ações da janela, descrições e saídas sem tipo ---


@pytest.mark.parametrize('base', ['curador', 'tecnico', 'usuario'])
def test_editar_estudo_sem_criar_estudo_e_404_por_url_direta(cliente_logado, conta, cenario, conceder_direto, base):
    tipo = Tema.objects.create(empresa=cenario.x, nome='Tipo existente')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tipo, nome='Estudo existente')
    conceder_direto(conta.pessoa, cenario.cargos_x[base], cenario.f1)
    url = reverse('estudo_editar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk})
    assert cliente_logado.get(url).status_code == 404
    assert cliente_logado.post(url, {'nome': 'Nome novo'}).status_code == 404


def test_editar_estudo_pela_tela_troca_o_nome_e_mostra_o_aviso(cliente_logado, gestor, cenario, estudo):
    url = reverse('estudo_editar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk})
    form = cliente_logado.get(url)
    assert form.status_code == 200
    assert 'value="Estudo do APP"' in form.content.decode()
    resposta = cliente_logado.post(url, {'nome': 'Estudo renomeado'})
    assert resposta.status_code == 302
    assert resposta['Location'] == _estudo_url(cenario, estudo) + '?feito=estudo_alterado'
    estudo.refresh_from_db()
    assert estudo.nome == 'Estudo renomeado'
    html = cliente_logado.get(resposta['Location']).content.decode()
    assert 'Estudo alterado.' in html and '<h1>Estudo renomeado</h1>' in html


def test_editar_estudo_com_nome_repetido_volta_com_erro_no_campo(cliente_logado, gestor, cenario, tipo, estudo):
    estudos.criar_estudo(gestor.pessoa, cenario.f1, tipo, 'Outro estudo')
    url = reverse('estudo_editar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk})
    resposta = cliente_logado.post(url, {'nome': 'outro estudo'})
    assert resposta.status_code == 400
    html = resposta.content.decode()
    assert 'Já existe um estudo com esse nome nesta fazenda.' in html
    assert 'id="campo_nome"' in html and 'aria-invalid="true"' in html
    estudo.refresh_from_db()
    assert estudo.nome == 'Estudo do APP'


def test_editar_estudo_arquivado_e_recusado_pela_tela(cliente_logado, gestor, cenario, estudo):
    estudos.arquivar_estudo(gestor.pessoa, estudo)
    url = reverse('estudo_editar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk})
    resposta = cliente_logado.post(url, {'nome': 'Nome novo'})
    assert resposta.status_code == 400
    assert 'Estudo arquivado: restaure o estudo antes de alterá-lo.' in resposta.content.decode()
    estudo.refresh_from_db()
    assert estudo.nome == 'Estudo do APP'


def test_editar_estudo_de_outra_fazenda_e_404_para_quem_so_cria_na_f1(
        cliente_logado, conta, cenario, conceder_direto):
    from permissao.models import Cargo, CargoPermissao

    tipo = Tema.objects.create(empresa=cenario.x, nome='Tipo existente')
    estudo_f2 = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f2, tema=tipo, nome='Estudo da F2')
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Cria só na F1', base='tecnico')
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'criar_estudo'))
    conceder_direto(conta.pessoa, cargo, cenario.f1)
    url = reverse('estudo_editar', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f2.pk, 'estudo_id': estudo_f2.pk})
    assert cliente_logado.get(url).status_code == 404


def test_janela_do_estudo_mostra_editar_e_arquivar_no_cabecalho(cliente_logado, gestor, cenario, estudo):
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert '>Editar estudo</a>' in html
    assert '>Arquivar estudo</a>' in html
    assert '>Restaurar estudo</a>' not in html
    assert 'ag-cabecalho-acoes' in html  # ações no lugar do cabeçalho (L9b)


def test_janela_do_estudo_arquivado_so_restaura(cliente_logado, gestor, cenario, estudo):
    estudos.arquivar_estudo(gestor.pessoa, estudo)
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert '>Restaurar estudo</a>' in html
    assert '>Editar estudo</a>' not in html
    assert '>Arquivar estudo</a>' not in html


def test_janela_sem_criar_estudo_nao_mostra_acoes(cliente_logado, leitor, cenario, estudo_antes_do_app):
    html = cliente_logado.get(_estudo_url(cenario, estudo_antes_do_app)).content.decode()
    assert '>Editar estudo</a>' not in html
    assert '>Arquivar estudo</a>' not in html
    assert '>Restaurar estudo</a>' not in html


def test_janela_de_fazenda_arquivada_nao_mostra_acoes(cliente_logado, gestor, cenario, estudo):
    from territorio.cadastro import arquivar

    arquivar(gestor.pessoa, cenario.f1)
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert '>Editar estudo</a>' not in html
    assert '>Arquivar estudo</a>' not in html


def test_janela_mostra_descricao_geometrias_e_camada_publicada_escapadas(
        cliente_logado, gestor, cenario, tipo, estudo):
    esperada = estudos.criar_camada_esperada(
        gestor.pessoa, tipo, 'APP', 'Área de Preservação', ['ponto', 'poligono'], 'obrigatoria', 1, 1,
        '<script>alert("x")</script>',
    )
    _camada_publicada(cenario, estudo, esperada, 'Camada publicada <b>APP</b>')
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;' in html
    assert '<script>alert' not in html
    assert 'Geometrias aceitas: Ponto, Polígono' in html
    assert 'Camada publicada: Camada publicada &lt;b&gt;APP&lt;/b&gt;' in html


def test_detalhe_do_tipo_mostra_descricao_do_tipo_e_da_camada_escapadas(
        cliente_logado, gestor, cenario):
    tipo = estudos.criar_tipo_estudo(gestor.pessoa, cenario.x, 'Tipo com descrição', '<script>alert("tipo")</script>')
    estudos.criar_camada_esperada(
        gestor.pessoa, tipo, 'APP', 'Área', ['poligono'], 'obrigatoria', 1, 1, '<script>alert("camada")</script>',
    )
    html = cliente_logado.get(reverse('tipo_estudo', kwargs={'empresa_id': cenario.x.pk, 'tema_id': tipo.pk})).content.decode()
    assert '&lt;script&gt;alert(&quot;tipo&quot;)&lt;/script&gt;' in html
    assert '&lt;script&gt;alert(&quot;camada&quot;)&lt;/script&gt;' in html
    assert '<script>alert' not in html


def test_tipo_arquivado_na_lista_abre_o_detalhe_em_leitura(cliente_logado, gestor, cenario, tipo):
    estudos.arquivar_tipo_estudo(gestor.pessoa, tipo)
    html = cliente_logado.get(reverse('tipos_de_estudo', kwargs={'empresa_id': cenario.x.pk})).content.decode()
    consulta = reverse('tipo_estudo', kwargs={'empresa_id': cenario.x.pk, 'tema_id': tipo.pk})
    assert f'href="{consulta}">Uso do Solo</a>' in html
    assert '>Arquivada</span>' in html
    assert cliente_logado.get(consulta).status_code == 200


def test_estudo_sem_tipo_oferece_tipos_de_estudo_so_com_gerenciar(cliente_logado, gestor, cenario):
    url = reverse('estudo_novo', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    html = cliente_logado.get(url).content.decode()
    destino = reverse('tipos_de_estudo', kwargs={'empresa_id': cenario.x.pk})
    assert 'Tipos de estudo' in html and f'href="{destino}"' in html


def test_estudo_sem_tipo_sem_gerenciar_nao_linka_para_rota_404(
        cliente_logado, conta, cenario, conceder_direto):
    from permissao.models import Cargo, CargoPermissao

    cargo = Cargo.objects.create(empresa=cenario.x, nome='Cria estudo sem gerenciar tipo', base='tecnico')
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'criar_estudo'))
    conceder_direto(conta.pessoa, cargo, cenario.f1)
    url = reverse('estudo_novo', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    html = cliente_logado.get(url).content.decode()
    assert 'Nenhum tipo de estudo ativo' in html
    assert reverse('tipos_de_estudo', kwargs={'empresa_id': cenario.x.pk}) not in html


def test_janela_do_estudo_mostra_a_secao_de_anexos_com_aviso_sem_cloudinary(cliente_logado, gestor, cenario, estudo):
    """Telas §2 (016 T6.2): a janela do estudo tem a seção "Anexos"; sem `CLOUDINARY_URL`, só o aviso de R2."""
    CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')  # a seção pede categoria de dado (telas §1)
    html = cliente_logado.get(_estudo_url(cenario, estudo)).content.decode()
    assert '<h2>Anexos</h2>' in html
    assert 'Anexos desligados: configure CLOUDINARY_URL no servidor' in html

