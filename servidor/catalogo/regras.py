"""Regras do acervo (spec 017; R9, R11, R13, R14, R15, R17, R18, R19, R22, R43; C4; A4, A5, A6, A26).

Catálogo: criar e alterar regra. Tolerância e severidade só pela base `administrador` (checagem em código, não ação
concedível). Padrão pessoal (`classificacao`) cabe a `gerenciar_regras_acervo`. Toda alteração grava uma versão nova e
arquiva a anterior, para que o resultado antigo continue apontando para a regra que foi usada.

Motor: `executar_regras` avalia as regras de uma revisão e grava `ExecucaoValidacao` com `ResultadoRegra`. Estado é
atendido, não atendido ou não verificado (R11). Falha de verificação nunca vira atendido: exceção injetada, tolerância
ausente, data ausente, teto estourado e tipo sem avaliador nesta fase viram não verificado. Geometria inválida é erro
grave, não não verificado (R7).

Decidem erro grave e alteram tolerância ou severidade o Administrador da plataforma e a base `administrador` do vínculo com a
empresa inteira (decisão do mantenedor, 2026-12-08). Empresa arquivada nega a todos.
"""

import hashlib
import json
import math
import re
import time
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from itertools import combinations
from typing import Any

from django.conf import settings
from django.contrib.gis.geos import GEOSGeometry
from django.db import connection, transaction
from django.db.models import Max
from django.utils import timezone
from psycopg import sql

from catalogo.alcance import alcance_de_feicoes_em_lote, revisoes_atuais
from catalogo.cobertura import ATENDIDO, NAO_ATENDIDO, NAO_VERIFICADO, pares_sobrepostos, verificar_cobertura
from catalogo.metadados import CARACTERE_PROIBIDO
from catalogo.models import (
    ESTADO_VIGENTE, REGRA_SEVERIDADES, REGRA_TIPOS, TIPO_CLASSIFICACAO, CamadaEsperada, ExecucaoValidacao, Feicao, ItemRevisao,
    ParSobreposicao, Regra, ResultadoRegra,
)
from permissao.pode import escopo_arquivado, memoria_de, pode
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
    """Saída de uma regra: estado, motivo (obrigatório quando não verificado) e detalhe json sem valor restrito."""

    estado: str
    motivo: str = ''
    detalhe: dict = field(default_factory=dict)
    erro_grave: bool = False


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


@dataclass(frozen=True)
class _FeicaoDeOutraMatricula:
    id: int
    fazenda_id: int
    sub_area_id: int | None
    camada_esperada_id: int
    geom: GEOSGeometry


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
    obrigatorias: list = field(default_factory=list)
    dependencia_externa: dict | None = None  # só com regra `entre_matriculas` (PR 163, P2); ver `_dependencia_externa`


# ---------------------------------------------------------------- permissão (T05.4, C4)


def pode_decidir_erro_grave_e_tolerancia(pessoa, empresa_id):
    """True se `pessoa` é o Administrador da plataforma (mesmo critério de `pode()`, decisão do mantenedor 2026-12-08) ou tem
    vínculo de base `administrador` com a empresa inteira (sem fazenda nem sub-área), ativo.

    Sem identidade, empresa inexistente ou arquivada: False, inclusive para a plataforma (003 R11, como em `pode()`).
    Cargo personalizado e Curador seguem negados (C4).
    """
    if pessoa is None or not pessoa.is_authenticated:
        return False
    empresa = Empresa.objects.filter(pk=empresa_id).first()
    if empresa is None or escopo_arquivado(empresa):
        return False
    if pessoa.administrador_plataforma:
        return True
    return any(
        vinculo.base == 'administrador'
        and vinculo.concessao.empresa_id == empresa_id
        and vinculo.concessao.fazenda_id is None
        and vinculo.concessao.sub_area_id is None
        for vinculo in memoria_de(pessoa).vinculos
    )


def _pode_regra(pessoa, empresa_id, tipo):
    """Padrão pessoal: `gerenciar_regras_acervo` na empresa. Os demais tipos, e qualquer tolerância ou severidade, só pela
    base administrador (R9, R43)."""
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
    return math.isfinite(valor) and valor >= 0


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
    return Regra.objects.create(empresa_id=empresa_id, versao=1, criado_por_id=_id_de(pessoa), **dados)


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


def _nao_atendido(motivo, **detalhe):
    return Resultado(NAO_ATENDIDO, motivo, detalhe)


def _atendido():
    return Resultado(ATENDIDO)


