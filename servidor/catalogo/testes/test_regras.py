"""Checagem de erro grave e tolerância por base administrador (spec 017, T05.4; R9, R12, R18, R43; C4; A26). Dado sintético.

A regra não é ação concedível: um cargo personalizado de base curador com todas as ações da empresa não decide erro grave.
"""

from django.contrib.auth.models import AnonymousUser

from catalogo.regras import pode_decidir_erro_grave_e_tolerancia
from permissao.models import Cargo, CargoPermissao, Permissao
from territorio.cadastro import arquivar
from territorio.models import Empresa


def _cargo_curador_com_tudo(empresa):
    """Cargo personalizado de base curador com todas as ações do catálogo (C4: nenhuma libera erro grave)."""
    cargo = Cargo.objects.create(empresa=empresa, nome='Curadora com tudo', base='curador', de_base=False)
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in Permissao.objects.values_list('codigo', flat=True)
    )
    return cargo


def test_administrador_da_empresa_inteira_decide_erro_grave_e_tolerancia(cenario, fabrica_pessoa, conceder_direto):
    administrador = fabrica_pessoa('Administradora')
    conceder_direto(administrador, cenario.cargos_x['administrador'], cenario.x)
    assert pode_decidir_erro_grave_e_tolerancia(administrador, cenario.x.pk) is True


def test_curador_personalizado_com_todas_as_acoes_nao_decide(cenario, fabrica_pessoa, conceder_direto):
    # Negativo (A26, C4): base curador com todas as ações da empresa inteira continua sem erro grave.
    curadora = fabrica_pessoa('Curadora')
    conceder_direto(curadora, _cargo_curador_com_tudo(cenario.x), cenario.x)
    assert pode_decidir_erro_grave_e_tolerancia(curadora, cenario.x.pk) is False


def test_administrador_so_de_fazenda_nao_decide_na_empresa(cenario, fabrica_pessoa, conceder_direto):
    # Negativo: a base administrador vale só com a empresa inteira; concessão só na fazenda não conta.
    administrador_da_fazenda = fabrica_pessoa('Administrador da fazenda')
    conceder_direto(administrador_da_fazenda, cenario.cargos_x['administrador'], cenario.f1)
    assert pode_decidir_erro_grave_e_tolerancia(administrador_da_fazenda, cenario.x.pk) is False


def test_tecnico_e_usuario_nao_decidem(cenario, fabrica_pessoa, conceder_direto):
    for base in ('tecnico', 'usuario'):
        pessoa = fabrica_pessoa(f'Sem decisão {base}')
        conceder_direto(pessoa, cenario.cargos_x[base], cenario.x)
        assert pode_decidir_erro_grave_e_tolerancia(pessoa, cenario.x.pk) is False, base


def test_sem_identidade_ou_empresa_inexistente_nega(cenario, fabrica_pessoa, conceder_direto):
    # Caminho infeliz: visitante anônimo, `None` e empresa que não existe não passam.
    assert pode_decidir_erro_grave_e_tolerancia(AnonymousUser(), cenario.x.pk) is False
    assert pode_decidir_erro_grave_e_tolerancia(None, cenario.x.pk) is False
    administrador = fabrica_pessoa('Administradora')
    conceder_direto(administrador, cenario.cargos_x['administrador'], cenario.x)
    assert pode_decidir_erro_grave_e_tolerancia(administrador, 999_999_999) is False


def test_empresa_arquivada_nega_ate_o_administrador(cenario, fabrica_pessoa, conceder_direto, plataforma):
    # Caminho infeliz: escopo arquivado (003 R11) nega a decisão, como em `pode()`.
    administrador = fabrica_pessoa('Administradora')
    conceder_direto(administrador, cenario.cargos_x['administrador'], cenario.x)
    arquivar(plataforma, Empresa.objects.get(pk=cenario.x.pk))
    assert pode_decidir_erro_grave_e_tolerancia(administrador, cenario.x.pk) is False


def test_administrador_da_plataforma_sem_vinculo_decide_erro_grave_e_tolerancia(cenario, plataforma):
    # Decisão do mantenedor (2026-12-08): a plataforma decide, mesmo sem vínculo na empresa (mesmo critério de `pode()`).
    assert plataforma.administrador_plataforma is True
    assert pode_decidir_erro_grave_e_tolerancia(plataforma, cenario.x.pk) is True


def test_plataforma_em_empresa_arquivada_nao_decide(cenario, plataforma):
    # Caminho infeliz: escopo arquivado nega à plataforma também (003 R11, como em `pode()`).
    arquivar(plataforma, Empresa.objects.get(pk=cenario.x.pk))
    assert pode_decidir_erro_grave_e_tolerancia(plataforma, cenario.x.pk) is False
