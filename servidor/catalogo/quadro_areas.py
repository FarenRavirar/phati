"""Quadro de áreas por estudo (spec 017, fase 5; R28 a R30; T5.2). Dado sintético nos testes.

Quadro append-only: cada gravação é uma versão nova do estudo (C6, `SELECT, INSERT`). A área informada é guardada como veio,
em `numeric(14,2)`, sem arredondar nem recalcular (R29): a área geométrica nunca entra no lugar dela (sem `catalogo/area.py`).
O total por união (decisão 24) sai da geometria das classes vinculadas, uma vez por feição, e vem rotulado "calculada" com o
método guardado. Sem geometria para alguma classe, o total é "Sem dados" (nulo), nunca zero. A soma das classes acima da
referência vira alerta de regra tipo `quadro` (decisão 25), pela mesma função da regra `quadro` (`regras.soma_excede_referencia`).

Importação de planilha (R31, T5.3): primeira planilha do `.xlsx`, lida com openpyxl (T0.4g), tudo ou nada. Permissão `gerenciar_quadro_areas` (R43), checada pelo `pode` no alvo da fazenda; sem ela, 404 igual ao de inexistente (R11).
"""

import io
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

from django.db import IntegrityError, connection, transaction
from django.db.models import Max, Q
from django.utils import timezone
from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException

from catalogo import conteudo_documento
from catalogo.alcance import alcance_de_feicoes
from catalogo.models import (ORIGENS_QUADRO, CamadaEsperada, Estudo, Feicao, ItemQuadroArea, ItemRevisao, QuadroAreas)
from catalogo.regras import soma_excede_referencia
from catalogo.revisao import _vigente
from comum.auditoria import auditar
from permissao.pode import pode
from territorio.models import Fazenda

ACAO = 'gerenciar_quadro_areas'
ROTULO_INFORMADA = 'área informada'
ROTULO_NAO_INFORMADA = 'não informada'
ROTULO_CALCULADA = 'calculada'
SEM_DADOS = 'Sem dados'
METODO_TOTAL = ('ST_Union das geometrias das classes vinculadas; ST_Area sobre geography (m²); calculada da geometria, '
                'não é medição de campo')
CASAS = Decimal('0.01')  # numeric(14,2) e apresentação com duas casas
# Percentual: meio para cima (comercial). Decisão técnica, registrada em pesquisa.md (T5.4) e no plan.md.
MODO_ARREDONDAMENTO = ROUND_HALF_UP
LIMITE = Decimal(10) ** 12  # numeric(14,2): 12 dígitos inteiros
TAMANHO_CLASSE = 200  # ItemQuadroArea.classe
MENSAGEM_NAO_XLSX = 'arquivo não é planilha .xlsx'
MENSAGEM_ILEGIVEL = 'planilha ilegível: conteúdo de célula não pode ser lido'
MENSAGEM_SEM_ABA = 'planilha sem abas'
MENSAGEM_LINHAS_DEMAIS = 'planilha com mais de {} linhas de dados'
# shortcut: teto de linhas percorridas da primeira aba (vazias contam), para a planilha não consumir o servidor; valor inicial
# não medido. Subir só com medição de uma planilha real da operação.
MAXIMO_LINHAS = 2000
# ALTO-6: célula de texto que começa assim vira fórmula no Excel. Lista da doc OWASP (CSV Injection, consultada em 2026-12-11,
# https://owasp.org/www-community/attacks/CSV_Injection): = + - @, tabulador 0x09, retorno 0x0D, avanço de linha 0x0A e as
# variantes de largura total (＝ ＋ － ＠) que algumas localidades leem como fórmula.
PREFIXOS_DE_FORMULA = ('=', '+', '-', '@', '\t', '\r', '\n', '＝', '＋', '－', '＠')
SQL_UNIAO = """
SELECT bool_and(ST_IsValid(geometria)),
       ROUND(ST_Area(ST_Union(geometria)::geography)::numeric, 2)
FROM catalogo_feicao
WHERE id = ANY(%s)
"""


class RecusaQuadro(Exception):
    def __init__(self, erros):
        super().__init__(erros)
        self.erros = list(erros)


def _conferir_permissao(pessoa, fazenda):
    # Sem a ação: 404 igual ao de fazenda inexistente (R11). A rota faz a mesma checagem; o serviço repete (fail-closed).
    if not pode(pessoa, ACAO, fazenda):
        raise Fazenda.DoesNotExist()


