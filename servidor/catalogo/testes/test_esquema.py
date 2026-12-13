"""Esquema de atributos por camada esperada (spec 017, fase 1; A1, R1 a R8, R44, R46). Dado sintético, só.

Caminho feliz e infeliz: tipo fora da lista, dependência para campo inexistente, duplicidade, faixa fora, empresa
divergente na importação, ausente diferente de zero, obrigatoriedade só quando marcada. A1: alterar o esquema cria
versão nova e a publicada não muda.
"""

import importlib
from datetime import date
from uuid import uuid4
from decimal import Decimal
from types import SimpleNamespace

import pytest
from django.apps import apps as django_apps
from django.conf import settings
from django.db import IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone

from catalogo.esquema import (RecusaEsquema, alterar_atributo, conferir_valores, criar_esquema, esquema_atual,
                              exportar_esquema, importar_esquema, lembrar_mapeamento, mapear_linhas, normalizar_coluna,
                              sugerir_mapeamento, validar_atributos)
from catalogo.publicacao import RecusaPublicacao, _conferir_esquema
from catalogo.models import AtributoEsperado, CamadaEsperada, EsquemaCamada, MarcaAtributo
from catalogo.modelo_acervo import ATRIBUTOS_AEF, ATRIBUTOS_MAT, carregar_esquema_aef, carregar_esquema_rev06, carregar_modelo_acervo
from catalogo.padroes_pessoais import carregar_padroes_pessoais
from permissao.categorias_dado import carregar_categorias_de_fabrica
from permissao.models import CategoriaDado


def _base(nome, tipo='texto', **extra):
    return {'nome': nome, 'rotulo': nome.title(), 'tipo': tipo, **extra}


def _esperado(nome, tipo='texto', obrigatoriedade='opcional', dominio=None, faixa=(None, None), formato='',
              dependencias=()):
    """Atributo em memória com a forma de `AtributoEsperado` para os validadores de valor (sem banco)."""
    return SimpleNamespace(nome=nome, tipo=tipo, obrigatoriedade=obrigatoriedade, dominio=dominio,
                           faixa_minima=faixa[0], faixa_maxima=faixa[1], formato=formato,
                           dependencias=list(dependencias))


# --- validação do esquema (sem banco) ---------------------------------------------------------------------------------

def test_esquema_valido_passa_e_devolve_os_campos_normalizados():
    validados = validar_atributos([_base('area', 'numero', unidade='ha', faixa_minima=0, faixa_maxima=10)])
    assert validados[0]['nome'] == 'area'
    assert validados[0]['faixa_minima'] == Decimal('0')
    assert validados[0]['faixa_maxima'] == Decimal('10')


@pytest.mark.parametrize('bruto, trecho', [
    ([_base('a', 'inteiro')], 'tipo fora da lista'),
    ([_base('a', 'texto', obrigatoriedade='talvez')], 'obrigatoriedade fora da lista'),
    ([_base('a', 'texto', campo_inventado=1)], 'campo desconhecido'),
    ([_base('Nome Com Espaço')], 'nome só com minúscula'),
    ([_base('a'), _base('a')], 'nome de atributo repetido'),
    ([_base('a', 'escolha')], 'escolha exige domínio'),
    ([_base('a', 'texto', dominio=['x'])], 'domínio só vale para escolha'),
    ([_base('a', 'texto', faixa_minima=1)], 'faixa só vale para número'),
    ([_base('a', 'numero', faixa_minima=5, faixa_maxima=1)], 'faixa mínima maior que a máxima'),
    ([_base('a', 'numero', faixa_minima='x')], 'faixa precisa ser número'),
    ([_base('a', 'texto', formato='9##')], 'formato só vale para texto'),
    ([_base('a', 'numero', ordem=0)], 'ordem inteira positiva'),
    ([], 'esquema sem atributos'),
    ('nao-e-lista', 'esquema sem atributos'),
    (['texto-solto'], 'objeto esperado'),
])
def test_tipo_invalido_duplicidade_e_campo_fora_do_padrao_sao_recusados(bruto, trecho):
    with pytest.raises(RecusaEsquema) as erro:
        validar_atributos(bruto)
    assert any(trecho in linha for linha in erro.value.erros), erro.value.erros


def test_dependencia_para_campo_inexistente_e_recusada():
    bruto = [_base('a', dependencias=[{'tipo': 'obrigatorio_quando', 'campo': 'sumiu', 'valor': 'x'}])]
    with pytest.raises(RecusaEsquema, match='campo inexistente'):
        validar_atributos(bruto)


def test_dependencia_de_tipo_desconhecido_e_recusada():
    bruto = [_base('a'), _base('b', dependencias=[{'tipo': 'regex_livre', 'campo': 'a', 'valor': 'x'}])]
    with pytest.raises(RecusaEsquema, match='tipo fora da lista'):
        validar_atributos(bruto)


def test_dependencia_para_si_mesmo_e_recusada():
    bruto = [_base('a', dependencias=[{'tipo': 'obrigatorio_quando', 'campo': 'a', 'valor': 'x'}])]
    with pytest.raises(RecusaEsquema, match='próprio atributo'):
        validar_atributos(bruto)


def test_dependencia_nos_dois_tipos_e_combinacao_de_dois_campos_sao_aceitas():
    bruto = [
        _base('sistema', 'escolha', dominio=['SIGEF', 'SNCI']),
        _base('codigo', dependencias=[{'tipo': 'obrigatorio_quando', 'campo': 'sistema', 'valor': 'SIGEF'}]),
        _base('area', 'texto', dependencias=[
            {'tipo': 'valores_permitidos_quando', 'campo': 'sistema', 'valor': 'SNCI', 'valores_permitidos': ['a', 'b']},
            {'tipo': 'obrigatorio_quando', 'campo': 'codigo', 'valor': 'x'},
        ]),
    ]
    assert len(validar_atributos(bruto)) == 3


