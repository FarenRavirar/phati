"""Cobertura de fechamento (spec 017, fase 2a; R7, R16, R17, R18; A4, A5).

Dado só sintético (quadrados de 0,01 grau e uma borboleta de autointerseção). Caminho feliz: cobertura completa.
Caminho infeliz: lacuna, sobreposição, excesso, geometria inválida, GEOS insuficiente, falha injetada, tolerância ausente
e pares declarados na soma. """

from django.contrib.gis.geos import GEOSGeometry

import pytest

from catalogo import cobertura
from catalogo.models import Feicao, ParSobreposicao
from catalogo.regras import executar_regras
from catalogo.testes.test_regras_acervo import (  # noqa: F401  (fixture `mundo` e suporte)
    _camada, _poligono, _regra, _resultado, _revisao, mundo,
)

GRAU = 0.01  # ~1,1 km: a lacuna de um quadrado desses é ~1,2 km², muito acima da tolerância de teste
TOLERANCIA_M2 = 1_000  # 1000 m²: abaixo de qualquer lacuna ou excesso de teste, acima do artefato do cálculo


def _cobertura_de(mundo, soma, *, alvo=(0, 0, 2, 1), tolerancia: int | None = TOLERANCIA_M2):
    """Monta AEF (alvo) e a soma sintética, e roda a regra de cobertura."""
    _camada(mundo, 'AEF', [(_poligono(*[v * GRAU for v in alvo]), {})])
    for sigla, geometria in soma:
        _camada(mundo, sigla, [(geometria, {})])
    parametros = {'alvo': 'AEF', 'soma': [sigla for sigla, _ in soma]}
    if tolerancia is not None:
        parametros['tolerancia'] = tolerancia
    regra = _regra(mundo, 'cob_aef', 'cobertura', parametros)
    return executar_regras(mundo.pessoa, _revisao(mundo), [regra])


def _metade_esquerda():
    return ('AEF_ABERTA', _poligono(0, 0, GRAU, GRAU))


def _metade_direita():
    return ('ARD', _poligono(GRAU, 0, 2 * GRAU, GRAU))


def test_cobertura_completa_e_atendida(mundo):
    # Caminho feliz: as duas metades cobrem o alvo com bordas casadas, sem lacuna nem excesso.
    execucao = _cobertura_de(mundo, [_metade_esquerda(), _metade_direita()])
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'atendido', resultado.detalhe


def test_lacuna_no_perimetro_e_nao_atendido(mundo):
    # Lacuna: a metade direita do alvo não tem cobertura.
    execucao = _cobertura_de(mundo, [_metade_esquerda()])
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_atendido'
    assert 'lacuna no perímetro' in resultado.motivo


def test_excesso_fora_do_perimetro_e_nao_atendido(mundo):
    # Excesso: a soma passa do alvo (alvo só tem a metade esquerda).
    execucao = _cobertura_de(mundo, [_metade_esquerda(), _metade_direita()], alvo=(0, 0, 1, 1))
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_atendido'
    assert 'excesso fora do perímetro' in resultado.motivo


def test_sobreposicao_entre_classes_da_soma_e_nao_atendido(mundo):
    # Sobreposição: as duas classes se cruzam em 0,003 grau; lacuna e excesso são zero, só a borda acusa.
    sobreposta = ('ARD', _poligono(GRAU - 0.002, 0, 2 * GRAU, GRAU))
    execucao = _cobertura_de(mundo, [('AEF_ABERTA', _poligono(0, 0, GRAU + 0.001, GRAU)), sobreposta])
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_atendido', resultado.motivo
    assert 'sobreposição ou aresta não casada' in resultado.motivo


def test_geometria_invalida_na_soma_e_erro_grave_e_nao_cobertura(mundo):
    # Caminho infeliz (R7): autointerseção é erro grave; o motor não chega à cobertura.
    borboleta = GEOSGeometry('SRID=4674;POLYGON((0 0,0.02 0.01,0.02 0,0 0.01,0 0))')
    execucao = _cobertura_de(mundo, [_metade_esquerda(), ('ARD', borboleta)])
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_atendido'
    assert resultado.severidade == 'erro_grave'
    assert 'geometria inválida' in resultado.motivo


