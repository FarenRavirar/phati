"""Regras do acervo (spec 017; R9, R11, R13, R14, R15, R17, R18, R19, R22, R43; C4; A4, A5, A6, A26).

Catálogo: criar e alterar regra. Tolerância e severidade: plataforma, base `administrador` da empresa inteira, ou quem tem
`tornar_revisao_vigente` na empresa inteira (decisão do mantenedor, 2026-12-10, corrigida no mesmo dia; checagem em código,
não ação concedível). Padrão pessoal (`classificacao`) cabe a `gerenciar_regras_acervo`. Toda alteração grava uma versão nova e
arquiva a anterior, para que o resultado antigo continue apontando para a regra que foi usada.

Motor: `executar_regras` avalia as regras de uma revisão e grava `ExecucaoValidacao` com `ResultadoRegra`. Estado é
atendido, não atendido ou não verificado (R11). Falha de verificação nunca vira atendido: exceção injetada, tolerância
ausente, data ausente, teto estourado e tipo sem avaliador nesta fase viram não verificado. Geometria inválida é erro
grave, não não verificado (R7).

Decidem erro grave o Administrador da plataforma, a base `administrador` do vínculo com a empresa inteira (decisão do
mantenedor, 2026-12-08) e quem tem `tornar_revisao_vigente` na fazenda da revisão (perfil de aprovação cartográfica, decisão
do mantenedor, 2026-12-10). Alteram tolerância ou severidade de regra a plataforma, a base `administrador` da empresa inteira e quem tem
`tornar_revisao_vigente` na empresa inteira (decisão de 2026-12-10, corrigida no mesmo dia: escopo de fazenda não altera
regra da empresa). Empresa arquivada nega a todos.
"""

import hashlib
import json
import math
import re
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from itertools import combinations
from typing import Any

from django.conf import settings
from django.contrib.gis.geos import GEOSGeometry
from django.db import DatabaseError, IntegrityError, connection, transaction
from django.db.models import Max
from django.utils import timezone
from psycopg import sql

from catalogo import atributos
from catalogo.alcance import alcance_de_feicoes_em_lote, revisoes_atuais
from catalogo.cobertura import (
    ATENDIDO, NAO_ATENDIDO, NAO_VERIFICADO, algum_toca, isentos_por_par_declarado, pares_sobrepostos, verificar_cobertura,
)
from catalogo.metadados import CARACTERE_PROIBIDO
from catalogo.models import (
    ESTADO_VIGENTE, REGRA_SEVERIDADES, REGRA_TIPOS, TIPO_CLASSIFICACAO, CamadaEsperada, ExecucaoValidacao, Feicao, ItemRevisao,
    ParSobreposicao, Regra, ResultadoRegra,
)
from permissao.pode import escopo_arquivado, escopos_da_acao, memoria_de, pode
from territorio.models import Empresa, Fazenda

ERRO_GRAVE = 'erro_grave'
INFORMACAO = 'informacao'
# Tipos que o motor avalia nesta fase. `fundiaria` (fase 3) fica não verificado, com motivo.
TIPOS_GEOMETRICOS = ('fechamento', 'cobertura', 'unicidade')
TETO_FEICOES_PADRAO = 20_000  # shortcut: teto de feições por execução, a confirmar com o mantenedor; configurável por settings
TETO_PARES_PADRAO = 1000  # shortcut: pares entre matrículas por regra antes de não verificado; valor a confirmar com o Administrador
TETO_SEGUNDOS_PADRAO = 60  # shortcut: teto de tempo por execução, a confirmar com o mantenedor; configurável por settings
LIMITE_MENSAGEM = 500
MOTIVO_SEM_FEICOES = 'sem feições na camada'  # motivo de não verificado, em quatro regras (Sonar S1192)
ROTULO_AEF_VENCIDA = 'AEF vencida: não disponível'  # rótulo de AEF vencida (spec 017, R22)
ROTULO_VALIDADE_FALTANDO = 'validade faltando'  # aviso de AEF sem validade: fica à parte, não soma e não é vencida (R22)
ROTULO_VALIDADE_INVALIDA = 'validade inválida'  # aviso de AEF com validade que não é data: fica à parte, não soma (R22)
ATRIBUTO_VALIDADE_AEF = 'validade'
# Campos da camada AEF (spec 017, R20) no jsonb `valores` da feição. O vínculo com o documento não é campo: é `VinculoDocumentoFeicao`.
CAMPOS_AEF = ('processo', 'orgao_emissor', 'data_emissao', 'validade', 'condicionantes')
CODIGO = re.compile(r'[a-z0-9_]{1,80}')
_agora = time.monotonic


class RegraNaoPermitida(Exception):
    """Pessoa sem a permissão da regra. A rota responde 404, como nas demais ações do acervo, sem dizer que a regra existe."""


class RegraInvalida(Exception):
    """Entrada recusada: a lista traz os motivos em texto, sem valor de dado."""

    def __init__(self, erros):
        super().__init__('; '.join(erros))
        self.erros = list(erros)


@dataclass(frozen=True)
class Resultado:
    """Saída de uma regra: estado, motivo (obrigatório quando não verificado) e detalhe json sem valor restrito.
    `transitorio`: falha ou teto da execução, não da entrada. Vai para o detalhe gravado (`_linha_do_resultado`) e impede o
    reaproveitamento da execução (CodeRabbit R5); não depende do texto do motivo."""

    estado: str
    motivo: str = ''
    detalhe: dict = field(default_factory=dict)
    erro_grave: bool = False
    transitorio: bool = False


@dataclass(frozen=True)
class _Feicao:
    id: int
    versao_id: int
    sigla: str | None
    camada_esperada_id: int | None
    sub_area_id: int | None
    valores: dict
    geom: GEOSGeometry
    valida: bool


@dataclass
class _Contexto:
    pessoa: Any
    revisao: Any
    datas_por_sigla: dict
    feicoes: list
    quadros: dict
    declaradas: set
    prazo: float
    excedeu: str | None
    obrigatorias: list = field(default_factory=list)  # pares (id da camada esperada, sigla); o id decide a presença (R4)
    ids_com_item: set = field(default_factory=set)
    vinculos: list = field(default_factory=list)  # [id do item, id da camada esperada, sigla, datas]: entra no hash (CodeRabbit R6)
    # Cruzamentos lidos uma vez por conjunto de feições próprias da regra (teto próprio, CodeRabbit R8): chave = ids ordenados,
    # valor = (linhas ou None, motivo ou ''). None quando a leitura não terminou (teto, prazo, escopo).
    cruzamentos: dict = field(default_factory=dict)
    dependencia_externa: dict | None = None  # só com regra `entre_matriculas` (PR 163, P2); ver `_dependencia_externa`


# ---------------------------------------------------------------- permissão (T05.4, C4)


def pode_decidir_erro_grave_e_tolerancia(pessoa, empresa_id, fazenda_id=None):
    """True se `pessoa` é o Administrador da plataforma (mesmo critério de `pode()`, decisão do mantenedor 2026-12-08), tem
    vínculo de base `administrador` com a empresa inteira (sem fazenda nem sub-área), ativo, ou tem `tornar_revisao_vigente`
    efetiva: na fazenda `fazenda_id`, quando informada (erro grave da revisão, decisão do mantenedor 2026-12-10), ou na
    empresa inteira, sem `fazenda_id` (tolerância e severidade de regra, `_pode_regra`; correção do mantenedor 2026-12-10:
    concessão só de fazenda não decide regra da empresa, nem a de Administrador de uma fazenda). Uma só checagem: a
    permissão efetiva decide, não o nome do cargo.

    Sem identidade, empresa inexistente ou arquivada: False, inclusive para a plataforma (003 R11, como em `pode()`).
    Cargo personalizado sem `tornar_revisao_vigente` e Curador sem ela seguem negados (C4). Nunca por nome de cargo.
    """
    if pessoa is None or not pessoa.is_authenticated:
        return False
    empresa = Empresa.objects.filter(pk=empresa_id).first()
    if empresa is None or escopo_arquivado(empresa):
        return False
    if pessoa.administrador_plataforma:
        return True
    if any(
        vinculo.base == 'administrador'
        and vinculo.concessao.empresa_id == empresa_id
        and vinculo.concessao.fazenda_id is None
        and vinculo.concessao.sub_area_id is None
        for vinculo in memoria_de(pessoa).vinculos
    ):
        return True
    if fazenda_id is not None:
        return pode(pessoa, 'tornar_revisao_vigente', Fazenda(pk=fazenda_id, empresa_id=empresa_id))
    # Sem fazenda: só concessão da empresa inteira (`escopos.empresas`). Escopo de fazenda age só na própria fazenda.
    escopos = escopos_da_acao(pessoa, 'tornar_revisao_vigente')
    return empresa_id in escopos.empresas and pode(pessoa, 'tornar_revisao_vigente', Empresa(pk=empresa_id))