def test_valores_permitidos_sem_lista_e_recusado():
    bruto = [_base('a'), _base('b', dependencias=[
        {'tipo': 'valores_permitidos_quando', 'campo': 'a', 'valor': 'x', 'valores_permitidos': 'nao-lista'}])]
    with pytest.raises(RecusaEsquema, match='valores permitidos em lista'):
        validar_atributos(bruto)


# --- valores da prévia (sem banco): ausente nunca vira zero ---------------------------------------------------------

def test_obrigatoria_ausente_gera_alerta_e_opcional_ausente_nao_gera():
    atributos = [_esperado('cartorio', obrigatoriedade='obrigatoria'), _esperado('observacoes')]
    erros = conferir_valores(atributos, [{}])
    assert erros == ['linha 1: cartorio: obrigatório ausente']


def test_zero_e_valor_nao_ausente_e_dentro_da_faixa_nao_gera_erro():
    atributos = [_esperado('area', 'numero', obrigatoriedade='obrigatoria', faixa=(Decimal('0'), Decimal('10')))]
    assert conferir_valores(atributos, [{'area': 0}]) == []


def test_celula_so_com_espaco_e_ausente_nao_zero():
    atributos = [_esperado('cartorio', obrigatoriedade='obrigatoria')]
    assert conferir_valores(atributos, [{'cartorio': '   '}]) == ['linha 1: cartorio: obrigatório ausente']


def test_valor_fora_da_faixa_e_erro_sem_mostrar_o_valor():
    atributos = [_esperado('area', 'numero', faixa=(Decimal('0'), Decimal('10')))]
    erros = conferir_valores(atributos, [{'area': 9876543}])
    assert erros == ['linha 1: area: fora da faixa']
    assert '9876543' not in erros[0]


def test_tipo_diferente_do_esquema_e_erro():
    atributos = [_esperado('area', 'numero')]
    assert conferir_valores(atributos, [{'area': 'dez'}]) == ['linha 1: area: tipo diferente do esquema']


def test_escolha_fora_do_dominio_e_erro_e_formato_de_mascara_confere():
    atributos = [_esperado('sistema', 'escolha', dominio=['SIGEF', 'SNCI']), _esperado('codigo', formato='AA-000')]
    erros = conferir_valores(atributos, [{'sistema': 'OUTRO', 'codigo': 'AB-123'}, {'sistema': 'SNCI', 'codigo': 'ab-12'}])
    assert erros == ['linha 1: sistema: tipo diferente do esquema', 'linha 2: codigo: formato diferente do esquema']


def test_dependencia_obrigatorio_quando_exige_o_campo_so_quando_o_gatilho_bate():
    dep = {'tipo': 'obrigatorio_quando', 'campo': 'sistema', 'valor': 'SIGEF'}
    atributos = [_esperado('sistema', 'escolha', dominio=['SIGEF', 'SNCI']),
                 _esperado('codigo', dependencias=[dep])]
    assert conferir_valores(atributos, [{'sistema': 'SIGEF'}]) == ['linha 1: codigo: obrigatório quando sistema é SIGEF']
    assert conferir_valores(atributos, [{'sistema': 'SNCI'}]) == []


def test_dependencia_valores_permitidos_quando_recusa_valor_fora_da_lista():
    dep = {'tipo': 'valores_permitidos_quando', 'campo': 'sistema', 'valor': 'SNCI', 'valores_permitidos': ['x', 'y']}
    atributos = [_esperado('sistema', 'escolha', dominio=['SIGEF', 'SNCI']),
                 _esperado('situacao', dependencias=[dep])]
    erros = conferir_valores(atributos, [{'sistema': 'SNCI', 'situacao': 'z'}])
    assert erros == ['linha 1: situacao: valor fora do permitido quando sistema é SNCI']
    assert conferir_valores(atributos, [{'sistema': 'SNCI', 'situacao': 'x'}]) == []


def test_dependencia_booleana_dispara_com_verdadeiro_e_normaliza_o_texto_true():
    validados = validar_atributos([_base('ativo', 'booleano'),
                                   _base('motivo', dependencias=[{'tipo': 'obrigatorio_quando', 'campo': 'ativo', 'valor': 'true'}])])
    assert validados[1]['dependencias'][0]['valor'] is True
    atributos = [_esperado('ativo', 'booleano'), _esperado('motivo', dependencias=validados[1]['dependencias'])]
    assert conferir_valores(atributos, [{'ativo': True, 'motivo': None}]) == ['linha 1: motivo: obrigatório quando ativo é True']
    assert conferir_valores(atributos, [{'ativo': False, 'motivo': None}]) == []


def test_dependencia_numerica_compara_em_numero_e_recusa_valor_que_nao_e_numero():
    validados = validar_atributos([_base('area', 'numero'),
                                   _base('obs', dependencias=[{'tipo': 'obrigatorio_quando', 'campo': 'area', 'valor': '10'}])])
    atributos = [_esperado('area', 'numero'), _esperado('obs', dependencias=validados[1]['dependencias'])]
    assert conferir_valores(atributos, [{'area': 10, 'obs': None}]) == ['linha 1: obs: obrigatório quando area é 10']
    assert conferir_valores(atributos, [{'area': Decimal('10.0'), 'obs': None}]) == ['linha 1: obs: obrigatório quando area é 10']
    assert conferir_valores(atributos, [{'area': 9.5, 'obs': None}]) == []
    for valor_ruim in (True, 'dez', 'NaN'):
        bruto = [_base('area', 'numero'),
                 _base('obs', dependencias=[{'tipo': 'obrigatorio_quando', 'campo': 'area', 'valor': valor_ruim}])]
        with pytest.raises(RecusaEsquema, match='sem valor de comparação válido para o tipo de area'):
            validar_atributos(bruto)


