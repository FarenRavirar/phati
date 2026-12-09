"""Telas de categoria de dado (spec 016, decisão de 2026-12-08): caminho feliz e infeliz, e acesso negado por URL direta.

Sem permissão, de outra empresa ou só de uma fazenda: 404. Recusa de regra: 400 na casca. Renomear com nome visto antigo:
409. Arquivar e desarquivar só por POST. Dado sintético.
"""

import pytest
from django.test import Client
from django.urls import reverse

from permissao import categorias_dado as servico
from permissao.categorias_dado import carregar_categorias_de_fabrica
from permissao.models import CategoriaDado
from projeto.documentos_paginas import acoes_de_categorias
from projeto.testes.conftest import entrar_como

pytestmark = pytest.mark.django_db


@pytest.fixture
def admin(cenario, cpf_novo, conceder_direto):
    carregar_categorias_de_fabrica(cenario.x)  # como toda empresa nova: a `Geral`
    return entrar_como(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.x)


def _url(nome, cenario, *args):
    return reverse(nome, kwargs={'empresa_id': cenario.x.pk} if not args else {'empresa_id': cenario.x.pk, 'categoria_id': args[0]})


def _geral(cenario):
    return CategoriaDado.objects.get(empresa=cenario.x, nome='Geral')


def _deixar_so_geral_ativa(cenario, admin):
    # A empresa nasce com "Geral" e "Dado pessoal" (017 decisão 28, CATEGORIAS_DE_FABRICA). A recusa de "última ativa" só vale
    # quando "Geral" é a única: arquiva a outra pela própria rota, como a tela faria.
    pessoal = CategoriaDado.objects.get(empresa=cenario.x, nome='Dado pessoal')
    resposta = admin.cliente.post(_url('categoria_dado_arquivar', cenario, pessoal.pk))
    assert resposta.status_code == 302


# --- Lista e criação --------------------------------------------------------------------------------------------------------


def test_admin_ve_a_lista_com_a_geral(cenario, admin):
    resposta = admin.cliente.get(_url('categorias_dado', cenario))
    assert resposta.status_code == 200
    html = resposta.content.decode()
    assert 'Categorias de dado' in html
    assert 'Geral' in html


def test_admin_cria_categoria_e_volta_com_aviso(cenario, admin):
    resposta = admin.cliente.post(_url('categorias_dado', cenario), {'nome': 'Solo'})
    assert resposta.status_code == 302
    assert resposta.url.endswith('?feito=categoria_dado_criada')
    assert CategoriaDado.objects.filter(empresa=cenario.x, nome='Solo').exists()


@pytest.mark.parametrize('nome', ['', '   '])
def test_nome_vazio_volta_na_casca_com_400(cenario, admin, nome):
    resposta = admin.cliente.post(_url('categorias_dado', cenario), {'nome': nome})
    assert resposta.status_code == 400
    assert 'inválido' in resposta.content.decode()


def test_nome_duplicado_volta_com_400_e_nao_grava(cenario, admin):
    resposta = admin.cliente.post(_url('categorias_dado', cenario), {'nome': 'Geral'})
    assert resposta.status_code == 400
    assert 'Já existe' in resposta.content.decode()
    assert CategoriaDado.objects.filter(empresa=cenario.x, nome='Geral').count() == 1


# --- Renomear (trava de versão) --------------------------------------------------------------------------------------------


def test_renomear_com_nome_visto_certo_grava_e_volta(cenario, admin):
    geral = _geral(cenario)
    resposta = admin.cliente.post(_url('categoria_dado_editar', cenario, geral.pk), {'nome': 'Geral da fazenda', 'nome_visto': 'Geral'})
    assert resposta.status_code == 302
    geral.refresh_from_db()
    assert geral.nome == 'Geral da fazenda'


def test_renomear_com_nome_visto_antigo_e_409(cenario, admin):
    geral = _geral(cenario)
    resposta = admin.cliente.post(_url('categoria_dado_editar', cenario, geral.pk), {'nome': 'Outro', 'nome_visto': 'Velho'})
    assert resposta.status_code == 409
    geral.refresh_from_db()
    assert geral.nome == 'Geral'


def test_editar_mostra_o_formulario_com_o_nome_visto_escondido(cenario, admin):
    resposta = admin.cliente.get(_url('categoria_dado_editar', cenario, _geral(cenario).pk))
    assert resposta.status_code == 200
    assert 'name="nome_visto"' in resposta.content.decode()


# --- Arquivar e desarquivar -------------------------------------------------------------------------------------------------


def test_arquivar_por_post_sai_da_lista_ativa(cenario, admin):
    servico.criar_categoria_dado(admin.pessoa, cenario.x, 'Solo')
    solo = CategoriaDado.objects.get(empresa=cenario.x, nome='Solo')
    resposta = admin.cliente.post(_url('categoria_dado_arquivar', cenario, solo.pk))
    assert resposta.status_code == 302
    assert resposta.url.endswith('?feito=categoria_dado_arquivada')
    solo.refresh_from_db()
    assert solo.arquivada_em is not None


