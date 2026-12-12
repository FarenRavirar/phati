"""Transições da revisão de estudo (spec 015, R3 a R8, R15, R17, R22, R25).

Único lugar do domínio que abre revisão, troca item, edita, retira, confere, aprova, recusa e restaura estudo.
A situação é da revisão; a vigente anterior só muda dentro da transação da aprovação. Cada transição trava o estudo
(depois a linha da Fazenda, nas que mudam vigência, divisão ou limite), relê a permissão depois das travas e grava a
auditoria na mesma transação. Recusa de regra levanta `RecusaRevisao` e desfaz tudo.

A inserção de item tranca a linha da revisão com `SELECT ... FOR UPDATE` até o COMMIT: a promoção muda `estado` com
FOR NO KEY UPDATE, e sem essa trava a leitura da política `item_so_em_analise_ins` poderia confirmar depois da decisão
(achado de revisão da entrega das fases 0 e 1).
"""

import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from typing import cast

from django.core.exceptions import PermissionDenied
from django.db import IntegrityError, connection, transaction
from django.db.models import F, Max
from django.utils import timezone

from catalogo import regras as motor
from catalogo.atributos import lidas_com_vinculo
from catalogo.cobertura import ATENDIDO
from catalogo.ingestao import familia_da_geometria
from catalogo.metadados import CARACTERE_PROIBIDO, LIMITE_TEXTO
from catalogo.models import (ESTADO_ARQUIVADA, ESTADO_EM_ANALISE, ESTADO_SUBSTITUIDA, ESTADO_VIGENTE, AtributoVersao,
                             CamadaEsperada, Estudo, ExcecaoRegra, Feicao, ItemRevisao, ResultadoRegra, RevisaoEstudo)
from comum.auditoria import auditar
from permissao.pode import com_permissao, esquecer, pode
from territorio.models import Fazenda

_ESTADOS_DECIDIDOS = (ESTADO_SUBSTITUIDA, ESTADO_ARQUIVADA, ESTADO_VIGENTE)


class RecusaRevisao(Exception):
    """Recusa de regra da revisão. `erros` tem uma linha por problema, para a tela; `codigo` distingue a recusa por
    `edicao` vista (`'edicao'`), que a tela trata como pedido de releitura (R8), das demais regras."""

    def __init__(self, erros, codigo=None):
        super().__init__('; '.join(erros))
        self.erros = list(erros)
        self.codigo = codigo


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


@contextmanager
def _transicao(pessoa, revisao, acao, *, edicao_vista=AUSENTE, mensagem='editar',
               estado='revisão não está em análise', travar_fazenda=False):
    """Trava estudo (e fazenda quando a transição muda vigência), relê a permissão e confere estado e edição."""
    with com_permissao(pessoa, acao):
        estudo = _travar_estudo(Estudo(pk=revisao.estudo_id))
        if travar_fazenda:
            _travar_fazenda(estudo)
        _conferir_permissao(pessoa, acao, estudo)
        _conferir_estudo_ativo(estudo)
        revisao = _travar_revisao(RevisaoEstudo(pk=revisao.pk))
        if revisao.estado != ESTADO_EM_ANALISE:
            raise RecusaRevisao([estado])
        if edicao_vista is not AUSENTE and edicao_vista != revisao.edicao:
            raise RecusaRevisao([f'a revisão mudou: recarregue a página antes de {mensagem}'], codigo='edicao')
        yield estudo, revisao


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
    """Família da geometria da versão ('ponto', 'linha', 'poligono') ou None quando não há feição.

    Usa a mesma normalização da ingestão (`familia_da_geometria`): `MultiPoint`, `MultiLineString` e `MultiPolygon`
    caem na família do tipo simples."""
    geometria = Feicao.objects.filter(versao_id=versao.pk).values_list('geometria', flat=True).first()
    return None if geometria is None else familia_da_geometria(geometria.geom_type)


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