def test_dependencia_de_data_compara_a_data_e_recusa_data_inexistente():
    validados = validar_atributos([_base('vigencia', 'data'),
                                   _base('obs', dependencias=[{'tipo': 'obrigatorio_quando', 'campo': 'vigencia', 'valor': '2026-01-01'}])])
    atributos = [_esperado('vigencia', 'data'), _esperado('obs', dependencias=validados[1]['dependencias'])]
    assert conferir_valores(atributos, [{'vigencia': date(2026, 1, 1), 'obs': None}]) == [
        'linha 1: obs: obrigatório quando vigencia é 2026-01-01']
    assert conferir_valores(atributos, [{'vigencia': '2026-01-02', 'obs': None}]) == []
    bruto = [_base('vigencia', 'data'),
             _base('obs', dependencias=[{'tipo': 'obrigatorio_quando', 'campo': 'vigencia', 'valor': '2026-13-01'}])]
    with pytest.raises(RecusaEsquema, match='sem valor de comparação válido para o tipo de vigencia'):
        validar_atributos(bruto)


def test_faixa_nao_finita_e_recusada_como_faixa_que_nao_e_numero():
    """Regressão: NaN/Infinity passavam por `_decimal` e a comparação da faixa levantava InvalidOperation."""
    for minima, maxima in (('NaN', '10'), ('NaN', None), (None, 'Infinity'), ('-Infinity', None)):
        with pytest.raises(RecusaEsquema, match='faixa precisa ser número'):
            validar_atributos([_base('area', 'numero', faixa_minima=minima, faixa_maxima=maxima)])


def test_faixa_finita_valida_continua_aceita():
    validados = validar_atributos([_base('area', 'numero', faixa_minima='-1.5', faixa_maxima=10)])
    assert validados[0]['faixa_minima'] == Decimal('-1.5')
    assert validados[0]['faixa_maxima'] == Decimal('10')


def test_dependencia_booleana_recusa_valor_que_nao_e_verdadeiro_nem_falso():
    bruto = [_base('ativo', 'booleano'),
             _base('motivo', dependencias=[{'tipo': 'obrigatorio_quando', 'campo': 'ativo', 'valor': 'talvez'}])]
    with pytest.raises(RecusaEsquema, match='sem valor de comparação válido para o tipo de ativo'):
        validar_atributos(bruto)


# Valores permitidos tipados pelo atributo restringido (não pelo gatilho). Antes, lista de número era recusada na criação
# e o valor 1 era recusado na conferência por comparar número com texto.

def _regra_permitidos(permitidos, tipo='texto'):
    """Atributo `codigo` do `tipo` dado, restringido por `valores_permitidos_quando` quando `ativo` é verdadeiro."""
    return [_base('ativo', 'booleano'),
            _base('codigo', tipo, dependencias=[{'tipo': 'valores_permitidos_quando', 'campo': 'ativo', 'valor': 'true',
                                           'valores_permitidos': permitidos}])]


def test_permitidos_em_texto_sao_tipados_pelo_atributo_numerico():
    validados = validar_atributos([_base('area', 'numero'),
                                   _base('codigo', 'numero', dependencias=[{
                                       'tipo': 'valores_permitidos_quando', 'campo': 'area', 'valor': '5',
                                       'valores_permitidos': ['1', '2']}])])
    atributos = [_esperado('area', 'numero'), _esperado('codigo', 'numero', dependencias=validados[1]['dependencias'])]
    assert conferir_valores(atributos, [{'area': 5, 'codigo': 1}]) == []
    assert conferir_valores(atributos, [{'area': 5, 'codigo': 3}]) == [
        'linha 1: codigo: valor fora do permitido quando area é 5']


def test_permitidos_numericos_como_numero_sao_aceitos_na_criacao():
    validados = validar_atributos([_area_numerica(), _codigo_com_permitidos([1, 2])])
    assert validados[1]['dependencias'][0]['valores_permitidos'] == ['1', '2']


def test_permitidos_booleanos_sao_tipados_pelo_atributo_booleano():
    validados = validar_atributos(_regra_permitidos(['false'], tipo='booleano'))
    atributos = [_esperado('ativo', 'booleano'), _esperado('codigo', 'booleano', dependencias=validados[1]['dependencias'])]
    assert conferir_valores(atributos, [{'ativo': True, 'codigo': False}]) == []
    assert conferir_valores(atributos, [{'ativo': True, 'codigo': True}]) == [
        'linha 1: codigo: valor fora do permitido quando ativo é True']


def test_permitidos_textos_continuam_como_antes():
    validados = validar_atributos(_regra_permitidos(['x', 'y']))
    atributos = [_esperado('ativo', 'booleano'), _esperado('codigo', dependencias=validados[1]['dependencias'])]
    assert conferir_valores(atributos, [{'ativo': True, 'codigo': 'x'}]) == []
    assert conferir_valores(atributos, [{'ativo': True, 'codigo': 'z'}]) == [
        'linha 1: codigo: valor fora do permitido quando ativo é True']


def test_permitido_que_nao_converte_para_o_tipo_do_atributo_e_recusado_na_criacao():
    bruto = [_area_numerica(), _codigo_com_permitidos(['dez'])]
    with pytest.raises(RecusaEsquema, match='valor permitido sem conversão para o tipo de codigo'):
        validar_atributos(bruto)