def _area(valor, campo):
    """Área informada: `None` (não informada, nunca zero) ou `Decimal` finito, não negativo, com no máximo duas casas e dentro do
    limite. Float e texto são recusados: o valor não passa por binário nem por conversão silenciosa."""
    if valor is None:
        return None
    if not isinstance(valor, Decimal) or not valor.is_finite():
        raise RecusaQuadro([f'{campo}: área deve ser número decimal finito'])
    if valor < 0:
        raise RecusaQuadro([f'{campo}: área não pode ser negativa'])
    expoente = valor.as_tuple().exponent  # finito, então é inteiro
    if not isinstance(expoente, int) or expoente < -2:
        raise RecusaQuadro([f'{campo}: no máximo duas casas decimais'])
    if valor >= LIMITE:
        raise RecusaQuadro([f'{campo}: fora do limite de 12 dígitos inteiros'])
    return valor


def _linha(item, estudo, ordem):
    """Uma classe do quadro, validada antes do banco. A classe vinculada é do tema do estudo (senão recusa como inexistente)."""
    if not isinstance(item, dict):
        raise RecusaQuadro([f'linha {ordem}: formato inválido'])
    classe = (item.get('classe') or '').strip()
    if not classe or len(classe) > TAMANHO_CLASSE:
        raise RecusaQuadro([f'linha {ordem}: classe obrigatória e de até {TAMANHO_CLASSE} caracteres'])
    sobreposta = item.get('sobreposta', False)
    if not isinstance(sobreposta, bool):
        raise RecusaQuadro([f'linha {ordem}: sobreposta deve ser verdadeiro ou falso'])
    ce_id = item.get('camada_esperada_id')
    if ce_id is not None and not CamadaEsperada.objects.filter(pk=ce_id, tema_id=estudo.tema_id).exists():
        raise RecusaQuadro([f'linha {ordem}: classe vinculada não é do tema do estudo'])
    return {'classe': classe, 'area': _area(item.get('area_informada'), f'linha {ordem}'), 'camada_esperada_id': ce_id,
            'sobreposta': sobreposta, 'ordem': ordem}


def _total_uniao(pessoa, fazenda, estudo, ids_camadas):
    """Área da união das feições das classes vinculadas na revisão vigente do estudo, em m² (`ROUND` no banco, sem float).
    Substituída, arquivada e em análise não entram (AGENTS, §Código): sem vigente, `None`. `None` = "Sem dados": alguma classe
    sem feição na vigente, geometria inválida, ou feição fora do alcance da pessoa (não vaza área que ela não vê)."""
    vigente = _vigente(estudo)
    if vigente is None:
        return None
    # Vínculo da classe é o do item da vigente (ItemRevisao.camada_esperada, o que a publicação gravou), não o da Camada:
    # a reserva `Camada.camada_esperada` pode estar fora de sincronia com a revisão publicada.
    itens = ItemRevisao.objects.filter(revisao=vigente, estudo=estudo, camada_esperada_id__in=ids_camadas)
    classe_da_versao = dict(itens.values_list('versao_id', 'camada_esperada_id'))
    feicoes = Feicao.objects.filter(versao_id__in=list(classe_da_versao))
    presentes = {classe_da_versao[versao] for versao in feicoes.values_list('versao_id', flat=True).distinct()}
    if not set(ids_camadas) <= presentes:
        return None
    alcance = alcance_de_feicoes(pessoa, fazenda)
    if alcance is not None and feicoes.filter(Q(sub_area__isnull=True) | ~Q(sub_area_id__in=alcance)).exists():
        return None
    with connection.cursor() as cursor:
        cursor.execute(SQL_UNIAO, [list(feicoes.values_list('pk', flat=True))])
        valido, area = cursor.fetchone()
    return area if valido else None


def _percentual(area, referencia):
    """Área da linha sobre a referência, em % com duas casas (R30). `None` = "Sem dados": sem área ou sem referência ou referência zero."""
    if area is None or referencia is None or referencia == 0:
        return None
    return (area * 100 / referencia).quantize(CASAS, rounding=MODO_ARREDONDAMENTO)


def _alerta(referencia, areas):
    """Alerta de regra tipo `quadro` (decisão 25) quando a soma das classes passa da referência. Sem alerta se faltar área."""
    if referencia is None or any(area is None for area in areas):
        return None
    soma = soma_excede_referencia(referencia, areas)
    if soma is None:
        return None
    return {'tipo': 'quadro', 'mensagem': 'soma das classes maior que a área de referência', 'soma': str(soma.quantize(CASAS)),
            'referencia': str(referencia.quantize(CASAS))}


def _texto(valor):
    return None if valor is None else str(valor.quantize(CASAS))


