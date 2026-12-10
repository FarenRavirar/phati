"""Checagem de erro grave e tolerância (spec 017, T05.4; R9, R12, R18, R43; C4; A26). Dado sintético.

Decisões do mantenedor: 2026-12-08, plataforma e base administrador decidem erro grave e tolerância; 2026-12-10, quem tem
`tornar_revisao_vigente` decide erro grave na fazenda da revisão; tolerância e severidade da regra da empresa, só com a
concessão na empresa inteira (correção do mantenedor, mesmo dia: escopo de fazenda, inclusive de Administrador de fazenda,
não altera regra da empresa).
"""

from django.contrib.auth.models import AnonymousUser

from catalogo.regras import pode_decidir_erro_grave_e_tolerancia
from permissao.models import Cargo, CargoPermissao, Permissao
from permissao.pode import esquecer
from territorio.cadastro import arquivar
from territorio.models import Empresa

APROVACAO = 'tornar_revisao_vigente'


def _cargo_com_acoes(empresa, base, nome, *, excluir=()):
    """Cargo personalizado de `base` com todas as ações do catálogo, menos as de `excluir`."""
    cargo = Cargo.objects.create(empresa=empresa, nome=nome, base=base, de_base=False)
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=cargo, permissao_id=codigo)
        for codigo in Permissao.objects.values_list('codigo', flat=True) if codigo not in excluir
    )
    return cargo


def _cargo_so_aprovacao(empresa):
    """Perfil de aprovação cartográfica: base curador com só `tornar_revisao_vigente` (sem as demais ações)."""
    cargo = Cargo.objects.create(empresa=empresa, nome='Aprovação cartográfica', base='curador', de_base=False)
    CargoPermissao.objects.create(cargo=cargo, permissao_id=APROVACAO)
    return cargo


def test_administrador_da_empresa_inteira_decide_erro_grave_e_tolerancia(cenario, fabrica_pessoa, conceder_direto):
    administrador = fabrica_pessoa('Administradora')
    conceder_direto(administrador, cenario.cargos_x['administrador'], cenario.x)
    assert pode_decidir_erro_grave_e_tolerancia(administrador, cenario.x.pk) is True


def test_perfil_de_aprovacao_decide_erro_grave_na_fazenda(cenario, fabrica_pessoa, conceder_direto):
    # Positivo (decisão do mantenedor, 2026-12-10): quem tem `tornar_revisao_vigente` na fazenda decide o erro grave dela.
    aprovadora = fabrica_pessoa('Aprovadora cartográfica')
    conceder_direto(aprovadora, _cargo_so_aprovacao(cenario.x), cenario.f1)
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk, cenario.f1.pk) is True


def test_perfil_de_aprovacao_nao_decide_em_outra_fazenda(cenario, fabrica_pessoa, conceder_direto):
    # Negativo: a aprovação vale na fazenda concedida; a outra fazenda da mesma empresa fica negada.
    aprovadora = fabrica_pessoa('Aprovadora só da f1')
    conceder_direto(aprovadora, _cargo_so_aprovacao(cenario.x), cenario.f1)
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk, cenario.f2.pk) is False


def test_perfil_de_aprovacao_da_empresa_inteira_decide_tolerancia(cenario, fabrica_pessoa, conceder_direto):
    # Positivo (correção do mantenedor, 2026-12-10): concessão de `tornar_revisao_vigente` na empresa inteira decide tolerância
    # e severidade da regra da empresa (sem fazenda informada).
    aprovadora = fabrica_pessoa('Aprovadora da empresa')
    conceder_direto(aprovadora, _cargo_so_aprovacao(cenario.x), cenario.x)
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk) is True


def test_perfil_de_aprovacao_so_de_fazenda_nao_decide_tolerancia(cenario, fabrica_pessoa, conceder_direto):
    # Negativo (correção do mantenedor, 2026-12-10): escopo só de fazenda age só na própria fazenda; a regra é da empresa.
    aprovadora = fabrica_pessoa('Aprovadora só de fazenda')
    conceder_direto(aprovadora, _cargo_so_aprovacao(cenario.x), cenario.f1)
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk) is False
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk, cenario.f1.pk) is True  # erro grave da f1 segue valendo


def test_perfil_de_aprovacao_de_outra_empresa_nao_decide_tolerancia(cenario, fabrica_pessoa, conceder_direto):
    # Negativo: concessão só em fazenda da empresa Y não dá tolerância na empresa X, nem sem fazenda.
    aprovadora = fabrica_pessoa('Aprovadora de outra empresa')
    conceder_direto(aprovadora, _cargo_so_aprovacao(cenario.y), cenario.fy)
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk) is False


def test_perfil_de_aprovacao_so_em_subarea_nao_decide_tolerancia(cenario, fabrica_pessoa, conceder_direto):
    # Negativo: sub-área não é fazenda inteira; a checagem por fazenda também a recusa (`pode()`).
    aprovadora = fabrica_pessoa('Aprovadora de sub-área')
    conceder_direto(aprovadora, _cargo_so_aprovacao(cenario.x), cenario.g1)
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk) is False
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk, cenario.f1.pk) is False