def test_permitidos_de_lista_vazia_continuam_recusados():
    bruto = [_area_numerica(), _codigo_com_permitidos([])]
    with pytest.raises(RecusaEsquema, match='valores permitidos em lista não vazia'):
        validar_atributos(bruto)


def _area_numerica():
    return _base('area', 'numero')


def _codigo_com_permitidos(permitidos):
    return _base('codigo', 'numero', dependencias=[{
        'tipo': 'valores_permitidos_quando', 'campo': 'area', 'valor': '5', 'valores_permitidos': permitidos}])


def test_normalizar_coluna_tira_acento_caixa_e_separadores():
    assert normalizar_coluna('Área Registral') == 'area_registral'
    assert normalizar_coluna('  Código-da PARCELA ') == 'codigo_da_parcela'


# --- banco: versão, importação, carga, mapeamento, restrição --------------------------------------------------------

def _camada_mat(empresa):
    carregar_modelo_acervo(empresa)
    return CamadaEsperada.objects.get(empresa=empresa, sigla='MAT')


@pytest.mark.django_db
def test_a1_alterar_atributo_cria_versao_nova_e_a_publicada_nao_muda(cenario):
    camada = _camada_mat(cenario.x)
    v1 = criar_esquema(cenario.x, camada, [_base('area', 'numero'), _base('uf')])
    antes = sorted(AtributoEsperado.objects.filter(esquema=v1).values_list('nome', 'tipo'))
    v2 = alterar_atributo(cenario.x, camada, 'area', {'unidade': 'ha'})
    assert (v1.versao, v2.versao) == (1, 2)
    assert sorted(AtributoEsperado.objects.filter(esquema=v1).values_list('nome', 'tipo')) == antes
    assert AtributoEsperado.objects.get(esquema=v2, nome='area').unidade == 'ha'
    assert AtributoEsperado.objects.get(esquema=v1, nome='area').unidade == ''
    assert esquema_atual(camada) == v2


@pytest.mark.django_db
def test_a1_recusa_alterar_atributo_inexistente_sem_criar_versao(cenario):
    camada = _camada_mat(cenario.x)
    criar_esquema(cenario.x, camada, [_base('area', 'numero')])
    with pytest.raises(RecusaEsquema, match='atributo inexistente'):
        alterar_atributo(cenario.x, camada, 'nao_existe', {'unidade': 'ha'})
    assert EsquemaCamada.objects.filter(camada_esperada=camada).count() == 1


@pytest.mark.django_db
def test_criar_esquema_de_camada_de_outra_empresa_e_recusado(cenario):
    camada_de_y = _camada_mat(cenario.y)
    brutos = [_base('area', 'numero')]
    with pytest.raises(RecusaEsquema, match='outra empresa'):
        criar_esquema(cenario.x, camada_de_y, brutos)


@pytest.mark.django_db
def test_exportar_e_importar_na_mesma_empresa_cria_versao_nova(cenario):
    camada = _camada_mat(cenario.x)
    origem = criar_esquema(cenario.x, camada, [_base('area', 'numero', faixa_minima=0, faixa_maxima=100),
                                              _base('sistema', 'escolha', dominio=['SIGEF'])])
    dados = exportar_esquema(origem)
    destino = importar_esquema(cenario.x, camada, dados)
    assert destino.versao == 2
    assert AtributoEsperado.objects.get(esquema=destino, nome='area').faixa_maxima == Decimal('100')


@pytest.mark.django_db
def test_importar_esquema_de_outra_empresa_e_recusado(cenario):
    camada_x = _camada_mat(cenario.x)
    dados = exportar_esquema(criar_esquema(cenario.x, camada_x, [_base('area', 'numero')]))
    camada_y = _camada_mat(cenario.y)
    with pytest.raises(RecusaEsquema, match='outra empresa'):
        importar_esquema(cenario.y, camada_y, dados)
    assert not EsquemaCamada.objects.filter(camada_esperada=camada_y).exists()


@pytest.mark.django_db
@pytest.mark.parametrize('dados', [
    'texto', {'formato': 9, 'empresa_id': 0, 'atributos': []}, {'formato': 1, 'empresa_id': 0},
])
def test_importar_arquivo_fora_do_formato_e_recusado(cenario, dados):
    camada = _camada_mat(cenario.x)
    with pytest.raises(RecusaEsquema, match='fora do formato|outra empresa'):
        importar_esquema(cenario.x, camada, dados)


@pytest.mark.django_db
def test_carga_mat_cria_os_atributos_do_r4_e_nao_duplica(cenario):
    carregar_modelo_acervo(cenario.x)
    carregar_categorias_de_fabrica(cenario.x)
    carregar_padroes_pessoais(cenario.x)
    carregar_esquema_rev06(cenario.x)
    carregar_esquema_rev06(cenario.x)
    camada = CamadaEsperada.objects.get(empresa=cenario.x, sigla='MAT')
    esquema = esquema_atual(camada)
    assert esquema is not None
    assert esquema.versao == 1
    assert sorted(AtributoEsperado.objects.filter(esquema=esquema).values_list('nome', flat=True)) == sorted(n for n, *_ in ATRIBUTOS_MAT)
    assert EsquemaCamada.objects.filter(camada_esperada=camada).count() == 1


