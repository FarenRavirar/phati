"""Transições da revisão de estudo (spec 015, R3 a R8, R15, R17, R22, R25).

Único lugar do domínio que abre revisão, troca item, edita, retira, confere, aprova, recusa e restaura estudo.
A situação é da revisão; a vigente anterior só muda dentro da transação da aprovação. Cada transição trava o estudo
(depois a linha da Fazenda, nas que mudam vigência, divisão ou limite), relê a permissão depois das travas e grava a
auditoria na mesma transação. Recusa de regra levanta `RecusaRevisao` e desfaz tudo.

A inserção de item tranca a linha da revisão com `SELECT ... FOR UPDATE` até o COMMIT: a promoção muda `estado` com
FOR NO KEY UPDATE, e sem essa trava a leitura da política `item_so_em_analise_ins` poderia confirmar depois da decisão
(achado de revisão da entrega das fases 0 e 1).
"""

from dataclasses import dataclass
from typing import cast

from django.core.exceptions import PermissionDenied
from django.db import IntegrityError, transaction
from django.db.models import F, Max
from django.utils import timezone

from catalogo.metadados import LIMITE_TEXTO
from catalogo.models import (ESTADO_ARQUIVADA, ESTADO_EM_ANALISE, ESTADO_SUBSTITUIDA, ESTADO_VIGENTE, AtributoVersao,
                             CamadaEsperada, Estudo, Feicao, ItemRevisao, RevisaoEstudo)
from comum.auditoria import auditar
from permissao.pode import com_permissao, esquecer, pode
from territorio.models import Fazenda

_ESTADOS_DECIDIDOS = (ESTADO_SUBSTITUIDA, ESTADO_ARQUIVADA, ESTADO_VIGENTE)
_FAMILIA_DA_GEOMETRIA = {'Point': 'ponto', 'LineString': 'linha', 'Polygon': 'poligono'}


class RecusaRevisao(Exception):
    """Recusa de regra da revisão. `erros` tem uma linha por problema, para a tela."""

    def __init__(self, erros):
        super().__init__('; '.join(erros))
        self.erros = list(erros)


class _Ausente:
    """Marca campo omitido, diferente de nulo explícito (R15; molde de `catalogo/publicacao.py`)."""


AUSENTE = _Ausente()


@dataclass(frozen=True)
class Marcas:
    """Marcas efetivas de um item depois da regra de herança e de validação (R15)."""

    coluna_no: str
    coluna_cultura: str
    limite: bool


def _fazenda_de(estudo):
    return Fazenda(pk=estudo.fazenda_id, empresa_id=estudo.empresa_id)


def _conferir_permissao(pessoa, acao, estudo):
    """Relê a permissão do banco depois da trava (`esquecer` + `pode`), como na publicação."""
    esquecer(pessoa)
    if not pode(pessoa, acao, _fazenda_de(estudo)):
        raise PermissionDenied


def _conferir_estudo_ativo(estudo):
    if estudo.arquivada_em is not None:
        raise RecusaRevisao(['estudo arquivado'])


def _texto(valor, rotulo, *, obrigatorio=False):
    limpo = (valor or '').strip()
    if '\x00' in limpo or len(limpo) > LIMITE_TEXTO:
        raise RecusaRevisao([f'{rotulo} inválido'])
    if obrigatorio and not limpo:
        raise RecusaRevisao([f'{rotulo} é obrigatório'])
    return limpo


def _travar_estudo(estudo):
    """Trava a linha do estudo. Fora do alcance (a RLS esconde a linha) é o mesmo caminho da permissão negada."""
    travado = Estudo.objects.select_for_update().filter(pk=estudo.pk).first()
    if travado is None:
        raise PermissionDenied
    return travado


def _travar_fazenda(estudo):
    """Linha da Fazenda com `no_key=True`, no mesmo molde de `territorio/cadastro.py` (E5)."""
    fazenda = Fazenda.objects.select_for_update(no_key=True).filter(pk=estudo.fazenda_id).first()
    if fazenda is None:
        raise PermissionDenied
    return fazenda


def _travar_revisao(revisao):
    """`FOR UPDATE` na linha da revisão: conflita com o UPDATE da promoção antes de mudar `estado` (achado de revisão)."""
    return RevisaoEstudo.objects.select_for_update().get(pk=revisao.pk)