def test_perfil_de_aprovacao_da_empresa_arquivada_nao_decide_tolerancia(cenario, fabrica_pessoa, conceder_direto, plataforma):
    # Caminho infeliz: com a empresa inteira arquivada, nem a concessão da empresa decide tolerância (003 R11).
    aprovadora = fabrica_pessoa('Aprovadora de empresa arquivada')
    conceder_direto(aprovadora, _cargo_so_aprovacao(cenario.x), cenario.x)
    arquivar(plataforma, Empresa.objects.get(pk=cenario.x.pk))
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk) is False


def test_perfil_de_aprovacao_revogado_volta_a_negar(cenario, fabrica_pessoa, conceder_direto):
    # Mutação: sem a permissão no cargo, a mesma pessoa e a mesma fazenda voltam a ser negadas.
    cargo = _cargo_so_aprovacao(cenario.x)
    aprovadora = fabrica_pessoa('Aprovadora revogada')
    conceder_direto(aprovadora, cargo, cenario.f1)
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk, cenario.f1.pk) is True
    CargoPermissao.objects.filter(cargo=cargo, permissao_id=APROVACAO).delete()
    esquecer(aprovadora)  # memória de permissão por objeto: relê a concessão, como `revisao._conferir_permissao`
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk, cenario.f1.pk) is False


def test_curador_com_todas_as_acoes_menos_aprovacao_nao_decide(cenario, fabrica_pessoa, conceder_direto):
    # Negativo (A26, C4): base curador com todas as ações da empresa, sem `tornar_revisao_vigente`, continua sem erro grave.
    curadora = fabrica_pessoa('Curadora sem aprovação')
    cargo = _cargo_com_acoes(cenario.x, 'curador', 'Curadora sem aprovação', excluir=(APROVACAO,))
    conceder_direto(curadora, cargo, cenario.x)
    assert pode_decidir_erro_grave_e_tolerancia(curadora, cenario.x.pk, cenario.f1.pk) is False
    assert pode_decidir_erro_grave_e_tolerancia(curadora, cenario.x.pk) is False


def test_curador_com_todas_as_acoes_inclusive_aprovacao_decide_na_fazenda(cenario, fabrica_pessoa, conceder_direto):
    # Positivo: a checagem é pela permissão efetiva, não pelo nome do cargo; cargo com `tornar_revisao_vigente` decide.
    curadora = fabrica_pessoa('Curadora com aprovação')
    conceder_direto(curadora, _cargo_com_acoes(cenario.x, 'curador', 'Curadora com tudo'), cenario.x)
    assert pode_decidir_erro_grave_e_tolerancia(curadora, cenario.x.pk, cenario.f1.pk) is True


def test_administrador_so_de_fazenda_nao_decide_tolerancia_da_empresa(cenario, fabrica_pessoa, conceder_direto):
    # Negativo (correção do mantenedor, 2026-12-10): Administrador de uma fazenda age só nela; não altera regra da empresa.
    # Na própria fazenda, decide erro grave (revisão); na outra, não.
    administrador_da_fazenda = fabrica_pessoa('Administrador da fazenda')
    conceder_direto(administrador_da_fazenda, cenario.cargos_x['administrador'], cenario.f1)
    assert pode_decidir_erro_grave_e_tolerancia(administrador_da_fazenda, cenario.x.pk) is False
    assert pode_decidir_erro_grave_e_tolerancia(administrador_da_fazenda, cenario.x.pk, cenario.f1.pk) is True
    assert pode_decidir_erro_grave_e_tolerancia(administrador_da_fazenda, cenario.x.pk, cenario.f2.pk) is False


def test_tecnico_e_usuario_nao_decidem(cenario, fabrica_pessoa, conceder_direto):
    for base in ('tecnico', 'usuario'):
        pessoa = fabrica_pessoa(f'Sem decisão {base}')
        conceder_direto(pessoa, cenario.cargos_x[base], cenario.x)
        assert pode_decidir_erro_grave_e_tolerancia(pessoa, cenario.x.pk) is False, base
        assert pode_decidir_erro_grave_e_tolerancia(pessoa, cenario.x.pk, cenario.f1.pk) is False, base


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


def test_perfil_de_aprovacao_em_empresa_arquivada_nao_decide(cenario, fabrica_pessoa, conceder_direto, plataforma):
    # Caminho infeliz: o perfil de aprovação também cai com o arquivamento da empresa.
    aprovadora = fabrica_pessoa('Aprovadora arquivada')
    conceder_direto(aprovadora, _cargo_so_aprovacao(cenario.x), cenario.f1)
    arquivar(plataforma, Empresa.objects.get(pk=cenario.x.pk))
    assert pode_decidir_erro_grave_e_tolerancia(aprovadora, cenario.x.pk, cenario.f1.pk) is False


def test_administrador_da_plataforma_sem_vinculo_decide_erro_grave_e_tolerancia(cenario, plataforma):
    # Decisão do mantenedor (2026-12-08): a plataforma decide, mesmo sem vínculo na empresa (mesmo critério de `pode()`).
    assert plataforma.administrador_plataforma is True
    assert pode_decidir_erro_grave_e_tolerancia(plataforma, cenario.x.pk) is True


def test_plataforma_em_empresa_arquivada_nao_decide(cenario, plataforma):
    # Caminho infeliz: escopo arquivado nega à plataforma também (003 R11, como em `pode()`).
    arquivar(plataforma, Empresa.objects.get(pk=cenario.x.pk))
    assert pode_decidir_erro_grave_e_tolerancia(plataforma, cenario.x.pk) is False