def montar_quadro(pessoa, fazenda, quadro):
    """Quadro pronto para apresentar: valores como texto com duas casas (sem float), rótulo "área informada" ou "não informada",
    percentual calculado no servidor e total por união rotulado "calculada" ou "Sem dados"."""
    _conferir_permissao(pessoa, fazenda)
    referencia = quadro.area_referencia
    itens = list(quadro.itens.order_by('ordem'))
    linhas = [{'classe': item.classe, 'area_informada': _texto(item.area_informada),
               'rotulo': ROTULO_INFORMADA if item.area_informada is not None else ROTULO_NAO_INFORMADA,
               'percentual': _texto(_percentual(item.area_informada, referencia)), 'sobreposta': item.sobreposta,
               'camada_esperada_id': item.camada_esperada_id} for item in itens]
    total = quadro.total_uniao_calculada
    return {
        'quadro_id': quadro.pk, 'versao': quadro.versao, 'origem': quadro.origem,
        'area_referencia': _texto(referencia), 'linhas': linhas,
        'total_uniao': {'valor': _texto(total), 'rotulo': ROTULO_CALCULADA if total is not None else SEM_DADOS,
                        'metodo': quadro.metodo_calculo},
        'alerta': _alerta(referencia, [item.area_informada for item in itens]),
    }


def criar_quadro(pessoa, fazenda, estudo_id, *, referencia, itens, origem='digitado'):
    """Grava uma versão nova do quadro do estudo (append-only). Recusa entrada inválida antes do banco; devolve a montagem."""
    _conferir_permissao(pessoa, fazenda)
    if origem not in ORIGENS_QUADRO:
        raise RecusaQuadro(['origem do quadro desconhecida'])
    estudo = Estudo.objects.filter(pk=estudo_id, fazenda=fazenda, arquivada_em__isnull=True).first()
    if estudo is None:
        raise RecusaQuadro(['estudo não encontrado nesta fazenda'])
    referencia = _area(referencia, 'área de referência')
    if not itens:
        raise RecusaQuadro(['quadro sem linhas'])
    linhas = [_linha(item, estudo, ordem) for ordem, item in enumerate(itens, start=1)]
    ids_camadas = {linha['camada_esperada_id'] for linha in linhas}
    total = None if None in ids_camadas else _total_uniao(pessoa, fazenda, estudo, sorted(ids_camadas))
    ultima = QuadroAreas.objects.filter(estudo=estudo).aggregate(maior=Max('versao'))['maior'] or 0
    try:
        with transaction.atomic():
            quadro = QuadroAreas.objects.create(
                empresa_id=estudo.empresa_id, fazenda=fazenda, estudo=estudo, versao=ultima + 1, origem=origem,
                area_referencia=referencia, metodo_calculo=METODO_TOTAL, total_uniao_calculada=total,
                calculada_em=timezone.now(), criado_por_id=pessoa.pk,
            )
            ItemQuadroArea.objects.bulk_create([
                ItemQuadroArea(empresa_id=estudo.empresa_id, fazenda=fazenda, quadro=quadro,
                               camada_esperada_id=linha['camada_esperada_id'], classe=linha['classe'],
                               area_informada=linha['area'], sobreposta=linha['sobreposta'], ordem=linha['ordem'])
                for linha in linhas
            ])
            auditar('quadro_alterado', pessoa=pessoa, alvo=quadro, empresa_id=estudo.empresa_id,
                    detalhes={'estudo_id': estudo.pk, 'versao': quadro.versao, 'contagem': len(linhas)})
    except IntegrityError:  # outra gravação pegou a mesma versão do estudo: a pessoa tenta de novo
        raise RecusaQuadro(['quadro alterado por outra gravação; tente de novo'])
    return montar_quadro(pessoa, fazenda, quadro)


def _referencia_de_texto(texto):
    """Área de referência digitada no formulário (texto): vazia = não informada; texto que não é decimal é recusado."""
    if texto is None or not texto.strip():
        return None
    try:
        return Decimal(texto.strip())
    except InvalidOperation:
        raise RecusaQuadro(['área de referência: não é número decimal']) from None


def _area_da_celula(celula, ordem):
    """Área de uma célula da planilha: vazia = não informada (nunca zero). Número vira `Decimal` pela representação curta do
    valor lido (`str`, sem aritmética) e passa pela mesma `_area` da digitação. Texto e fórmula são recusados; não se calcula."""
    if celula is None or celula.value is None:
        return None, None
    if celula.data_type == 'f':
        return None, f'linha {ordem}: fórmula não aceita na área'
    if isinstance(celula.value, bool) or not isinstance(celula.value, (int, float)):
        return None, f'linha {ordem}: área deve ser número, não texto'
    try:
        return _area(Decimal(str(celula.value)), f'linha {ordem}'), None
    except RecusaQuadro as erro:
        return None, erro.erros[0]


