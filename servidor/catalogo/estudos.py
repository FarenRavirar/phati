"""Estudos por fazenda e dicionário de camadas (spec 014, R1, R2, R3, R5, R6, R10).

Único lugar do domínio: `checklist_do_estudo` é a regra de estado usada pela tela e pelo teste; criar, editar, arquivar e
desarquivar tipo de estudo, camada esperada e estudo passam por aqui, com `pode()` e `auditar()` na mesma transação.
Arquivar nunca apaga. O detalhe da auditoria leva só ids, sigla e nome, sem valor de atributo nem dado pessoal.
"""

import logging
import uuid
from typing import NoReturn

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.utils import timezone

from catalogo import regras as motor
from catalogo.alcance import camadas_visiveis
from catalogo.models import (ESTADO_EM_ANALISE, ESTADO_VIGENTE, GEOMETRIAS, OBRIGATORIEDADES, Camada, CamadaEsperada, Estudo,
                             RevisaoEstudo, Tema)
from catalogo.revisao import camadas_esperadas_de_trabalho, conflito_de_divisao_ou_limite, revisao_de_trabalho
from comum.auditoria import auditar
from permissao.pode import com_permissao, esquecer, pode
from territorio.models import Empresa, Fazenda

log = logging.getLogger(__name__)
ROTULO_NOME = 'um nome'
MENSAGEM_TIPO_ARQUIVADO = 'Tipo de estudo arquivado: restaure o tipo antes de alterá-lo.'

TAMANHO_NOME = 200
TAMANHO_SIGLA = 30
TAMANHO_DESCRICAO = 2000
MAXIMO_ORDEM = 2_147_483_647  # limite do PositiveIntegerField do PostgreSQL

# Estado do checklist (R6), o rótulo e o tom do Selo. `faltando` só existe nesta tela.
ROTULOS_DO_ESTADO = {
    'publicada': 'Publicada',
    'faltando': 'Faltando',
    'opcional': 'Opcional',
    'quando_aplicavel': 'Quando aplicável',
    'arquivada': 'Item arquivado',
    'nao_prevista': 'Não prevista',
}
TOM_DO_ESTADO = {
    'publicada': 'sucesso',
    'faltando': 'aviso',
    'opcional': 'neutro',
    'quando_aplicavel': 'info',
    'arquivada': 'neutro',
    'nao_prevista': 'neutro',
}
ROTULOS_DA_OBRIGATORIEDADE = {
    'obrigatoria': 'Obrigatória',
    'opcional': 'Opcional',
    'quando_aplicavel': 'Quando aplicável',
}
_ESTADO_DA_OBRIGATORIEDADE = {
    'obrigatoria': 'faltando',
    'opcional': 'opcional',
    'quando_aplicavel': 'quando_aplicavel',
}
_RESTRICOES = {
    'catalogo_tema_nome_ativo_unico': ('nome_duplicado', 'Já existe um tipo de estudo com esse nome nesta empresa.'),
    'catalogo_estudo_nome_ativo_unico': ('nome_duplicado', 'Já existe um estudo com esse nome nesta fazenda.'),
    'camada_esperada_sigla_ativa_unica': ('sigla_duplicada', 'Já existe uma camada esperada com essa sigla neste tipo.'),
}


def _texto(valor, rotulo, maximo, codigo):
    limpo = (valor or '').strip()
    # NUL não entra em texto do Postgres: recusar aqui evita o DataError (500) no INSERT/UPDATE.
    if not limpo or len(limpo) > maximo or '\x00' in limpo:
        raise ValidationError(f'Informe {rotulo} de 1 a {maximo} caracteres.', code=codigo)
    return limpo


def _descricao(valor):
    limpo = (valor or '').strip()
    if len(limpo) > TAMANHO_DESCRICAO or '\x00' in limpo:
        raise ValidationError(f'A descrição pode ter no máximo {TAMANHO_DESCRICAO} caracteres.', code='descricao_invalida')
    return limpo


def _ordem(valor, rotulo, codigo):
    try:
        numero = int(str(valor).strip())
    except (TypeError, ValueError):
        raise ValidationError(f'Informe {rotulo} como número inteiro positivo.', code=codigo) from None
    if not 1 <= numero <= MAXIMO_ORDEM:
        raise ValidationError(f'Informe {rotulo} como número inteiro positivo.', code=codigo)
    return numero