@pytest.mark.django_db
def test_carga_marca_obrigatorias_apr_mat_aua_e_titularidade_restrita(cenario):
    carregar_modelo_acervo(cenario.x)
    carregar_categorias_de_fabrica(cenario.x)
    carregar_padroes_pessoais(cenario.x)
    carregar_esquema_rev06(cenario.x)
    obrigatorias = set(CamadaEsperada.objects.filter(empresa=cenario.x, obrigatoriedade='obrigatoria')
                       .values_list('sigla', flat=True))
    assert obrigatorias == {'APR', 'MAT', 'AUA Consolidada', 'AUA Antropizada'}
    camada = CamadaEsperada.objects.get(empresa=cenario.x, sigla='MAT')
    marca = MarcaAtributo.objects.get(empresa=cenario.x, camada_esperada=camada, nome='titularidade')
    assert marca.categoria_dado is not None
    assert marca.categoria_dado.chave == 'pessoal'
    assert CategoriaDado.objects.get(empresa=cenario.x, chave='pessoal').pk == marca.categoria_dado.pk


@pytest.mark.django_db
def test_sugestao_usa_nome_normalizado_e_recusa_duplicidade(cenario):
    camada = _camada_mat(cenario.x)
    esquema = criar_esquema(cenario.x, camada, [_base('area_registral', 'numero'), _base('uf')])
    mapa, nao_mapeadas, erros = sugerir_mapeamento(camada, ['Área Registral', 'UF', 'Coluna Estranha'], esquema)
    assert mapa == {'Área Registral': 'area_registral', 'UF': 'uf'}
    assert nao_mapeadas == ['Coluna Estranha']
    assert erros == []
    _, _, erros_dup = sugerir_mapeamento(camada, ['UF', 'uf '], esquema)
    assert erros_dup == ['atributo uf recebe mais de uma coluna']


@pytest.mark.django_db
def test_lembranca_do_mapeamento_vence_a_sugestao_e_fora_do_esquema_e_recusado(cenario):
    camada = _camada_mat(cenario.x)
    esquema = criar_esquema(cenario.x, camada, [_base('area', 'numero'), _base('uf')])
    lembrar_mapeamento(camada, {'Coluna Livre': 'area'}, esquema)
    mapa, _, _ = sugerir_mapeamento(camada, ['Coluna Livre'], esquema)
    assert mapa == {'Coluna Livre': 'area'}
    with pytest.raises(RecusaEsquema, match='fora do esquema'):
        lembrar_mapeamento(camada, {'x': 'nao_existe'}, esquema)


@pytest.mark.django_db
def test_rotulo_do_mapa_so_um_por_camada_mesmo_com_duas_versoes_de_esquema(cenario):
    camada = _camada_mat(cenario.x)
    criar_esquema(cenario.x, camada, [_base('area', 'numero')])
    criar_esquema(cenario.x, camada, [_base('area', 'numero'), _base('uf')])
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=camada, nome='area', rotulo_do_mapa=True)
    with pytest.raises(IntegrityError), transaction.atomic():
        MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=camada, nome='uf', rotulo_do_mapa=True)
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=camada, nome='uf', rotulo_do_mapa=False)
    assert MarcaAtributo.objects.filter(camada_esperada=camada, rotulo_do_mapa=True).count() == 1


# Grants do papel `app` nas três tabelas da fase 1 (A27, R44, C6). Lista escrita aqui, à mão, a partir do plan.md
# (§Modelo de dados), e não lida da migração: se a migração errar a lista, este teste pega.
TABELAS_FASE1 = {
    'catalogo_esquema_camada': {'SELECT', 'INSERT'},
    'catalogo_atributo_esperado': {'SELECT', 'INSERT', 'UPDATE'},
    'catalogo_mapeamento_coluna': {'SELECT', 'INSERT', 'UPDATE'},
}


def _privilegios_de_tabela(tabela):
    with connection.cursor() as consulta:
        consulta.execute(
            'SELECT privilege_type FROM information_schema.role_table_grants WHERE table_name = %s AND grantee = %s',
            [tabela, settings.DATABASES['app']['USER']],
        )
        return {linha[0] for linha in consulta.fetchall()}


def _privilegios_por_coluna(tabelas):
    with connection.cursor() as consulta:
        consulta.execute(
            'SELECT DISTINCT privilege_type FROM information_schema.role_column_grants '
            'WHERE table_name = ANY(%s) AND grantee = %s',
            [list(tabelas), settings.DATABASES['app']['USER']],
        )
        return {linha[0] for linha in consulta.fetchall()}


@pytest.mark.django_db
def test_grants_de_tabela_da_fase1_batem_com_o_plano():
    for tabela, esperados in TABELAS_FASE1.items():
        assert _privilegios_de_tabela(tabela) == esperados, tabela


@pytest.mark.django_db
def test_fase1_sem_delete_em_tabela_nem_por_coluna():
    for tabela in TABELAS_FASE1:
        assert 'DELETE' not in _privilegios_de_tabela(tabela), tabela
    assert 'DELETE' not in _privilegios_por_coluna(TABELAS_FASE1)


@pytest.mark.django_db
def test_fase1_sem_privilegio_por_coluna_alem_da_tabela():
    # Sem UPDATE por coluna nesta fase (nasce na fase 7a): o conjunto por coluna é o da tabela, nem mais nem menos.
    esperados = set().union(*TABELAS_FASE1.values())
    assert _privilegios_por_coluna(TABELAS_FASE1) == esperados


# Migração 0009 (T1.2; R44): aplica e reverte no banco de teste. Sem linha gravada no teste: o PostgreSQL recusa
# ALTER TABLE com eventos de gatilho pendentes na mesma transação (ver 0007 e test_migracao_aditiva.py).
def _tabela_existe(tabela):
    with connection.cursor() as consulta:
        consulta.execute('SELECT to_regclass(%s) IS NOT NULL', [tabela])
        return consulta.fetchone()[0]