def _pode_regra(pessoa, empresa_id, tipo):
    """Padrão pessoal: `gerenciar_regras_acervo` na empresa. Os demais tipos, e qualquer tolerância ou severidade, pela
    plataforma, pela base administrador da empresa inteira ou por `tornar_revisao_vigente` na empresa inteira (R9, R43;
    decisão do mantenedor 2026-12-10, corrigida no mesmo dia: escopo de fazenda não conta)."""
    if tipo == TIPO_CLASSIFICACAO:
        empresa = Empresa.objects.filter(pk=empresa_id).first()
        return empresa is not None and pode(pessoa, 'gerenciar_regras_acervo', empresa)
    return pode_decidir_erro_grave_e_tolerancia(pessoa, empresa_id)


# ---------------------------------------------------------------- catálogo (R9, R18)


def _id_de(pessoa):
    return pessoa.pk if pessoa is not None and pessoa.is_authenticated else None


def _texto_preenchido(valor):
    return isinstance(valor, str) and valor.strip() != ''


def _numero_nao_negativo(valor):
    if isinstance(valor, bool) or not isinstance(valor, (int, float)):
        return False
    try:  # inteiro fora da faixa do float (10**400) levanta OverflowError: entrada recusada, não erro 500 no motor
        return math.isfinite(valor) and valor >= 0
    except OverflowError:
        return False


def _erros_de_atributo(p):
    return [] if _texto_preenchido(p.get('atributo')) else ['atributo é obrigatório']


def _alvos(p):
    """Lado do alvo como lista de camadas: `alvo` pode ser uma camada (AEF) ou uma lista (soma contra soma, R15)."""
    alvo = p.get('alvo')
    return alvo if isinstance(alvo, list) else [alvo]


def _erros_de_fechamento(p):
    alvo = p.get('alvo')
    alvo_ok = _texto_preenchido(alvo) or (isinstance(alvo, list) and alvo and all(_texto_preenchido(s) for s in alvo))
    erros = [] if alvo_ok else ['alvo do fechamento é obrigatório: camada ou lista de camadas não vazia']
    soma = p.get('soma')
    if not isinstance(soma, list) or not soma or not all(_texto_preenchido(s) for s in soma):
        erros.append('soma do fechamento é uma lista de camadas não vazia')
    if 'classes' in p and not (isinstance(p['classes'], list) and all(_texto_preenchido(s) for s in p['classes'])):
        erros.append('classes da sobreposição é uma lista de camadas')
    return erros


def _erros_de_unicidade(p):
    if 'atributo' in p:  # presente é validado: None, vazio, número ou só espaço recusam, mesmo com outro modo
        return [] if _texto_preenchido(p['atributo']) else ['unicidade: atributo precisa ser texto não vazio']
    if p.get('geometria') is True or p.get('entre_matriculas') is True:
        return []
    return ['unicidade precisa de atributo, geometria ou entre_matriculas']


def _erros_de_validade(p):
    return [] if _texto_preenchido(p.get('atributo')) else ['validade precisa do atributo com a data']


def _erros_de_classificacao(p):
    return [] if _texto_preenchido(p.get('padrao')) else ['padrão pessoal sem texto']


_ERROS_POR_TIPO = {
    'atributo': _erros_de_atributo, 'fechamento': _erros_de_fechamento, 'unicidade': _erros_de_unicidade,
    'validade': _erros_de_validade, 'cobertura': _erros_de_fechamento, TIPO_CLASSIFICACAO: _erros_de_classificacao,
}


def _erros_dos_parametros(tipo, p):
    erros = []
    if 'tolerancia' in p and not _numero_nao_negativo(p['tolerancia']):
        erros.append('tolerância deve ser número não negativo')
    return erros + _ERROS_POR_TIPO.get(tipo, lambda _p: [])(p)


def _erros_da_severidade(tipo, severidade):
    if tipo == TIPO_CLASSIFICACAO:
        return [] if severidade is None else ['padrão pessoal não tem severidade']
    if tipo == 'presenca' and severidade != 'alerta_de_regra':  # presença é só alerta (R3, achado CodeRabbit R10)
        return ['presença só aceita severidade de alerta']
    return [] if severidade in REGRA_SEVERIDADES else ['severidade desconhecida']


def _erros_da_mensagem(mensagem):
    if not isinstance(mensagem, str):
        return ['mensagem deve ser texto']
    if len(mensagem) > LIMITE_MENSAGEM:
        return [f'mensagem passa de {LIMITE_MENSAGEM} caracteres']
    return ['mensagem tem caractere de controle ou < >'] if CARACTERE_PROIBIDO.search(mensagem) else []


def _validar(codigo, tipo, parametros, severidade, mensagem):
    erros = []
    if not isinstance(codigo, str) or not CODIGO.fullmatch(codigo):
        erros.append('código: use letras minúsculas, números e _ (até 80)')
    if tipo not in REGRA_TIPOS:
        erros.append('tipo desconhecido')
    if not isinstance(parametros, dict):
        erros.append('parâmetros devem ser um objeto')
    elif tipo in REGRA_TIPOS:
        erros.extend(_erros_dos_parametros(tipo, parametros))
    erros.extend(_erros_da_severidade(tipo, severidade))
    erros.extend(_erros_da_mensagem(mensagem))
    if erros:
        raise RegraInvalida(erros)
    return {'codigo': codigo, 'tipo': tipo, 'parametros': parametros, 'severidade': severidade, 'mensagem': mensagem}


def criar_regra(pessoa, empresa_id, *, codigo, tipo, parametros, severidade=None, mensagem=''):
    """Cria a regra (versão 1) da empresa. Permissão antes da validação: quem não pode, não aprende as regras de entrada."""
    if not _pode_regra(pessoa, empresa_id, tipo):
        raise RegraNaoPermitida()
    dados = _validar(codigo, tipo, parametros, severidade, mensagem)
    if Regra.objects.filter(empresa_id=empresa_id, codigo=codigo).exists():
        raise RegraInvalida(['código já usado nesta empresa'])
    try:
        with transaction.atomic():  # savepoint: a recusa de corrida não derruba a transação de quem chama
            return Regra.objects.create(empresa_id=empresa_id, versao=1, criado_por_id=_id_de(pessoa), **dados)
    except IntegrityError as erro:
        # Só a versão única da empresa vira recusa de negócio (corrida com outra criação); o resto propaga (CodeRabbit R11).
        if 'regra_versao_unica_na_empresa' not in str(erro):
            raise
        raise RegraInvalida(['código já usado nesta empresa']) from None