def _geometrias(valores):
    escolhas = list(dict.fromkeys(valores or []))
    if not escolhas or set(escolhas) - set(GEOMETRIAS):
        raise ValidationError('Escolha pelo menos uma geometria.', code='geometria_invalida')
    return escolhas


def _obrigatoriedade(valor):
    if valor not in OBRIGATORIEDADES:
        raise ValidationError('Escolha a obrigatoriedade da camada.', code='obrigatoriedade_invalida')
    return valor


def _traduzir(erro) -> NoReturn:
    """Restrição de unicidade do banco vira erro de campo; outra falha segue visível."""
    nome = getattr(getattr(erro.__cause__, 'diag', None), 'constraint_name', None)
    if nome not in _RESTRICOES:
        raise erro
    codigo, mensagem = _RESTRICOES[nome]
    raise ValidationError(mensagem, code=codigo) from None


def _empresa_de(objeto):
    return Empresa(pk=objeto.empresa_id)


def _fazenda_de(objeto):
    return Fazenda(pk=objeto.fazenda_id, empresa_id=objeto.empresa_id)


def _conferir_tipo_ativo(tipo):
    """Recusa mexer no dicionário de um tipo arquivado. Quem chama relê o tipo do banco antes."""
    if tipo.arquivada_em is not None:
        raise ValidationError(MENSAGEM_TIPO_ARQUIVADO, code='tema_arquivado')


# --- tipo de estudo (Tema) ---


def criar_tipo_estudo(pessoa, empresa, nome, descricao=''):
    nome = _texto(nome, ROTULO_NOME, TAMANHO_NOME, 'nome_invalido')
    descricao = _descricao(descricao)
    with com_permissao(pessoa, 'gerenciar_tipo_estudo'):
        if not pode(pessoa, 'gerenciar_tipo_estudo', empresa):
            raise PermissionDenied
        if Tema.objects.filter(empresa_id=empresa.pk, arquivada_em__isnull=True, nome__iexact=nome).exists():
            raise ValidationError(_RESTRICOES['catalogo_tema_nome_ativo_unico'][1], code='nome_duplicado')
        try:
            with transaction.atomic():
                tipo = Tema.objects.create(empresa=empresa, nome=nome, descricao=descricao)
        except IntegrityError as erro:
            _traduzir(erro)
        auditar('tipo_estudo_criado', pessoa, tipo, empresa.pk, {'tema_id': tipo.pk, 'nome': tipo.nome})
    return tipo


def alterar_tipo_estudo(pessoa, tipo, nome, descricao=None):
    nome = _texto(nome, ROTULO_NOME, TAMANHO_NOME, 'nome_invalido')
    # `None` = campo omitido: vale o valor relido no momento da gravação, não o que o chamador leu antes (corrida).
    descricao = _descricao(descricao) if descricao is not None else None
    with com_permissao(pessoa, 'gerenciar_tipo_estudo'):
        if not pode(pessoa, 'gerenciar_tipo_estudo', _empresa_de(tipo)):
            raise PermissionDenied
        tipo.refresh_from_db()
        _conferir_tipo_ativo(tipo)
        if Tema.objects.filter(empresa_id=tipo.empresa_id, arquivada_em__isnull=True, nome__iexact=nome).exclude(pk=tipo.pk).exists():
            raise ValidationError(_RESTRICOES['catalogo_tema_nome_ativo_unico'][1], code='nome_duplicado')
        antigo = tipo.nome
        tipo.nome = nome
        if descricao is not None:
            tipo.descricao = descricao
        try:
            with transaction.atomic():
                tipo.save(update_fields=['nome', 'descricao'])
        except IntegrityError as erro:
            tipo.nome = antigo
            _traduzir(erro)
        auditar('tipo_estudo_alterado', pessoa, tipo, tipo.empresa_id,
                {'tema_id': tipo.pk, 'nome': tipo.nome, 'nome_antigo': antigo})
    return tipo