def revisao_de_trabalho(estudo, pessoa):
    """Revisão de trabalho: a em análise quando a pessoa a vê (`ver_revisao_em_analise`), senão a vigente."""
    if pode(pessoa, 'ver_revisao_em_analise', _fazenda_de(estudo)):
        em_analise = revisao_em_analise(estudo)
        if em_analise is not None:
            return em_analise
    return _vigente(estudo)


def camada_esperada_de_trabalho(camada, estudo, pessoa):
    """Camada esperada do item de trabalho: em análise (se visível), senão a vigente; sem item, a reserva
    `Camada.camada_esperada` (usada pela publicação, R3/A41)."""
    revisao = revisao_de_trabalho(estudo, pessoa)
    if revisao is not None:
        item = ItemRevisao.objects.filter(revisao=revisao, camada=camada).first()
        if item is not None:
            return item.camada_esperada
    return camada.camada_esperada


def camada_esperada_para_link(camada, estudo, pessoa):
    """Vínculo da camada para o link e a confirmação do envio: o item da revisão de trabalho; a reserva
    `Camada.camada_esperada` só quando não há revisão de trabalho. Camada retirada não volta pela reserva: o link que a
    trazia fica inválido e a confirmação não a pré-seleciona (achado de revisão, spec 015 R3/A41)."""
    revisao = revisao_de_trabalho(estudo, pessoa)
    if revisao is None:
        return camada.camada_esperada
    item = ItemRevisao.objects.filter(revisao=revisao, camada=camada).first()
    return item.camada_esperada if item is not None else None


def camadas_esperadas_de_trabalho(estudo, pessoa):
    """{id da camada: id da camada esperada} dos itens da revisão de trabalho, em lote (mesma regra de
    `camada_esperada_de_trabalho`)."""
    revisao = revisao_de_trabalho(estudo, pessoa)
    if revisao is None:
        return {}
    return dict(ItemRevisao.objects.filter(revisao=revisao, estudo=estudo)
                .values_list('camada_id', 'camada_esperada_id'))


def itens_de_trabalho(estudo, pessoa):
    """{id da camada: item} dos itens da revisão de trabalho, em lote (mesma revisão de `camada_esperada_de_trabalho`)."""
    revisao = revisao_de_trabalho(estudo, pessoa)
    if revisao is None:
        return {}
    return {item.camada_id: item for item in ItemRevisao.objects.filter(revisao=revisao, estudo=estudo)}


def _efetiva_no(coluna_no, item_anterior, atributos, tipo, existentes=None):
    """Coluna do nó efetiva: ausente herda, nulo remove, texto define; validada contra o arquivo novo (A44).

    Herdada é conferida contra `existentes` (todas as colunas da versão), não contra `atributos` (o que quem edita lê):
    a marca que já estava no item não some nem vira erro só porque quem edita não lê aquela coluna (PR 149 P2)."""
    anterior = item_anterior.coluna_no if item_anterior is not None else ''
    herdada = coluna_no is AUSENTE
    if coluna_no is AUSENTE:
        efetiva = anterior
    elif coluna_no is None:
        efetiva = ''
    else:
        efetiva = (coluna_no or '').strip()
    if efetiva:
        conferida = existentes if herdada and existentes is not None else atributos
        if efetiva not in conferida:
            raise RecusaRevisao(['coluna do nó não existe no arquivo'])
        if tipo != 'poligono':
            raise RecusaRevisao([f'a divisão da fazenda precisa de polígonos, não de {tipo}'])
    return efetiva


def _efetiva_limite(limite, item_anterior, tipo, revisao, camada):
    """Limite efetivo: ausente herda, nulo/falso remove. Só polígono e no máximo um limite por revisão."""
    anterior = item_anterior.limite if item_anterior is not None else False
    if limite is AUSENTE:
        efetiva = anterior
    else:
        efetiva = bool(limite)
    if efetiva:
        if tipo != 'poligono':
            raise RecusaRevisao(['limite só vale para camada de polígono'])
        if ItemRevisao.objects.filter(revisao=revisao, limite=True).exclude(camada=camada).exists():
            raise RecusaRevisao(['já existe limite nesta revisão'])
    return efetiva