def _colunas(tabela):
    with connection.cursor() as consulta:
        consulta.execute('SELECT column_name FROM information_schema.columns WHERE table_name = %s', [tabela])
        return {linha[0] for linha in consulta.fetchall()}


def _rls_ligada(tabela):
    with connection.cursor() as consulta:
        consulta.execute('SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass(%s)', [tabela])
        return consulta.fetchone()[0]


@pytest.mark.django_db
def test_migracao_0009_aplica_e_reverte_no_banco_de_teste():
    with transaction.atomic():
        MigrationExecutor(connection).migrate([('catalogo', '0007_revisao_estudo')])
        assert not _tabela_existe('catalogo_esquema_camada')
        assert not _tabela_existe('catalogo_atributo_esperado')
        assert not _tabela_existe('catalogo_mapeamento_coluna')
        assert 'esquema_id' not in _colunas('catalogo_versao_camada')
        assert 'esquema_atributo_id' not in _colunas('catalogo_atributo_versao')
        executor = MigrationExecutor(connection)
        executor.migrate(executor.loader.graph.leaf_nodes())
        assert _tabela_existe('catalogo_esquema_camada')
        assert 'esquema_id' in _colunas('catalogo_versao_camada')
        assert 'esquema_atributo_id' in _colunas('catalogo_atributo_versao')
        assert _rls_ligada('catalogo_esquema_camada')
        assert _privilegios_de_tabela('catalogo_esquema_camada') == {'SELECT', 'INSERT'}


@pytest.mark.django_db
def test_lembranca_de_atributo_renomeado_volta_para_confirmacao(cenario):
    # Caminho infeliz (P3): a lembrança aponta para `area` da versão 1; depois de renomear, sugerir não pode devolver `area`.
    camada = _camada_mat(cenario.x)
    esquema_v1 = criar_esquema(cenario.x, camada, [_base('area', 'numero')])
    lembrar_mapeamento(camada, {'Area': 'area'}, esquema_v1)
    esquema_v2 = alterar_atributo(cenario.x, camada, 'area', {'nome': 'area_registral'})
    mapa, nao_mapeadas, erros = sugerir_mapeamento(camada, ['Area'], esquema_v2)
    assert 'Area' not in mapa
    assert nao_mapeadas == ['Area']
    assert erros == []


@pytest.mark.django_db
def test_lembranca_nova_no_esquema_atual_vence_depois_da_renomeacao(cenario):
    camada = _camada_mat(cenario.x)
    esquema_v1 = criar_esquema(cenario.x, camada, [_base('area', 'numero')])
    lembrar_mapeamento(camada, {'Area': 'area'}, esquema_v1)
    esquema_v2 = alterar_atributo(cenario.x, camada, 'area', {'nome': 'area_registral'})
    lembrar_mapeamento(camada, {'Area': 'area_registral'}, esquema_v2)
    mapa, _, _ = sugerir_mapeamento(camada, ['Area'], esquema_v2)
    assert mapa == {'Area': 'area_registral'}


@pytest.mark.django_db
def test_mapeamento_confirmado_leva_o_valor_ao_atributo_do_esquema(cenario):
    # P2: a coluna 'Área (ha)' vai para o atributo `area_registral`; o valor 500 fora da faixa 0 a 100 é recusado.
    camada = _camada_mat(cenario.x)
    esquema = criar_esquema(cenario.x, camada, [_base('area_registral', 'numero', faixa_minima=0, faixa_maxima=100)])
    lembrar_mapeamento(camada, {'Área (ha)': 'area_registral'}, esquema)
    atributos = list(AtributoEsperado.objects.filter(esquema=esquema))
    linhas = mapear_linhas(camada, esquema, [{'Área (ha)': 500}])
    assert conferir_valores(atributos, linhas) == ['linha 1: area_registral: fora da faixa']


@pytest.mark.django_db
def test_sem_mapeamento_confirmado_a_coluna_fica_com_o_nome_original(cenario):
    camada = _camada_mat(cenario.x)
    esquema = criar_esquema(cenario.x, camada, [_base('area_registral', 'numero', faixa_minima=0, faixa_maxima=100)])
    linhas = mapear_linhas(camada, esquema, [{'Área (ha)': 500}])
    assert linhas == [{'Área (ha)': 500}]


@pytest.mark.django_db
def test_duas_colunas_no_mesmo_atributo_sao_recusadas_sem_valor(cenario):
    camada = _camada_mat(cenario.x)
    esquema = criar_esquema(cenario.x, camada, [_base('area', 'numero')])
    lembrar_mapeamento(camada, {'A': 'area'}, esquema)
    with pytest.raises(RecusaEsquema, match='atributo area recebe mais de uma coluna'):
        mapear_linhas(camada, esquema, [{'A': 1, 'area': 2}])


@pytest.mark.django_db
def test_conferir_esquema_da_publicacao_usa_o_mapeamento_confirmado(cenario):
    camada = _camada_mat(cenario.x)
    esquema = criar_esquema(cenario.x, camada, [_base('area_registral', 'numero', faixa_minima=0, faixa_maxima=100)])
    previa = SimpleNamespace(feicoes=[SimpleNamespace(valores={'Área (ha)': 500})])
    _conferir_esquema(camada, esquema, previa)  # sem mapeamento: a coluna não é o atributo, nada a conferir
    lembrar_mapeamento(camada, {'Área (ha)': 'area_registral'}, esquema)
    with pytest.raises(RecusaPublicacao, match='fora da faixa'):
        _conferir_esquema(camada, esquema, previa)


