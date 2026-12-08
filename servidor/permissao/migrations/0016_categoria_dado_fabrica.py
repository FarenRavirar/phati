# Spec 016, decisão de 2026-12-08 ("Tela + uma de fábrica"): categoria de dado com arquivamento, ação
# `gerenciar_categoria_dado` e categoria de fábrica `Geral` em toda empresa.
#
# Migração ADITIVA (spec 009 R4 e R5): só acrescenta colunas nulas, restrições que as linhas atuais já cumprem, linhas de
# catálogo e de carga, e políticas RLS permissivas (`escrita_categoria_*`), que somam às de `escopo` sem tirar nenhuma.
# A carga de `Geral` é `get_or_create` por nome: roda de novo sem duplicar, e não toca em categoria que a empresa já tem.
# A volta é noop para a carga e remove só as políticas e os grants que esta migração criou.

from django.conf import settings
from django.db import migrations, models
from django.db.models import Q

ACAO = ('gerenciar_categoria_dado', 'Criar, renomear e arquivar categoria de dado da empresa', True)
# Categoria de fábrica: o mecanismo aceita mais de uma (a 017 prevê "Dado pessoal"); esta carga leva só a `Geral`.
CATEGORIAS_DE_FABRICA = ('Geral',)
COLUNAS_MUTAVEIS = ('nome', 'arquivada_em', 'arquivada_por_id', 'arquivamento')
ACOES = [ACAO]  # lido por `permissao/testes/suporte.py` para recriar o catálogo nos testes


def carregar_gerenciar_categoria_dado(apps, schema_editor):
    modelo_permissao = apps.get_model('permissao', 'Permissao')
    modelo_permissao.objects.bulk_create(
        [modelo_permissao(codigo=ACAO[0], descricao=ACAO[1], delegavel=ACAO[2])], ignore_conflicts=True,
    )
    modelo_cargo = apps.get_model('permissao', 'Cargo')
    modelo_cargo_permissao = apps.get_model('permissao', 'CargoPermissao')
    ids = modelo_cargo.objects.filter(Q(base='administrador')).values_list('pk', flat=True)
    modelo_cargo_permissao.objects.bulk_create(
        (modelo_cargo_permissao(cargo_id=cargo_id, permissao_id=ACAO[0]) for cargo_id in ids), ignore_conflicts=True,
    )


def carregar_categorias_de_fabrica(apps, schema_editor):
    modelo_empresa = apps.get_model('territorio', 'Empresa')
    modelo_categoria = apps.get_model('permissao', 'CategoriaDado')
    for empresa in modelo_empresa.objects.all():
        for nome in CATEGORIAS_DE_FABRICA:
            modelo_categoria.objects.get_or_create(empresa=empresa, nome=nome)


def _politicas_de_escrita(schema_editor):
    # Restritiva (AND com `escopo`): a escrita de categoria de dado passa só com a variável assinada de 0007
    # (`app_categoria_empresas()`), não com o escopo de empresa, que a política `escopo` sozinha deixaria gravar.
    # Não é estreitamento de dado: categoria_dado não tinha escrita pelo papel `app` antes desta migração.
    app = schema_editor.quote_name(settings.DATABASES['app']['USER'])
    escrita = "empresa_id = ANY (coalesce(app_categoria_empresas(), '{}'))"
    tabela = 'categoria_dado'
    schema_editor.execute(f'CREATE POLICY escrita_categoria_insert ON {tabela} AS RESTRICTIVE FOR INSERT WITH CHECK ({escrita})')
    schema_editor.execute(
        f'CREATE POLICY escrita_categoria_update ON {tabela} AS RESTRICTIVE FOR UPDATE USING ({escrita}) WITH CHECK ({escrita})'
    )
    schema_editor.execute(f'GRANT INSERT ON {tabela} TO {app}')
    schema_editor.execute(f'GRANT UPDATE ({", ".join(COLUNAS_MUTAVEIS)}) ON {tabela} TO {app}')


def criar_politicas_de_escrita(apps, schema_editor):
    _politicas_de_escrita(schema_editor)


def remover_politicas_de_escrita(apps, schema_editor):
    app = schema_editor.quote_name(settings.DATABASES['app']['USER'])
    schema_editor.execute('DROP POLICY IF EXISTS escrita_categoria_update ON categoria_dado')
    schema_editor.execute('DROP POLICY IF EXISTS escrita_categoria_insert ON categoria_dado')
    schema_editor.execute(f'REVOKE UPDATE ({", ".join(COLUNAS_MUTAVEIS)}) ON categoria_dado FROM {app}')
    schema_editor.execute(f'REVOKE INSERT ON categoria_dado FROM {app}')


class Migration(migrations.Migration):

    dependencies = [
        ('permissao', '0015_ver_revisao_em_analise'),
        ('territorio', '0008_fase_fazendas'),
        ('catalogo', '0007_revisao_estudo'),
    ]

    operations = [
        migrations.AddField(model_name='categoriadado', name='arquivada_em',
                            field=models.DateTimeField(null=True, blank=True)),
        migrations.AddField(model_name='categoriadado', name='arquivada_por_id',
                            field=models.PositiveBigIntegerField(null=True, blank=True)),
        migrations.AddField(model_name='categoriadado', name='arquivamento',
                            field=models.UUIDField(null=True, blank=True)),
        migrations.AddConstraint(
            model_name='categoriadado',
            constraint=models.CheckConstraint(
                condition=(Q(arquivada_em__isnull=True, arquivada_por_id__isnull=True, arquivamento__isnull=True)
                           | Q(arquivada_em__isnull=False, arquivada_por_id__isnull=False, arquivamento__isnull=False)),
                name='categoria_dado_arquivamento_coerente'),
        ),
        migrations.AddConstraint(
            model_name='categoriadado',
            constraint=models.CheckConstraint(condition=Q(nome__regex=r'\S'), name='categoria_dado_nome_nao_vazio'),
        ),
        migrations.RunPython(carregar_gerenciar_categoria_dado, migrations.RunPython.noop),
        migrations.RunPython(criar_politicas_de_escrita, remover_politicas_de_escrita),
        migrations.RunPython(carregar_categorias_de_fabrica, migrations.RunPython.noop),
    ]