def test_geometria_invalida_no_alvo_e_erro_grave_direto_na_funcao(mundo):
    # Chamada direta: o banco confere a validade antes de qualquer função de cobertura.
    borboleta = GEOSGeometry('SRID=4674;POLYGON((0 0,0.02 0.01,0.02 0,0 0.01,0 0))')
    _camada(mundo, 'AEF', [(borboleta, {})])
    _camada(mundo, 'AEF_ABERTA', [(_poligono(0, 0, GRAU, GRAU), {})])
    alvo = Feicao.objects.get(versao=mundo.camadas[('AEF', mundo.cenario.f1.pk)])
    soma = Feicao.objects.get(versao=mundo.camadas[('AEF_ABERTA', mundo.cenario.f1.pk)])
    resultado = cobertura.verificar_cobertura([alvo.pk], [soma.pk], TOLERANCIA_M2)
    assert (resultado.estado, resultado.erro_grave) == ('nao_atendido', True)


def test_linha_na_soma_e_nao_verificado_e_nunca_erro_de_banco(mundo):
    # Caminho infeliz: linha na soma. A função de cobertura do PostGIS não aceita linha (erro de SQL); o motor responde
    # não verificado, sem erro grave e sem atendido, antes de chamar a função.
    linha = GEOSGeometry('SRID=4674;LINESTRING(0 0,0.02 0.01)')
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2 * GRAU, GRAU), {})])
    _camada(mundo, 'AEF_ABERTA', [(linha, {})])
    alvo = Feicao.objects.get(versao=mundo.camadas[('AEF', mundo.cenario.f1.pk)])
    soma = Feicao.objects.get(versao=mundo.camadas[('AEF_ABERTA', mundo.cenario.f1.pk)])
    resultado = cobertura.verificar_cobertura([alvo.pk], [soma.pk], TOLERANCIA_M2)
    assert (resultado.estado, resultado.erro_grave) == ('nao_verificado', False)
    assert resultado.motivo == 'geometria não poligonal: cobertura não calculada'


def test_linha_na_soma_pelo_motor_nao_vira_atendido(mundo):
    execucao = _cobertura_de(mundo, [_metade_esquerda(), ('ARD', GEOSGeometry('SRID=4674;LINESTRING(0.01 0,0.02 0.01)'))])
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo == 'geometria não poligonal: cobertura não calculada'


def test_geos_abaixo_de_3_12_e_nao_verificado_e_nunca_atendido(mundo, monkeypatch):
    # GEOS insuficiente simulado: ST_CoverageInvalidEdges não existe nessa versão, então não verificado.
    monkeypatch.setattr(cobertura, 'versao_geos', lambda: (3, 11))
    execucao = _cobertura_de(mundo, [_metade_esquerda(), _metade_direita()])
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo == 'GEOS 3.11 < 3.12: ST_CoverageInvalidEdges indisponível'
    assert resultado.detalhe.get('transitorio') is True  # falha do ambiente: a execução não é reaproveitada


def test_falha_injetada_na_cobertura_vira_nao_verificado_nunca_atendido(mundo, monkeypatch):
    # Exceção injetada na função de cobertura (A4): o motor responde não verificado, não atendido.
    def quebra(*_args, **_kwargs):
        raise RuntimeError('falha simulada')

    monkeypatch.setattr('catalogo.regras.verificar_cobertura', quebra)
    execucao = _cobertura_de(mundo, [_metade_esquerda(), _metade_direita()])
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo == 'erro ao avaliar a regra (RuntimeError)'


def test_falha_na_consulta_de_area_vira_nao_verificado(mundo, monkeypatch):
    # Falha no SQL de lacuna e excesso: o savepoint do motor devolve não verificado.
    def quebra(*_args):
        raise RuntimeError('consulta simulada')

    monkeypatch.setattr(cobertura, '_lacuna_e_excesso', quebra)
    execucao = _cobertura_de(mundo, [_metade_esquerda(), _metade_direita()])
    assert _resultado(execucao, 'cob_aef').estado == 'nao_verificado'


def test_tolerancia_ausente_e_nao_verificado_sem_valor_inventado(mundo):
    execucao = _cobertura_de(mundo, [_metade_esquerda(), _metade_direita()], tolerancia=None)
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo == 'tolerância não definida pela empresa'


def test_tolerancia_nula_direto_na_funcao_nao_verifica(mundo):
    resultado = cobertura.verificar_cobertura([1], [2], None)
    assert resultado.estado == 'nao_verificado'