def alterar_regra(pessoa, regra_id, *, parametros, severidade=None, mensagem=''):
    """Grava a versão seguinte da regra e arquiva a anterior. Tipo e código não mudam. Regra de outra empresa ou inexistente
    responde como sem permissão (não revela que existe)."""
    atual = Regra.objects.filter(pk=regra_id, arquivada_em__isnull=True).first()
    if atual is None or not _pode_regra(pessoa, atual.empresa_id, atual.tipo):
        raise RegraNaoPermitida()
    dados = _validar(atual.codigo, atual.tipo, parametros, severidade, mensagem)
    with transaction.atomic():
        # Relê com trava: outra alteração concorrente pode ter arquivado a regra depois da leitura acima. Sem isso, duas
        # sucessoras ativas da mesma versão (CodeRabbit).
        travada = Regra.objects.select_for_update().filter(pk=atual.pk, arquivada_em__isnull=True).first()
        if travada is None:
            raise RegraInvalida(['regra já foi alterada: recarregue e tente de novo'])
        ultima = Regra.objects.filter(empresa_id=atual.empresa_id, codigo=atual.codigo).aggregate(v=Max('versao'))['v']
        nova = Regra.objects.create(
            empresa_id=atual.empresa_id, versao=ultima + 1, criado_por_id=_id_de(pessoa), **dados,
        )
        Regra.objects.filter(pk=atual.pk).update(arquivada_em=timezone.now())
    return nova


def regras_vigentes(empresa_id):
    """Regras não arquivadas da empresa, sem os padrões pessoais (que não são avaliados pelo motor)."""
    return Regra.objects.filter(empresa_id=empresa_id, arquivada_em__isnull=True).exclude(tipo=TIPO_CLASSIFICACAO)


# ---------------------------------------------------------------- motor (R9, R11, R13)


def _ausente(valor):
    return valor is None or (isinstance(valor, str) and not valor.strip())


def _nao_verificado(motivo, **detalhe):
    return Resultado(NAO_VERIFICADO, motivo, detalhe)


def _transitorio(motivo):
    """Não verificado por falha ou teto da execução (prazo, tamanho, falha de leitura): não reaproveitável."""
    return Resultado(NAO_VERIFICADO, motivo, transitorio=True)


def _nao_atendido(motivo, **detalhe):
    return Resultado(NAO_ATENDIDO, motivo, detalhe)


def _atendido():
    return Resultado(ATENDIDO)


def _agregar(resultados):
    """Junta as checagens de uma regra: não atendido vence, depois não verificado; tudo atendido é atendido. Basta um modo
    transitório para a regra inteira ser transitória: a área divergente não esconde o teto de pares do outro modo."""
    ruins = [r for r in resultados if r.estado != ATENDIDO]
    if not ruins:
        return _atendido()
    estado = NAO_ATENDIDO if any(r.estado == NAO_ATENDIDO for r in ruins) else NAO_VERIFICADO
    return Resultado(
        estado, '; '.join(r.motivo for r in ruins), {'modos': [r.detalhe for r in ruins]},
        erro_grave=any(r.erro_grave for r in ruins), transitorio=any(r.transitorio for r in ruins),
    )


def _siglas_da_regra(regra):
    p = regra.parametros
    if regra.tipo in ('fechamento', 'cobertura'):
        return [*_alvos(p), *p['soma'], *p.get('classes', [])]
    if regra.tipo == 'quadro':
        return []
    return None if p.get('camada') is None else [p['camada']]


def _feicoes_por_siglas(ctx, siglas):
    return [f for f in ctx.feicoes if f.sigla in siglas]


def _feicoes_da_regra(regra, ctx):
    siglas = _siglas_da_regra(regra)
    return ctx.feicoes if siglas is None else _feicoes_por_siglas(ctx, siglas)


def _declaradas(empresa_id, tema_id):
    """Pares declarados do tema da revisão (R13): pares de outro tema não entram."""
    return set(ParSobreposicao.objects.filter(empresa_id=empresa_id, tema_id=tema_id).values_list('camada_a_id', 'camada_b_id'))


def _teto_feicoes():
    return getattr(settings, 'REGRAS_TETO_FEICOES', TETO_FEICOES_PADRAO)


def _teto_segundos():
    return getattr(settings, 'REGRAS_TETO_SEGUNDOS', TETO_SEGUNDOS_PADRAO)


def _teto_pares():
    return getattr(settings, 'REGRAS_TETO_PARES', TETO_PARES_PADRAO)


def _valores_oficiais_da_linha(linha):
    """Valores que o motor avalia: o importado, trocado pelo último validado de cada nome (`valores_validados_da_feicao`)."""
    importado = linha['valores'] if isinstance(linha['valores'], dict) else {}
    validados = linha['_validados'] or {}
    return {**importado, **{nome: validado['valor'] for nome, validado in validados.items()}}


def _carregar_feicoes(por_versao, prazo):
    """(feições, motivo de teto ou None). Confere o prazo a cada feição, antes da validação de geometria (achado CodeRabbit 5):
    prazo esgotado devolve a lista parcial com o motivo, e `_contexto` marca a execução como transitória.
    Os valores são os oficiais (último validado de cada nome, sobre o importado): o motor avalia o que a feição mostra (achado 1
    da PR 172). Vêm na mesma consulta que lê a feição, então o instantâneo é um só."""
    linhas = Feicao.objects.filter(versao_id__in=list(por_versao)).order_by('pk').annotate(
        _validados=atributos.valores_validados_da_feicao()).values('id', 'versao_id', 'sub_area_id', 'valores', 'geometria', '_validados')
    feicoes = []
    for linha in linhas:
        if _agora() >= prazo:
            return feicoes, MOTIVO_TETO_TEMPO
        item = por_versao[linha['versao_id']]
        ce = item.camada_esperada
        geom = linha['geometria']
        feicoes.append(_Feicao(
            id=linha['id'], versao_id=linha['versao_id'], sigla=ce.sigla if ce else None,
            camada_esperada_id=item.camada_esperada_id, sub_area_id=linha['sub_area_id'],
            valores=_valores_oficiais_da_linha(linha), geom=geom, valida=geom.valid,
        ))
    return feicoes, None


def _contexto(pessoa, revisao, quadros):
    # Prazo tomado antes da primeira leitura (achado CodeRabbit 5): a preparação (itens, feições, pares) conta no teto.
    prazo = _agora() + _teto_segundos()
    itens = list(ItemRevisao.objects.filter(revisao=revisao).select_related('camada_esperada', 'versao').order_by('pk'))
    por_versao = {item.versao_id: item for item in itens}
    datas = {}
    for item in itens:
        if item.camada_esperada_id is not None:
            datas.setdefault(item.camada_esperada.sigla, set()).add(item.versao.data_referencia)
    excedeu = None
    feicoes = []
    if Feicao.objects.filter(versao_id__in=list(por_versao)).count() > _teto_feicoes():
        excedeu = 'teto de feições excedido'
    else:
        feicoes, excedeu = _carregar_feicoes(por_versao, prazo)
    return _Contexto(
        pessoa=pessoa, revisao=revisao, datas_por_sigla=datas, feicoes=feicoes, quadros=quadros or {},
        declaradas=_declaradas(revisao.empresa_id, revisao.estudo.tema_id), prazo=prazo, excedeu=excedeu,
        obrigatorias=_obrigatorias(revisao),
        ids_com_item={i.camada_esperada_id for i in itens if i.camada_esperada_id is not None},
        # Vínculo = item da revisão com a camada esperada: trocar para outra camada da mesma sigla muda o id e a entrada.
        vinculos=sorted([i.pk, i.camada_esperada_id, i.camada_esperada.sigla if i.camada_esperada_id else None,
                         str(i.versao.data_referencia)] for i in itens),
    )


def _obrigatorias(revisao):
    """Camadas esperadas marcadas obrigatória no tema do estudo, não arquivadas (R3, decisão 13), como pares
    (id, sigla). O id decide a presença (R4): duas camadas de mesma sigla em temas diferentes não se confundem. Entram no
    `entrada_hash`: mudar a marcação muda a entrada e a execução antiga não é reaproveitada."""
    return sorted([pk, sigla] for pk, sigla in CamadaEsperada.objects.filter(
        tema_id=revisao.estudo.tema_id, obrigatoriedade='obrigatoria', arquivada_em__isnull=True,
    ).values_list('pk', 'sigla'))