def _vigente(estudo):
    return RevisaoEstudo.objects.filter(estudo=estudo, estado=ESTADO_VIGENTE).first()


def _numero_seguinte(estudo):
    maximo = RevisaoEstudo.objects.filter(estudo=estudo).aggregate(maximo=Max('numero'))['maximo']
    return (maximo or 0) + 1


def _copiar_itens(base, revisao):
    itens = [
        ItemRevisao(
            revisao=revisao, camada_id=item.camada_id, versao_id=item.versao_id, estudo_id=item.estudo_id,
            camada_esperada_id=item.camada_esperada_id, empresa_id=item.empresa_id, fazenda_id=item.fazenda_id,
            coluna_no=item.coluna_no, coluna_cultura=item.coluna_cultura, limite=item.limite,
        )
        for item in ItemRevisao.objects.filter(revisao=base).order_by('pk')
    ]
    if itens:
        ItemRevisao.objects.bulk_create(itens)


def _incrementar_edicao(revisao):
    RevisaoEstudo.objects.filter(pk=revisao.pk).update(edicao=F('edicao') + 1)
    revisao.edicao += 1


def revisao_em_analise(estudo):
    return RevisaoEstudo.objects.filter(estudo=estudo, estado=ESTADO_EM_ANALISE).first()


def tipo_da_versao(versao):
    """Família da geometria da versão ('ponto', 'linha', 'poligono') ou None quando não há feição."""
    geometria = Feicao.objects.filter(versao_id=versao.pk).values_list('geometria', flat=True).first()
    return None if geometria is None else _FAMILIA_DA_GEOMETRIA.get(geometria.geom_type)


def validar_camada_esperada(esperada_id, empresa_id, estudo, tipo):
    """Camada esperada existente, ativa, do tema do estudo e com a geometria aceita (R3/R8)."""
    if esperada_id is None:
        return None
    esperada = CamadaEsperada.objects.filter(pk=esperada_id, empresa_id=empresa_id).first()
    if esperada is None:
        raise RecusaRevisao(['camada esperada não encontrada'])
    if esperada.arquivada_em is not None:
        raise RecusaRevisao(['camada esperada arquivada'])
    if esperada.tema_id != estudo.tema_id:
        raise RecusaRevisao(['camada esperada de outro tema do estudo'])
    if tipo is not None and tipo not in esperada.geometrias:
        raise RecusaRevisao([f'geometria do arquivo ({tipo}) não aceita por esta camada esperada'])
    return esperada


def camada_esperada_de_trabalho(camada, estudo):
    """Camada esperada do item de trabalho: em análise, senão vigente; sem item, a reserva `Camada.camada_esperada`."""
    for estado in (ESTADO_EM_ANALISE, ESTADO_VIGENTE):
        revisao = RevisaoEstudo.objects.filter(estudo=estudo, estado=estado).first()
        if revisao is not None:
            item = ItemRevisao.objects.filter(revisao=revisao, camada=camada).first()
            if item is not None:
                return item.camada_esperada
            break
    return camada.camada_esperada


