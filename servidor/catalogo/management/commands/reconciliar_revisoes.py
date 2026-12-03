"""Reconcilia versões gravadas pela pilha antiga com a revisão de trabalho (spec 015, R19, A17).

Roda com `--operador` da plataforma e o papel `app`, no contexto de plataforma do operador. Trata só versões com
`revisao_de_entrada` nula. A versão mais recente de cada camada vira item da revisão em análise só se for mais nova que
a versão do item atual (ou se a camada não tem item); as demais só recebem `revisao_de_entrada`. Nunca altera revisão
decidida: a revisão usada é a em análise, criada vazia (ou a partir da vigente) quando não existe. Estudo arquivado é
reparado do mesmo jeito: é manutenção do sistema, não edição de pessoa.
"""

from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from catalogo.models import Estudo, ItemRevisao, RevisaoEstudo, VersaoCamada
from identidade.models import Pessoa
from permissao.pode import com_permissao


def _trabalho(estudo, operador):
    """A revisão em análise do estudo; se não existe, cria uma e herda os itens da vigente."""
    revisao = RevisaoEstudo.objects.filter(estudo_id=estudo.pk, estado='em_analise').first()
    if revisao is not None:
        return revisao
    vigente = RevisaoEstudo.objects.filter(estudo_id=estudo.pk, estado='vigente').first()
    ultimo = RevisaoEstudo.objects.filter(estudo_id=estudo.pk).order_by('-numero').values_list('numero', flat=True).first()
    revisao = RevisaoEstudo.objects.create(
        empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, estudo_id=estudo.pk,
        numero=(ultimo or 0) + 1, estado='em_analise', base_id=vigente.pk if vigente else None,
        precedente_id=vigente.pk if vigente else None, criada_por=operador, edicao=1,
    )
    if vigente is not None:
        for item in ItemRevisao.objects.filter(revisao=vigente):
            ItemRevisao.objects.create(
                revisao=revisao, camada_id=item.camada_id, versao_id=item.versao_id, estudo_id=item.estudo_id,
                camada_esperada_id=item.camada_esperada_id, empresa_id=item.empresa_id, fazenda_id=item.fazenda_id,
                coluna_no=item.coluna_no, coluna_cultura=item.coluna_cultura, limite=item.limite,
            )
    return revisao


def _reconciliar(estudo, operador):
    legadas = list(
        VersaoCamada.objects.filter(camada__estudo_id=estudo.pk, revisao_de_entrada__isnull=True)
        .select_related('camada')
        .order_by('-numero', '-pk')
    )
    if not legadas:
        return 0
    revisao = _trabalho(estudo, operador)
    # A versão mais recente de cada camada; as demais só recebem a entrada.
    mais_nova = {}
    for versao in legadas:
        mais_nova.setdefault(versao.camada_id, versao)
    itens = {item.camada_id: item for item in ItemRevisao.objects.filter(revisao=revisao).select_related('versao')}
    for camada_id, versao in mais_nova.items():
        atual = itens.get(camada_id)
        if atual is not None and versao.numero <= atual.versao.numero:
            continue
        camada = versao.camada
        if atual is not None:
            atual.delete()
        # Uma divisão e uma camada esperada por revisão: só marca se o lugar estiver livre. A coluna vazia não é divisão.
        ja_tem_divisao = ItemRevisao.objects.filter(revisao=revisao).exclude(coluna_no='').exclude(camada_id=camada_id).exists()
        # Mesma regra da carga da 0007: a coluna legada não tinha CHECK, então vazio ou só espaço vira '' (nunca NULL),
        # a única representação de "não informado" no item (R14, R15; `item_coluna_no_nao_vazia`).
        coluna_no = (
            camada.coluna_no
            if camada.coluna_no is not None and camada.coluna_no.strip() and not ja_tem_divisao
            else ''
        )
        ja_tem_esperada = (
            camada.camada_esperada_id is not None
            and ItemRevisao.objects.filter(revisao=revisao, camada_esperada_id=camada.camada_esperada_id).exclude(camada_id=camada_id).exists()
        )
        ItemRevisao.objects.create(
            revisao=revisao, camada_id=camada_id, versao_id=versao.pk, estudo_id=estudo.pk,
            camada_esperada_id=None if ja_tem_esperada else camada.camada_esperada_id,
            empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
            coluna_no=coluna_no, coluna_cultura='', limite=False,
        )
    VersaoCamada.objects.filter(pk__in=[versao.pk for versao in legadas]).update(
        revisao_de_entrada=revisao, estudo_id=estudo.pk
    )
    return len(legadas)


class Command(BaseCommand):
    help = 'Reconcilia versões da pilha antiga com a revisão de trabalho. Rodar com --operador da plataforma.'

    def add_arguments(self, parser):
        parser.add_argument('--operador', type=int, required=True, help='id da pessoa que executa (Administrador da plataforma)')

    def handle(self, *args, operador, **opcoes):
        try:
            quem = Pessoa.objects.get(pk=operador)
        except Pessoa.DoesNotExist as erro:
            raise CommandError('operador não encontrado') from erro
        if not quem.administrador_plataforma:
            raise CommandError('operador não é Administrador da plataforma')
        with com_permissao(quem):
            estudo_ids = list(
                VersaoCamada.objects.filter(revisao_de_entrada__isnull=True)
                .order_by().values_list('camada__estudo_id', flat=True).distinct()
            )
        total = 0
        for estudo_id in estudo_ids:
            with com_permissao(quem), transaction.atomic():
                estudo = Estudo.objects.select_for_update().get(pk=estudo_id)
                total += _reconciliar(estudo, quem)
        self.stdout.write(f'{total} versão(ões) reconciliada(s)')