def _geometria_invalida(regra, ctx):
    """Feição de geometria inválida em regra geométrica vira não atendido com erro grave; `None` quando não há."""
    if regra.tipo not in TIPOS_GEOMETRICOS:
        return None
    invalidas = [f.id for f in _feicoes_da_regra(regra, ctx) if not f.valida]
    if not invalidas:
        return None
    return Resultado(NAO_ATENDIDO, f'geometria inválida em {len(invalidas)} feição(ões)', {'feicoes': invalidas}, erro_grave=True)


def _avaliar(regra, ctx):
    if regra.tipo == 'presenca':  # não lê feições: a ausência de camada obrigatória vale mesmo com teto de feições excedido
        return _presenca(regra, ctx)
    if ctx.excedeu:
        return _transitorio(ctx.excedeu)
    if _agora() >= ctx.prazo:
        return _transitorio(MOTIVO_TETO_TEMPO)
    avaliador = _AVALIADORES.get(regra.tipo)
    if avaliador is None:
        return _nao_verificado(f'tipo {regra.tipo} ainda não avaliado nesta fase')
    falha = _geometria_invalida(regra, ctx)
    return falha if falha is not None else avaliador(regra, ctx)


class _TetoDeTempo(Exception):
    """Prazo da execução esgotado antes de uma consulta: `_resultado_da_regra` a converte em teto de tempo (transitório)."""


def _aplicar_prazo(ctx):
    """`statement_timeout` = prazo restante a partir de agora, até o fim da transação ou do savepoint (`set_config(..., true)`).
    Chamada antes de cada consulta de área (CodeRabbit R3): cada uma recebe o restante do momento, não o do início da regra.
    Prazo esgotado não executa a consulta: levanta `_TetoDeTempo`."""
    restante = ctx.prazo - _agora()
    if restante <= 0:
        raise _TetoDeTempo()
    restante_ms = max(1, int(restante * 1000))  # inteiro calculado aqui, não entrada do usuário
    with connection.cursor() as consulta:
        consulta.execute("SELECT set_config('statement_timeout', %s, true)", [str(restante_ms)])


@contextmanager
def _limite_de_tempo(ctx):
    """`statement_timeout` = prazo restante (`_aplicar_prazo`), só até o fim da transação ou do savepoint. Ao sair,
    volta ao valor anterior da conexão, não ao DEFAULT. Falha na restauração não substitui a falha do corpo, e não é tentada
    em conexão inutilizável (o savepoint de quem chama desfaz o ajuste)."""
    with connection.cursor() as consulta:
        consulta.execute("SELECT current_setting('statement_timeout')")
        anterior = consulta.fetchone()[0]
    try:
        _aplicar_prazo(ctx)
        yield
    finally:
        if connection.is_usable():
            try:
                with connection.cursor() as consulta:
                    consulta.execute("SELECT set_config('statement_timeout', %s, true)", [anterior])
            except DatabaseError:
                pass  # a limpeza não substitui a falha original; o savepoint desfaz ou a transação abortada segue abortada


def _resultado_da_regra(regra, ctx):
    """Uma regra por savepoint, com o prazo restante como `statement_timeout` (R6). Resultado de consulta que termina depois
    do prazo não vale: não verificado, nunca atendido nem lista parcial. Exceção vira não verificado (R11, A4)."""
    try:
        with transaction.atomic(), _limite_de_tempo(ctx):
            resultado = _avaliar(regra, ctx)
        # Depois da saída do savepoint e da restauração do timeout: a limpeza também conta no prazo (CodeRabbit).
        if _agora() >= ctx.prazo:
            return _transitorio(MOTIVO_TETO_TEMPO)
        return resultado
    except Exception as erro:
        if _agora() >= ctx.prazo:
            return _transitorio(MOTIVO_TETO_TEMPO)
        return _transitorio(f'erro ao avaliar a regra ({type(erro).__name__})')


def _atributo(regra, ctx):
    nome = regra.parametros['atributo']
    feicoes = _feicoes_da_regra(regra, ctx)
    if not feicoes:
        return _nao_verificado(MOTIVO_SEM_FEICOES)
    sem_valor = [f.id for f in feicoes if _ausente(f.valores.get(nome))]
    if sem_valor:
        return _nao_atendido(f'{len(sem_valor)} feição(ões) sem {nome}', feicoes=sem_valor)
    return _atendido()


def _data_iso(valor):
    try:
        return date.fromisoformat(valor)
    except (TypeError, ValueError):
        return None


def _separar_validades(feicoes, nome, referencia):
    """Separa vencidas (data anterior à referência), faltando (valor ausente) e inválidas (valor que não é data ISO)."""
    vencidas, faltando, invalidas = [], [], []
    for f in feicoes:
        valor = f.valores.get(nome)
        if _ausente(valor):
            faltando.append(f.id)
            continue
        data = _data_iso(valor)
        if data is None:
            invalidas.append(f.id)
        elif data < referencia:
            vencidas.append(f.id)
    return vencidas, faltando, invalidas


def _validade(regra, ctx):
    referencia = ctx.revisao.data_referencia
    if referencia is None:
        return _nao_verificado('data de referência da revisão ausente')
    feicoes = _feicoes_da_regra(regra, ctx)
    if not feicoes:
        return _nao_verificado(MOTIVO_SEM_FEICOES)
    vencidas, faltando, invalidas = _separar_validades(feicoes, regra.parametros['atributo'], referencia)
    if vencidas:
        return _nao_atendido(ROTULO_AEF_VENCIDA, feicoes=vencidas)
    if faltando or invalidas:
        return _nao_verificado(f'validade ausente ou inválida em {len(faltando) + len(invalidas)} feição(ões)')
    return _atendido()


def saldo_aef_disponivel(feicoes, data_referencia):
    """Saldo de AEF disponível na revisão (spec 017, R22). A validade é comparada com a data de referência da revisão, nunca
    com a data da consulta (ALTO-10). Validade anterior à referência sai do disponível, com o rótulo. Validade ausente ou
    inválida não é vencida nem zero: vai a `sem_validade` com o aviso próprio (`ROTULO_VALIDADE_FALTANDO` ou
    `ROTULO_VALIDADE_INVALIDA`), fora do disponível (decisão do mantenedor, 2026-12-10, a confirmar pelo Administrador).
    Referência ausente dá "não verificado" e nenhum disponível."""
    if data_referencia is None:
        return {'situacao': NAO_VERIFICADO, 'motivo': 'data de referência da revisão ausente', 'disponiveis': [],
                'vencidas': [], 'sem_validade': [], 'rotulo': None}
    vencidas, faltando, invalidas = _separar_validades(feicoes, ATRIBUTO_VALIDADE_AEF, data_referencia)
    avisos = ([{'id': i, 'aviso': ROTULO_VALIDADE_FALTANDO} for i in faltando]
              + [{'id': i, 'aviso': ROTULO_VALIDADE_INVALIDA} for i in invalidas])
    fora = set(vencidas) | {a['id'] for a in avisos}
    return {'situacao': 'verificado', 'motivo': None, 'disponiveis': [f.id for f in feicoes if f.id not in fora],
            'vencidas': vencidas, 'sem_validade': avisos, 'rotulo': ROTULO_AEF_VENCIDA if vencidas else None}


def _presenca(regra, ctx):
    """Camada marcada obrigatória e ausente da revisão gera o alerta da regra. Não marcada e ausente não gera nada (R3)."""
    ausentes = [sigla for pk, sigla in ctx.obrigatorias if pk not in ctx.ids_com_item]
    if ausentes:
        return _nao_atendido(f'camada obrigatória ausente: {", ".join(ausentes)}', siglas=ausentes)
    return _atendido()