def arquivar_tipo_estudo(pessoa, tipo):
    with com_permissao(pessoa, 'gerenciar_tipo_estudo'):
        if not pode(pessoa, 'gerenciar_tipo_estudo', _empresa_de(tipo)):
            raise PermissionDenied
        tipo.refresh_from_db()
        if tipo.arquivada_em is not None:
            raise ValidationError('O tipo de estudo já está arquivado.', code='nao_arquivado')
        ato = uuid.uuid4()
        Tema.objects.filter(pk=tipo.pk).update(arquivada_em=timezone.now(), arquivada_por=pessoa, arquivamento=ato)
        auditar('tipo_estudo_arquivado', pessoa, tipo, tipo.empresa_id,
                {'tema_id': tipo.pk, 'nome': tipo.nome, 'arquivamento': str(ato)})
        tipo.refresh_from_db()
    return tipo


def desarquivar_tipo_estudo(pessoa, tipo):
    with com_permissao(pessoa, 'gerenciar_tipo_estudo'):
        if not pode(pessoa, 'gerenciar_tipo_estudo', _empresa_de(tipo)):
            raise PermissionDenied
        tipo.refresh_from_db()
        if tipo.arquivada_em is None:
            raise ValidationError('O tipo de estudo não está arquivado.', code='nao_arquivado')
        if Tema.objects.filter(empresa_id=tipo.empresa_id, arquivada_em__isnull=True, nome__iexact=tipo.nome).exclude(pk=tipo.pk).exists():
            raise ValidationError(_RESTRICOES['catalogo_tema_nome_ativo_unico'][1], code='nome_duplicado')
        try:
            with transaction.atomic():
                Tema.objects.filter(pk=tipo.pk).update(arquivada_em=None, arquivada_por=None, arquivamento=None)
        except IntegrityError as erro:
            _traduzir(erro)
        auditar('tipo_estudo_desarquivado', pessoa, tipo, tipo.empresa_id, {'tema_id': tipo.pk, 'nome': tipo.nome})
        tipo.refresh_from_db()
    return tipo


# --- camada esperada ---


def criar_camada_esperada(pessoa, tipo, sigla, nome, geometrias, obrigatoriedade, ordem_cadastro, ordem_desenho, descricao=''):
    sigla = _texto(sigla, 'uma sigla', TAMANHO_SIGLA, 'sigla_invalida')
    nome = _texto(nome, ROTULO_NOME, TAMANHO_NOME, 'nome_invalido')
    descricao = _descricao(descricao)
    geometrias = _geometrias(geometrias)
    obrigatoriedade = _obrigatoriedade(obrigatoriedade)
    ordem_cadastro = _ordem(ordem_cadastro, 'a ordem de cadastro', 'ordem_cadastro_invalida')
    ordem_desenho = _ordem(ordem_desenho, 'a ordem de desenho', 'ordem_desenho_invalida')
    with com_permissao(pessoa, 'gerenciar_tipo_estudo'):
        if not pode(pessoa, 'gerenciar_tipo_estudo', _empresa_de(tipo)):
            raise PermissionDenied
        tipo.refresh_from_db()
        _conferir_tipo_ativo(tipo)
        if CamadaEsperada.objects.filter(tema_id=tipo.pk, arquivada_em__isnull=True, sigla__iexact=sigla).exists():
            raise ValidationError(_RESTRICOES['camada_esperada_sigla_ativa_unica'][1], code='sigla_duplicada')
        try:
            with transaction.atomic():
                esperada = CamadaEsperada.objects.create(
                    tema=tipo, empresa_id=tipo.empresa_id, sigla=sigla, nome=nome, descricao=descricao,
                    geometrias=geometrias, obrigatoriedade=obrigatoriedade,
                    ordem_cadastro=ordem_cadastro, ordem_desenho=ordem_desenho,
                )
        except IntegrityError as erro:
            _traduzir(erro)
        auditar('camada_esperada_criada', pessoa, esperada, tipo.empresa_id,
                {'camada_esperada_id': esperada.pk, 'tema_id': tipo.pk, 'sigla': esperada.sigla, 'nome': esperada.nome})
    return esperada