def _marcas_da_publicacao(*, coluna_no, limite, coluna_cultura, item_anterior, atributos, ocultos, tipo, revisao,
                          camada):
    """Regra única das marcas (R15): ausente herda o item anterior, nulo/falso remove, texto define.

    A marca herdada é validada contra o arquivo novo (A44). Divisão só de polígono; no máximo um limite por revisão;
    cultura só no item que é divisão e em coluna existente e visível. Levanta `RecusaRevisao` antes de qualquer escrita.
    """
    anterior_no = item_anterior.coluna_no if item_anterior is not None else ''
    anterior_cultura = item_anterior.coluna_cultura if item_anterior is not None else ''
    anterior_limite = item_anterior.limite if item_anterior is not None else False

    if coluna_no is AUSENTE:
        efetiva_no = anterior_no
    elif coluna_no is None:
        efetiva_no = ''
    else:
        efetiva_no = (coluna_no or '').strip()

    if efetiva_no:
        if efetiva_no not in atributos:
            raise RecusaRevisao(['coluna do nó não existe no arquivo'])
        if tipo != 'poligono':
            raise RecusaRevisao([f'a divisão da fazenda precisa de polígonos, não de {tipo}'])

    if limite is AUSENTE:
        efetiva_limite = anterior_limite
    else:
        efetiva_limite = bool(limite)
    if efetiva_limite:
        if tipo != 'poligono':
            raise RecusaRevisao(['limite só vale para camada de polígono'])
        if ItemRevisao.objects.filter(revisao=revisao, limite=True).exclude(camada=camada).exists():
            raise RecusaRevisao(['já existe limite nesta revisão'])

    if coluna_cultura is AUSENTE:
        efetiva_cultura = anterior_cultura
    elif coluna_cultura is None:
        efetiva_cultura = ''
    else:
        efetiva_cultura = (coluna_cultura or '').strip()

    if efetiva_cultura:
        if efetiva_cultura not in atributos:
            raise RecusaRevisao(['coluna de cultura não existe no arquivo'])
        if efetiva_cultura in ocultos:
            raise RecusaRevisao(['coluna de cultura oculta'])
    if not efetiva_no:
        if coluna_cultura is not AUSENTE and efetiva_cultura:
            raise RecusaRevisao(['coluna de cultura só vale no item que é divisão'])
        efetiva_cultura = ''  # divisão retirada limpa a cultura (CHECK do banco)

    return Marcas(coluna_no=efetiva_no, coluna_cultura=efetiva_cultura, limite=efetiva_limite)


def abrir_em_analise(estudo, pessoa, base=None):
    """Cria a revisão em análise, copiando os itens de `base` ou da vigente; grava `precedente` = vigente (R1, R7)."""
    with com_permissao(pessoa, 'publicar_camada'):
        estudo = _travar_estudo(estudo)
        _conferir_permissao(pessoa, 'publicar_camada', estudo)
        _conferir_estudo_ativo(estudo)
        if revisao_em_analise(estudo) is not None:
            raise RecusaRevisao(['já existe revisão em análise neste estudo'])
        vigente = _vigente(estudo)
        if base is not None:
            base = RevisaoEstudo.objects.get(pk=base.pk)
            if base.estudo_id != estudo.pk:
                raise RecusaRevisao(['revisão base de outro estudo'])
        origem = base if base is not None else vigente
        revisao = RevisaoEstudo.objects.create(
            empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, estudo=estudo,
            numero=_numero_seguinte(estudo), estado=ESTADO_EM_ANALISE,
            base_id=origem.pk if origem is not None else None,
            precedente_id=vigente.pk if vigente is not None else None,
            criada_por=pessoa, edicao=1,
        )
        if origem is not None:
            _copiar_itens(origem, revisao)
        auditar('revisao_aberta', pessoa, revisao, estudo.empresa_id, {
            'estudo_id': estudo.pk, 'fazenda_id': estudo.fazenda_id, 'numero': revisao.numero, 'nome': estudo.nome,
            'base_numero': origem.numero if origem is not None else None,
            'precedente_numero': vigente.numero if vigente is not None else None,
        })
        return revisao


def _item_substituido(revisao, versao, camada_esperada, marcas):
    ItemRevisao.objects.filter(revisao=revisao, camada_id=versao.camada_id).delete()
    try:
        with transaction.atomic():
            return ItemRevisao.objects.create(
                revisao=revisao, camada_id=versao.camada_id, versao=versao, estudo_id=revisao.estudo_id,
                camada_esperada=camada_esperada, empresa_id=revisao.empresa_id, fazenda_id=revisao.fazenda_id,
                coluna_no=marcas.coluna_no, coluna_cultura=marcas.coluna_cultura, limite=marcas.limite,
            )
    except IntegrityError:
        raise RecusaRevisao(['item em conflito com outro item desta revisão']) from None


def acrescentar_item(pessoa, revisao, versao, camada_esperada=None, *, marcas):
    """Troca o item da camada na revisão em análise (DELETE e INSERT), sob a trava da revisão e do estudo (R3, R26)."""
    with com_permissao(pessoa, 'publicar_camada'):
        estudo = _travar_estudo(Estudo(pk=revisao.estudo_id))
        _conferir_permissao(pessoa, 'publicar_camada', estudo)
        _conferir_estudo_ativo(estudo)
        revisao = _travar_revisao(revisao)
        if revisao.estado != ESTADO_EM_ANALISE:
            raise RecusaRevisao(['revisão não está em análise'])
        if camada_esperada is not None and ItemRevisao.objects.filter(
                revisao=revisao, camada_esperada=camada_esperada).exclude(camada_id=versao.camada_id).exists():
            raise RecusaRevisao(['já existe camada desta camada esperada neste estudo'])
        item = _item_substituido(revisao, versao, camada_esperada, marcas)
        _incrementar_edicao(revisao)
        return item