def _quadro(regra, ctx):
    dados = ctx.quadros.get(regra.codigo)
    if dados is None:
        return _nao_verificado('quadro de áreas não informado')
    referencia, classes = dados.get('referencia'), dados.get('classes') or []
    if referencia is None:
        return _nao_verificado('área de referência ausente')
    if not classes or any(c is None for c in classes):
        return _nao_verificado('classe sem área informada')
    if not all(isinstance(v, Decimal) for v in [referencia, *classes]):
        raise TypeError('áreas do quadro têm de ser Decimal')
    soma = soma_excede_referencia(referencia, classes)
    if soma is not None:
        return _nao_atendido('soma das classes maior que a área de referência',
                             soma=str(soma), referencia=str(referencia))
    return _atendido()


def soma_excede_referencia(referencia, classes):
    """Soma das classes quando passa da área de referência (decisão 25, R30), senão `None`. Único ponto da regra `quadro`;
    o quadro de áreas (`catalogo/quadro_areas.py`) usa o mesmo, para o alerta não ter segunda conta."""
    soma = sum(classes, Decimal(0))
    return soma if soma > referencia else None


def _area_uniao(ids, ctx):
    """Área em m² da união das feições, no geography (elipsoide WGS84). `None` se não houver geometria. Reaplica o prazo
    restante antes da consulta (`_aplicar_prazo`); prazo esgotado levanta `_TetoDeTempo`."""
    _aplicar_prazo(ctx)
    with connection.cursor() as consulta:
        consulta.execute(
            sql.SQL('SELECT ST_Area(ST_Union(geometria)::geography) FROM {tabela} WHERE id = ANY(%s)').format(
                tabela=sql.Identifier(Feicao._meta.db_table)),
            [ids],
        )
        return consulta.fetchone()[0]


def _motivo_das_datas(siglas, ctx):
    datas = set().union(*(ctx.datas_por_sigla[s] for s in siglas))
    if None in datas:
        return 'data de referência ausente em camada do fechamento'
    return 'datas de referência divergentes entre camadas' if len(datas) > 1 else ''


def _comparar_areas(ids_alvo, ids_soma, tolerancia, ctx):
    """Soma contra soma (R14, R15): cada lado é a união das suas feições (classe sobreposta entra uma vez, decisão 24).
    `tolerancia` é área em m² (a área é m²; R18 diz "em metros", divergência listada no gate T2.7g de `tasks.md`)."""
    area_alvo = _area_uniao(ids_alvo, ctx)
    area_soma = _area_uniao(ids_soma, ctx)
    if area_alvo is None or area_soma is None:
        return _nao_verificado('área não calculada')
    diferenca = abs(area_alvo - area_soma)
    if diferenca <= float(tolerancia):
        return _atendido()
    return _nao_atendido('área do fechamento diverge da soma além da tolerância', diferenca_m2=f'{diferenca:.2f}')


def _sobreposicoes_indevidas(feicoes, declaradas, limite):
    """Pares de feições de classes diferentes que se cruzam e cujo par de classes não está declarado (R17). A elegibilidade
    é filtrada no banco (`pares_sobrepostos`), antes do teto. `None` quando passa do teto: não há lista completa."""
    com_classe = [(f.id, f.camada_esperada_id) for f in feicoes if f.camada_esperada_id is not None]
    pares, estourou = pares_sobrepostos(com_classe, declaradas, limite)
    if estourou:
        return None
    return [[a, b] for a, b in pares]


def _checar_sobreposicao(p, ctx):
    """Sobreposição indevida entre classes de um mesmo lado (alvo ou soma). Cruzar os lados é a comparação, não erro: em
    R15 a AUA do alvo e o Talhonamento da soma ocupam o mesmo chão por construção."""
    if not p.get('classes'):
        return _atendido()
    pares = []
    for lado in (_alvos(p), p['soma']):
        do_lado = [c for c in p['classes'] if c in lado]
        do_lado_pares = _sobreposicoes_indevidas(_feicoes_por_siglas(ctx, do_lado), ctx.declaradas, _teto_pares())
        if do_lado_pares is None:
            return _transitorio(MOTIVO_TETO_SOBREPOSICAO)
        pares += do_lado_pares
    if pares:
        return _nao_atendido(f'{len(pares)} sobreposição(ões) indevida(s) entre classes', pares=pares)
    return _atendido()


def _pre_fechamento(p, ctx):
    """Checagens comuns de fechamento e cobertura: tolerância, camadas, datas e feições. `None` quando tudo passa."""
    if p.get('tolerancia') is None:
        return _nao_verificado('tolerância não definida pela empresa')
    siglas = [*_alvos(p), *p['soma']]
    ausentes = sorted({s for s in siglas if s not in ctx.datas_por_sigla})
    if ausentes:
        return _nao_verificado(f'camada ausente na revisão: {", ".join(ausentes)}')
    motivo = _motivo_das_datas(siglas, ctx)
    if motivo:
        return _nao_verificado(motivo)
    if not _feicoes_por_siglas(ctx, _alvos(p)) or not _feicoes_por_siglas(ctx, p['soma']):
        return _nao_verificado('sem feições em uma das camadas do fechamento')
    return None


def _fechamento(regra, ctx):
    p = regra.parametros
    falha = _pre_fechamento(p, ctx)
    if falha is not None:
        return falha
    ids_alvo = [f.id for f in _feicoes_por_siglas(ctx, _alvos(p))]
    ids_soma = [f.id for f in _feicoes_por_siglas(ctx, p['soma'])]
    return _agregar([_comparar_areas(ids_alvo, ids_soma, p['tolerancia'], ctx), _checar_sobreposicao(p, ctx)])


def _pares_declarados_na_soma(p, ctx):
    """Algum par de classes da soma está declarado como sobreposição permitida (R17)."""
    ces = sorted({f.camada_esperada_id for f in _feicoes_por_siglas(ctx, p['soma']) if f.camada_esperada_id is not None})
    return any(tuple(par) in ctx.declaradas for par in combinations(ces, 2))


def _cobertura(regra, ctx):
    """Cobertura do alvo pela soma (R16, R17). Par declarado na soma: a sobreposição é permitida e a classe sobreposta entra
    uma vez (decisão 24); sobreposição de par não declarado continua alerta, sem não verificado por causa do par declarado."""
    p = regra.parametros
    falha = _pre_fechamento(p, ctx)
    if falha is not None:
        return falha
    permitida = _pares_declarados_na_soma(p, ctx)
    if permitida:
        indevidas = _sobreposicoes_indevidas(_feicoes_por_siglas(ctx, p['soma']), ctx.declaradas, _teto_pares())
        if indevidas is None:
            return _transitorio(MOTIVO_TETO_SOBREPOSICAO)
        if indevidas:
            return _nao_atendido(f'{len(indevidas)} sobreposição(ões) indevida(s) entre classes da soma', pares=indevidas)
    ids_alvo = [f.id for f in _feicoes_por_siglas(ctx, _alvos(p))]
    soma = _feicoes_por_siglas(ctx, p['soma'])
    ids_soma = [f.id for f in soma]
    isentos = []
    if permitida:
        # Só as feições do par declarado são isentas da aresta (R1). Se uma delas toca outra que não é isenta, a aresta
        # entre elas não se verifica: não é atendido (nao_verificado).
        isentos = isentos_por_par_declarado([(f.id, f.camada_esperada_id) for f in soma if f.camada_esperada_id is not None],
                                            ctx.declaradas)
        isentos_set = set(isentos)
        if isentos and algum_toca(isentos, [i for i in ids_soma if i not in isentos_set]):
            return _nao_verificado('feição de par declarado encosta em feição não isenta: aresta não verificável')
    c = verificar_cobertura(ids_alvo, ids_soma, p['tolerancia'], sobreposicao_permitida=permitida, ids_isentos=isentos)
    return Resultado(c.estado, c.motivo, c.detalhe, c.erro_grave, c.transitorio)


