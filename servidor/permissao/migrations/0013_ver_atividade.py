# Spec 012 T8.2 (R28, R34, Q8, Q20): ação `ver_atividade`, no mesmo molde da carga de `exportar_dados` (0012).
#
# A carga liga a ação a todo cargo de base Administrador e ao cargo-base Curador marcado (`de_base`), nunca por nome nem
# por ordem. A ação não é delegável no catálogo. Lista de leitura (`ACOES_DE_LEITURA`, em `permissao/pode.py`): vale em
# fazenda arquivada. A ida só acrescenta linhas (`ignore_conflicts` refaz sem erro); a volta é noop, como nas outras
# cargas, para o guard de compatibilidade (comum/compat_migracao.py) não reprovar a carga inversa.

from django.db import migrations
from django.db.models import Q

# Cópia congelada (como nas outras migrações de permissao). Não delegável: só o Administrador e o Curador de base a têm.
ACOES = [('ver_atividade', 'Ver a atividade recente do painel Início (só o Administrador e o Curador de base)', False)]


def carregar_ver_atividade(apps, schema_editor):
    modelo_permissao = apps.get_model('permissao', 'Permissao')
    modelo_permissao.objects.bulk_create(
        (modelo_permissao(codigo=c, descricao=d, delegavel=g) for c, d, g in ACOES), ignore_conflicts=True,
    )
    modelo_cargo = apps.get_model('permissao', 'Cargo')
    modelo_cargo_permissao = apps.get_model('permissao', 'CargoPermissao')
    cargos = modelo_cargo.objects.filter(Q(base='administrador') | Q(base='curador', de_base=True))
    modelo_cargo_permissao.objects.bulk_create(
        (modelo_cargo_permissao(cargo=cargo, permissao_id=codigo) for cargo in cargos for codigo, _, _ in ACOES),
        ignore_conflicts=True,
    )


class Migration(migrations.Migration):

    dependencies = [
        ('permissao', '0012_cargo_de_base'),
    ]

    operations = [
        migrations.RunPython(carregar_ver_atividade, migrations.RunPython.noop),
    ]
