# Spec 015, T1.4 (R18, R21, A22): ação `ver_revisao_em_analise`, delegável e de leitura.
#
# A carga liga a ação a todo cargo de base Administrador, a todo cargo-base Curador marcado (`de_base=True`) e a todo
# cargo, inclusive personalizado, que já tenha `publicar_camada`, `conferir_revisao_enviada` ou
# `tornar_revisao_vigente`. Técnico e Usuário de base não recebem; cargo personalizado de base Curador sem as três
# também não. A ida só acrescenta linhas (`ignore_conflicts` refaz sem erro); a volta é noop, como nas outras cargas.

from django.db import migrations
from django.db.models import Q

ACOES_REVISAO = [('ver_revisao_em_analise', 'Ver revisão em análise do estudo', True)]
ACOES_QUE_TRAZEM_A_REVISAO = ('publicar_camada', 'conferir_revisao_enviada', 'tornar_revisao_vigente')


def carregar_ver_revisao_em_analise(apps, schema_editor):
    modelo_permissao = apps.get_model('permissao', 'Permissao')
    modelo_permissao.objects.bulk_create(
        (modelo_permissao(codigo=c, descricao=d, delegavel=g) for c, d, g in ACOES_REVISAO), ignore_conflicts=True,
    )
    modelo_cargo = apps.get_model('permissao', 'Cargo')
    modelo_cargo_permissao = apps.get_model('permissao', 'CargoPermissao')
    cargos = modelo_cargo.objects.filter(Q(base='administrador') | Q(base='curador', de_base=True))
    com_revisao = modelo_cargo_permissao.objects.filter(permissao_id__in=ACOES_QUE_TRAZEM_A_REVISAO).values_list('cargo_id', flat=True)
    ids = set(cargos.values_list('pk', flat=True)) | set(com_revisao)
    modelo_cargo_permissao.objects.bulk_create(
        (modelo_cargo_permissao(cargo_id=cargo_id, permissao_id=codigo) for cargo_id in ids for codigo, _, _ in ACOES_REVISAO),
        ignore_conflicts=True,
    )


# 016 T2.4 (R7, R21, R24, R26): ações de documento e de armazenamento, no mesmo molde. Não há lista de papéis no código:
# a carga liga cada ação a cargos pela base (`administrador`, `curador` de base) e `ver_armazenamento_plataforma` não
# vai a cargo nenhum (ela está em `ACOES_DA_PLATAFORMA`, `permissao/pode.py`). Ação não delegável não pode ser repassada.
ACOES_DOCUMENTO = [
    ('gerenciar_categoria_documento', 'Criar, editar e arquivar categoria de documento da empresa', True),
    ('eliminar_documento', 'Eliminar documento definitivamente, com justificativa', False),
    ('ajustar_cota_armazenamento', 'Ajustar a cota de armazenamento da fazenda (empresa inteira)', False),
    ('ver_armazenamento_plataforma', 'Ver o armazenamento da conta e de cada empresa (plataforma)', False),
]
# Cargo de base Administrador leva a ação de escrita; o Curador de base leva só a de categoria. Gerenciar categoria
# e eliminar/ajustar cota são escritas: não passam em escopo arquivado (`pode()`).
CARGOS_DA_ACAO = {
    'gerenciar_categoria_documento': lambda: Q(base='administrador') | Q(base='curador', de_base=True),
    'eliminar_documento': lambda: Q(base='administrador'),
    'ajustar_cota_armazenamento': lambda: Q(base='administrador'),
}
# `ACOES` é o que o helper de teste (`permissao/testes/suporte.py`) lê para recriar o catálogo: todas as ações desta
# migração, na ordem de carga. A carga da revisão usa só `ACOES_REVISAO`, para não ligar as de documento a ela.
ACOES = [*ACOES_REVISAO, *ACOES_DOCUMENTO]


def carregar_acoes_documento(apps, schema_editor):
    modelo_permissao = apps.get_model('permissao', 'Permissao')
    modelo_permissao.objects.bulk_create(
        (modelo_permissao(codigo=c, descricao=d, delegavel=g) for c, d, g in ACOES_DOCUMENTO), ignore_conflicts=True,
    )
    modelo_cargo = apps.get_model('permissao', 'Cargo')
    modelo_cargo_permissao = apps.get_model('permissao', 'CargoPermissao')
    for codigo, filtro in CARGOS_DA_ACAO.items():
        ids = modelo_cargo.objects.filter(filtro()).values_list('pk', flat=True)
        modelo_cargo_permissao.objects.bulk_create(
            (modelo_cargo_permissao(cargo_id=cargo_id, permissao_id=codigo) for cargo_id in ids), ignore_conflicts=True,
        )


class Migration(migrations.Migration):

    dependencies = [
        ('permissao', '0014_acoes_estudo'),
    ]

    operations = [
        migrations.RunPython(carregar_ver_revisao_em_analise, migrations.RunPython.noop),
        migrations.RunPython(carregar_acoes_documento, migrations.RunPython.noop),
    ]