def _matricula_repetida(feicoes, nome):
    if not feicoes:
        return _nao_verificado(MOTIVO_SEM_FEICOES)
    grupos = {}
    for f in feicoes:
        if not _ausente(f.valores.get(nome)):
            grupos.setdefault(json.dumps(f.valores[nome], sort_keys=True), []).append(f.id)
    if not grupos:
        # Sem o nome do atributo: o motivo sai na leitura, e a coluna pode ser restrita (achado CodeRabbit 4).
        return _nao_verificado('atributo ausente em todas as feições')
    repetidas = [ids for ids in grupos.values() if len(ids) > 1]
    if repetidas:
        return _nao_atendido(f'{nome} repetido em {len(repetidas)} valor(es)', grupos=repetidas)
    return _atendido()


def _geometria_duplicada(feicoes):
    """Geometria igual = mesmo WKB (mesma ordem de vértices). Igualdade topológica fica para o motor de cobertura."""
    if not feicoes:
        return _nao_verificado(MOTIVO_SEM_FEICOES)
    grupos = {}
    for f in feicoes:
        grupos.setdefault(f.geom.wkb, []).append(f.id)
    repetidas = [ids for ids in grupos.values() if len(ids) > 1]
    if repetidas:
        return _nao_atendido(f'geometria duplicada em {len(repetidas)} grupo(s)', grupos=repetidas)
    return _atendido()


def _no_alcance(alcance, sub_area_id):
    """`alcance` é `None` (fazenda inteira) ou a lista de sub-áreas que a pessoa lê."""
    return alcance is None or (sub_area_id is not None and sub_area_id in alcance)


def _no_alcance_da_fazenda(alcances, fazenda_id, sub_area_id):
    """Quem não tem alcance na fazenda (ausente do mapa, por RLS ou por `pode`) não recebe o dado dela (fail-closed)."""
    return fazenda_id in alcances and _no_alcance(alcances[fazenda_id], sub_area_id)


def _entre_matriculas(regra, ctx):
    """Pares entre matrículas das feições desta regra. A execução guarda todos os pares (ids), sem filtrar pelo alcance de
    quem executa: a execução é compartilhada, e cada leitor vê o que o próprio alcance mostra (`resultados_da_fazenda`,
    decisão 22). A contagem "fora do seu alcance" também sai na leitura, não aqui."""
    proprias = [f for f in _feicoes_da_regra(regra, ctx) if f.camada_esperada_id is not None]
    if not proprias:
        return _nao_verificado('sem feições com tipo de camada para cruzar')
    linhas, motivo = _cruzamentos_da_regra(regra, ctx)
    if linhas is None:  # teto, prazo ou escopo: a leitura não terminou
        return _transitorio(motivo)
    if not linhas:
        return _atendido()
    return _nao_atendido('sobreposição entre matrículas', pares=[[a, b] for a, b, _fazenda, _sub in linhas])


def _unicidade(regra, ctx):
    p = regra.parametros
    feicoes = _feicoes_da_regra(regra, ctx)
    checagens = []
    if 'atributo' in p:
        checagens.append(_matricula_repetida(feicoes, p['atributo']))
    if p.get('geometria') is True:
        checagens.append(_geometria_duplicada(feicoes))
    if p.get('entre_matriculas') is True:
        checagens.append(_entre_matriculas(regra, ctx))
    return _agregar(checagens)


_AVALIADORES = {
    'atributo': _atributo, 'fechamento': _fechamento, 'cobertura': _cobertura, 'quadro': _quadro,
    'unicidade': _unicidade, 'validade': _validade, 'presenca': _presenca,
}


def _cruzamentos(revisao, ctx, proprias):
    """Cruzamentos das feições próprias (`proprias`, com classe) com as outras matrículas, pela função do banco (C1: sob o
    papel `app` a RLS esconderia a outra fazenda). Devolve `(linhas, motivo)`: linhas são (id própria, id outra, fazenda outra,
    sub-área outra); `motivo` explica a falta delas (teto de pares, prazo, escopo) e é '' quando a leitura terminou. O teto
    de pares conta só os pares destas feições (CodeRabbit R8). O prazo é conferido antes e depois da consulta (R6): nunca
    `atendido` com leitura que acabou fora do prazo."""
    if not proprias:
        return [], ''
    if _agora() >= ctx.prazo:
        return None, MOTIVO_TETO_TEMPO
    limite = _teto_pares()
    try:
        with transaction.atomic(), _limite_de_tempo(ctx), connection.cursor() as consulta:
            consulta.execute(
                'SELECT id_propria, id_outra, fazenda_outra, sub_area_outra FROM '
                'catalogo_cruzamentos_entre_matriculas(%s, %s, %s::bigint[], %s::bigint[], %s)',
                [revisao.empresa_id, revisao.fazenda_id, [f.id for f in proprias],
                 [f.camada_esperada_id for f in proprias], limite + 1],
            )
            linhas = [tuple(linha) for linha in consulta.fetchall()]
    except _TetoDeTempo:  # prazo esgotado antes da consulta (`_aplicar_prazo`): a leitura não terminou
        return None, MOTIVO_TETO_TEMPO
    except DatabaseError:
        return None, 'cruzamento com outras matrículas não concluiu: prazo, teto ou escopo'
    if _agora() >= ctx.prazo:
        return None, MOTIVO_TETO_TEMPO
    if len(linhas) > limite:
        return None, f'pares entre matrículas acima de {limite}'
    return linhas, ''


def _cruzamentos_da_regra(regra, ctx):
    """Leitura dos cruzamentos das feições próprias da regra. Regras com o mesmo conjunto de feições compartilham a leitura;
    conjuntos diferentes têm teto próprio (CodeRabbit R8): uma camada cheia de pares não derruba a regra de outra."""
    proprias = [f for f in _feicoes_da_regra(regra, ctx) if f.camada_esperada_id is not None]
    chave = tuple(sorted(f.id for f in proprias))
    if chave not in ctx.cruzamentos:
        ctx.cruzamentos[chave] = _cruzamentos(ctx.revisao, ctx, proprias)
    return ctx.cruzamentos[chave]


def _dependencia_externa(regras, ctx):
    """O que as regras `entre_matriculas` leem de outras fazendas (PR 163, Codex P2): os cruzamentos de cada conjunto. Sem
    essa regra, `None`: a entrada não muda. Entram no hash e são avaliados com as mesmas leituras (R9): uma leitura só. O
    alcance de quem executa não entra: a execução é compartilhada (ver `_entre_matriculas`)."""
    if not any(r.tipo == 'unicidade' and r.parametros.get('entre_matriculas') is True for r in regras):
        return None
    for regra in regras:
        if regra.tipo == 'unicidade' and regra.parametros.get('entre_matriculas') is True:
            _cruzamentos_da_regra(regra, ctx)
    # Leitura que não terminou entra como `None`, sem o motivo: teto, prazo e falha são o mesmo estado da entrada. Com o
    # texto no hash, GET e aprovação com causas transitórias diferentes divergiam sem a entrada ter mudado (CI navegador).
    return {'cruzamentos': [
        [list(chave), None if linhas is None else [list(linha) for linha in linhas]]
        for chave, (linhas, _motivo) in sorted(ctx.cruzamentos.items())
    ]}


# Mensagem única de "leitura incompleta": a vigência (revisao.py) e a publicação (publicacao.py) recusam com o mesmo texto.
MENSAGEM_LEITURA_INCOMPLETA = 'cruzamento com outras matrículas não terminou (prazo, teto ou falha): recarregue a página e tente de novo'


def leitura_de_cruzamento_incompleta(execucao):
    """A execução tem leitura de cruzamentos entre matrículas que não terminou (teto, prazo ou falha). Essa execução não
    serve à vigência: quem aprova recusa com mensagem própria, sem divergência de hash e sem aceitar o alerta."""
    return ResultadoRegra.objects.filter(
        execucao=execucao, detalhe__transitorio=True, regra__tipo='unicidade', regra__parametros__entre_matriculas=True,
    ).exists()