def test_arquivar_por_get_e_405(cenario, admin):
    resposta = admin.cliente.get(_url('categoria_dado_arquivar', cenario, _geral(cenario).pk))
    assert resposta.status_code == 405


def test_arquivar_a_ultima_ativa_volta_com_400(cenario, admin):
    _deixar_so_geral_ativa(cenario, admin)
    resposta = admin.cliente.post(_url('categoria_dado_arquivar', cenario, _geral(cenario).pk))
    assert resposta.status_code == 400
    assert 'ao menos uma' in resposta.content.decode()


def test_desarquivar_ativa_volta_com_400(cenario, admin):
    resposta = admin.cliente.post(_url('categoria_dado_desarquivar', cenario, _geral(cenario).pk))
    assert resposta.status_code == 400


def test_desarquivar_por_post_volta_a_ativa(cenario, admin):
    servico.criar_categoria_dado(admin.pessoa, cenario.x, 'Solo')
    geral = _geral(cenario)
    admin.cliente.post(_url('categoria_dado_arquivar', cenario, geral.pk))
    resposta = admin.cliente.post(_url('categoria_dado_desarquivar', cenario, geral.pk))
    assert resposta.status_code == 302
    assert resposta.url.endswith('?feito=categoria_dado_desarquivada')


# --- Acesso negado (404 por URL direta, sem vazar nada) ---------------------------------------------------------------------


def test_curador_sem_a_acao_recebe_404_na_lista_e_nas_acoes(cenario, cpf_novo, conceder_direto):
    curador = entrar_como(cpf_novo, conceder_direto, cenario.cargos_x['curador'], cenario.x)
    assert curador.cliente.get(_url('categorias_dado', cenario)).status_code == 404
    assert curador.cliente.post(_url('categorias_dado', cenario), {'nome': 'Solo'}).status_code == 404
    assert not CategoriaDado.objects.filter(empresa=cenario.x, nome='Solo').exists()


def test_admin_so_de_fazenda_recebe_404(cenario, cpf_novo, conceder_direto):
    so_fazenda = entrar_como(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.f1)
    assert so_fazenda.cliente.get(_url('categorias_dado', cenario)).status_code == 404


def test_admin_de_outra_empresa_recebe_404_na_empresa_alheia(cenario, cpf_novo, conceder_direto):
    admin_y = entrar_como(cpf_novo, conceder_direto, cenario.cargos_y['administrador'], cenario.y)
    assert admin_y.cliente.get(_url('categorias_dado', cenario)).status_code == 404


def test_editar_e_arquivar_de_categoria_de_outra_empresa_e_404(cenario, cpf_novo, conceder_direto, admin):
    alheia = CategoriaDado.objects.create(empresa=cenario.y, nome='Alheia')
    assert admin.cliente.get(_url('categoria_dado_editar', cenario, alheia.pk)).status_code == 404
    assert admin.cliente.post(_url('categoria_dado_arquivar', cenario, alheia.pk)).status_code == 404
    alheia.refresh_from_db()
    assert alheia.arquivada_em is None


def test_anonimo_nao_ve_a_tela(cenario):
    assert Client().get(_url('categorias_dado', cenario)).status_code == 302


# --- Menu "Mais ações" -------------------------------------------------------------------------------------------------------


def test_mais_acoes_mostra_as_duas_categorias_so_ao_administrador(cenario, cpf_novo, conceder_direto, admin):
    rotulos = [acao['rotulo'] for acao in acoes_de_categorias(admin.pessoa, cenario.x)]
    assert rotulos == ['Categorias de documento', 'Categorias de dado']


def test_mais_acoes_do_curador_nao_tem_categoria_de_dado(cenario, cpf_novo, conceder_direto):
    curador = entrar_como(cpf_novo, conceder_direto, cenario.cargos_x['curador'], cenario.x)
    rotulos = [acao['rotulo'] for acao in acoes_de_categorias(curador.pessoa, cenario.x)]
    assert rotulos == ['Categorias de documento']


def test_mais_acoes_do_tecnico_fica_vazio(cenario, cpf_novo, conceder_direto):
    tecnico = entrar_como(cpf_novo, conceder_direto, cenario.cargos_x['tecnico'], cenario.x)
    assert acoes_de_categorias(tecnico.pessoa, cenario.x) == []


# --- Lista de arquivadas, renomear duplicado e acesso negado por POST direto --------------------------------------------------


def test_lista_mostra_a_arquivada_com_a_acao_desarquivar(cenario, admin):
    servico.criar_categoria_dado(admin.pessoa, cenario.x, 'Solo')
    servico.arquivar_categoria_dado(admin.pessoa, CategoriaDado.objects.get(empresa=cenario.x, nome='Solo'))
    html = admin.cliente.get(_url('categorias_dado', cenario)).content.decode()
    assert 'Categorias de dado arquivadas' in html
    assert 'Solo' in html
    assert 'Desarquivar' in html