def _validar_cultura(coluna, atributos, ocultos):
    """Cultura informada existe no arquivo e não está oculta, na mesma ordem das recusas do envio."""
    if coluna not in atributos:
        raise RecusaRevisao(['coluna de cultura não existe no arquivo'])
    if coluna in ocultos:
        raise RecusaRevisao(['coluna de cultura oculta'])


def _efetiva_cultura(coluna_cultura, item_anterior, atributos, ocultos, efetiva_no, existentes=None):
    """Cultura efetiva: ausente herda, nulo remove, texto define; só no item que é divisão, em coluna existente e visível.
    Herdada é conferida contra `existentes` (ver `_efetiva_no`)."""
    anterior = item_anterior.coluna_cultura if item_anterior is not None else ''
    informada = coluna_cultura is not AUSENTE
    conferida = atributos if informada or existentes is None else existentes
    if coluna_cultura is AUSENTE:
        efetiva = anterior
    elif coluna_cultura is None:
        efetiva = ''
    else:
        efetiva = (coluna_cultura or '').strip()

    if not efetiva_no:
        # Sem divisão a cultura não existe. A herdada é limpa antes de conferir a coluna no arquivo novo (A44); a
        # informada explicitamente continua recusada, com a mesma conferência de coluna.
        if not informada:
            return ''
        if efetiva:
            _validar_cultura(efetiva, conferida, ocultos)
            raise RecusaRevisao(['coluna de cultura só vale no item que é divisão'])
        return ''
    if efetiva:
        _validar_cultura(efetiva, conferida, ocultos)
    return efetiva


def _marcas_da_publicacao(*, coluna_no, limite, coluna_cultura, item_anterior, atributos, ocultos, tipo, revisao,
                          camada, existentes=None):
    """Regra única das marcas (R15): ausente herda o item anterior, nulo/falso remove, texto define.

    A marca herdada é validada contra o arquivo novo (A44). Divisão só de polígono; no máximo um limite por revisão;
    cultura só no item que é divisão e em coluna existente e visível. Levanta `RecusaRevisao` antes de qualquer escrita.
    """
    efetiva_no = _efetiva_no(coluna_no, item_anterior, atributos, tipo, existentes)
    efetiva_limite = _efetiva_limite(limite, item_anterior, tipo, revisao, camada)
    efetiva_cultura = _efetiva_cultura(coluna_cultura, item_anterior, atributos, ocultos, efetiva_no, existentes)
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
    with _transicao(pessoa, revisao, 'publicar_camada') as (_, revisao):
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
    with _transicao(pessoa, revisao, 'publicar_camada', edicao_vista=edicao_vista, mensagem='editar') as (estudo, revisao):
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
        todos = set(AtributoVersao.objects.filter(versao_id=item.versao_id).values_list('nome', flat=True))
        # Marca global (`visivel`) segue em `ocultos` (MÉDIO-6). A restrição de atributo (017 R34) é a camada extra: a coluna
        # que quem edita não lê some como inexistente (C5), oculta ou não, e nada disso é gravado na versão; `ocultos` só
        # entra na validação. A leitura usa o vínculo PROPOSTO (`camada_esperada`), não o do item substituído.
        ocultos = set(AtributoVersao.objects.filter(versao_id=item.versao_id, visivel=False).values_list('nome', flat=True))
        atributos = lidas_com_vinculo(
            pessoa, item.versao, todos, camada_esperada.pk if camada_esperada is not None else None, item.pk)
        marcas = _marcas_da_publicacao(
            coluna_no=None if retirar_divisao else AUSENTE, limite=limite, coluna_cultura=coluna_cultura,
            item_anterior=item, atributos=atributos, ocultos=ocultos, tipo=tipo, revisao=revisao, camada=item.camada,
            existentes=todos,
        )
        novo = _item_substituido(revisao, item.versao, camada_esperada, marcas)
        _incrementar_edicao(revisao)
        auditar('revisao_alterada', pessoa, revisao, revisao.empresa_id,
                {'estudo_id': revisao.estudo_id, 'numero': revisao.numero, 'edicao': revisao.edicao})
        return novo


