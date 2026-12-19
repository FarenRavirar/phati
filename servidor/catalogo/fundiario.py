"""Situação fundiária e cruzamento de geometria (spec 017, fase 4; R23 a R27 e R54; T4.1 a T4.3a).

Registro manual de certificação por matrícula (R25) e cruzamento de geometria por upload (R26, SIGEF; R54, CAR). Nenhuma
chamada a SIGEF, SNCI, CCIR ou SICAR (R27): a pessoa baixa o arquivo à mão e envia. O cruzamento só aponta diferenças:
nenhuma linha de `Feicao` muda (A9). Permissão `registrar_certificacao` (R43), checada pelo `pode` no alvo da fazenda;
matrícula fora do alcance da pessoa é recusada como inexistente (R11), e o resultado não sai para ela.
"""

from decimal import Decimal, InvalidOperation

from django.db import connection, transaction

from catalogo import original
from catalogo.alcance import alcance_de_feicoes, versoes_visiveis
from catalogo.ingestao import LIMITES_PADRAO, MENSAGEM_TAMANHO, RecusaIngestao, ingerir_envio
from catalogo.models import (SISTEMAS_CERTIFICACAO, SISTEMAS_CRUZAMENTO, SITUACOES_CERTIFICACAO, SRID_GUARDA,
                             CertificacaoFundiaria, CruzamentoGeometria, Feicao)
from comum.auditoria import auditar
from permissao.pode import pode
from territorio.models import Fazenda

ACAO = 'registrar_certificacao'
SITUACAO_NAO_IDENTIFICADA = 'nao_identificada_apos_consulta'
TAMANHO_CODIGO = 100  # CertificacaoFundiaria.codigo
TAMANHO_FONTE = 300  # CertificacaoFundiaria.fonte
# CertificacaoFundiaria.area_certificada: DecimalField(max_digits=18, decimal_places=4), 14 dígitos inteiros.
LIMITE_AREA = Decimal(10) ** 14
CASAS_AREA = Decimal('0.0001')
# Áreas por `ST_Area` sobre `geography` (m²). Só se as duas geometrias forem válidas; senão, NULL (recusa abaixo).
SQL_COMPARACAO = """
WITH arquivo AS (
    SELECT ST_Union(ST_GeomFromWKB(w, %(srid)s)) AS geom FROM unnest(%(wkbs)s::bytea[]) AS t(w)
)
SELECT ST_IsValid(f.geometria) AND ST_IsValid(a.geom) AS valido,
       CASE WHEN ST_IsValid(f.geometria) AND ST_IsValid(a.geom) THEN ST_Area(f.geometria::geography) END,
       CASE WHEN ST_IsValid(f.geometria) AND ST_IsValid(a.geom) THEN ST_Area(a.geom::geography) END,
       CASE WHEN ST_IsValid(f.geometria) AND ST_IsValid(a.geom)
            THEN ST_Area(ST_Intersection(f.geometria, a.geom)::geography) END
FROM catalogo_feicao f CROSS JOIN arquivo a
WHERE f.id = %(feicao)s
"""


class RecusaFundiaria(Exception):
    def __init__(self, erros):
        super().__init__(erros)
        self.erros = list(erros)


def _conferir_permissao(pessoa, fazenda):
    # Sem a ação: 404 igual ao de fazenda inexistente (R11). A rota faz a mesma checagem; o serviço repete (fail-closed).
    if not pode(pessoa, ACAO, fazenda):
        raise Fazenda.DoesNotExist()


def _matricula(pessoa, fazenda, feicao_id):
    """Feição da fazenda que a pessoa alcança e lê: versão em análise ou não publicada sem `ver_revisao_em_analise` é
    inexistente (mesma regra da leitura, `versoes_visiveis` consultáveis). Inexistente, de outra fazenda ou fora do alcance: a
    mesma recusa (R11)."""
    consultaveis = versoes_visiveis(pessoa, fazenda, consultaveis=True)
    feicao = Feicao.objects.filter(pk=feicao_id, fazenda=fazenda, versao__in=consultaveis).first()
    alcance = alcance_de_feicoes(pessoa, fazenda)
    no_alcance = alcance is None or (feicao is not None and feicao.sub_area_id is not None and feicao.sub_area_id in alcance)
    if feicao is None or not no_alcance:
        raise RecusaFundiaria(['matrícula não encontrada nesta fazenda'])
    return feicao


def _area_finita_e_positiva(area):
    return area.is_finite() and area >= 0


def _area_cabe(area):
    """Área finita, não negativa e que cabe no campo depois do arredondamento para 4 casas (sem erro interno do banco)."""
    if not _area_finita_e_positiva(area):
        return False
    try:
        arredondada = area.quantize(CASAS_AREA)
    except InvalidOperation:  # mais dígitos do que o contexto decimal aceita: também não cabe
        return False
    return arredondada < LIMITE_AREA


