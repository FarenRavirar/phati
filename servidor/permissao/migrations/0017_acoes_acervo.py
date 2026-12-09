# Spec 017, T05.7 (fase 0.5; R43, R52, decisões 19, 27 e 28; C4). Aditiva: só linhas de catálogo e de carga, sem coluna
# nova nem remoção. Entram as seis ações novas do acervo, concedidas à base administrador (decisão 27), e
# `ver_resultado_conferencia` também ao cargo Curador de fábrica (P-B, decisão 19). Sem `aceitar_excecao_erro_grave` e sem
# `aceitar_excecao_regra`: o erro grave é checagem por base `administrador` (C4), não ação concedível.
# A categoria "Dado pessoal" (decisão 28) vai para as empresas que já existem; as novas a recebem em
# `permissao.categorias_dado.CATEGORIAS_DE_FABRICA`. Carga com get_or_create: roda de novo sem duplicar.
# `delegavel` é falso: o Administrador concede (`permissao/delegacao.py:3-6`).
# Número: a 0016 está no deploy (`git cat-file -e 25c2bfe...:servidor/permissao/migrations/0016_categoria_dado_fabrica.py`
# rc 0), então esta é nova e não edita a deployada (migracao-aditiva).

from django.db import migrations, models
from django.db.models import Q

NOME_CATEGORIA_PESSOAL = 'Dado pessoal'
CHAVE_CATEGORIA_PESSOAL = 'pessoal'  # cópia de `permissao.categorias_dado`: a migração não importa código do app
ACOES = [
    ('gerenciar_esquema_atributo', 'Gerenciar o esquema de atributos da camada esperada', False),
    ('gerenciar_regras_acervo', 'Gerenciar os padrões pessoais de classificação do catálogo', False),
    ('gerenciar_quadro_areas', 'Digitar e importar o quadro de áreas do estudo', False),
    ('registrar_certificacao', 'Registrar certificação fundiária e cruzamento SIGEF ou CAR', False),
    ('definir_restricao_atributo', 'Definir categoria de dado e rótulo do mapa de um atributo', False),
    ('ver_resultado_conferencia', 'Ver o resultado de conferência de regras do estudo', False),
]
ACAO_DO_CURADOR = 'ver_resultado_conferencia'


def carregar_acoes_do_acervo(apps, schema_editor):
    modelo_permissao = apps.get_model('permissao', 'Permissao')
    modelo_permissao.objects.bulk_create(
        [modelo_permissao(codigo=codigo, descricao=descricao, delegavel=delegavel) for codigo, descricao, delegavel in ACOES],
        ignore_conflicts=True,
    )
    modelo_cargo = apps.get_model('permissao', 'Cargo')
    modelo_cargo_permissao = apps.get_model('permissao', 'CargoPermissao')
    ids_administrador = list(modelo_cargo.objects.filter(base='administrador').values_list('pk', flat=True))
    modelo_cargo_permissao.objects.bulk_create(
        (modelo_cargo_permissao(cargo_id=cargo_id, permissao_id=codigo)
         for cargo_id in ids_administrador for codigo, _descricao, _delegavel in ACOES),
        ignore_conflicts=True,
    )
    # Só o Curador de fábrica (`de_base`): cargo personalizado de base curador não ganha a ação por herança de base.
    ids_curador = list(modelo_cargo.objects.filter(base='curador', de_base=True).values_list('pk', flat=True))
    modelo_cargo_permissao.objects.bulk_create(
        (modelo_cargo_permissao(cargo_id=cargo_id, permissao_id=ACAO_DO_CURADOR) for cargo_id in ids_curador),
        ignore_conflicts=True,
    )


def carregar_categoria_pessoal(apps, schema_editor):
    # Identidade pela chave (PR 149 P2): a categoria já criada com o nome antigo ganha a chave, e uma nova não duplica.
    modelo_empresa = apps.get_model('territorio', 'Empresa')
    modelo_categoria = apps.get_model('permissao', 'CategoriaDado')
    for empresa in modelo_empresa.objects.all():
        if modelo_categoria.objects.filter(empresa=empresa, chave=CHAVE_CATEGORIA_PESSOAL).exists():
            continue
        categoria, _criada = modelo_categoria.objects.get_or_create(
            empresa=empresa, nome=NOME_CATEGORIA_PESSOAL, defaults={'chave': CHAVE_CATEGORIA_PESSOAL},
        )
        if categoria.chave is None:
            modelo_categoria.objects.filter(pk=categoria.pk).update(chave=CHAVE_CATEGORIA_PESSOAL)


class Migration(migrations.Migration):

    dependencies = [
        ('permissao', '0016_categoria_dado_fabrica'),
        ('territorio', '0008_fase_fazendas'),
    ]

    operations = [
        migrations.RunPython(carregar_acoes_do_acervo, migrations.RunPython.noop),
        migrations.AddField(
            model_name='categoriadado',
            name='chave',
            field=models.CharField(blank=True, max_length=40, null=True),
        ),
        migrations.AddConstraint(
            model_name='categoriadado',
            constraint=models.UniqueConstraint(condition=Q(chave__isnull=False), fields=('empresa', 'chave'),
                                               name='categoria_dado_chave_unica_por_empresa'),
        ),
        migrations.RunPython(carregar_categoria_pessoal, migrations.RunPython.noop),
    ]

