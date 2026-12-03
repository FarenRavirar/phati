# Spec 015, T1.4 (R18, R21, A22): ação `ver_revisao_em_analise`, delegável e de leitura.
#
# A carga liga a ação a todo cargo de base Administrador, a todo cargo-base Curador marcado (`de_base=True`) e a todo
# cargo, inclusive personalizado, que já tenha `publicar_camada`, `conferir_revisao_enviada` ou
# `tornar_revisao_vigente`. Técnico e Usuário de base não recebem; cargo personalizado de base Curador sem as três
# também não. A ida só acrescenta linhas (`ignore_conflicts` refaz sem erro); a volta é noop, como nas outras cargas.

from django.db import migrations
from django.db.models import Q

ACOES = [('ver_revisao_em_analise', 'Ver revisão em análise do estudo', True)]
ACOES_QUE_TRAZEM_A_REVISAO = ('publicar_camada', 'conferir_revisao_enviada', 'tornar_revisao_vigente')


def carregar_ver_revisao_em_analise(apps, schema_editor):
    modelo_permissao = apps.get_model('permissao', 'Permissao')
    modelo_permissao.objects.bulk_create(
        (modelo_permissao(codigo=c, descricao=d, delegavel=g) for c, d, g in ACOES), ignore_conflicts=True,
    )
    modelo_cargo = apps.get_model('permissao', 'Cargo')
    modelo_cargo_permissao = apps.get_model('permissao', 'CargoPermissao')
    cargos = modelo_cargo.objects.filter(Q(base='administrador') | Q(base='curador', de_base=True))
    com_revisao = modelo_cargo_permissao.objects.filter(permissao_id__in=ACOES_QUE_TRAZEM_A_REVISAO).values_list('cargo_id', flat=True)
    ids = set(cargos.values_list('pk', flat=True)) | set(com_revisao)
    modelo_cargo_permissao.objects.bulk_create(
        (modelo_cargo_permissao(cargo_id=cargo_id, permissao_id=codigo) for cargo_id in ids for codigo, _, _ in ACOES),
        ignore_conflicts=True,
    )


class Migration(migrations.Migration):

    dependencies = [
        ('permissao', '0014_acoes_estudo'),
    ]

    operations = [
        migrations.RunPython(carregar_ver_revisao_em_analise, migrations.RunPython.noop),
    ]