def _entrada_hash(revisao, regras, ctx):
    """SHA-256 da entrada: revisão, data de referência, regras, camadas, feições (valores e geometria), quadros e pares.
    Ordem de cadastro não entra (regras e feições vêm ordenadas). Com regra `entre_matriculas`, entra também a dependência
    de outras matrículas (`_dependencia_externa`)."""
    entrada = {
        'revisao': revisao.pk,
        'data_referencia': str(revisao.data_referencia),
        'regras': [[r.codigo, r.versao, r.tipo, r.parametros, r.severidade] for r in regras],
        'camadas': sorted([sigla, sorted(str(d) for d in datas)] for sigla, datas in ctx.datas_por_sigla.items()),
        'vinculos': ctx.vinculos,  # CodeRabbit R6: trocar o vínculo para outra camada da mesma sigla muda a entrada
        'feicoes': [[f.id, f.versao_id, f.sigla, f.camada_esperada_id, f.sub_area_id, f.valores, f.geom.wkb.hex()]
                    for f in ctx.feicoes],
        'quadros': ctx.quadros,
        'declaradas': sorted(ctx.declaradas),
        'obrigatorias': ctx.obrigatorias,
    }
    if ctx.dependencia_externa is not None:  # sem a regra, o hash fica como era (não muda execuções já gravadas)
        entrada['dependencia_externa'] = ctx.dependencia_externa
    texto = json.dumps(entrada, sort_keys=True, separators=(',', ':'), default=str)
    return hashlib.sha256(texto.encode()).hexdigest()


def _linha_do_resultado(execucao, regra, resultado):
    severidade = ERRO_GRAVE if resultado.erro_grave else regra.severidade
    # Falha ou teto grava o indicador no detalhe (sem migração): `_reutilizavel` lê esse campo, não o texto do motivo.
    detalhe = {**resultado.detalhe, 'transitorio': True} if resultado.transitorio else resultado.detalhe
    return ResultadoRegra(
        empresa_id=execucao.empresa_id, execucao=execucao, regra=regra, alvo_revisao_id=execucao.alvo_revisao_id,
        severidade=severidade,
        estado=resultado.estado, motivo=resultado.motivo, detalhe=detalhe,
    )


def _preparar(pessoa, revisao, regras=None, quadros=None):
    """Regras, contexto e `entrada_hash` da revisão agora. Sem regra avaliável, `RegraInvalida`."""
    regras = sorted(regras if regras is not None else regras_vigentes(revisao.empresa_id), key=lambda r: (r.codigo, r.pk))
    regras = [r for r in regras if r.tipo != TIPO_CLASSIFICACAO]
    if not regras:
        raise RegraInvalida(['nenhuma regra para executar'])
    ctx = _contexto(pessoa, revisao, quadros)
    ctx.dependencia_externa = _dependencia_externa(regras, ctx)
    return regras, ctx, _entrada_hash(revisao, regras, ctx)


def _gravar(pessoa, revisao, regras, ctx, entrada_hash):
    resultados = [(regra, _resultado_da_regra(regra, ctx)) for regra in regras]
    versao = max(r.versao for r in regras)
    with transaction.atomic():
        execucao = ExecucaoValidacao.objects.create(
            empresa_id=revisao.empresa_id, fazenda_id=revisao.fazenda_id, alvo_revisao=revisao,
            data_referencia=revisao.data_referencia, executada_por_id=_id_de(pessoa),
            entrada_hash=entrada_hash, versao_regras=versao,
        )
        ResultadoRegra.objects.bulk_create([_linha_do_resultado(execucao, r, res) for r, res in resultados])
    return execucao


def executar_regras(pessoa, revisao, regras=None, quadros=None):
    """Avalia `regras` (padrão: as vigentes da empresa) sobre a `revisao` e grava a execução (R13). Nova execução cria
    novo registro: a anterior fica. Ordem da lista não muda o resultado (ordenação por código e id).

    `quadros`: `{codigo da regra: {'referencia': Decimal, 'classes': [Decimal]}}`. O quadro de áreas ainda não tem fonte no
    banco (fase 5); sem a entrada, a regra de quadro fica não verificada.
    """
    regras, ctx, entrada_hash = _preparar(pessoa, revisao, regras, quadros)
    return _gravar(pessoa, revisao, regras, ctx, entrada_hash)


def execucao_vigente(pessoa, revisao):
    """Execução da entrada atual da revisão (T2.9): a que tem o mesmo `entrada_hash`, reaproveitada; se não há, executa.
    `None` quando a empresa não tem regra avaliável (nada a bloquear). Sem execução anterior não há atalho: a vigência
    sempre passa por um resultado da entrada atual."""
    try:
        regras, ctx, entrada_hash = _preparar(pessoa, revisao)
    except RegraInvalida:
        return None
    # Preparação que passou do prazo (ex.: `_declaradas` lento) não reaproveita execução anterior, mesmo com o mesmo hash:
    # o `_gravar` abaixo marca cada regra como teto de tempo, como na preparação sem execução anterior.
    prazo_vencido = _agora() >= ctx.prazo
    existente = None if prazo_vencido else _reutilizavel(revisao, entrada_hash)
    return existente if existente is not None else _gravar(pessoa, revisao, regras, ctx, entrada_hash)


# Motivos de não verificado que vêm de falha ou de teto da execução, não da entrada. Quem os marca é `_transitorio` (e o
# flag de `Resultado`); a execução com qualquer resultado assim não é reaproveitada (CodeRabbit R5). Determinísticos
# (geometria inválida, tolerância ausente) seguem reaproveitados.
MOTIVO_TETO_SOBREPOSICAO = 'pares de sobreposição acima do teto: não há lista completa'
MOTIVO_TETO_TEMPO = 'teto de tempo excedido'


def _reutilizavel(revisao, entrada_hash):
    """Execução mais recente da entrada, sem resultado transitório (falha ou teto). Ver `_linha_do_resultado`."""
    com_falha = ResultadoRegra.objects.filter(detalhe__transitorio=True).values('execucao_id')
    return (ExecucaoValidacao.objects.filter(alvo_revisao=revisao, entrada_hash=entrada_hash)
            .exclude(pk__in=com_falha).order_by('-pk').first())


def hash_da_entrada_atual(pessoa, revisao):
    """`entrada_hash` agora, ou `None` sem regra avaliável. Usado para recusar execução desatualizada (R13, ALTO-2)."""
    try:
        return _preparar(pessoa, revisao)[2]
    except RegraInvalida:
        return None


def resultados_bloqueantes(execucao):
    """Resultados de alerta ou de erro grave que não estão atendidos. Informação nunca bloqueia (decisão 1). A ordem é
    determinística: código da regra e detalhe (que traz os ids das feições), para o mesmo conjunto dar a mesma lista."""
    resultados = (ResultadoRegra.objects.filter(execucao=execucao).exclude(estado=ATENDIDO)
                  .exclude(severidade=INFORMACAO).select_related('regra'))
    return sorted(resultados, key=lambda r: (r.regra.codigo, json.dumps(r.detalhe, sort_keys=True)))


def erros_graves_pendentes(execucao):
    """Erros graves não atendidos da execução: bloqueiam a publicação, sem exceção (T2.8)."""
    return [r for r in resultados_bloqueantes(execucao) if r.severidade == ERRO_GRAVE]


# Visibilidade do resultado (spec 017, R52; decisões 19 e 22). Quem chama a leitura já passou pela checagem única de
# `ver_resultado_conferencia` no alvo da fazenda (a rota, `exige_permissao`). Aqui só sai o que a pessoa lê do detalhe.
CHAVES_DE_GRUPO_DE_FEICOES = ('grupos', 'pares')


