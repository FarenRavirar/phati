# Spec 012 T8.2 (R28, Q8): fazenda e sub-área do evento, para a atividade recente filtrar no servidor.
#
# Aditiva e expand-only: duas colunas nulas, sem default, então o INSERT da versão anterior (sem as colunas) segue
# válido e grava NULL. Eventos antigos ficam sem lugar. Sem índice nesta migração: a leitura filtra por empresa, que
# já tem índice (`auditoria_empresa_id`), e aplica o lugar sobre essas linhas.

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('comum', '0003_indices_auditoria'),
    ]

    operations = [
        migrations.AddField(
            model_name='eventoauditoria',
            name='fazenda_id',
            field=models.BigIntegerField(null=True),
        ),
        migrations.AddField(
            model_name='eventoauditoria',
            name='sub_area_id',
            field=models.BigIntegerField(null=True),
        ),
    ]