def alterar_camada_esperada(pessoa, esperada, sigla, nome, geometrias, obrigatoriedade, ordem_cadastro, ordem_desenho, descricao=None):
    sigla = _texto(sigla, 'uma sigla', TAMANHO_SIGLA, 'sigla_invalida')
    nome = _texto(nome, ROTULO_NOME, TAMANHO_NOME, 'nome_invalido')
    # `None` = campo omitido: vale o valor relido no momento da gravação, não o que o chamador leu antes (corrida).
    descricao = _descricao(descricao) if descricao is not None else None
    geometrias = _geometrias(geometrias)
    obrigatoriedade = _obrigatoriedade(obrigatoriedade)
    ordem_cadastro = _ordem(ordem_cadastro, 'a ordem de cadastro', 'ordem_cadastro_invalida')
    ordem_desenho = _ordem(ordem_desenho, 'a ordem de desenho', 'ordem_desenho_invalida')
    with com_permissao(pessoa, 'gerenciar_tipo_estudo'):
        if not pode(pessoa, 'gerenciar_tipo_estudo', _empresa_de(esperada)):
            raise PermissionDenied
        esperada.refresh_from_db()
        _conferir_tipo_ativo(esperada.tema)
        if CamadaEsperada.objects.filter(tema_id=esperada.tema_id, arquivada_em__isnull=True, sigla__iexact=sigla).exclude(pk=esperada.pk).exists():
            raise ValidationError(_RESTRICOES['camada_esperada_sigla_ativa_unica'][1], code='sigla_duplicada')
        esperada.sigla, esperada.nome = sigla, nome
        if descricao is not None:
            esperada.descricao = descricao
        esperada.geometrias, esperada.obrigatoriedade = geometrias, obrigatoriedade
        esperada.ordem_cadastro, esperada.ordem_desenho = ordem_cadastro, ordem_desenho
        try:
            with transaction.atomic():
                esperada.save(update_fields=['sigla', 'nome', 'descricao', 'geometrias', 'obrigatoriedade', 'ordem_cadastro', 'ordem_desenho'])
        except IntegrityError as erro:
            _traduzir(erro)
        auditar('camada_esperada_alterada', pessoa, esperada, esperada.empresa_id,
                {'camada_esperada_id': esperada.pk, 'tema_id': esperada.tema_id, 'sigla': esperada.sigla, 'nome': esperada.nome})
    return esperada


def arquivar_camada_esperada(pessoa, esperada):
    with com_permissao(pessoa, 'gerenciar_tipo_estudo'):
        if not pode(pessoa, 'gerenciar_tipo_estudo', _empresa_de(esperada)):
            raise PermissionDenied
        esperada.refresh_from_db()
        if esperada.arquivada_em is not None:
            raise ValidationError('A camada esperada já está arquivada.', code='nao_arquivado')
        ato = uuid.uuid4()
        CamadaEsperada.objects.filter(pk=esperada.pk).update(arquivada_em=timezone.now(), arquivada_por=pessoa, arquivamento=ato)
        auditar('camada_esperada_arquivada', pessoa, esperada, esperada.empresa_id,
                {'camada_esperada_id': esperada.pk, 'tema_id': esperada.tema_id, 'sigla': esperada.sigla, 'nome': esperada.nome,
                 'arquivamento': str(ato)})
        esperada.refresh_from_db()
    return esperada


def desarquivar_camada_esperada(pessoa, esperada):
    with com_permissao(pessoa, 'gerenciar_tipo_estudo'):
        if not pode(pessoa, 'gerenciar_tipo_estudo', _empresa_de(esperada)):
            raise PermissionDenied
        esperada.refresh_from_db()
        if esperada.arquivada_em is None:
            raise ValidationError('A camada esperada não está arquivada.', code='nao_arquivado')
        if CamadaEsperada.objects.filter(tema_id=esperada.tema_id, arquivada_em__isnull=True, sigla__iexact=esperada.sigla).exclude(pk=esperada.pk).exists():
            raise ValidationError(_RESTRICOES['camada_esperada_sigla_ativa_unica'][1], code='sigla_duplicada')
        try:
            with transaction.atomic():
                CamadaEsperada.objects.filter(pk=esperada.pk).update(arquivada_em=None, arquivada_por=None, arquivamento=None)
        except IntegrityError as erro:
            _traduzir(erro)
        auditar('camada_esperada_desarquivada', pessoa, esperada, esperada.empresa_id,
                {'camada_esperada_id': esperada.pk, 'tema_id': esperada.tema_id, 'sigla': esperada.sigla, 'nome': esperada.nome})
        esperada.refresh_from_db()
    return esperada


# --- estudo ---