def _linha_da_planilha(celulas, ordem):
    """Uma linha (classe, área informada, sobreposta) da planilha. Devolve (item, erro): erro é texto com a linha."""
    classe_c, area_c, sobreposta_c = (celulas + [None, None, None])[:3]
    if any(c is not None and c.data_type == 'f' for c in (classe_c, sobreposta_c)):
        return None, f'linha {ordem}: fórmula não aceita'
    classe = classe_c.value if classe_c is not None else None
    if not isinstance(classe, str) or not classe.strip() or len(classe.strip()) > TAMANHO_CLASSE:
        return None, f'linha {ordem}: classe obrigatória, em texto, de até {TAMANHO_CLASSE} caracteres'
    area, erro = _area_da_celula(area_c, ordem)
    if erro:
        return None, erro
    sobreposta = sobreposta_c.value if sobreposta_c is not None else None
    if sobreposta is None:
        sobreposta = False
    if not isinstance(sobreposta, bool):
        return None, f'linha {ordem}: sobreposta deve ser verdadeiro ou falso'
    return {'classe': classe.strip(), 'area_informada': area, 'camada_esperada_id': None, 'sobreposta': sobreposta}, None


def _ler_planilha(dados):
    """Primeira planilha do `.xlsx`, linha 1 é cabeçalho (não conferido), linhas vazias são ignoradas. Devolve (itens, erros).
    Qualquer erro de arquivo levanta `RecusaQuadro`; erro de linha volta na lista, para a importação recusar tudo."""
    try:
        zf = conteudo_documento.zip_aberto(dados)
        if zf is None:
            raise RecusaQuadro([MENSAGEM_NAO_XLSX])
        with zf:
            tipo = conteudo_documento.inspecionar_ooxml(zf)
    except conteudo_documento.ConteudoRecusado as erro:
        raise RecusaQuadro([str(erro)]) from None
    if tipo != 'xlsx':
        raise RecusaQuadro([MENSAGEM_NAO_XLSX])
    try:
        livro = load_workbook(io.BytesIO(dados), read_only=True, data_only=False)
    except (InvalidFileException, KeyError, ValueError, TypeError):  # a inspeção já conferiu o pacote; o que sobra é XML inválido
        raise RecusaQuadro([MENSAGEM_NAO_XLSX]) from None
    try:
        if not livro.worksheets:
            raise RecusaQuadro([MENSAGEM_SEM_ABA])
        folha = livro.worksheets[0]
        # A `<dimension>` do arquivo pode declarar menos linhas que os dados; sem o reset, o read_only corta a leitura nela.
        folha.reset_dimensions()
        itens, erros = [], []
        for ordem, celulas in enumerate(folha.iter_rows(min_row=2, max_col=3), start=2):
            if ordem - 1 > MAXIMO_LINHAS:  # linhas vazias contam: o teto limita o que se percorre, não só o que se grava
                raise RecusaQuadro([MENSAGEM_LINHAS_DEMAIS.format(MAXIMO_LINHAS)])
            valores = list(celulas)
            if all(c.value is None for c in valores):
                continue
            item, erro = _linha_da_planilha(valores, ordem)
            (erros.append(erro) if erro else itens.append(item))
    except (ValueError, TypeError, KeyError, IndexError, InvalidFileException):  # openpyxl converte a célula só na leitura: `<v>abc</v>` numérico; índice de texto fora da tabela dá IndexError
        raise RecusaQuadro([MENSAGEM_ILEGIVEL]) from None
    finally:
        livro.close()
    return itens, erros


def importar_planilha(pessoa, fazenda, estudo_id, *, referencia_texto, dados):
    """Importa o quadro de uma planilha `.xlsx` (R31): tudo ou nada. Qualquer linha ruim recusa a planilha inteira, com o erro de
    cada linha, e nada é gravado. Sem a ação, `Fazenda.DoesNotExist` antes de ler o arquivo."""
    _conferir_permissao(pessoa, fazenda)
    if not dados:
        raise RecusaQuadro(['arquivo vazio'])
    referencia = _referencia_de_texto(referencia_texto)
    itens, erros = _ler_planilha(dados)
    if erros:
        raise RecusaQuadro(erros)
    return criar_quadro(pessoa, fazenda, estudo_id, referencia=referencia, itens=itens, origem='planilha')


def escapar_celula_exportacao(texto):
    """ALTO-6: texto que começa com fórmula (`= + - @`, tabulador ou retorno) ganha apóstrofo antes de sair para a planilha, para
    não virar fórmula. Sem consumidor na fase 5: a exportação em Excel é da fase 8 (R32, T8.x)."""
    if isinstance(texto, str) and texto.startswith(PREFIXOS_DE_FORMULA):
        return "'" + texto
    return texto