@pytest.mark.django_db
def test_carga_da_0009_cria_o_esquema_da_mat_em_empresa_existente_sem_duplicar(cenario):
    migracao = importlib.import_module('catalogo.migrations.0009_regras_e_marca_atributo')
    camada = _camada_mat(cenario.x)
    assert esquema_atual(camada) is None
    migracao._carregar_esquema_mat(django_apps, None)
    migracao._carregar_esquema_mat(django_apps, None)
    esquema = esquema_atual(camada)
    assert esquema is not None
    assert esquema.versao == 1
    assert EsquemaCamada.objects.filter(camada_esperada=camada).count() == 1
    assert AtributoEsperado.objects.filter(esquema=esquema).count() == len(ATRIBUTOS_MAT)
    assert MarcaAtributo.objects.filter(camada_esperada=camada, nome='titularidade').count() == 1


@pytest.mark.django_db
def test_carga_da_0009_nao_mexe_em_esquema_ja_configurado(cenario):
    migracao = importlib.import_module('catalogo.migrations.0009_regras_e_marca_atributo')
    camada = _camada_mat(cenario.x)
    criar_esquema(cenario.x, camada, [_base('so_um')])
    atual = esquema_atual(camada)
    assert atual is not None
    antes = atual.pk
    migracao._carregar_esquema_mat(django_apps, None)
    depois = esquema_atual(camada)
    assert depois is not None
    assert depois.pk == antes
    assert AtributoEsperado.objects.filter(esquema_id=antes).count() == 1
    assert EsquemaCamada.objects.filter(camada_esperada=camada).count() == 1


def _camada_aef(empresa):
    carregar_modelo_acervo(empresa)
    return CamadaEsperada.objects.get(empresa=empresa, sigla='AEF')


@pytest.mark.django_db
def test_carga_aef_cria_os_campos_do_r20_com_tipos_e_nao_duplica(cenario):
    camada = _camada_aef(cenario.x)
    carregar_esquema_aef(cenario.x)
    carregar_esquema_aef(cenario.x)
    esquema = esquema_atual(camada)
    assert esquema is not None and esquema.versao == 1
    assert EsquemaCamada.objects.filter(camada_esperada=camada).count() == 1
    atributos = AtributoEsperado.objects.filter(esquema=esquema)
    assert sorted(atributos.values_list('nome', flat=True)) == sorted(n for n, *_ in ATRIBUTOS_AEF)
    tipos = dict(atributos.values_list('nome', 'tipo'))
    assert tipos == {'processo': 'texto', 'orgao_emissor': 'texto', 'data_emissao': 'data', 'validade': 'data',
                     'condicionantes': 'texto'}


@pytest.mark.django_db
def test_carga_aef_sem_camada_aef_nao_cria_esquema(cenario):
    carregar_esquema_aef(cenario.x)  # empresa sem modelo do acervo: nenhuma camada AEF
    assert EsquemaCamada.objects.filter(empresa=cenario.x).count() == 0


@pytest.mark.django_db
def test_carga_aef_ignora_camada_arquivada(cenario, fabrica_pessoa):
    camada = _camada_aef(cenario.x)
    # As três colunas de arquivamento andam juntas (restrição `_arquivamento_coerente`).
    CamadaEsperada.objects.filter(pk=camada.pk).update(
        arquivada_em=timezone.now(), arquivada_por=fabrica_pessoa('Operador sintético'), arquivamento=uuid4())
    carregar_esquema_aef(cenario.x)
    assert esquema_atual(camada) is None


@pytest.mark.django_db
def test_validade_ausente_e_nao_informado_e_nao_zero_nem_erro_de_carga(cenario):
    camada = _camada_aef(cenario.x)
    carregar_esquema_aef(cenario.x)
    atributos = list(AtributoEsperado.objects.filter(esquema=esquema_atual(camada)))
    assert [a for a in atributos if a.nome == 'validade'][0].obrigatoriedade == 'opcional'
    assert conferir_valores(atributos, [{'validade': None}]) == []
    assert conferir_valores(atributos, [{'validade': '   '}]) == []
    assert conferir_valores(atributos, [{'validade': 'nao-e-data'}]) != []  # valor inválido é erro, não ausente


@pytest.mark.django_db
def test_carga_da_0009_cria_o_esquema_aef_em_empresa_existente_sem_duplicar(cenario):
    migracao = importlib.import_module('catalogo.migrations.0009_regras_e_marca_atributo')
    camada = _camada_aef(cenario.x)
    migracao._carregar_esquema_aef(django_apps, None)
    migracao._carregar_esquema_aef(django_apps, None)
    esquema = esquema_atual(camada)
    assert esquema is not None and esquema.versao == 1
    assert EsquemaCamada.objects.filter(camada_esperada=camada).count() == 1
    assert AtributoEsperado.objects.filter(esquema=esquema).count() == len(ATRIBUTOS_AEF)


@pytest.mark.django_db
def test_carga_da_0009_aef_nao_mexe_em_esquema_aef_ja_configurado(cenario):
    migracao = importlib.import_module('catalogo.migrations.0009_regras_e_marca_atributo')
    camada = _camada_aef(cenario.x)
    criar_esquema(cenario.x, camada, [_base('so_um')])
    atual = esquema_atual(camada)
    assert atual is not None
    antes = atual.pk
    migracao._carregar_esquema_aef(django_apps, None)
    depois = esquema_atual(camada)
    assert depois is not None and depois.pk == antes
    assert AtributoEsperado.objects.filter(esquema_id=antes).count() == 1


