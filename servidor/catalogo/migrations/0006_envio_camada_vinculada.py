"""Camada publicada no link do checklist (spec 014, R7).

A linha "Publicada" leva a identidade pública da camada até o envio; a confirmação relê a camada e o vínculo. A FK é
nula (envio solto e link antigo continuam) e ganha chave composta no molde da 0001/0005 (D115): a camada do envio não
pode ser de outra empresa/fazenda. A reversão tira a chave antes de o Django derrubar a coluna.
"""

import django.db.models.deletion
from django.db import migrations, models


def _chave_composta(apps, schema_editor):
    schema_editor.execute(
        'ALTER TABLE catalogo_envio_camada ADD CONSTRAINT envio_camada_da_camada '
        'FOREIGN KEY (camada_id, empresa_id, fazenda_id) REFERENCES catalogo_camada (id, empresa_id, fazenda_id)'
    )


def _desfazer_chave_composta(apps, schema_editor):
    schema_editor.execute('ALTER TABLE catalogo_envio_camada DROP CONSTRAINT envio_camada_da_camada')


class Migration(migrations.Migration):

    dependencies = [
        ('catalogo', '0005_envio_estudo_camada_esperada'),
    ]

    operations = [
        migrations.AddField(
            model_name='enviocamada',
            name='camada',
            field=models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+',
                                    to='catalogo.camada'),
        ),
        migrations.RunPython(_chave_composta, _desfazer_chave_composta),
    ]