def retirar_item(pessoa, revisao, item, edicao_vista):
    """Retira só o item da revisão em análise; versão, arquivo e camada ficam (R4)."""
    with _transicao(pessoa, revisao, 'publicar_camada', edicao_vista=edicao_vista, mensagem='editar') as (_, revisao):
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
    with _transicao(pessoa, revisao, 'publicar_camada', edicao_vista=edicao_vista, mensagem='editar') as (_, revisao):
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
    with _transicao(pessoa, revisao, 'conferir_revisao_enviada', edicao_vista=edicao_vista,
                    mensagem='conferir', estado='só revisão em análise é conferida') as (_, revisao):
        agora = timezone.now()
        RevisaoEstudo.objects.filter(pk=revisao.pk).update(
            conferida_por=pessoa, conferida_em=agora, edicao_conferida=edicao_vista,
            observacao_conferencia=observacao,
        )
        auditar('revisao_conferida', pessoa, revisao, revisao.empresa_id,
                {'estudo_id': revisao.estudo_id, 'numero': revisao.numero, 'edicao_conferida': edicao_vista})
        revisao.refresh_from_db()
        return revisao


def conflito_de_divisao_ou_limite(estudo, revisao):
    """Divisão ou limite da revisão já vigente em outro estudo não arquivado da fazenda (R22)."""
    itens = ItemRevisao.objects.filter(revisao=revisao)
    tem_divisao = itens.exclude(coluna_no='').exists()
    tem_limite = itens.filter(limite=True).exists()
    if not (tem_divisao or tem_limite):
        return False
    outras = ItemRevisao.objects.filter(
        revisao__fazenda_id=estudo.fazenda_id, revisao__estado=ESTADO_VIGENTE,
        revisao__estudo__arquivada_em__isnull=True,
    ).exclude(revisao__estudo_id=estudo.pk)
    return bool((tem_divisao and outras.exclude(coluna_no='').exists())
                or (tem_limite and outras.filter(limite=True).exists()))


def _conferir_conflito(revisao, estudo):
    """Uma divisão e um limite por fazenda, entre estudos não arquivados (R22). Mensagem própria de conflito."""
    if conflito_de_divisao_ou_limite(estudo, revisao):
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


def _justificativa_de_excecao(bruto):
    """Justificativa de exceção (R10, R12): texto, até `LIMITE_TEXTO` caracteres, sem `<>` nem controle (HTML é hostil,
    AGENTS §Código), e não vazio depois de limpar. O limite confere o texto cru, antes da limpeza."""
    if not isinstance(bruto, str):
        raise RecusaRevisao(['justificativa deve ser texto'])
    if len(bruto) > LIMITE_TEXTO:
        raise RecusaRevisao([f'justificativa passa de {LIMITE_TEXTO} caracteres'])
    limpo = CARACTERE_PROIBIDO.sub('', bruto).strip()
    if not limpo:
        raise RecusaRevisao(['justificativa é obrigatória'])
    return limpo


# Espaço de nomes da trava de aprovação por empresa. Texto, não inteiro: o `hashtextextended` gera a chave bigint (o id da
# empresa é bigint, então `pg_advisory_xact_lock(int, int)` não cabe). Colisão de hash só serializa aprovações sem relação.
_NAMESPACE_TRAVA_APROVACAO = 'catalogo.aprovacao_por_empresa'