def editar_item(pessoa, revisao, item, edicao_vista, *, vinculo: CamadaEsperada | None | _Ausente = AUSENTE,
                limite=AUSENTE, coluna_cultura=AUSENTE, retirar_divisao=False, **extras):
    """Edita vínculo, limite e cultura e retira a divisão, trocando o item (R7). Nunca marca divisão (R15)."""
    if extras:
        raise RecusaRevisao(['editar item não marca divisão'])
    with com_permissao(pessoa, 'publicar_camada'):
        estudo = _travar_estudo(Estudo(pk=revisao.estudo_id))
        _conferir_permissao(pessoa, 'publicar_camada', estudo)
        _conferir_estudo_ativo(estudo)
        revisao = _travar_revisao(revisao)
        if revisao.estado != ESTADO_EM_ANALISE:
            raise RecusaRevisao(['revisão não está em análise'])
        if edicao_vista != revisao.edicao:
            raise RecusaRevisao(['a revisão mudou: recarregue a página antes de editar'])
        item = ItemRevisao.objects.filter(pk=item.pk, revisao=revisao).first()
        if item is None:
            raise RecusaRevisao(['item não pertence a esta revisão'])
        tipo = tipo_da_versao(item.versao)
        if vinculo is AUSENTE:
            camada_esperada = item.camada_esperada
            if camada_esperada is not None:
                camada_esperada = validar_camada_esperada(camada_esperada.pk, revisao.empresa_id, estudo, tipo)
        elif vinculo is None:
            camada_esperada = None
        else:
            camada_esperada = validar_camada_esperada(cast(CamadaEsperada, vinculo).pk, revisao.empresa_id, estudo, tipo)
        if camada_esperada is not None:
            if ItemRevisao.objects.filter(revisao=revisao, camada_esperada=camada_esperada).exclude(
                    camada_id=item.camada_id).exists():
                raise RecusaRevisao(['camada esperada já ligada a outra camada desta revisão'])
        atributos = set(AtributoVersao.objects.filter(versao_id=item.versao_id).values_list('nome', flat=True))
        ocultos = set(AtributoVersao.objects.filter(versao_id=item.versao_id, visivel=False).values_list('nome', flat=True))
        marcas = _marcas_da_publicacao(
            coluna_no=None if retirar_divisao else AUSENTE, limite=limite, coluna_cultura=coluna_cultura,
            item_anterior=item, atributos=atributos, ocultos=ocultos, tipo=tipo, revisao=revisao, camada=item.camada,
        )
        novo = _item_substituido(revisao, item.versao, camada_esperada, marcas)
        _incrementar_edicao(revisao)
        auditar('revisao_alterada', pessoa, revisao, revisao.empresa_id,
                {'estudo_id': revisao.estudo_id, 'numero': revisao.numero, 'edicao': revisao.edicao})
        return novo


def retirar_item(pessoa, revisao, item, edicao_vista):
    """Retira só o item da revisão em análise; versão, arquivo e camada ficam (R4)."""
    with com_permissao(pessoa, 'publicar_camada'):
        estudo = _travar_estudo(Estudo(pk=revisao.estudo_id))
        _conferir_permissao(pessoa, 'publicar_camada', estudo)
        _conferir_estudo_ativo(estudo)
        revisao = _travar_revisao(revisao)
        if revisao.estado != ESTADO_EM_ANALISE:
            raise RecusaRevisao(['revisão não está em análise'])
        if edicao_vista != revisao.edicao:
            raise RecusaRevisao(['a revisão mudou: recarregue a página antes de editar'])
        item = ItemRevisao.objects.filter(pk=item.pk, revisao=revisao).first()
        if item is None:
            raise RecusaRevisao(['item não pertence a esta revisão'])
        nome = item.camada.nome
        item.delete()
        _incrementar_edicao(revisao)
        auditar('revisao_item_retirado', pessoa, revisao, revisao.empresa_id,
                {'estudo_id': revisao.estudo_id, 'numero': revisao.numero, 'camada': item.camada_id, 'nome': nome})


