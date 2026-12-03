"""Recarrega o catálogo de ações a partir das migrações de `permissao`.

Teste com `transaction=True` faz `flush` no banco e apaga o catálogo que as migrações gravaram; as fixtures
`catalogo`/`catalogo_da_corrida` chamam `recarregar_catalogo` antes de criar empresas, porque os cargos-base
referenciam as permissões por chave estrangeira. A lista é lida do próprio diretório de migrações, sem lista à
mão: uma ação nova entra sozinha e as fixtures não divergem umas das outras (defeito da spec 015).
"""

from importlib import import_module
from pathlib import Path

_DIRETORIO = Path(__file__).resolve().parent.parent / 'migrations'


def migracoes_com_acoes():
    """Nomes das migrações de `permissao` que declaram `ACOES`, em ordem de arquivo (os nomes são numerados)."""
    return [
        nome
        for nome in (
            f'permissao.migrations.{arquivo.stem}'
            for arquivo in sorted(_DIRETORIO.glob('[0-9][0-9][0-9][0-9]_*.py'))
        )
        if getattr(import_module(nome), 'ACOES', None)
    ]


def recarregar_catalogo():
    """Garante no banco toda ação declarada pelas migrações de `permissao` (idempotente)."""
    from permissao.models import Permissao

    for nome in migracoes_com_acoes():
        for codigo, descricao, delegavel in getattr(import_module(nome), 'ACOES', ()):
            Permissao.objects.get_or_create(
                codigo=codigo, defaults={'descricao': descricao, 'delegavel': delegavel}
            )