def _agregar(resultados):
    """Junta as checagens de uma regra: não atendido vence, depois não verificado; tudo atendido é atendido."""
    ruins = [r for r in resultados if r.estado != ATENDIDO]
    if not ruins:
        return _atendido()
    estado = NAO_ATENDIDO if any(r.estado == NAO_ATENDIDO for r in ruins) else NAO_VERIFICADO
    return Resultado(
        estado, '; '.join(r.motivo for r in ruins), {'modos': [r.detalhe for r in ruins]},
        erro_grave=any(r.erro_grave for r in ruins),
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


def _declaradas(empresa_id):
    return set(ParSobreposicao.objects.filter(empresa_id=empresa_id).values_list('camada_a_id', 'camada_b_id'))


def _teto_feicoes():
    return getattr(settings, 'REGRAS_TETO_FEICOES', TETO_FEICOES_PADRAO)


def _teto_segundos():
    return getattr(settings, 'REGRAS_TETO_SEGUNDOS', TETO_SEGUNDOS_PADRAO)


def _teto_pares():
    return getattr(settings, 'REGRAS_TETO_PARES', TETO_PARES_PADRAO)


def _carregar_feicoes(por_versao):
    linhas = Feicao.objects.filter(versao_id__in=list(por_versao)).order_by('pk').values(
        'id', 'versao_id', 'sub_area_id', 'valores', 'geometria',
    )
    feicoes = []
    for linha in linhas:
        item = por_versao[linha['versao_id']]
        ce = item.camada_esperada
        geom = linha['geometria']
        feicoes.append(_Feicao(
            id=linha['id'], versao_id=linha['versao_id'], sigla=ce.sigla if ce else None,
            camada_esperada_id=item.camada_esperada_id, sub_area_id=linha['sub_area_id'], valores=linha['valores'],
            geom=geom, valida=geom.valid,
        ))
    return feicoes


def _contexto(pessoa, revisao, quadros):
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
        feicoes = _carregar_feicoes(por_versao)
    return _Contexto(
        pessoa=pessoa, revisao=revisao, datas_por_sigla=datas, feicoes=feicoes, quadros=quadros or {},
        declaradas=_declaradas(revisao.empresa_id), prazo=_agora() + _teto_segundos(), excedeu=excedeu,
        obrigatorias=_obrigatorias(revisao),
    )


def _obrigatorias(revisao):
    """Siglas das camadas esperadas marcadas obrigatória no tema do estudo, não arquivadas (R3, decisão 13). Entram no
    `entrada_hash`: mudar a marcação muda a entrada e a execução antiga não é reaproveitada."""
    return sorted(CamadaEsperada.objects.filter(
        tema_id=revisao.estudo.tema_id, obrigatoriedade='obrigatoria', arquivada_em__isnull=True,
    ).values_list('sigla', flat=True))


def _avaliar(regra, ctx):
    if ctx.excedeu:
        return _nao_verificado(ctx.excedeu)
    if _agora() >= ctx.prazo:
        return _nao_verificado('teto de tempo excedido')
    avaliador = _AVALIADORES.get(regra.tipo)
    if avaliador is None:
        return _nao_verificado(f'tipo {regra.tipo} ainda não avaliado nesta fase')
    if regra.tipo in TIPOS_GEOMETRICOS:
        invalidas = [f.id for f in _feicoes_da_regra(regra, ctx) if not f.valida]
        if invalidas:
            return Resultado(NAO_ATENDIDO, f'geometria inválida em {len(invalidas)} feição(ões)',
                             {'feicoes': invalidas}, erro_grave=True)
    return avaliador(regra, ctx)


def _resultado_da_regra(regra, ctx):
    try:
        with transaction.atomic():
            return _avaliar(regra, ctx)
    except Exception as erro:  # exceção vira não verificado, nunca atendido (R11, A4); o savepoint protege a transação
        return _nao_verificado(f'erro ao avaliar a regra ({type(erro).__name__})')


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
    vencidas, sem_data = [], []
    for f in feicoes:
        valor = f.valores.get(nome)
        data = None if _ausente(valor) else _data_iso(valor)
        if data is None:
            sem_data.append(f.id)
        elif data < referencia:
            vencidas.append(f.id)
    return vencidas, sem_data


def _validade(regra, ctx):
    referencia = ctx.revisao.data_referencia
    if referencia is None:
        return _nao_verificado('data de referência da revisão ausente')
    feicoes = _feicoes_da_regra(regra, ctx)
    if not feicoes:
        return _nao_verificado(MOTIVO_SEM_FEICOES)
    vencidas, sem_data = _separar_validades(feicoes, regra.parametros['atributo'], referencia)
    if vencidas:
        return _nao_atendido('AEF vencida: não disponível', feicoes=vencidas)
    if sem_data:
        return _nao_verificado(f'validade ausente ou inválida em {len(sem_data)} feição(ões)')
    return _atendido()


def _presenca(regra, ctx):
    """Camada marcada obrigatória e ausente da revisão gera o alerta da regra. Não marcada e ausente não gera nada (R3)."""
    ausentes = [sigla for sigla in ctx.obrigatorias if sigla not in ctx.datas_por_sigla]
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
    soma = sum(classes, Decimal(0))
    if soma > referencia:
        return _nao_atendido('soma das classes maior que a área de referência',
                             soma=str(soma), referencia=str(referencia))
    return _atendido()


def _area_uniao(ids):
    """Área em m² da união das feições, no geography (elipsoide WGS84). `None` se não houver geometria."""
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


def _comparar_areas(ids_alvo, ids_soma, tolerancia):
    """Soma contra soma (R14, R15): cada lado é a união das suas feições (classe sobreposta entra uma vez, decisão 24).
    `tolerancia` é área em m² (a área é m²; R18 diz "em metros", divergência listada no gate T2.7g de `tasks.md`)."""
    area_alvo, area_soma = _area_uniao(ids_alvo), _area_uniao(ids_soma)
    if area_alvo is None or area_soma is None:
        return _nao_verificado('área não calculada')
    diferenca = abs(area_alvo - area_soma)
    if diferenca <= float(tolerancia):
        return _atendido()
    return _nao_atendido('área do fechamento diverge da soma além da tolerância', diferenca_m2=f'{diferenca:.2f}')


def _sobreposicoes_indevidas(feicoes, declaradas):
    """Pares de feições de classes diferentes que se cruzam e cujo par de classes não está declarado (R17). O cruzamento
    sai do índice espacial (`pares_sobrepostos`), não de um produto cartesiano em Python."""
    classe = {f.id: f.camada_esperada_id for f in feicoes}
    pares = []
    for a, b in pares_sobrepostos(list(classe)):
        ca, cb = classe[a], classe[b]
        if ca is None or cb is None or ca == cb or tuple(sorted((ca, cb))) in declaradas:
            continue
        pares.append([a, b])
    return pares


def _checar_sobreposicao(p, ctx):
    """Sobreposição indevida entre classes de um mesmo lado (alvo ou soma). Cruzar os lados é a comparação, não erro: em
    R15 a AUA do alvo e o Talhonamento da soma ocupam o mesmo chão por construção."""
    if not p.get('classes'):
        return _atendido()
    pares = []
    for lado in (_alvos(p), p['soma']):
        do_lado = [c for c in p['classes'] if c in lado]
        pares += _sobreposicoes_indevidas(_feicoes_por_siglas(ctx, do_lado), ctx.declaradas)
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
    return _agregar([_comparar_areas(ids_alvo, ids_soma, p['tolerancia']), _checar_sobreposicao(p, ctx)])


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
        indevidas = _sobreposicoes_indevidas(_feicoes_por_siglas(ctx, p['soma']), ctx.declaradas)
        if indevidas:
            return _nao_atendido(f'{len(indevidas)} sobreposição(ões) indevida(s) entre classes da soma', pares=indevidas)
    ids_alvo = [f.id for f in _feicoes_por_siglas(ctx, _alvos(p))]
    ids_soma = [f.id for f in _feicoes_por_siglas(ctx, p['soma'])]
    c = verificar_cobertura(ids_alvo, ids_soma, p['tolerancia'], sobreposicao_permitida=permitida)
    return Resultado(c.estado, c.motivo, c.detalhe, c.erro_grave)


def _matricula_repetida(feicoes, nome):
    if not feicoes:
        return _nao_verificado(MOTIVO_SEM_FEICOES)
    grupos = {}
    for f in feicoes:
        if not _ausente(f.valores.get(nome)):
            grupos.setdefault(json.dumps(f.valores[nome], sort_keys=True), []).append(f.id)
    if not grupos:
        return _nao_verificado(f'{nome} ausente em todas as feições')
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


def _feicoes_de_outras_matriculas(revisao, ces, teto):
    """Feições de outras fazendas da mesma empresa, nas revisões vigentes, das mesmas classes. `None` se passarem do teto."""
    itens = ItemRevisao.objects.filter(
        revisao__empresa_id=revisao.empresa_id, revisao__estado=ESTADO_VIGENTE, camada_esperada_id__in=ces,
    ).exclude(revisao__fazenda_id=revisao.fazenda_id).values('versao_id', 'revisao__fazenda_id', 'camada_esperada_id')
    mapa = {i['versao_id']: (i['revisao__fazenda_id'], i['camada_esperada_id']) for i in itens}
    if not mapa:
        return []
    if Feicao.objects.filter(versao_id__in=list(mapa)).count() > teto:
        return None
    linhas = Feicao.objects.filter(versao_id__in=list(mapa)).order_by('pk').values('id', 'versao_id', 'sub_area_id', 'geometria')
    return [
        _FeicaoDeOutraMatricula(
            id=l['id'], fazenda_id=mapa[l['versao_id']][0], sub_area_id=l['sub_area_id'],
            camada_esperada_id=mapa[l['versao_id']][1], geom=l['geometria'],
        )
        for l in linhas
    ]


def _no_alcance(alcance, sub_area_id):
    """`alcance` é `None` (fazenda inteira) ou a lista de sub-áreas que a pessoa lê."""
    return alcance is None or (sub_area_id is not None and sub_area_id in alcance)


def _pares_cruzados(proprias, outras, prazo):
    """Pares (id próprio, id de outra matrícula) que se cruzam na mesma classe, por consulta espacial parametrizada (`&&` no
    índice e `ST_Relate`, molde de `cobertura.pares_sobrepostos`). Devolve `(pares, motivo)`: `motivo` é o limite estourado
    (pares demais ou prazo) ou None. Para ao passar do limite ou do prazo, sem continuar as classes."""
    limite = _teto_pares()
    pares = []
    for ce in sorted({f.camada_esperada_id for f in proprias}):
        if _agora() >= prazo:
            return pares, 'teto de tempo excedido'
        ids_a = [f.id for f in proprias if f.camada_esperada_id == ce]
        ids_o = [o.id for o in outras if o.camada_esperada_id == ce]
        if not ids_o:
            continue
        with connection.cursor() as consulta:
            consulta.execute(
                sql.SQL('SELECT a.id, b.id FROM {tabela} a JOIN {tabela} b ON a.geometria && b.geometria '
                        "AND ST_Relate(a.geometria, b.geometria, 'T********') "
                        'WHERE a.id = ANY(%s) AND b.id = ANY(%s) ORDER BY a.id, b.id LIMIT %s').format(
                    tabela=sql.Identifier(Feicao._meta.db_table)),
                [ids_a, ids_o, limite - len(pares) + 1],
            )
            pares.extend(consulta.fetchall())
        if len(pares) > limite:
            return pares[:limite], f'pares entre matrículas acima de {limite}'
    return pares, None


def _separar_por_alcance(pares, outras, alcances):
    """(pares no alcance da pessoa, com ids; quantidade fora do alcance, sem ids)."""
    por_id = {o.id: o for o in outras}
    dentro, fora = [], 0
    for a, b in pares:
        o = por_id[b]
        if _no_alcance(alcances.get(o.fazenda_id), o.sub_area_id):
            dentro.append([a, b])
        else:
            fora += 1
    return dentro, fora


def _entre_matriculas(regra, ctx):
    proprias = [f for f in _feicoes_da_regra(regra, ctx) if f.camada_esperada_id is not None]
    if not proprias:
        return _nao_verificado('sem feições com tipo de camada para cruzar')
    ces = {f.camada_esperada_id for f in proprias}
    outras = _feicoes_de_outras_matriculas(ctx.revisao, ces, _teto_feicoes())
    if outras is None:
        return _nao_verificado('teto de feições excedido nas outras matrículas')
    if not outras:
        return _atendido()
    pares, estouro = _pares_cruzados(proprias, outras, ctx.prazo)
    if estouro:
        return _nao_verificado(estouro)
    alcances = alcance_de_feicoes_em_lote(ctx.pessoa, list(Fazenda.objects.filter(pk__in={o.fazenda_id for o in outras})))
    dentro, fora = _separar_por_alcance(pares, outras, alcances)
    if not dentro and not fora:
        return _atendido()
    motivo = 'sobreposição entre matrículas'
    if fora:
        motivo += f'; {fora} com matrícula fora do seu alcance'
    return _nao_atendido(motivo, pares=dentro, fora_do_alcance=fora)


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


def _dependencia_externa(pessoa, revisao, regras, ctx):
    """O que a regra `entre_matriculas` lê de outras fazendas (PR 163, Codex P2): feições vigentes delas nas classes desta
    revisão (id, fazenda, classe, sub-área e geometria, em hash) e o alcance que a pessoa tem em cada fazenda. Sem essa
    regra, `None`: a entrada não muda. Sem isto, a execução de A era reaproveitada depois que B passava a sobrepor A."""
    if not any(r.tipo == 'unicidade' and r.parametros.get('entre_matriculas') is True for r in regras):
        return None
    ces = {f.camada_esperada_id for f in ctx.feicoes if f.camada_esperada_id is not None}
    outras = _feicoes_de_outras_matriculas(revisao, ces, _teto_feicoes())
    if outras is None:
        return {'teto': True}
    fazendas = sorted({o.fazenda_id for o in outras})
    alcances = alcance_de_feicoes_em_lote(pessoa, list(Fazenda.objects.filter(pk__in=fazendas))) if fazendas else {}
    return {
        'outras': [[o.id, o.fazenda_id, o.camada_esperada_id, o.sub_area_id, o.geom.wkb.hex()] for o in outras],
        'alcance': [[fid, None if alcances[fid] is None else sorted(alcances[fid])] for fid in fazendas],
    }


def _entrada_hash(revisao, regras, ctx):
    """SHA-256 da entrada: revisão, data de referência, regras, camadas, feições (valores e geometria), quadros e pares.
    Ordem de cadastro não entra (regras e feições vêm ordenadas). Com regra `entre_matriculas`, entra também a dependência
    de outras matrículas (`_dependencia_externa`)."""
    entrada = {
        'revisao': revisao.pk,
        'data_referencia': str(revisao.data_referencia),
        'regras': [[r.codigo, r.versao, r.tipo, r.parametros, r.severidade] for r in regras],
        'camadas': sorted([sigla, sorted(str(d) for d in datas)] for sigla, datas in ctx.datas_por_sigla.items()),
        'feicoes': [[f.id, f.versao_id, f.sigla, f.sub_area_id, f.valores, f.geom.wkb.hex()] for f in ctx.feicoes],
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
    return ResultadoRegra(
        empresa_id=execucao.empresa_id, execucao=execucao, regra=regra, severidade=severidade,
        estado=resultado.estado, motivo=resultado.motivo, detalhe=resultado.detalhe,
    )


def _preparar(pessoa, revisao, regras=None, quadros=None):
    """Regras, contexto e `entrada_hash` da revisão agora. Sem regra avaliável, `RegraInvalida`."""
    regras = sorted(regras if regras is not None else regras_vigentes(revisao.empresa_id), key=lambda r: (r.codigo, r.pk))
    regras = [r for r in regras if r.tipo != TIPO_CLASSIFICACAO]
    if not regras:
        raise RegraInvalida(['nenhuma regra para executar'])
    ctx = _contexto(pessoa, revisao, quadros)
    ctx.dependencia_externa = _dependencia_externa(pessoa, revisao, regras, ctx)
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
    existente = ExecucaoValidacao.objects.filter(alvo_revisao=revisao, entrada_hash=entrada_hash).order_by('-pk').first()
    return existente if existente is not None else _gravar(pessoa, revisao, regras, ctx, entrada_hash)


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
    return {pk for pk, fazenda_id, sub_area_id in linhas if _no_alcance(alcances[fazenda_id], sub_area_id)}


def resultados_da_fazenda(pessoa, fazenda):
    """Resultados da última execução de cada revisão atual da fazenda (R9, R52). A revisão em análise entra só para quem
    tem `ver_revisao_em_analise` (`revisoes_atuais`). Cada item traz quantas feições saíram do detalhe por alcance
    (`fora_do_seu_alcance`), sem id, nome nem área (decisão 22). Valor de atributo não entra: o motor não o grava."""
    ultimas = {}
    for execucao in ExecucaoValidacao.objects.filter(alvo_revisao__in=revisoes_atuais(pessoa, fazenda)).order_by('-pk'):
        ultimas.setdefault(execucao.alvo_revisao_id, execucao)
    resultados = list(ResultadoRegra.objects.filter(execucao__in=list(ultimas.values()))
                      .select_related('regra', 'execucao__alvo_revisao').order_by('regra__codigo', 'pk'))
    ids = set()
    for resultado in resultados:
        ids |= _ids_do_detalhe(resultado.detalhe)
    lidos = _feicoes_que_a_pessoa_le(pessoa, ids)
    itens = []
    for resultado in resultados:
        detalhe, retirados = _filtrar_detalhe(resultado.detalhe, lidos)
        itens.append({
            'regra': resultado.regra.codigo, 'severidade': resultado.severidade, 'estado': resultado.estado,
            'motivo': resultado.motivo, 'detalhe': detalhe, 'fora_do_seu_alcance': retirados,
            'revisao': str(resultado.execucao.alvo_revisao.publico_id),
        })
    return itens
