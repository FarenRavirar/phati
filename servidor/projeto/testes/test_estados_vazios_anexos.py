"""Estados vazios das telas de anexo, categoria e armazenamento (telas §1, §8 e §9): cada ramo `vazio.html` tem teste de
renderização, com o texto que a pessoa vê. Caminho feliz (lista vazia) e negado (sem permissão, por URL direta).
Dado sintético.
"""

from types import SimpleNamespace

import pytest
from django.template.loader import render_to_string
from django.test import Client
from django.urls import reverse

from identidade.models import Pessoa
from permissao.cargos_base import criar_cargos_base
from projeto.testes.conftest import SENHA
from territorio.models import Empresa

pytestmark = pytest.mark.django_db


def _entrar(cpf_novo, conceder_direto, cargo, escopo):
    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Pessoa sintética', email='fulana@exemplo.test', cpf=cpf)
    pessoa.set_password(SENHA)
    pessoa.save()
    conceder_direto(pessoa, cargo, escopo)
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    return SimpleNamespace(pessoa=pessoa, cliente=cliente)


def test_categorias_sem_nenhuma_mostra_o_vazio_e_nao_a_tabela(cenario, cpf_novo, conceder_direto):
    # cenario.x não tem categoria de documento: a lista cai no ramo vazio.
    admin = _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    resposta = admin.cliente.get(reverse('documentos_categorias', kwargs={'empresa_id': cenario.x.pk}))
    assert resposta.status_code == 200
    html = resposta.content.decode()
    assert 'Nenhuma categoria' in html
    assert 'Crie a primeira categoria' in html
    assert '<tbody>' not in html


def test_categorias_sem_permissao_de_gerenciar_e_404(cenario, cpf_novo, conceder_direto):
    # Técnico da fazenda não gerencia categoria: a tela não existe para ele (404, sem o vazio).
    tecnico = _entrar(cpf_novo, conceder_direto, cenario.cargos_x['tecnico'], cenario.f1)
    resposta = tecnico.cliente.get(reverse('documentos_categorias', kwargs={'empresa_id': cenario.x.pk}))
    assert resposta.status_code == 404
    assert 'Nenhuma categoria' not in resposta.content.decode()


def test_armazenamento_sem_fazenda_mostra_o_vazio(cenario, cpf_novo, conceder_direto):
    # Empresa recém-criada, sem fazenda: a tela de armazenamento cai no ramo "Nenhuma fazenda".
    vazia = Empresa.objects.create(nome='Empresa Vazia')
    cargos = criar_cargos_base(vazia)
    admin = _entrar(cpf_novo, conceder_direto, cargos['administrador'], vazia)
    resposta = admin.cliente.get(reverse('empresa_armazenamento', kwargs={'empresa_id': vazia.pk}))
    assert resposta.status_code == 200
    html = resposta.content.decode()
    assert 'Nenhuma fazenda nesta empresa.' in html
    assert '<tbody>' not in html


def test_armazenamento_de_outra_empresa_e_404_mesmo_com_o_vazio_disponivel(cenario, cpf_novo, conceder_direto):
    vazia = Empresa.objects.create(nome='Empresa Vazia')
    admin_x = _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    resposta = admin_x.cliente.get(reverse('empresa_armazenamento', kwargs={'empresa_id': vazia.pk}))
    assert resposta.status_code == 404
    assert 'Nenhuma fazenda nesta empresa.' not in resposta.content.decode()


def test_ficha_sem_historico_mostra_o_vazio_e_nao_a_tabela():
    # O histórico nunca fica vazio pelo fluxo normal (o envio grava evento): o ramo vazio é checado no template.
    html = render_to_string('anexos_ficha.html', {'titulo': 'Laudo', 'subtitulo': 'F1', 'historico': [], 'cancelar': '/x/'})
    assert 'Nenhum evento registrado.' in html
    assert 'Enviado' not in html


def test_ficha_com_historico_mostra_a_tabela_e_nao_o_vazio():
    historico = [{'data': '01/01/2030 10:00', 'pessoa': 'Pessoa sintética', 'acao': 'Enviado'}]
    html = render_to_string('anexos_ficha.html', {'titulo': 'Laudo', 'subtitulo': 'F1', 'historico': historico, 'cancelar': '/x/'})
    assert 'Nenhum evento registrado.' not in html
    assert 'Enviado' in html
