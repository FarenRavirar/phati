"""Envio por contexto: o tipo sai do estado, entram o estudo e a camada esperada (spec 014, T2.1; R7).

O campo `tipo` (spec 012, Q22) sai só do estado do Django: a coluna física (nula) e a CHECK `envio_camada_tipo_valido`
ficam no banco, para a versão anterior seguir lendo e gravando (expand-only, spec 009 R4). A coluna sai em migração
posterior, quando nenhuma pilha a usar. As duas FKs novas são nulas (envio solto continua), com `PROTECT`, e ganham chave
composta no molde da 0001/0003 (D115): estudo e camada esperada não podem ser de outra empresa/fazenda que a do envio.
A reversão tira as chaves compostas antes de o Django derrubar as colunas novas; a volta do estado não recria o `tipo`
no banco, porque ele já existe.
"""

import django.db.models.deletion
from django.db import migrations, models


def _chaves_compostas(apps, schema_editor):
    schema_editor.execute(
        'ALTER TABLE catalogo_envio_camada ADD CONSTRAINT envio_estudo_da_fazenda '
        'FOREIGN KEY (estudo_id, empresa_id, fazenda_id) REFERENCES catalogo_estudo (id, empresa_id, fazenda_id)'
    )
    schema_editor.execute(
        'ALTER TABLE catalogo_envio_camada ADD CONSTRAINT envio_camada_esperada_da_empresa '
        'FOREIGN KEY (camada_esperada_id, empresa_id) REFERENCES catalogo_camada_esperada (id, empresa_id)'
    )


def _desfazer_chaves_compostas(apps, schema_editor):
    schema_editor.execute('ALTER TABLE catalogo_envio_camada DROP CONSTRAINT envio_camada_esperada_da_empresa')
    schema_editor.execute('ALTER TABLE catalogo_envio_camada DROP CONSTRAINT envio_estudo_da_fazenda')


class Migration(migrations.Migration):

    dependencies = [
        ('catalogo', '0004_modelo_acervo'),
    ]

    operations = [
        migrations.SeparateDatabaseAndState(
            state_operations=[
                migrations.RemoveConstraint(
                    model_name='enviocamada',
                    name='envio_camada_tipo_valido',
                ),
                migrations.RemoveField(
                    model_name='enviocamada',
                    name='tipo',
                ),
            ],
        ),
        migrations.AddField(
            model_name='enviocamada',
            name='estudo',
            field=models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+',
                                    to='catalogo.estudo'),
        ),
        migrations.AddField(
            model_name='enviocamada',
            name='camada_esperada',
            field=models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+',
                                    to='catalogo.camadaesperada'),
        ),
        migrations.RunPython(_chaves_compostas, _desfazer_chaves_compostas),
    ]
