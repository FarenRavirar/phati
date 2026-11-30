"""Envio com nome do arquivo, nome da camada e tipo (spec 012 T7.0, R24, Q22). Aditiva: colunas nulas, sem reescrita de linha.

Envio anterior fica com os três campos nulos. A reversão tira as CHECKs e as colunas; o papel app herda o grant pela tabela.
"""

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('catalogo', '0001_initial'),
    ]

    operations = [
        migrations.AddField(
            model_name='enviocamada',
            name='nome_original',
            field=models.CharField(max_length=255, null=True),
        ),
        migrations.AddField(
            model_name='enviocamada',
            name='nome_camada',
            field=models.CharField(max_length=200, null=True),
        ),
        migrations.AddField(
            model_name='enviocamada',
            name='tipo',
            field=models.CharField(choices=[('Divisão', 'Divisão'), ('Ambiental', 'Ambiental'), ('Infraestrutura', 'Infraestrutura')], max_length=20, null=True),
        ),
        migrations.AddConstraint(
            model_name='enviocamada',
            constraint=models.CheckConstraint(condition=models.Q(('nome_original__isnull', True), ('nome_original__regex', '[^[:space:]]'), _connector='OR'), name='envio_camada_nome_original_nao_vazio'),
        ),
        migrations.AddConstraint(
            model_name='enviocamada',
            constraint=models.CheckConstraint(condition=models.Q(('nome_camada__isnull', True), ('nome_camada__regex', '[^[:space:]]'), _connector='OR'), name='envio_camada_nome_camada_nao_vazio'),
        ),
        migrations.AddConstraint(
            model_name='enviocamada',
            constraint=models.CheckConstraint(condition=models.Q(('tipo__isnull', True), ('tipo__in', ['Divisão', 'Ambiental', 'Infraestrutura']), _connector='OR'), name='envio_camada_tipo_valido'),
        ),
    ]
