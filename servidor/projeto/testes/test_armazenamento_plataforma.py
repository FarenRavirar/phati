"""Tela global de armazenamento da plataforma (016 R26; telas §10; T6.4). Só leitura: total da conta e uso/cota por empresa.

Quem vê é o Administrador da plataforma. Administrador de empresa e demais perfis recebem 404 por URL direta. Dado sintético;
o armazenamento é o falso em memória de `catalogo/testes/suporte_anexos.py`."""

from types import SimpleNamespace

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client
from django.urls import reverse

from catalogo import documentos
from catalogo.models import CategoriaDocumento, Documento
from catalogo.testes.suporte_anexos import ArmazenamentoEmMemoria
from identidade.models import Pessoa
from permissao.models import CategoriaDado
from projeto.testes.conftest import SENHA

pytestmark = pytest.mark.django_db

PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40
TEXTO_DO_TOTAL = 'O total não representa a cota/billing do provedor e não inclui camadas, pacotes ou raster.'  # R26, exato
MB = 1_000_000


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def plataforma_logada(cpf_novo):
    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Admin da plataforma', email='plataforma@exemplo.test', cpf=cpf)
    pessoa.administrador_plataforma = True
    pessoa.set_password(SENHA)
    pessoa.save()
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    return SimpleNamespace(pessoa=pessoa, cliente=cliente)


def _entrar(cpf_novo, conceder_direto, cargo, escopo):
    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Pessoa sintética', email='fulana@exemplo.test', cpf=cpf)
    pessoa.set_password(SENHA)
    pessoa.save()
    conceder_direto(pessoa, cargo, escopo)
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    return SimpleNamespace(pessoa=pessoa, cliente=cliente)


@pytest.fixture
def admin_de_x(cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.x)


@pytest.fixture
def curador_de_x(cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['curador'], cenario.f1)


@pytest.fixture
def usuario_de_x(cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['usuario'], cenario.x)


def _conteudo(resposta):
    return resposta.content.decode().split('<main')[1].split('</main>')[0]


def _enviar_em_x(admin, cenario, dados=PDF):
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo')
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    url = reverse('documentos_fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    resposta = admin.cliente.post(url, {'arquivo': SimpleUploadedFile('laudo.pdf', dados),
                                        'categoria_documento_id': categoria.pk, 'categoria_dado_id': dado.pk})
    assert resposta.status_code == 302
    return Documento.objects.get()


def _url_global():
    return reverse('armazenamento_plataforma')


# --- Caso feliz: total, uso por empresa e só leitura ---------------------------------------------------------------------


def test_tela_global_mostra_o_total_com_o_texto_de_r26_e_so_leitura(cenario, plataforma_logada, admin_de_x, arm):
    _enviar_em_x(admin_de_x, cenario)
    resposta = plataforma_logada.cliente.get(_url_global())
    assert resposta.status_code == 200
    html = _conteudo(resposta)
    assert TEXTO_DO_TOTAL in html
    assert 'name="cota_mb"' not in html  # sem controle de ajuste (R26): o ajuste fica na tela da empresa
    assert 'name="csrfmiddlewaretoken"' not in html


def test_uso_por_empresa_e_link_para_a_tela_da_empresa(cenario, plataforma_logada, admin_de_x, arm):
    documento = _enviar_em_x(admin_de_x, cenario)
    resposta = plataforma_logada.cliente.get(_url_global())
    por_empresa = {linha['nome']: linha for linha in resposta.context['linhas']}
    assert por_empresa['Empresa X']['uso_bytes'] == documento.tamanho_bytes
    assert por_empresa['Empresa Y']['uso_bytes'] == 0  # sem documento, zero real (uso medido)
    assert reverse('empresa_armazenamento', kwargs={'empresa_id': cenario.x.pk}) in _conteudo(resposta)


def test_soma_das_cotas_nao_conta_a_fazenda_sem_cota_e_nao_vira_zero(cenario, plataforma_logada, admin_de_x, arm):
    documentos.ajustar_cota(admin_de_x.pessoa, cenario.f1, 2 * MB)  # F1 com cota; F2 sem cota
    resposta = plataforma_logada.cliente.get(_url_global())
    x = {linha['nome']: linha for linha in resposta.context['linhas']}['Empresa X']
    assert x['fazendas_com_cota'] == 1
    assert x['fazendas_sem_limite'] == 1
    assert x['soma_mb'] == '2'  # só a cota definida; a F2 não entra como zero
    assert '2 MB' in _conteudo(resposta)


def test_empresa_sem_nenhuma_cota_mostra_sem_cota_definida(cenario, plataforma_logada):
    resposta = plataforma_logada.cliente.get(_url_global())
    y = {linha['nome']: linha for linha in resposta.context['linhas']}['Empresa Y']
    assert y['soma_mb'] is None
    assert 'Sem cota definida' in _conteudo(resposta)


# --- Caminho infeliz: 404 por URL direta para quem não é Administrador da plataforma -------------------------------------


@pytest.mark.parametrize('pessoa_nome', ['admin_de_x', 'curador_de_x', 'usuario_de_x'])
def test_global_e_404_para_quem_nao_e_administrador_da_plataforma(request, pessoa_nome):
    pessoa = request.getfixturevalue(pessoa_nome)
    resposta = pessoa.cliente.get(_url_global())
    assert resposta.status_code == 404
    assert TEXTO_DO_TOTAL not in resposta.content.decode()


def test_global_sem_login_nao_mostra_o_total(cenario):
    resposta = Client().get(_url_global())
    assert resposta.status_code == 302  # manda ao login, sem a tela
    assert TEXTO_DO_TOTAL not in resposta.content.decode()
