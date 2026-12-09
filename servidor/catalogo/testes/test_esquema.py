"""Esquema de atributos por camada esperada (spec 017, fase 1; A1, R1 a R8, R44, R46). Dado sintético, só.

Caminho feliz e infeliz: tipo fora da lista, dependência para campo inexistente, duplicidade, faixa fora, empresa
divergente na importação, ausente diferente de zero, obrigatoriedade só quando marcada. A1: alterar o esquema cria
versão nova e a publicada não muda.
"""

from decimal import Decimal
from types import SimpleNamespace

import pytest
from django.db import IntegrityError, transaction

from catalogo.esquema import (RecusaEsquema, alterar_atributo, conferir_valores, criar_esquema, esquema_atual,
                              exportar_esquema, importar_esquema, lembrar_mapeamento, normalizar_coluna,
                              sugerir_mapeamento, validar_atributos)
from catalogo.models import AtributoEsperado, CamadaEsperada, EsquemaCamada, MarcaAtributo
from catalogo.modelo_acervo import ATRIBUTOS_MAT, carregar_esquema_rev06, carregar_modelo_acervo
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
    with pytest.raises(RecusaEsquema, match='outra empresa'):
        criar_esquema(cenario.x, camada_de_y, [_base('area', 'numero')])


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
    assert esquema is not None and esquema.versao == 1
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
    assert marca.categoria_dado is not None and marca.categoria_dado.chave == 'pessoal'
    assert CategoriaDado.objects.get(empresa=cenario.x, chave='pessoal').pk == marca.categoria_dado.pk


@pytest.mark.django_db
def test_sugestao_usa_nome_normalizado_e_recusa_duplicidade(cenario):
    camada = _camada_mat(cenario.x)
    esquema = criar_esquema(cenario.x, camada, [_base('area_registral', 'numero'), _base('uf')])
    mapa, nao_mapeadas, erros = sugerir_mapeamento(camada, ['Área Registral', 'UF', 'Coluna Estranha'], esquema)
    assert mapa == {'Área Registral': 'area_registral', 'UF': 'uf'}
    assert nao_mapeadas == ['Coluna Estranha'] and erros == []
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