def _serializar_aprovacoes_da_empresa(empresa_id):
    """Trava consultiva de transação, uma por empresa: duas aprovações de fazendas diferentes travam linhas diferentes, então
    sem esta trava ambas leem os cruzamentos antes do commit uma da outra e passam sem a exceção de cruzamento entre matrículas
    (Codex P2, PR 163). Chamada depois das travas de estudo, fazenda e revisão de `_transicao` e antes de qualquer leitura de
    vigência; liberada no fim da transação (COMMIT ou ROLLBACK). Em READ COMMITTED, a leitura feita depois de obter a trava
    enxerga a vigente que a outra aprovação já commitou. Nenhum caminho pega esta trava antes de uma trava de linha: a ordem é
    sempre linha primeiro, empresa depois, então não há ciclo de espera. Fonte: https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS"""
    with connection.cursor() as consulta:
        consulta.execute('SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))',
                         [f'{_NAMESPACE_TRAVA_APROVACAO}:{empresa_id}'])


def _conferir_regras_da_vigencia(pessoa, revisao, entrada_hash_vista, justificativa):
    """Regras da revisão antes de tornar vigente (R10, R13, T2.8). Usa a execução da entrada atual; sem regra avaliável,
    não há o que bloquear. `entrada_hash_vista` é o hash que a tela mostrou: se a entrada mudou, recusa (ALTO-2).

    Alerta ou erro grave não atendido sem exceção: a própria aprovação registra a exceção de cada um, com a `justificativa`
    dela (R10, R22), na mesma transação (`_criar_excecao`). Erro grave só pela base administrador (checagem
    `pode_decidir_erro_grave_e_tolerancia`, com a fazenda da revisão); quem não tem recebe `RecusaRevisao` com a lista, sem
    gravar nada. O não verificado de alerta entra igual ao não atendido."""
    execucao = motor.execucao_vigente(pessoa, revisao)
    if execucao is None:
        return
    if motor.leitura_de_cruzamento_incompleta(execucao):
        raise RecusaRevisao([motor.MENSAGEM_LEITURA_INCOMPLETA], codigo='leitura')
    if entrada_hash_vista is not AUSENTE and entrada_hash_vista != execucao.entrada_hash:
        raise RecusaRevisao(['as regras mudaram desde a execução vista: recarregue a página'], codigo='execucao')
    cobertos = set(ExcecaoRegra.objects.filter(resultado__execucao=execucao).values_list('resultado_id', flat=True))
    pendentes = [r for r in motor.resultados_bloqueantes(execucao) if r.pk not in cobertos]
    if not pendentes:
        return
    graves = [r for r in pendentes if r.severidade == motor.ERRO_GRAVE]
    if graves and not motor.pode_decidir_erro_grave_e_tolerancia(pessoa, revisao.empresa_id, revisao.fazenda_id):
        raise RecusaRevisao([f'regra {r.regra.codigo}: erro grave não atendido' for r in graves])
    texto = _justificativa_de_excecao(justificativa)
    for resultado in pendentes:
        _criar_excecao(pessoa, revisao, resultado, texto, None)


def registrar_excecao(pessoa, revisao, resultado_id, justificativa, *, chave_envio=None):
    """Registra a exceção de um alerta ou de um erro grave não atendido da entrada atual (R10, R12, R13; T2.8, T2.9).

    Trava estudo e revisão (`FOR UPDATE`), como `tornar_vigente`. Alerta: quem tem `tornar_revisao_vigente` no alvo. Erro
    grave: só a base `administrador` (T05.4, checagem na aplicação; quem não tem recebe `RegraNaoPermitida`). Reenvio da mesma
    `chave_envio`, ou de outra chave para o mesmo resultado, devolve a exceção já gravada, sem linha nova. Quem publicou a
    camada da revisão fica marcado em `mesma_pessoa_que_publicou` (decisão 21). Resultado de execução antiga recusa."""
    texto = _justificativa_de_excecao(justificativa)
    with com_permissao(pessoa, 'tornar_revisao_vigente'):
        estudo = _travar_estudo(Estudo(pk=revisao.estudo_id))
        _conferir_permissao(pessoa, 'tornar_revisao_vigente', estudo)
        _conferir_estudo_ativo(estudo)
        revisao = _travar_revisao(RevisaoEstudo(pk=revisao.pk))
        repetida = _excecao_da_chave(revisao, chave_envio)
        if repetida is not None:
            return repetida
        resultado = _resultado_da_revisao(revisao, resultado_id)
        # Achado CodeRabbit 7: a execução com leitura de cruzamento incompleta não recebe exceção (mesma recusa da vigência).
        if motor.leitura_de_cruzamento_incompleta(resultado.execucao):
            raise RecusaRevisao([motor.MENSAGEM_LEITURA_INCOMPLETA], codigo='leitura')
        ja_aceito = ExcecaoRegra.objects.filter(resultado=resultado).first()
        if ja_aceito is not None:
            return ja_aceito
        _conferir_pode_excecao(pessoa, revisao, resultado)
        try:
            with transaction.atomic():  # savepoint: a colisão de chave não derruba a transação de quem chama (R14)
                return _criar_excecao(pessoa, revisao, resultado, texto, chave_envio)
        except IntegrityError:
            # Corrida: outra transação gravou a mesma chave depois da checagem acima. Relê e aplica a mesma regra de revisão.
            repetida = _excecao_da_chave(revisao, chave_envio)
            if repetida is None:
                raise
            return repetida