def _declara(mundo, sigla_a, sigla_b):
    """Declara o par como sobreposição permitida (R17). `camada_a` tem de ser a de menor id (constraint do modelo)."""
    a, b = sorted((mundo.ces[sigla_a], mundo.ces[sigla_b]), key=lambda c: c.pk)
    ParSobreposicao.objects.create(empresa=mundo.cenario.x, tema=mundo.tema, camada_a=a, camada_b=b)


def _cobertura_com_par_declarado(mundo, soma, *, alvo=(0, 0, 2, 1)):
    _camada(mundo, 'AEF', [(_poligono(*[v * GRAU for v in alvo]), {})])
    for sigla, geometria in soma:
        _camada(mundo, sigla, [(geometria, {})])
    _declara(mundo, 'AEF_ABERTA', 'ARD')
    regra = _regra(mundo, 'cob_aef', 'cobertura', {
        'alvo': 'AEF', 'soma': [sigla for sigla, _ in soma], 'tolerancia': TOLERANCIA_M2,
    })
    return executar_regras(mundo.pessoa, _revisao(mundo), [regra])


def _sobreposta_e_declarada():
    """AEF_ABERTA e ARD se cruzam em 0,002 grau: par declarado, a classe sobreposta conta uma vez (decisão 24)."""
    return [
        ('AEF_ABERTA', _poligono(0, 0, GRAU, GRAU)),
        ('ARD', _poligono(GRAU - 0.002, 0, 2 * GRAU, GRAU)),
    ]


def test_par_declarado_na_soma_nao_gera_alerta_e_classe_sobreposta_entra_uma_vez(mundo):
    # Caminho feliz (R17, decisão 24): com o par declarado, a sobreposição é permitida, sem "não verificado" por isso,
    # e a união da soma cobre o alvo sem lacuna nem excesso.
    execucao = _cobertura_com_par_declarado(mundo, _sobreposta_e_declarada())
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'atendido', resultado.motivo
    assert float(resultado.detalhe['excesso_m2']) < TOLERANCIA_M2
    assert float(resultado.detalhe['lacuna_m2']) < TOLERANCIA_M2


def test_par_declarado_com_lacuna_no_perimetro_e_nao_atendido(mundo):
    # Caminho infeliz: o par declarado não esconde a lacuna da metade direita do alvo.
    execucao = _cobertura_com_par_declarado(mundo, _sobreposta_e_declarada()[:1] + [('ARD', _poligono(GRAU - 0.002, 0, GRAU, GRAU))])
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_atendido'
    assert 'lacuna no perímetro' in resultado.motivo


def test_par_declarado_mais_sobreposicao_nao_declarada_na_soma_e_alerta(mundo):
    # Caminho infeliz (R17): o par declarado é permitido, mas uma terceira classe que cruza outra sem declaração é alerta.
    soma = _sobreposta_e_declarada() + [('AUA', _poligono(GRAU, 0, 2 * GRAU, GRAU))]
    execucao = _cobertura_com_par_declarado(mundo, soma)
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_atendido'
    assert 'sobreposição(ões) indevida(s)' in resultado.motivo


def test_par_declarado_com_geometria_invalida_continua_erro_grave(mundo):
    # Caminho infeliz (R7): o par declarado não tira a checagem de geometria inválida.
    borboleta = GEOSGeometry('SRID=4674;POLYGON((0 0,0.02 0.01,0.02 0,0 0.01,0 0))')
    soma = _sobreposta_e_declarada()[:1] + [('ARD', borboleta)]
    execucao = _cobertura_com_par_declarado(mundo, soma)
    resultado = _resultado(execucao, 'cob_aef')
    assert (resultado.estado, resultado.severidade) == ('nao_atendido', 'erro_grave')


@pytest.mark.parametrize(('texto', 'esperado'), [
    ('3.15.1-CAPI-1.21.2', (3, 15)),
    ('3.12.0', (3, 12)),
    ('3.11.4-CAPI-1.19.0', (3, 11)),
    ('', None),
    (None, None),
    ('lixo', None),
])
def test_versao_do_geos_e_lida_ou_recusada(texto, esperado):
    assert cobertura._versao_de_texto(texto) == esperado