def _ids_do_detalhe(detalhe):
    """Ids de feição citados no detalhe, em qualquer nível (`modos` aninha detalhes)."""
    ids = set()
    for chave, valor in detalhe.items():
        if chave == 'feicoes':
            ids.update(valor)
        elif chave in CHAVES_DE_GRUPO_DE_FEICOES:
            ids.update(i for grupo in valor for i in grupo)
        elif chave == 'modos':
            for interno in valor:
                ids |= _ids_do_detalhe(interno)
    return ids


def _filtrar_detalhe(detalhe, lidos):
    """(detalhe sem as feições fora de `lidos`, quantidade retirada). Grupo ou par com feição oculta sai inteiro; contagens
    e motivos ficam (não trazem id nem valor)."""
    filtrado, retirados = {}, 0
    for chave, valor in detalhe.items():
        if chave == 'feicoes':
            filtrado[chave] = [i for i in valor if i in lidos]
            retirados += len(valor) - len(filtrado[chave])
        elif chave in CHAVES_DE_GRUPO_DE_FEICOES:
            filtrado[chave] = [grupo for grupo in valor if set(grupo) <= lidos]
            retirados += len(valor) - len(filtrado[chave])
        elif chave == 'modos':
            partes = [_filtrar_detalhe(interno, lidos) for interno in valor]
            filtrado[chave] = [parte for parte, _ in partes]
            retirados += sum(quantidade for _, quantidade in partes)
        else:
            filtrado[chave] = valor
    return filtrado, retirados


def _feicoes_que_a_pessoa_le(pessoa, ids):
    """Ids de `ids` que a pessoa lê: o alcance de nó de `_no_alcance` (decisão 22). Feição que a RLS não mostra (outra
    fazenda sem concessão) não aparece na consulta, então também sai."""
    linhas = list(Feicao.objects.filter(pk__in=ids).values_list('pk', 'fazenda_id', 'sub_area_id'))
    alcances = alcance_de_feicoes_em_lote(pessoa, Fazenda.objects.filter(pk__in={fazenda for _, fazenda, _ in linhas}))
    # Fazenda ausente do mapa (RLS ou `pode`) não é lida: negação explícita, nunca KeyError (R8, fail-closed).
    return {pk for pk, fazenda_id, sub_area_id in linhas if _no_alcance_da_fazenda(alcances, fazenda_id, sub_area_id)}


MOTIVO_ATRIBUTO_RESTRITO = 'regra sobre atributo restrito'


def _pares_da_regra_na_revisao(revisao, regra):
    """(versão, sub_area_id) das feições que a regra abrange na revisão: as dos itens cuja camada esperada tem sigla em
    `_siglas_da_regra` (None = todos os itens), como `_feicoes_da_regra`. Uma consulta de itens e uma de feições, sem N+1."""
    if revisao is None:
        return []
    siglas = _siglas_da_regra(regra)
    itens = ItemRevisao.objects.filter(revisao=revisao).select_related('versao')
    if siglas is not None:
        itens = itens.filter(camada_esperada__sigla__in=siglas)
    versoes = {item.versao_id: item.versao for item in itens}
    nos = Feicao.objects.filter(versao_id__in=list(versoes)).order_by().values_list('versao_id', 'sub_area_id').distinct()
    return [(versoes[versao_id], sub_area_id) for versao_id, sub_area_id in nos]


def _sem_leitura_da_coluna(pessoa, nome, pares, lidos_por_versao):
    """True se `pessoa` não lê `nome` em algum (versão, nó) de `pares` (fail-closed). Cache por (versão, atributo)."""
    for versao, sub_area_id in pares:
        chave = (versao.pk, nome)
        if chave not in lidos_por_versao:
            lidos_por_versao[chave] = atributos.lidos_por_no(pessoa, versao, [nome])
        if nome not in lidos_por_versao[chave].get(sub_area_id, frozenset()):
            return True
    return False


def _resultados_com_coluna_oculta(pessoa, resultados):
    """pk dos resultados cuja coluna (`parametros['atributo']` da regra) a pessoa não lê. Com ids no detalhe, vale nas feições
    citadas (spec 017 R34). Sem ids (ex.: "validade ausente em N feição(ões)", que não cita feição), vale em todas as feições
    que a regra abrange na revisão da execução: qualquer uma sem leitura neutraliza (fail-closed). Por resultado, não por
    feição: outra regra sobre a mesma feição, com coluna lida, mantém motivo e detalhe (achado CodeRabbit 6)."""
    neutralizados, lidos_por_versao = set(), {}
    for resultado in resultados:
        nome = resultado.regra.parametros.get('atributo')
        if nome is None:
            continue
        ids = _ids_do_detalhe(resultado.detalhe)
        if ids:
            pares = [(feicao.versao, feicao.sub_area_id) for feicao in Feicao.objects.filter(pk__in=ids).select_related('versao')]
        else:
            pares = _pares_da_regra_na_revisao(resultado.execucao.alvo_revisao, resultado.regra)
        if _sem_leitura_da_coluna(pessoa, nome, pares, lidos_por_versao):
            neutralizados.add(resultado.pk)
    return neutralizados


def motivos_para_quem_le(pessoa, resultados):
    """{pk do resultado: motivo} para `pessoa`: neutro (`MOTIVO_ATRIBUTO_RESTRITO`) quando ela não lê a coluna da regra (R34).
    Usado na recusa da publicação, que também chega a quem publica: o nome da coluna e a contagem não saem a quem não lê."""
    neutros = _resultados_com_coluna_oculta(pessoa, resultados)
    return {resultado.pk: MOTIVO_ATRIBUTO_RESTRITO if resultado.pk in neutros else resultado.motivo for resultado in resultados}


def _neutralizar_coluna_restrita(detalhe):
    """Regra sobre coluna que a pessoa não lê: sem nome, sem contagem e sem grupo; motivo neutro. Só o indicador de falha
    (`transitorio`) segue, porque é flag, não dado da feição."""
    return {'transitorio': True} if detalhe.get('transitorio') else {}


def resultados_da_fazenda(pessoa, fazenda):
    """Resultados da última execução de cada revisão atual da fazenda (R9, R52). A revisão em análise entra só para quem
    tem `ver_revisao_em_analise` (`revisoes_atuais`). Cada item traz quantas ocorrências (grupos ou pares) saíram do
    detalhe por alcance (`fora_do_seu_alcance`), sem id, nome nem área (decisão 22). Valor de atributo não entra: o motor não o grava.
    Regra sobre coluna restrita que a pessoa não lê numa feição citada, ou numa feição que a regra abrange sem citar id
    (ex.: validade): motivo neutro e detalhe vazio (sem nome da coluna)."""
    # Só o maior pk de cada revisão: uma consulta agregada, sem carregar o histórico de execuções.
    ultimas = (ExecucaoValidacao.objects.filter(alvo_revisao__in=revisoes_atuais(pessoa, fazenda))
               .values('alvo_revisao_id').annotate(ultima=Max('pk')).values_list('ultima', flat=True))
    resultados = list(ResultadoRegra.objects.filter(execucao_id__in=list(ultimas))
                      .select_related('regra', 'execucao__alvo_revisao').order_by('regra__codigo', 'pk'))
    ids = set()
    for resultado in resultados:
        ids |= _ids_do_detalhe(resultado.detalhe)
    lidos = _feicoes_que_a_pessoa_le(pessoa, ids)
    neutralizados = _resultados_com_coluna_oculta(pessoa, resultados)
    itens = []
    for resultado in resultados:
        if resultado.pk in neutralizados:
            detalhe, retirados, motivo = _neutralizar_coluna_restrita(resultado.detalhe), 0, MOTIVO_ATRIBUTO_RESTRITO
        else:
            detalhe, retirados = _filtrar_detalhe(resultado.detalhe, lidos)
            motivo = resultado.motivo
        itens.append({
            'regra': resultado.regra.codigo, 'severidade': resultado.severidade, 'estado': resultado.estado,
            'motivo': motivo, 'detalhe': detalhe, 'fora_do_seu_alcance': retirados,
            'revisao': str(resultado.execucao.alvo_revisao.publico_id),
        })
    return itens