@pytest.mark.django_db
def test_empresa_criada_pelo_cadastro_recebe_o_esquema_aef(plataforma, cpf_novo):
    from territorio.cadastro import criar_empresa
    empresa, _, _ = criar_empresa(plataforma, 'Empresa AEF', 'Ana Administradora', 'ana@exemplo.test', cpf_novo())
    assert esquema_atual(CamadaEsperada.objects.get(empresa=empresa, sigla='AEF')) is not None


@pytest.mark.django_db
def test_editar_outro_atributo_mantem_o_mapeamento_do_que_nao_mudou(cenario):
    camada = _camada_mat(cenario.x)
    criar_esquema(cenario.x, camada, [_base('area', 'numero'), _base('uf')])
    lembrar_mapeamento(camada, {'HECTARES': 'area'}, esquema_atual(camada))
    alterar_atributo(cenario.x, camada, 'uf', {'rotulo': 'Estado'})
    assert sugerir_mapeamento(camada, ['HECTARES'], esquema_atual(camada)) == ({'HECTARES': 'area'}, [], [])


@pytest.mark.django_db
def test_renomear_ou_trocar_o_tipo_invalida_so_o_mapeamento_desse_atributo(cenario):
    camada = _camada_mat(cenario.x)
    criar_esquema(cenario.x, camada, [_base('area', 'numero'), _base('uf')])
    lembrar_mapeamento(camada, {'HECTARES': 'area', 'ESTADO': 'uf'}, esquema_atual(camada))
    alterar_atributo(cenario.x, camada, 'area', {'nome': 'area_m'})
    assert sugerir_mapeamento(camada, ['HECTARES', 'ESTADO'], esquema_atual(camada)) == ({'ESTADO': 'uf'}, ['HECTARES'], [])
    alterar_atributo(cenario.x, camada, 'uf', {'tipo': 'numero'})
    assert sugerir_mapeamento(camada, ['ESTADO'], esquema_atual(camada)) == ({}, ['ESTADO'], [])


# Regressão do CI da PR #161: reverter a 0009 com linhas nas tabelas novas. Transação real (transaction=True): dentro de
# uma transação de teste, linhas com FK diferida deixam evento de gatilho pendente e o ALTER TABLE da reversão recusa.
# `catalogo_da_corrida` antes do `cenario`: um teste transacional anterior esvazia o catálogo (seed da migração de
# `permissao`) e o `cenario` cria cargos que referenciam essas permissões (medido no CI: ForeignKeyViolation no setup).
@pytest.mark.django_db(transaction=True)
def test_reverter_0009_com_dados_nas_tabelas_novas_passa(catalogo_da_corrida, cenario):
    camada = _camada_mat(cenario.x)
    criar_esquema(cenario.x, camada, [_base('area', 'numero')])
    assert AtributoEsperado.objects.filter(esquema__camada_esperada=camada).exists()
    MigrationExecutor(connection).migrate([('catalogo', '0007_revisao_estudo')])
    assert not _tabela_existe('catalogo_esquema_camada')
    executor = MigrationExecutor(connection)
    executor.migrate(executor.loader.graph.leaf_nodes())
    assert _tabela_existe('catalogo_esquema_camada')


def test_opcao_legada_com_maior_que_entra_e_tag_html_ou_nul_seguem_recusados():
    # Achados 9 e 11 da PR 172: "Área > 10", "a < b" e "x<y" são comparação de texto, não HTML, e voltam a entrar.
    # Tag HTML completa e NUL seguem recusados (AGENTS §Código; o HTML é escapado na renderização).
    # Mutação (voltar a recusar `<` seguido de letra sem fechamento): os casos `x<y` e `<b` falham.
    from catalogo.esquema import tem_caractere_proibido

    assert 'Área > 10' in str(validar_atributos(_regra_permitidos(['Área > 10', 'Soja'])))
    assert validar_atributos([_base('sistema', 'escolha', dominio=['x<y', 'Soja'])])[0]['dominio'] == ['x<y', 'Soja']
    assert not tem_caractere_proibido('Área > 10')
    assert not tem_caractere_proibido('a < b')
    assert not tem_caractere_proibido('x<y')
    assert not tem_caractere_proibido('<b')  # sem ">": não é tag completa
    assert tem_caractere_proibido('<script>x</script>')
    assert tem_caractere_proibido('</b>')
    assert tem_caractere_proibido('<b>')
    assert tem_caractere_proibido('a\x00b')


@pytest.mark.django_db
def test_reimportar_esquema_com_opcao_legada_preserva_o_texto(cenario):
    # Achado 11 da PR 172: exportação e reimportação na mesma empresa preservam "x<y" sem mudar o valor.
    camada = _camada_mat(cenario.x)
    origem = criar_esquema(cenario.x, camada, [_base('sistema', 'escolha', dominio=['x<y', 'Soja'])])
    destino = importar_esquema(cenario.x, camada, exportar_esquema(origem))
    assert AtributoEsperado.objects.get(esquema=destino, nome='sistema').dominio == ['x<y', 'Soja']


@pytest.mark.django_db
def test_alterar_outro_atributo_com_opcao_legada_no_esquema_nao_recusa(cenario):
    # Achado 11 da PR 172: a alteração revalida o esquema inteiro; a opção legada não pode derrubar a alteração de outro
    # atributo, e o valor dela segue intacto na versão nova.
    camada = _camada_mat(cenario.x)
    criar_esquema(cenario.x, camada, [_base('area', 'numero'), _base('sistema', 'escolha', dominio=['x<y', 'Soja'])])
    nova = alterar_atributo(cenario.x, camada, 'area', {'unidade': 'ha'})
    assert AtributoEsperado.objects.get(esquema=nova, nome='area').unidade == 'ha'
    assert AtributoEsperado.objects.get(esquema=nova, nome='sistema').dominio == ['x<y', 'Soja']