def criar_estudo(pessoa, fazenda, tipo, nome):
    nome = _texto(nome, ROTULO_NOME, TAMANHO_NOME, 'nome_invalido')
    with com_permissao(pessoa, 'criar_estudo'):
        if not pode(pessoa, 'criar_estudo', fazenda):
            raise PermissionDenied
        # Relê sem trava: `FOR UPDATE` exigiria a política de UPDATE do tema, que é de escopo empresa; quem cria estudo
        # pode ter concessão só na fazenda (mesmo motivo registrado no plan.md §Publicação para a camada esperada).
        tipo.refresh_from_db()
        if tipo.arquivada_em is not None:
            raise ValidationError('Tipo de estudo arquivado: escolha um tipo ativo.', code='tema_arquivado')
        if tipo.empresa_id != fazenda.empresa_id:
            raise ValidationError('Tipo de estudo de outra empresa.', code='tema_de_outra_empresa')
        if Estudo.objects.filter(fazenda_id=fazenda.pk, arquivada_em__isnull=True, nome__iexact=nome).exists():
            raise ValidationError(_RESTRICOES['catalogo_estudo_nome_ativo_unico'][1], code='nome_duplicado')
        try:
            with transaction.atomic():
                estudo = Estudo.objects.create(empresa_id=fazenda.empresa_id, fazenda=fazenda, tema=tipo, nome=nome)
        except IntegrityError as erro:
            _traduzir(erro)
        auditar('estudo_criado', pessoa, estudo, fazenda.empresa_id,
                {'estudo_id': estudo.pk, 'fazenda_id': fazenda.pk, 'tema_id': tipo.pk, 'nome': estudo.nome})
    return estudo


def alterar_estudo(pessoa, estudo, nome):
    """Edita o nome do estudo (R5): o tipo não muda. Trava a linha, recusa estudo arquivado e nome repetido entre os ativos."""
    nome = _texto(nome, ROTULO_NOME, TAMANHO_NOME, 'nome_invalido')
    with com_permissao(pessoa, 'criar_estudo'):
        if not pode(pessoa, 'criar_estudo', _fazenda_de(estudo)):
            raise PermissionDenied
        antigo = estudo.nome
        try:
            with transaction.atomic():
                estudo = Estudo.objects.select_for_update().get(pk=estudo.pk)
                if estudo.arquivada_em is not None:
                    raise ValidationError('Estudo arquivado: restaure o estudo antes de alterá-lo.', code='estudo_arquivado')
                if Estudo.objects.filter(fazenda_id=estudo.fazenda_id, arquivada_em__isnull=True, nome__iexact=nome).exclude(pk=estudo.pk).exists():
                    raise ValidationError(_RESTRICOES['catalogo_estudo_nome_ativo_unico'][1], code='nome_duplicado')
                antigo = estudo.nome
                estudo.nome = nome
                estudo.save(update_fields=['nome'])
        except IntegrityError as erro:
            estudo.nome = antigo
            _traduzir(erro)
        auditar('estudo_alterado', pessoa, estudo, estudo.empresa_id,
                {'estudo_id': estudo.pk, 'fazenda_id': estudo.fazenda_id, 'nome': estudo.nome, 'nome_antigo': antigo})
    return estudo


def arquivar_estudo(pessoa, estudo):
    with com_permissao(pessoa, 'criar_estudo'):
        if not pode(pessoa, 'criar_estudo', _fazenda_de(estudo)):
            raise PermissionDenied
        # Trava a linha na mesma transação do update e da auditoria (molde de `alterar_estudo`): o evento leva o nome
        # atual mesmo se outro pedido o renomear entre a leitura e o arquivamento.
        with transaction.atomic():
            estudo = Estudo.objects.select_for_update().get(pk=estudo.pk)
            if estudo.arquivada_em is not None:
                raise ValidationError('O estudo já está arquivado.', code='nao_arquivado')
            ato = uuid.uuid4()
            Estudo.objects.filter(pk=estudo.pk).update(arquivada_em=timezone.now(), arquivada_por=pessoa, arquivamento=ato)
            auditar('estudo_arquivado', pessoa, estudo, estudo.empresa_id,
                    {'estudo_id': estudo.pk, 'fazenda_id': estudo.fazenda_id, 'nome': estudo.nome, 'arquivamento': str(ato)})
        estudo.refresh_from_db()
    return estudo


def _conferir_conflito_ao_restaurar(estudo):
    """Reconfere a divisão e o limite da vigente do estudo arquivado contra as vigentes não arquivadas da fazenda (R22)."""
    revisao = RevisaoEstudo.objects.filter(estudo=estudo, estado=ESTADO_VIGENTE).first()
    if revisao is not None and conflito_de_divisao_ou_limite(estudo, revisao):
        raise ValidationError('divisão (ou limite) já vigente em outro estudo desta fazenda', code='conflito_vigencia')