def editar(pessoa, revisao, resumo, motivacao, referencia, edicao_vista):
    """Edita resumo, motivação e referência da revisão em análise (R4, R8)."""
    resumo = _texto(resumo, 'resumo')
    motivacao = _texto(motivacao, 'motivação')
    referencia = _texto(referencia, 'referência da autorização')
    with com_permissao(pessoa, 'publicar_camada'):
        estudo = _travar_estudo(Estudo(pk=revisao.estudo_id))
        _conferir_permissao(pessoa, 'publicar_camada', estudo)
        _conferir_estudo_ativo(estudo)
        revisao = _travar_revisao(revisao)
        if revisao.estado != ESTADO_EM_ANALISE:
            raise RecusaRevisao(['revisão não está em análise'])
        if edicao_vista != revisao.edicao:
            raise RecusaRevisao(['a revisão mudou: recarregue a página antes de editar'])
        RevisaoEstudo.objects.filter(pk=revisao.pk).update(
            resumo_mudanca=resumo, motivacao=motivacao, referencia_autorizacao=referencia, edicao=F('edicao') + 1,
        )
        revisao.edicao += 1
        auditar('revisao_alterada', pessoa, revisao, revisao.empresa_id,
                {'estudo_id': revisao.estudo_id, 'numero': revisao.numero, 'edicao': revisao.edicao})
        revisao.refresh_from_db()
        return revisao


def conferir(pessoa, revisao, observacao, edicao_vista):
    """Registra a conferência do Curador nas colunas da própria revisão (R25); não muda `edicao` nem o estado."""
    observacao = _texto(observacao, 'observação da conferência')
    with com_permissao(pessoa, 'conferir_revisao_enviada'):
        estudo = _travar_estudo(Estudo(pk=revisao.estudo_id))
        _conferir_permissao(pessoa, 'conferir_revisao_enviada', estudo)
        _conferir_estudo_ativo(estudo)
        revisao = _travar_revisao(revisao)
        if revisao.estado != ESTADO_EM_ANALISE:
            raise RecusaRevisao(['só revisão em análise é conferida'])
        if edicao_vista != revisao.edicao:
            raise RecusaRevisao(['a revisão mudou: recarregue a página antes de conferir'])
        agora = timezone.now()
        RevisaoEstudo.objects.filter(pk=revisao.pk).update(
            conferida_por=pessoa, conferida_em=agora, edicao_conferida=edicao_vista,
            observacao_conferencia=observacao,
        )
        auditar('revisao_conferida', pessoa, revisao, revisao.empresa_id,
                {'estudo_id': revisao.estudo_id, 'numero': revisao.numero, 'edicao_conferida': edicao_vista})
        revisao.refresh_from_db()
        return revisao


def _conferir_conflito(revisao, estudo):
    """Uma divisão e um limite por fazenda, entre estudos não arquivados (R22). Mensagem própria de conflito."""
    itens = ItemRevisao.objects.filter(revisao=revisao)
    tem_divisao = itens.exclude(coluna_no='').exists()
    tem_limite = itens.filter(limite=True).exists()
    if not (tem_divisao or tem_limite):
        return
    outras = ItemRevisao.objects.filter(
        revisao__fazenda_id=estudo.fazenda_id, revisao__estado=ESTADO_VIGENTE,
        revisao__estudo__arquivada_em__isnull=True,
    ).exclude(revisao__estudo_id=estudo.pk)
    if (tem_divisao and outras.exclude(coluna_no='').exists()) or (tem_limite and outras.filter(limite=True).exists()):
        raise RecusaRevisao(['divisão (ou limite) já vigente em outro estudo desta fazenda'])


def _substituir_vigente(estudo, agora):
    anterior = RevisaoEstudo.objects.filter(estudo=estudo, estado=ESTADO_VIGENTE).first()
    if anterior is not None:
        RevisaoEstudo.objects.filter(pk=anterior.pk).update(estado=ESTADO_SUBSTITUIDA, substituida_em=agora)
    return anterior