def test_renomear_para_nome_duplicado_volta_400_com_o_formulario_preenchido(cenario, admin):
    servico.criar_categoria_dado(admin.pessoa, cenario.x, 'Solo')
    geral = _geral(cenario)
    resposta = admin.cliente.post(_url('categoria_dado_editar', cenario, geral.pk), {'nome': 'Solo', 'nome_visto': 'Geral'})
    assert resposta.status_code == 400
    html = resposta.content.decode()
    assert 'Já existe' in html
    assert 'value="Solo"' in html  # o nome digitado volta no campo
    assert 'name="nome_visto"' in html
    geral.refresh_from_db()
    assert geral.nome == 'Geral'


def test_desarquivar_por_get_e_405_e_nao_muda_nada(cenario, admin):
    servico.criar_categoria_dado(admin.pessoa, cenario.x, 'Solo')
    solo = CategoriaDado.objects.get(empresa=cenario.x, nome='Solo')
    servico.arquivar_categoria_dado(admin.pessoa, solo)
    assert admin.cliente.get(_url('categoria_dado_desarquivar', cenario, solo.pk)).status_code == 405
    solo.refresh_from_db()
    assert solo.arquivada_em is not None


def test_curador_sem_a_acao_nao_muda_nada_por_post_direto(cenario, cpf_novo, conceder_direto, admin):
    servico.criar_categoria_dado(admin.pessoa, cenario.x, 'Solo')
    solo = CategoriaDado.objects.get(empresa=cenario.x, nome='Solo')
    servico.arquivar_categoria_dado(admin.pessoa, solo)
    curador = entrar_como(cpf_novo, conceder_direto, cenario.cargos_x['curador'], cenario.x)
    geral = _geral(cenario)
    assert curador.cliente.post(_url('categoria_dado_editar', cenario, geral.pk), {'nome': 'Outro', 'nome_visto': 'Geral'}).status_code == 404
    assert curador.cliente.post(_url('categoria_dado_arquivar', cenario, geral.pk)).status_code == 404
    assert curador.cliente.post(_url('categoria_dado_desarquivar', cenario, solo.pk)).status_code == 404
    geral.refresh_from_db()
    solo.refresh_from_db()
    assert geral.nome == 'Geral'
    assert geral.arquivada_em is None
    assert solo.arquivada_em is not None


# --- Formulários de convite e de concessão: só as ativas (C e G) -----------------------------------------------------------


def test_formularios_de_convite_e_concessao_mostram_so_as_ativas(cenario, admin, fabrica_pessoa, conceder_direto):
    servico.criar_categoria_dado(admin.pessoa, cenario.x, 'Ativa sintetica')
    servico.criar_categoria_dado(admin.pessoa, cenario.x, 'Arquivada sintetica')
    servico.arquivar_categoria_dado(admin.pessoa, CategoriaDado.objects.get(empresa=cenario.x, nome='Arquivada sintetica'))
    alvo = fabrica_pessoa('Alvo sintético')
    conceder_direto(alvo, cenario.cargos_x['tecnico'], cenario.f1)
    paginas = {
        'pessoas': admin.cliente.get(reverse('pessoas', kwargs={'empresa_id': cenario.x.pk})),
        'convidar': admin.cliente.get(reverse('pessoas_convidar', kwargs={'empresa_id': cenario.x.pk})),
        'conceder': admin.cliente.get(reverse('pessoa_conceder', kwargs={'empresa_id': cenario.x.pk, 'pessoa_id': alvo.pk})),
    }
    for nome, resposta in paginas.items():
        html = resposta.content.decode()
        assert resposta.status_code == 200, nome
        assert 'Ativa sintetica' in html, nome
        assert 'Arquivada sintetica' not in html, nome


def test_formulario_de_criacao_posta_na_propria_rota_depois_de_recusa_de_arquivar(cenario, admin):
    # Regressão (CodeRabbit, PR 141): a recusa de arquivar volta na URL de arquivar; o formulário de criação tinha
    # `<form method="post">` sem action, e o envio repetia a ação recusada. Agora aponta para a lista de categorias.
    _deixar_so_geral_ativa(cenario, admin)
    resposta = admin.cliente.post(_url('categoria_dado_arquivar', cenario, _geral(cenario).pk))
    assert resposta.status_code == 400
    assert f'action="{_url("categorias_dado", cenario)}"' in resposta.content.decode()


def test_renomear_com_nome_visto_antigo_mostra_link_para_reabrir_sem_mudar_o_nome_visto(cenario, admin):
    # Regressão (CodeRabbit, PR 141): o 409 traz o link de reabrir a edição por GET; o nome visto não é atualizado em silêncio.
    geral = _geral(cenario)
    resposta = admin.cliente.post(_url('categoria_dado_editar', cenario, geral.pk), {'nome': 'Outro', 'nome_visto': 'Velho'})
    assert resposta.status_code == 409
    html = resposta.content.decode()
    assert _url('categoria_dado_editar', cenario, geral.pk) in html
    assert 'Reabrir a edição com o nome atual' in html
    assert 'name="nome_visto" value="Velho"' in html
    assert 'value="Geral"' not in html