def _executar_regras_ao_restaurar(pessoa, estudo):
    """Grava a execução das regras das revisões atuais do estudo restaurado, na mesma transação (decisão do mantenedor,
    017). Sem bloqueio: o cruzamento com outra matrícula que voltou a sobrepor aparece como não atendido na leitura. Falha
    aqui não desfaz a restauração; o savepoint isola a falha da transação. Falha dentro do motor já vira não verificado
    por regra (`_resultado_da_regra`), nunca atendido."""
    for revisao in RevisaoEstudo.objects.filter(estudo=estudo, estado__in=(ESTADO_VIGENTE, ESTADO_EM_ANALISE)):
        try:
            with transaction.atomic():
                motor.execucao_vigente(pessoa, revisao)
        except Exception:  # a restauração segue; o motor já marca a regra que falhou como não verificado
            log.exception('execução das regras ao restaurar o estudo %s falhou', estudo.pk)


def desarquivar_estudo(pessoa, estudo):
    with com_permissao(pessoa, 'criar_estudo'):
        try:
            # Ordem da trava (R8): estudo, depois a linha da Fazenda; a permissão é relida depois das duas.
            with transaction.atomic():
                estudo = Estudo.objects.select_for_update().filter(pk=estudo.pk).first()
                if estudo is None:
                    raise PermissionDenied
                if Fazenda.objects.select_for_update(no_key=True).filter(pk=estudo.fazenda_id).first() is None:
                    raise PermissionDenied
                esquecer(pessoa)
                if not pode(pessoa, 'criar_estudo', _fazenda_de(estudo)):
                    raise PermissionDenied
                if estudo.arquivada_em is None:
                    raise ValidationError('O estudo não está arquivado.', code='nao_arquivado')
                if Estudo.objects.filter(fazenda_id=estudo.fazenda_id, arquivada_em__isnull=True, nome__iexact=estudo.nome).exclude(pk=estudo.pk).exists():
                    raise ValidationError(_RESTRICOES['catalogo_estudo_nome_ativo_unico'][1], code='nome_duplicado')
                _conferir_conflito_ao_restaurar(estudo)
                Estudo.objects.filter(pk=estudo.pk).update(arquivada_em=None, arquivada_por=None, arquivamento=None)
                auditar('estudo_desarquivado', pessoa, estudo, estudo.empresa_id,
                        {'estudo_id': estudo.pk, 'fazenda_id': estudo.fazenda_id, 'nome': estudo.nome})
                _executar_regras_ao_restaurar(pessoa, estudo)
        except IntegrityError as erro:
            _traduzir(erro)
        estudo.refresh_from_db()
    return estudo


# --- checklist e contagem ---


def _linha(esperada, estado, camada):
    return {
        'estado': estado,
        'rotulo': ROTULOS_DO_ESTADO[estado],
        'tom': TOM_DO_ESTADO[estado],
        'sigla': esperada.sigla if esperada is not None else '',
        'nome': esperada.nome if esperada is not None else camada.nome,
        'descricao': esperada.descricao if esperada is not None else '',
        'obrigatoriedade': ROTULOS_DA_OBRIGATORIEDADE.get(esperada.obrigatoriedade, '') if esperada is not None else '',
        'geometrias': list(esperada.geometrias) if esperada is not None else [],
        'apenas_raster': esperada is not None and set(esperada.geometrias) == {'raster'},
        'camada_esperada_id': esperada.pk if esperada is not None else None,
        'camada_id': camada.pk if camada is not None else None,
        'camada_publica_id': str(camada.publico_id) if camada is not None else None,
        'camada_nome': camada.nome if camada is not None else '',
    }


def _agrupar_por_camada_esperada(camadas, tem_revisao, trabalho):
    """{id da camada esperada: [camada]} e as camadas sem vínculo (não previstas). Com revisão, camada sem item na
    revisão de trabalho foi retirada e não entra em nenhum dos dois (R12)."""
    por_esperada = {}
    nao_previstas = []
    for camada in camadas:
        if tem_revisao:
            if camada.pk not in trabalho:
                continue  # retirada da revisão de trabalho: não é publicada nem "não prevista"
            esperada_id = trabalho[camada.pk]
        else:
            esperada_id = camada.camada_esperada_id
        if esperada_id is None:
            nao_previstas.append(camada)
        else:
            por_esperada.setdefault(esperada_id, []).append(camada)
    return por_esperada, nao_previstas


