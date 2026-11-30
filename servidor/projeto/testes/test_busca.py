"""Busca do topo (spec 012, R33, Q15): fragmento só com o que a pessoa já vê, limite, sem CPF, arquivadas fora e entrada hostil."""

import re
from pathlib import Path

import pytest
from django.test import Client
from django.urls import reverse

from projeto.busca import LIMITE_POR_GRUPO, buscar

SEM_RESULTADO = 'Nenhum resultado.'


def _url(texto):
    return f"{reverse('busca')}?{'q=' + texto if texto is not None else ''}"


@pytest.fixture
def admin_de_x(conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    return conta.pessoa


@pytest.fixture
def tecnica_de_f1(cenario, fabrica_pessoa, conceder_direto):
    pessoa = fabrica_pessoa('Alvo Tecnico')
    conceder_direto(pessoa, cenario.cargos_x['tecnico'], cenario.f1)
    return pessoa


# --- acesso: sem login, método errado, URL direta ---


def test_sem_login_vai_para_entrar_e_nao_devolve_resultado(cenario):
    resposta = Client().get(_url('F1'))
    assert resposta.status_code == 302
    assert resposta['Location'].startswith('/entrar')


def test_post_e_recusado_com_405(cliente_logado):
    assert cliente_logado.post(reverse('busca'), {'q': 'F1'}).status_code == 405


def test_fragmento_nao_e_pagina_inteira(cliente_logado, admin_de_x):
    html = cliente_logado.get(_url('F1')).content.decode()
    assert '<html' not in html
    assert 'class="ag-casca"' not in html  # nada da casca: o JS põe só o fragmento no painel


# --- o que aparece: fazenda, sub-área e pessoa, pelo alcance de quem busca ---


def test_administrador_acha_fazenda_e_pessoa_da_empresa_e_nao_da_outra(cliente_logado, admin_de_x, cenario, tecnica_de_f1, fabrica_pessoa, conceder_direto):
    de_y = fabrica_pessoa('Pessoa da Y')
    conceder_direto(de_y, cenario.cargos_y['administrador'], cenario.y)
    html = cliente_logado.get(_url('F')).content.decode()
    assert f"/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/" in html
    assert f"/empresa/{cenario.x.pk}/fazenda/{cenario.f2.pk}/" in html
    assert 'FY' not in html  # fazenda de outra empresa não aparece
    html = cliente_logado.get(_url('Alvo')).content.decode()
    assert f"/empresa/{cenario.x.pk}/pessoas/?pessoa={tecnica_de_f1.pk}" in html
    assert 'Alvo Tecnico' in html
    assert 'Pessoa da Y' not in cliente_logado.get(_url('Pessoa da')).content.decode()


def test_sub_area_concedida_acha_so_ela_e_nao_a_irma(cliente_logado, cenario, conta, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.g1)
    html = cliente_logado.get(_url('G')).content.decode()
    assert f"/fazenda/{cenario.f1.pk}/sub-area/{cenario.g1.pk}/" in html
    assert f"sub-area/{cenario.g2.pk}/" not in html  # irmã fora do alcance (D121)


def test_quem_nao_tem_acao_de_pessoas_nao_acha_pessoa(cliente_logado, cenario, conta, tecnica_de_f1, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    html = cliente_logado.get(_url('Alvo')).content.decode()
    assert 'Alvo Tecnico' not in html  # negativo: sem ação de pessoas, a pessoa não aparece na busca
    assert SEM_RESULTADO in html


def test_cpf_nao_acha_pessoa(cliente_logado, admin_de_x, conta, tecnica_de_f1):
    html = cliente_logado.get(_url(conta.cpf)).content.decode()
    assert SEM_RESULTADO in html  # negativo: busca por CPF não existe


def test_fazenda_arquivada_sai_da_busca(cliente_logado, admin_de_x, cenario, plataforma):
    from territorio.cadastro import arquivar

    arquivar(plataforma, cenario.f2)
    html = cliente_logado.get(_url('F2')).content.decode()
    assert f"/fazenda/{cenario.f2.pk}/" not in html
    assert SEM_RESULTADO in html


def test_sem_resultado_diz_nenhum_resultado(cliente_logado, admin_de_x):
    assert SEM_RESULTADO in cliente_logado.get(_url('zzz-nada')).content.decode()


# --- consulta vazia, longa, hostil e limite ---


def test_texto_vazio_nao_consulta_e_devolve_fragmento_vazio(cliente_logado, admin_de_x):
    for texto in ('', '   ', '%00'):
        html = cliente_logado.get(_url(texto)).content.decode()
        assert SEM_RESULTADO not in html
        assert 'ag-busca-item' not in html


def test_texto_vazio_nao_faz_consulta_nenhuma(admin_de_x, django_assert_num_queries):
    with django_assert_num_queries(0):
        assert buscar(admin_de_x, '') == {'fazendas': [], 'areas': [], 'pessoas': []}


def test_texto_com_curinga_nao_acha_tudo(cliente_logado, admin_de_x):
    for texto in ('%', '_', '%25'):
        assert SEM_RESULTADO in cliente_logado.get(_url(texto)).content.decode()


def test_texto_hostil_e_escapado_e_nao_volta_cru(cliente_logado, admin_de_x):
    html = cliente_logado.get(_url('%3Cscript%3Ealert(1)%3C%2Fscript%3E')).content.decode()
    assert '<script>' not in html
    assert SEM_RESULTADO in html


def test_nul_e_texto_longo_nao_quebram(cliente_logado, admin_de_x):
    assert cliente_logado.get(_url('F%00' + 'a' * 500)).status_code == 200
    assert SEM_RESULTADO in cliente_logado.get(_url('a' * 500)).content.decode()


def test_limite_por_grupo_corta_as_pessoas(cliente_logado, admin_de_x, cenario, fabrica_pessoa, conceder_direto):
    for n in range(LIMITE_POR_GRUPO + 3):
        conceder_direto(fabrica_pessoa(f'Lote Pessoa {n}'), cenario.cargos_x['tecnico'], cenario.f1)
    html = cliente_logado.get(_url('Lote Pessoa')).content.decode()
    assert html.count('?pessoa=') == LIMITE_POR_GRUPO


def test_limite_de_fazendas_por_grupo(cenario, plataforma):
    from territorio.models import Fazenda

    for n in range(LIMITE_POR_GRUPO + 2):
        Fazenda.objects.create(empresa=cenario.x, nome=f'Gleba {n}')
    assert len(buscar(plataforma, 'gleba')['fazendas']) == LIMITE_POR_GRUPO


# --- papel `app`, com RLS: a busca abre o contexto em cada consulta ---


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_busca_sob_o_papel_app_mostra_fazenda_e_pessoa_do_escopo(catalogo, cliente_logado, admin_de_x, cenario, tecnica_de_f1, como_app):
    resposta = cliente_logado.get(_url('Alvo'))
    assert resposta.status_code == 200
    assert 'Alvo Tecnico' in resposta.content.decode()
    resposta = cliente_logado.get(_url('F1'))
    assert resposta.status_code == 200
    assert 'F1' in resposta.content.decode()


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_busca_sob_o_papel_app_sem_concessao_nao_acha_nada(catalogo, cliente_logado, cenario, tecnica_de_f1, como_app):
    html = cliente_logado.get(_url('Alvo')).content.decode()
    assert 'Alvo Tecnico' not in html
    assert SEM_RESULTADO in html



def test_casca_traz_busca_e_sino_escondidos_para_o_js_mostrar(cliente_logado, admin_de_x):
    # Sem JS a busca e o sino não aparecem (regra [N] de telas.md §0); o casca.js tira o `hidden`. Sem `style=` (R12).
    html = cliente_logado.get('/').content.decode()
    assert 'data-busca hidden' in html
    assert 'placeholder="Buscar fazenda, talhão, pessoa"' in html
    assert 'aria-label="Buscar"' in html
    assert '<span class="ag-tecla" aria-hidden="true">/</span>' in html
    assert 'data-sino-abrir hidden' in html
    assert '<span class="so-leitor">Notificações</span>' in html  # nome acessível como nos outros botões só-ícone
    assert 'aria-label="Notificações"' not in html  # negativo: o nome não fica num atributo que o texto visível não reflete
    assert ' style="' not in html


def test_botao_nativo_de_limpar_da_busca_sai_da_paleta():
    # Regressão: o X nativo do Chromium saía azul e colado no selo "/". A regra própria zera a aparência nativa (sem cor fora do token).
    css = (Path(__file__).resolve().parents[1] / 'static' / 'projeto' / 'agrion-proprio.css').read_text(encoding='utf-8')
    assert re.search(r'::-webkit-search-cancel-button\s*\{\s*-webkit-appearance:\s*none', css) is not None
