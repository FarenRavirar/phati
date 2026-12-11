"""Rotas reservadas do acervo (spec 017, T05.7; R43, R11; A17). Dado sintético.

As quatro ações de R43 ainda sem serviço ganham rota já, com `pode()` no servidor (`registrar_certificacao` tem serviço
desde a fase 4 e está em `test_fundiario.py`). Sem a ação (ou fora da empresa, ou alvo
inexistente), 404 `nao_encontrado`, igual ao de inexistente, pela API e pela URL direta (é a mesma rota). Com a ação,
404 `nao_disponivel`, porque o serviço e a tela ainda não existem. Nenhuma delas responde 403, para não revelar a ação.
"""

import pytest
from django.test import Client

from identidade import sessao
from permissao.models import Cargo, CargoPermissao

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])


@pytest.fixture(autouse=True)
def _catalogo_recarregado(catalogo_da_corrida):
    """O teste transacional esvazia o catálogo de permissões; recarrega antes do `cenario` (conftest)."""


NAO_ENCONTRADO = {'detalhe': 'nao_encontrado'}
NAO_DISPONIVEL = {'detalhe': 'nao_disponivel'}
INEXISTENTE = 999_999_999

# (ação, caminho da rota, atributo do cenário que é o alvo). A regra do acervo é da empresa inteira (`catalogo/regras.py:150`);
# as outras quatro são da fazenda.
ROTAS = [
    ('gerenciar_esquema_atributo', 'fazendas/{}/esquema-atributos', 'f1'),
    ('gerenciar_regras_acervo', 'empresas/{}/regras-acervo', 'x'),
    ('gerenciar_quadro_areas', 'fazendas/{}/quadros-de-areas', 'f1'),
    ('definir_restricao_atributo', 'fazendas/{}/restricoes-de-atributo', 'f1'),
]
ACOES = [acao for acao, _, _ in ROTAS]


def _url(caminho, pk):
    return f'/api/v1/{caminho.format(pk)}'


def _post(pessoa, url):
    if pessoa is None:
        return Client().post(url)
    return Client().post(url, headers={'Authorization': f'Bearer {sessao.emitir_acesso(pessoa, "teste")}'})


def _cargo_com(cenario, nome, base, acao):
    cargo = Cargo.objects.create(empresa=cenario.x, nome=nome, base=base, de_base=False)
    CargoPermissao.objects.create(cargo=cargo, permissao_id=acao)
    return cargo


# ---------------------------------------------------------------- negativo: sem a ação, 404 igual ao de inexistente


@pytest.mark.parametrize('base', ['tecnico', 'usuario', 'curador'])
@pytest.mark.parametrize('acao, caminho, alvo', ROTAS, ids=ACOES)
def test_sem_a_acao_responde_404_nao_encontrado(cenario, fabrica_pessoa, conceder_direto, base, acao, caminho, alvo):
    # Negativo R43: técnico, usuário e Curador de fábrica não têm as cinco ações novas.
    pessoa = fabrica_pessoa(f'{base} sem {acao}')
    conceder_direto(pessoa, cenario.cargos_x[base], getattr(cenario, alvo))
    resposta = _post(pessoa, _url(caminho, getattr(cenario, alvo).pk))
    assert resposta.status_code == 404
    assert resposta.json() == NAO_ENCONTRADO


@pytest.mark.parametrize('acao, caminho, alvo', ROTAS, ids=ACOES)
def test_outra_empresa_recebe_o_mesmo_404(cenario, fabrica_pessoa, conceder_direto, acao, caminho, alvo):
    # Negativo de escopo: o Administrador de Y não alcança o alvo de X, e a resposta é a de inexistente.
    intrusa = fabrica_pessoa(f'Administradora de Y para {acao}')
    conceder_direto(intrusa, cenario.cargos_y['administrador'], cenario.y)
    resposta = _post(intrusa, _url(caminho, getattr(cenario, alvo).pk))
    assert resposta.status_code == 404
    assert resposta.json() == NAO_ENCONTRADO


@pytest.mark.parametrize('acao, caminho, alvo', ROTAS, ids=ACOES)
def test_alvo_inexistente_recebe_o_mesmo_404(cenario, fabrica_pessoa, conceder_direto, acao, caminho, alvo):
    # Caminho infeliz: quem tem a ação, com alvo que não existe, recebe a mesma 404 de quem não tem.
    admin = fabrica_pessoa(f'Administradora para {acao}')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    resposta = _post(admin, _url(caminho, INEXISTENTE))
    assert resposta.status_code == 404
    assert resposta.json() == NAO_ENCONTRADO


@pytest.mark.parametrize('acao, caminho, alvo', ROTAS, ids=ACOES)
def test_sem_credencial_recebe_401(acao, caminho, alvo, cenario):
    assert _post(None, _url(caminho, getattr(cenario, alvo).pk)).status_code == 401


def test_administrador_so_de_fazenda_nao_gerencia_regra_da_empresa(cenario, fabrica_pessoa, conceder_direto):
    # Negativo: a regra do acervo é da empresa inteira; o Administrador de uma fazenda não a alcança (`regras.py:150`).
    admin_f1 = fabrica_pessoa('Administradora só de F1')
    conceder_direto(admin_f1, cenario.cargos_x['administrador'], cenario.f1)
    resposta = _post(admin_f1, _url('empresas/{}/regras-acervo', cenario.x.pk))
    assert resposta.status_code == 404
    assert resposta.json() == NAO_ENCONTRADO


# ---------------------------------------------------------------- positivo: quem tem a ação passa a checagem


@pytest.mark.parametrize('acao, caminho, alvo', ROTAS, ids=ACOES)
def test_administrador_da_empresa_passa_a_checagem(cenario, fabrica_pessoa, conceder_direto, acao, caminho, alvo):
    admin = fabrica_pessoa(f'Administradora para {acao}')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    resposta = _post(admin, _url(caminho, getattr(cenario, alvo).pk))
    assert resposta.status_code == 404
    assert resposta.json() == NAO_DISPONIVEL


@pytest.mark.parametrize('acao, caminho, alvo', ROTAS, ids=ACOES)
def test_cargo_personalizado_com_a_acao_passa_a_checagem(cenario, fabrica_pessoa, conceder_direto, acao, caminho, alvo):
    # Positivo: a ação concedida a um cargo personalizado de base técnico passa; quem não tem continua em 404 de inexistente.
    cargo = _cargo_com(cenario, f'Com {acao}', 'tecnico', acao)
    pessoa = fabrica_pessoa(f'Com {acao}')
    conceder_direto(pessoa, cargo, getattr(cenario, alvo))
    resposta = _post(pessoa, _url(caminho, getattr(cenario, alvo).pk))
    assert resposta.status_code == 404
    assert resposta.json() == NAO_DISPONIVEL
