# Spec 014 T1.4 (R9): ações `criar_estudo` (alvo Fazenda) e `gerenciar_tipo_estudo` (alvo Empresa), no mesmo molde da 0013.
#
# A carga liga as duas ações a todo cargo de base Administrador, por base e nunca por nome ou ordem. Nenhum outro cargo de
# base as recebe. As ações são delegáveis (no catálogo). A ida só acrescenta linhas (`ignore_conflicts` refaz sem erro); a
# volta é noop, como nas outras cargas, para o guard de compatibilidade (comum/compat_migracao.py) não reprovar a carga inversa.

from django.db import migrations

# Cópia congelada (como nas outras migrações de permissao).
ACOES = [
    ('criar_estudo', 'Criar estudo na fazenda', True),
    ('gerenciar_tipo_estudo', 'Gerenciar tipos de estudo e camadas esperadas da empresa', True),
]


def carregar_acoes_estudo(apps, schema_editor):
    modelo_permissao = apps.get_model('permissao', 'Permissao')
    modelo_permissao.objects.bulk_create(
        (modelo_permissao(codigo=c, descricao=d, delegavel=g) for c, d, g in ACOES), ignore_conflicts=True,
    )
    modelo_cargo = apps.get_model('permissao', 'Cargo')
    modelo_cargo_permissao = apps.get_model('permissao', 'CargoPermissao')
    cargos = modelo_cargo.objects.filter(base='administrador')
    modelo_cargo_permissao.objects.bulk_create(
        (modelo_cargo_permissao(cargo=cargo, permissao_id=codigo) for cargo in cargos for codigo, _, _ in ACOES),
        ignore_conflicts=True,
    )


class Migration(migrations.Migration):

    dependencies = [
        ('permissao', '0013_ver_atividade'),
    ]

    operations = [
        migrations.RunPython(carregar_acoes_estudo, migrations.RunPython.noop),
    ]