def _excecao_da_chave(revisao, chave_envio):
    """Exceção gravada com esta chave, se a mesma revisão a gravou. Chave de outra revisão da mesma empresa recusa, sem
    devolver a exceção alheia (CodeRabbit)."""
    if chave_envio is None:
        return None
    repetida = ExcecaoRegra.objects.filter(empresa_id=revisao.empresa_id, chave_envio=chave_envio).first()
    if repetida is not None and repetida.revisao_id != revisao.pk:
        raise RecusaRevisao(['chave de envio já usada em outra revisão'])
    return repetida


def _resultado_da_revisao(revisao, resultado_id):
    resultado = ResultadoRegra.objects.select_related('execucao', 'regra').filter(
        pk=resultado_id, execucao__alvo_revisao_id=revisao.pk).first()
    if resultado is None:
        raise RecusaRevisao(['resultado não encontrado nesta revisão'])
    return resultado


def _conferir_pode_excecao(pessoa, revisao, resultado):
    """Estado da revisão, tipo do resultado, base para erro grave e execução atual (R10, R13, T05.4)."""
    if revisao.estado != ESTADO_EM_ANALISE:
        raise RecusaRevisao(['só revisão em análise recebe exceção'])
    if resultado.estado == ATENDIDO or resultado.severidade == motor.INFORMACAO:
        raise RecusaRevisao(['só alerta ou erro grave não atendido pede exceção'])
    if resultado.severidade == motor.ERRO_GRAVE and not motor.pode_decidir_erro_grave_e_tolerancia(
            pessoa, revisao.empresa_id, revisao.fazenda_id):
        raise motor.RegraNaoPermitida()
    if resultado.execucao.entrada_hash != motor.hash_da_entrada_atual(pessoa, revisao):
        raise RecusaRevisao(['execução desatualizada: a revisão mudou depois das regras; execute de novo'], codigo='execucao')


def _itens_da_excecao(revisao, resultado):
    """Itens da revisão que o resultado cobre: os da sigla que a regra cita; regra sem camada (estudo inteiro) cobre todos."""
    siglas = motor._siglas_da_regra(resultado.regra)
    itens = ItemRevisao.objects.filter(revisao=revisao).select_related('versao')
    return list(itens if siglas is None else itens.filter(camada_esperada__sigla__in=siglas))