def test_sobreposicao_acima_do_teto_vira_nao_verificado_e_nunca_lista_parcial(mundo, settings):
    # CodeRabbit R2: par não declarado acima do teto: a consulta para e o motor não decide com lista parcial: nao_verificado.
    settings.REGRAS_TETO_PARES = 0
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2, 1), {})])
    _camada(mundo, 'AEF_ABERTA', [(_poligono(0, 0, GRAU + 0.001, GRAU), {})])
    _camada(mundo, 'ARD', [(_poligono(GRAU - 0.002, 0, 2 * GRAU, GRAU), {})])
    regra = _regra(mundo, 'fech_sob', 'fechamento', {
        'alvo': 'AEF', 'soma': ['AEF_ABERTA', 'ARD'], 'classes': ['AEF_ABERTA', 'ARD'], 'tolerancia': TOLERANCIA_M2,
    })
    resultado = _resultado(executar_regras(mundo.pessoa, _revisao(mundo), [regra]), 'fech_sob')
    # A agregação mantém o não atendido da área (a soma conta a faixa sobreposta duas vezes) e junta o motivo do teto:
    # nunca `atendido` com lista parcial.
    assert resultado.estado != 'atendido'
    assert 'pares de sobreposição acima do teto: não há lista completa' in resultado.motivo



def _ids_da_versao(versao):
    return list(Feicao.objects.filter(versao=versao).order_by('pk').values_list('pk', flat=True))


def test_pares_da_mesma_classe_nao_consomem_o_teto_do_cruzamento(mundo):
    # CodeRabbit R2: três feições da mesma classe se cruzam entre si e só uma cruza a outra classe. Com teto 1, o cruzamento
    # elegível é 1 par: não estoura. Pares da mesma classe não contam.
    versao_arde = _camada(mundo, 'ARD', [(_poligono(0, 0, 0.5, 0.5), {}), (_poligono(0, 0, 0.5, 0.5), {}),
                                         (_poligono(0, 0, 1, 1), {})])
    versao_aef = _camada(mundo, 'AEF_ABERTA', [(_poligono(0.6, 0.6, 2, 2), {})])
    classe_ard, classe_aef = mundo.ces['ARD'].pk, mundo.ces['AEF_ABERTA'].pk
    feicoes = [(i, classe_ard) for i in _ids_da_versao(versao_arde)] + [(i, classe_aef) for i in _ids_da_versao(versao_aef)]
    pares, estourou = cobertura.pares_sobrepostos(feicoes, set(), 1)
    assert estourou is False
    assert len(pares) == 1


def test_par_de_classes_declarado_sai_da_contagem_no_banco(mundo):
    versao_arde = _camada(mundo, 'ARD', [(_poligono(0, 0, 1, 1), {})])
    versao_aef = _camada(mundo, 'AEF_ABERTA', [(_poligono(0.5, 0.5, 2, 2), {})])
    classe_ard, classe_aef = mundo.ces['ARD'].pk, mundo.ces['AEF_ABERTA'].pk
    feicoes = [(_ids_da_versao(versao_arde)[0], classe_ard), (_ids_da_versao(versao_aef)[0], classe_aef)]
    declarado = {tuple(sorted((classe_ard, classe_aef)))}
    assert cobertura.pares_sobrepostos(feicoes, declarado, 10) == ([], False)
    assert cobertura.pares_sobrepostos(feicoes, set(), 10)[0] != []


def test_feicao_de_par_declarado_encostando_em_feicao_nao_isenta_vira_nao_verificado(mundo):
    # CodeRabbit R1: o par declarado isenta só as próprias feições. Uma terceira feição que encosta numa delas não tem aresta
    # verificável: nao_verificado, nunca atendido.
    soma = _sobreposta_e_declarada() + [('OUTRA', _poligono(2 * GRAU, 0, 3 * GRAU, GRAU))]
    execucao = _cobertura_com_par_declarado(mundo, soma)
    resultado = _resultado(execucao, 'cob_aef')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo.startswith('feição de par declarado encosta em feição não isenta')


def test_par_declarado_sem_vizinho_nao_isento_continua_atendido(mundo):
    # Positivo (R1): o par declarado isenta a aresta das próprias feições e a classe sobreposta entra uma vez.
    execucao = _cobertura_com_par_declarado(mundo, _sobreposta_e_declarada())
    assert _resultado(execucao, 'cob_aef').estado == 'atendido'
