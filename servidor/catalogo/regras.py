"""Regras do acervo: checagem de erro grave, tolerância e severidade (spec 017, T05.4; R9, R12, R18, R43; C4; A26).

Decidem erro grave e alteram tolerância ou severidade o Administrador da plataforma e a base `administrador` do vínculo com a
empresa inteira (decisão do mantenedor, 2026-12-08). Não é ação
concedível: nenhum cargo recebe essa decisão por permissão, nem o Curador personalizado com todas as ações (C4, decisão 27).
Molde: `permissao/cargo.py` (`_pode_gerenciar`), com a checagem de base no vínculo e não no nome do cargo (AGENTS §Código).
Rotas de regra (T2.1b, T2.8) chamam esta função; até lá só o serviço existe.
"""

from permissao.pode import escopo_arquivado, memoria_de
from territorio.models import Empresa


def pode_decidir_erro_grave_e_tolerancia(pessoa, empresa_id):
    """True se `pessoa` é o Administrador da plataforma (mesmo critério de `pode()`, decisão do mantenedor 2026-12-08) ou tem
    vínculo de base `administrador` com a empresa inteira (sem fazenda nem sub-área), ativo.

    Sem identidade, empresa inexistente ou arquivada: False, inclusive para a plataforma (003 R11, como em `pode()`).
    Cargo personalizado e Curador seguem negados (C4).
    """
    if pessoa is None or not pessoa.is_authenticated:
        return False
    empresa = Empresa.objects.filter(pk=empresa_id).first()
    if empresa is None or escopo_arquivado(empresa):
        return False
    if pessoa.administrador_plataforma:
        return True
    return any(
        vinculo.base == 'administrador'
        and vinculo.concessao.empresa_id == empresa_id
        and vinculo.concessao.fazenda_id is None
        and vinculo.concessao.sub_area_id is None
        for vinculo in memoria_de(pessoa).vinculos
    )