def _marcar_vigente(revisao, pessoa, justificativa, agora):
    RevisaoEstudo.objects.filter(pk=revisao.pk).update(
        estado=ESTADO_VIGENTE, decidida_por=pessoa, decidida_em=agora, justificativa=justificativa,
    )


def tornar_vigente(pessoa, revisao, justificativa, edicao_vista):
    """Aprova a revisão em análise: a vigente anterior vira substituída antes, na mesma transação (R5, R8, E5)."""
    justificativa = _texto(justificativa, 'justificativa', obrigatorio=True)
    with com_permissao(pessoa, 'tornar_revisao_vigente'):
        estudo = _travar_estudo(Estudo(pk=revisao.estudo_id))
        _travar_fazenda(estudo)
        _conferir_permissao(pessoa, 'tornar_revisao_vigente', estudo)
        _conferir_estudo_ativo(estudo)
        revisao = _travar_revisao(RevisaoEstudo(pk=revisao.pk))
        if revisao.estado != ESTADO_EM_ANALISE:
            raise RecusaRevisao(['revisão não está em análise'])
        if edicao_vista != revisao.edicao:
            raise RecusaRevisao(['a revisão mudou: recarregue a página antes de aprovar'])
        if not (revisao.resumo_mudanca or '').strip():
            raise RecusaRevisao(['resumo é obrigatório para tornar vigente'])
        if not ItemRevisao.objects.filter(revisao=revisao).exists():
            raise RecusaRevisao(['a revisão precisa de ao menos um item'])
        _conferir_conflito(revisao, estudo)
        agora = timezone.now()
        anterior = _substituir_vigente(estudo, agora)
        _marcar_vigente(revisao, pessoa, justificativa, agora)
        auditar('revisao_tornada_vigente', pessoa, revisao, revisao.empresa_id, {
            'estudo_id': revisao.estudo_id, 'numero': revisao.numero,
            'numero_substituida': anterior.numero if anterior is not None else None,
        })
        revisao.refresh_from_db()
        return revisao


def recusar(pessoa, revisao, justificativa, edicao_vista):
    """Recusa a revisão em análise (arquivada), com decisão completa (R6)."""
    justificativa = _texto(justificativa, 'justificativa', obrigatorio=True)
    with com_permissao(pessoa, 'tornar_revisao_vigente'):
        estudo = _travar_estudo(Estudo(pk=revisao.estudo_id))
        _travar_fazenda(estudo)
        _conferir_permissao(pessoa, 'tornar_revisao_vigente', estudo)
        _conferir_estudo_ativo(estudo)
        revisao = _travar_revisao(RevisaoEstudo(pk=revisao.pk))
        if revisao.estado != ESTADO_EM_ANALISE:
            raise RecusaRevisao(['revisão não está em análise'])
        if edicao_vista != revisao.edicao:
            raise RecusaRevisao(['a revisão mudou: recarregue a página antes de recusar'])
        agora = timezone.now()
        RevisaoEstudo.objects.filter(pk=revisao.pk).update(
            estado=ESTADO_ARQUIVADA, decidida_por=pessoa, decidida_em=agora, justificativa=justificativa,
        )
        auditar('revisao_recusada', pessoa, revisao, revisao.empresa_id,
                {'estudo_id': revisao.estudo_id, 'numero': revisao.numero})
        revisao.refresh_from_db()
        return revisao


def nova_a_partir_de(pessoa, revisao_base):
    """Abre revisão em análise a partir de uma decidida ou da própria vigente, sem reescrever nada (R7)."""
    with com_permissao(pessoa, 'publicar_camada'):
        estudo = _travar_estudo(Estudo(pk=revisao_base.estudo_id))
        _conferir_permissao(pessoa, 'publicar_camada', estudo)
        _conferir_estudo_ativo(estudo)
        base = RevisaoEstudo.objects.get(pk=revisao_base.pk)
        if base.estado not in _ESTADOS_DECIDIDOS:
            raise RecusaRevisao(['só revisão decidida ou vigente serve de base'])
        if revisao_em_analise(estudo) is not None:
            raise RecusaRevisao(['já existe revisão em análise neste estudo'])
        return abrir_em_analise(estudo, pessoa, base=base)