SEM_REVISAO_VIGENTE = 'Sem revisão vigente'


def aviso_do_checklist(pessoa, estudo):
    """Aviso do topo do checklist (spec 015, R12): "Sem revisão vigente" quando não há revisão de trabalho para a pessoa,
    ou seja, nem vigente nem em análise visível a ela. Senão, None."""
    return None if revisao_de_trabalho(estudo, pessoa) is not None else SEM_REVISAO_VIGENTE


def checklist_do_estudo(pessoa, estudo):
    """Checklist da janela do estudo (R6): camadas esperadas do tipo na ordem de cadastro, depois as não previstas.

    Camada esperada ativa com camada = "publicada"; obrigatória sem camada = "faltando"; opcional e quando aplicável sem
    camada = o próprio rótulo; camada esperada arquivada com camada publicada = "Item arquivado". Camada do estudo sem
    camada esperada = "Não prevista". Com revisão no estudo, camada sem item na revisão de trabalho está retirada e não
    aparece: a ausência de item não é ausência de revisão, então a reserva `Camada.camada_esperada` só vale sem revisão.
    Só entram as camadas que a pessoa alcança (`catalogo.alcance`): a de outra sub-área não existe para ela. Função única:
    a tela e o teste leem daqui.
    """
    esperadas = list(CamadaEsperada.objects.filter(tema_id=estudo.tema_id).order_by('ordem_cadastro', 'pk'))
    camadas = list(camadas_visiveis(pessoa, _fazenda_de(estudo)).filter(estudo_id=estudo.pk).order_by('nome', 'pk'))
    tem_revisao = RevisaoEstudo.objects.filter(estudo=estudo).exists()
    trabalho = camadas_esperadas_de_trabalho(estudo, pessoa)
    por_esperada, nao_previstas = _agrupar_por_camada_esperada(camadas, tem_revisao, trabalho)
    # Marca "em análise" (R12): publicada ou não prevista numa revisão em análise que a pessoa vê.
    revisao = revisao_de_trabalho(estudo, pessoa)
    em_analise = revisao is not None and revisao.estado == ESTADO_EM_ANALISE
    linhas = []
    for esperada in esperadas:
        existentes = por_esperada.get(esperada.pk, [])
        if esperada.arquivada_em is not None:
            if not existentes:
                continue  # arquivada sem camada sai do checklist (R3)
            estado = 'arquivada'
        elif existentes:
            estado = 'publicada'
        else:
            estado = _ESTADO_DA_OBRIGATORIEDADE[esperada.obrigatoriedade]
        linhas.append(_linha(esperada, estado, existentes[0] if existentes else None))
    linhas.extend(_linha(None, 'nao_prevista', camada) for camada in nao_previstas)
    for linha in linhas:
        linha['em_analise'] = em_analise and linha['estado'] in ('publicada', 'nao_prevista')
    return linhas


def resumo_do_estudo(pessoa, estudo):
    """(publicadas, esperadas) da linha da aba Estudos: esperadas ativas do tipo e quantas delas já têm camada no alcance."""
    linhas = checklist_do_estudo(pessoa, estudo)
    publicadas = sum(1 for linha in linhas if linha['estado'] == 'publicada')
    esperadas = sum(1 for linha in linhas if linha['estado'] in ('publicada', 'faltando', 'opcional', 'quando_aplicavel'))
    return publicadas, esperadas


def linhas_de_estudo(pessoa, fazenda, arquivados=False):
    """Linhas da aba Estudos: nome, tipo e a contagem "publicadas / esperadas" de cada estudo ativo ou arquivado."""
    estudos = list(
        Estudo.objects.filter(fazenda_id=fazenda.pk, arquivada_em__isnull=not arquivados)
        .select_related('tema').order_by('nome', 'pk')
    )
    linhas = []
    for estudo in estudos:
        publicadas, esperadas = resumo_do_estudo(pessoa, estudo)
        linhas.append({'estudo': estudo, 'nome': estudo.nome, 'tipo': estudo.tema.nome,
                       'publicadas': publicadas, 'esperadas': esperadas})
    return linhas