def _criar_excecao(pessoa, revisao, resultado, texto, chave_envio):
    """Grava a exceção e a auditoria (R42). Marca `mesma_pessoa_que_publicou` só quando a pessoa publicou todas as camadas
    que o resultado cobre (decisão 21). Sem item determinável (nenhuma camada casa), não é afirmado: fica False."""
    itens = _itens_da_excecao(revisao, resultado)
    mesma_pessoa = bool(itens) and all(item.versao.enviada_por_id == pessoa.pk for item in itens)
    excecao = ExcecaoRegra.objects.create(
        empresa_id=revisao.empresa_id, fazenda_id=revisao.fazenda_id, revisao=revisao, resultado=resultado,
        justificativa=texto, registrada_por_id=pessoa.pk, mesma_pessoa_que_publicou=mesma_pessoa,
        chave_envio=chave_envio,
    )
    auditar('excecao_registrada', pessoa, revisao, revisao.empresa_id,
            {'excecao_id': excecao.pk, 'tipo': resultado.severidade, 'resultado_id': resultado.pk})
    return excecao


def aceitar_erros_graves_da_publicacao(pessoa, revisao, resultados, justificativa, chave_envio):
    """Exceção de erro grave na publicação (decisão do mantenedor, R10; T2.8): a execução da publicação é nova, então a
    exceção fica ligada a cada resultado dela (`resultado` tem o `entrada_hash` que a motivou). Só a base `administrador`
    (ou o Administrador da plataforma) aceita; outra pessoa recebe `RecusaRevisao` com a mesma lista de erros, sem dizer que
    a exceção existe. A chave de envio vira uma chave por resultado (`uuid5`), única por empresa: o reenvio devolve a exceção
    já gravada. Trava a revisão (`FOR UPDATE`) e audita cada exceção (R42)."""
    texto = _justificativa_de_excecao(justificativa)
    if not motor.pode_decidir_erro_grave_e_tolerancia(pessoa, revisao.empresa_id, revisao.fazenda_id):
        raise RecusaRevisao([f'regra {r.regra.codigo}: erro grave não atendido' for r in resultados])
    try:
        chave_base = uuid.UUID(str(chave_envio)) if chave_envio is not None else None
    except ValueError:
        raise RecusaRevisao(['chave de envio inválida']) from None
    with transaction.atomic():  # `FOR UPDATE` exige transação; quem chama dentro de outra só reaproveita a dela
        _travar_revisao(RevisaoEstudo(pk=revisao.pk))
        excecoes = []
        for resultado in resultados:
            chave = uuid.uuid5(chave_base, str(resultado.pk)) if chave_base is not None else None
            existente = ExcecaoRegra.objects.filter(resultado=resultado).first()
            if existente is None and chave is not None:
                existente = ExcecaoRegra.objects.filter(empresa_id=revisao.empresa_id, chave_envio=chave).first()
            excecoes.append(existente or _criar_excecao(pessoa, revisao, resultado, texto, chave))
        return excecoes


def tornar_vigente(pessoa, revisao, justificativa, edicao_vista, *, entrada_hash_vista=AUSENTE):
    """Aprova a revisão em análise: a vigente anterior vira substituída antes, na mesma transação (R5, R8, E5).
    Alerta ou erro grave não atendido ganha exceção com a justificativa desta aprovação (R10; ver
    `_conferir_regras_da_vigencia`); `entrada_hash_vista` é opcional."""
    justificativa = _texto(justificativa, 'justificativa', obrigatorio=True)
    with _transicao(pessoa, revisao, 'tornar_revisao_vigente', edicao_vista=edicao_vista,
                    mensagem='aprovar', travar_fazenda=True) as (estudo, revisao):
        _serializar_aprovacoes_da_empresa(revisao.empresa_id)  # trava antes de qualquer leitura de cruzamento (achado CodeRabbit 8)
        if not (revisao.resumo_mudanca or '').strip():
            raise RecusaRevisao(['resumo é obrigatório para tornar vigente'])
        if not ItemRevisao.objects.filter(revisao=revisao).exists():
            raise RecusaRevisao(['a revisão precisa de ao menos um item'])
        _conferir_regras_da_vigencia(pessoa, revisao, entrada_hash_vista, justificativa)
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
    with _transicao(pessoa, revisao, 'tornar_revisao_vigente', edicao_vista=edicao_vista,
                    mensagem='recusar', travar_fazenda=True) as (_, revisao):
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