def _erros_do_registro(sistema, situacao, codigo, area_certificada, data_consulta, fonte):
    erros = []
    if sistema not in SISTEMAS_CERTIFICACAO:
        erros.append('sistema desconhecido')
    if situacao not in SITUACOES_CERTIFICACAO:
        erros.append('situação desconhecida')
    if situacao == SITUACAO_NAO_IDENTIFICADA and (data_consulta is None or not fonte):
        erros.append('não identificada após consulta exige data da consulta e fonte')
    if area_certificada is not None and not _area_cabe(area_certificada):
        erros.append('área certificada inválida' if not _area_finita_e_positiva(area_certificada)
                     else 'área certificada fora do limite de 14 dígitos inteiros')
    if len(codigo) > TAMANHO_CODIGO:
        erros.append('código longo demais')
    if len(fonte) > TAMANHO_FONTE:
        erros.append('fonte longa demais')
    return erros


def registrar_certificacao(pessoa, fazenda, feicao_id, *, sistema, situacao, codigo='', area_certificada=None,
                           data_consulta=None, fonte=''):
    """Grava uma certificação nova da matrícula (append-only, R25). Recusa entrada inválida antes de tocar no banco."""
    _conferir_permissao(pessoa, fazenda)
    codigo = (codigo or '').strip()
    fonte = (fonte or '').strip()
    erros = _erros_do_registro(sistema, situacao, codigo, area_certificada, data_consulta, fonte)
    if erros:
        raise RecusaFundiaria(erros)
    feicao = _matricula(pessoa, fazenda, feicao_id)
    with transaction.atomic():
        certificacao = CertificacaoFundiaria.objects.create(
            empresa_id=fazenda.empresa_id, fazenda=fazenda, feicao=feicao, sistema=sistema, codigo=codigo,
            area_certificada=area_certificada, situacao=situacao, data_consulta=data_consulta, fonte=fonte,
            registrada_por_id=pessoa.pk,
        )
        auditar('certificacao_registrada', pessoa=pessoa, alvo=certificacao, empresa_id=fazenda.empresa_id,
                detalhes={'certificacao_id': certificacao.pk, 'sistema': sistema})
    return certificacao


def _comparar(feicao_id, wkbs):
    """Área da matrícula, do arquivo (união das feições) e da sobreposição. Geometria inválida recusa (sem área falsa)."""
    with connection.cursor() as cursor:
        cursor.execute(SQL_COMPARACAO, {'srid': SRID_GUARDA, 'wkbs': wkbs, 'feicao': feicao_id})
        linha = cursor.fetchone()
    if linha is None or linha[0] is not True:
        raise RecusaFundiaria(['geometria inválida na matrícula ou no arquivo'])
    _, area_matricula, area_arquivo, sobreposicao = linha
    sobreposicao = sobreposicao or 0.0
    return {
        'metodo': 'ST_Area sobre geography, em m², calculada da geometria (não é medição de campo)',
        'contagem_feicoes': len(wkbs),
        'area_matricula_m2': round(area_matricula, 2),
        'area_arquivo_m2': round(area_arquivo, 2),
        'sobreposicao_m2': round(sobreposicao, 2),
        'parte_fora_m2': round(max(area_arquivo - sobreposicao, 0.0), 2),
        'parte_faltante_m2': round(max(area_matricula - sobreposicao, 0.0), 2),
        'sem_par': sobreposicao <= 0,
    }


def cruzar_geometria(pessoa, fazenda, feicao_id, sistema, dados):
    """Cruza o arquivo enviado (SIGEF ou CAR) com a matrícula. O original fica no disco privado; nada vai à `Feicao`."""
    _conferir_permissao(pessoa, fazenda)
    if sistema not in SISTEMAS_CRUZAMENTO:
        raise RecusaFundiaria(['sistema de cruzamento desconhecido'])
    if len(dados) > LIMITES_PADRAO.tamanho_bytes:
        raise RecusaFundiaria([MENSAGEM_TAMANHO])
    feicao = _matricula(pessoa, fazenda, feicao_id)
    nome, digest = original.gravar(dados)
    try:
        previa = ingerir_envio(original.caminho_interno(nome))  # mesma ingestão do envio; recusa levanta RecusaIngestao
        if not previa.feicoes:
            raise RecusaFundiaria(['arquivo sem feição'])
        resultado = _comparar(feicao.pk, [bytes(f.geometria.wkb) for f in previa.feicoes])
        with transaction.atomic():
            cruzamento = CruzamentoGeometria.objects.create(
                empresa_id=fazenda.empresa_id, fazenda=fazenda, feicao=feicao, sistema=sistema, arquivo_interno=nome,
                sha256=digest, resultado=resultado, executado_por_id=pessoa.pk,
            )
            auditar('cruzamento_executado', pessoa=pessoa, alvo=cruzamento, empresa_id=fazenda.empresa_id,
                    detalhes={'cruzamento_id': cruzamento.pk, 'sistema': sistema, 'contagem': resultado['contagem_feicoes']})
    except BaseException:  # envio recusado ou falha de banco: sem original órfão (como em `envios.criar_envio`)
        original.remover(nome)
        raise
    return cruzamento
