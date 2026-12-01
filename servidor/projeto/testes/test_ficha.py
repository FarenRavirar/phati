"""Contrato de encaixe do mapa (003 R22, R23; A14): `contrato_mapa.md`, `ficha.py` e as regiões de `regiao.html`."""

import re
from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest
from django.template.loader import render_to_string

from projeto.ficha import CAMPOS, SEM_INFORMACAO, SITUACOES, montar_ficha

PROJETO = Path(__file__).resolve().parent.parent
CONTRATO = PROJETO / 'contrato_mapa.md'

# Dado sintético: nome, valor e fonte inventados; nenhuma camada real existe ainda para popular.
SINTETICO = {
    'camada': 'Camada Sintetica 1', 'atributo': 'Atributo Sintetico', 'valor': 12.5, 'unidade': 'ha',
    'fonte': 'Fonte Sintetica', 'data': date(2026, 1, 15), 'situacao': 'vigente', 'ressalva': 'Ressalva sintetica.',
    'origem': 'medicao', 'metodo': None,
}
ESTIMATIVA = {**SINTETICO, 'origem': 'estimativa', 'metodo': 'Interpolacao sintetica'}


def test_o_contrato_lista_exatamente_os_campos_do_codigo():
    campos = re.findall(r'^\| `(\w+)` \|', CONTRATO.read_text(encoding='utf-8'), re.M)
    assert list(CAMPOS) == campos


@pytest.mark.parametrize('campo', CAMPOS)
def test_registro_sem_um_campo_do_contrato_e_recusado(campo):
    registro = {chave: valor for chave, valor in SINTETICO.items() if chave != campo}
    with pytest.raises(ValueError, match=campo):
        montar_ficha(registro)


def test_ficha_sintetica_traz_cada_campo_em_texto():
    assert montar_ficha(SINTETICO) == {
        'camada': 'Camada Sintetica 1', 'atributo': 'Atributo Sintetico', 'valor': '12,5 ha', 'unidade': 'ha', 'fonte': 'Fonte Sintetica',
        'data': '15/01/2026', 'situacao': 'Vigente', 'ressalva': 'Ressalva sintetica.', 'origem': 'Medição de campo',
        'metodo': SEM_INFORMACAO,
    }


def test_decimal_sai_com_virgula_na_lingua_do_produto():
    assert montar_ficha({**SINTETICO, 'valor': Decimal('3.25')})['valor'] == '3,25 ha'


def test_zero_medido_aparece_como_zero_e_ausente_como_sem_informacao():
    assert montar_ficha({**SINTETICO, 'valor': 0})['valor'] == '0 ha'
    ausente = montar_ficha({**SINTETICO, 'valor': None, 'fonte': None, 'data': None, 'ressalva': ''})
    assert (SEM_INFORMACAO,) * 4 == (ausente['valor'], ausente['fonte'], ausente['data'], ausente['ressalva'])


@pytest.mark.parametrize('vazio', [None, ''])
def test_valor_vazio_nao_mostra_so_a_unidade(vazio):
    assert montar_ficha({**SINTETICO, 'valor': vazio})['valor'] == SEM_INFORMACAO


def test_unidade_ausente_aparece_como_sem_informacao_e_nao_some_da_ficha():
    ficha = montar_ficha({**SINTETICO, 'unidade': None})
    assert (ficha['unidade'], ficha['valor']) == (SEM_INFORMACAO, '12,5 (sem informação de unidade)')


def test_ficha_do_mapa_traz_os_dez_campos_do_contrato_e_so_eles():
    html = render_to_string('componentes/ficha.html', {'ficha': montar_ficha(SINTETICO)})
    # Um `dd` por campo do contrato; a ordem visual é a da ficha de 003 (origem e método logo após o valor), não a da tabela.
    assert sorted(re.findall(r'data-campo="(\w+)"', html)) == sorted(CAMPOS)
    assert '<dd data-campo="unidade">ha</dd>' in html


def test_valor_sem_unidade_nao_inventa_unidade():
    assert montar_ficha({**SINTETICO, 'unidade': None})['valor'] == '12,5 (sem informação de unidade)'


def test_estimativa_nunca_se_rotula_como_medicao_e_mostra_o_metodo():
    ficha = montar_ficha(ESTIMATIVA)
    assert (ficha['origem'], ficha['metodo']) == ('Estimativa', 'Interpolacao sintetica')


@pytest.mark.parametrize('metodo', [None, ''])
def test_estimativa_sem_metodo_e_recusada(metodo):
    with pytest.raises(ValueError, match='sem método'):
        montar_ficha({**ESTIMATIVA, 'metodo': metodo})


@pytest.mark.parametrize(('campo', 'valor'), [('situacao', 'rascunho'), ('origem', 'palpite')])
def test_situacao_e_origem_fora_da_lista_sao_recusadas(campo, valor):
    with pytest.raises(ValueError, match=valor):
        montar_ficha({**SINTETICO, campo: valor})


@pytest.mark.parametrize(
    ('campo', 'valor'),
    [('valor', True), ('valor', [1]), ('data', '2026-01-15'), ('fonte', 7), ('camada', ['a'])],
)
def test_tipo_fora_do_contrato_e_recusado(campo, valor):
    with pytest.raises(ValueError, match=campo):
        montar_ficha({**SINTETICO, campo: valor})


@pytest.mark.parametrize('situacao', SITUACOES)
def test_ficha_renderiza_cada_campo_como_texto_visivel(situacao):
    html = render_to_string('componentes/ficha.html', {'ficha': montar_ficha({**ESTIMATIVA, 'situacao': situacao})})
    for texto in (situacao.capitalize(), 'Ressalva sintetica.', 'Camada Sintetica 1', 'Atributo Sintetico', 'Fonte Sintetica', 'Interpolacao sintetica'):
        assert texto in html
    assert 'title=' not in html  # ficha e ressalva nunca em tooltip (R22)


def _modelos_de_estado_do_mapa():
    # `mapa.html` é o único lugar com os cinco estados de região em produção (regiao.html saiu: nenhuma página o incluía).
    html = render_to_string('componentes/mapa.html', {'camadas_url': '/x/'})
    return dict(re.findall(r'<template data-modelo="(\w+)">(.*?)</template>', html, re.S))


ESTADOS_DE_REGIAO = ('vazio', 'carregando', 'erro', 'sem_permissao', 'sem_informacao')


def test_mapa_tem_um_modelo_para_cada_estado_de_regiao():
    assert set(ESTADOS_DE_REGIAO) <= set(_modelos_de_estado_do_mapa())


@pytest.mark.parametrize(
    ('estado', 'esperado'),
    [
        ('sem_informacao', 'Sem informação.'), ('carregando', 'Carregando…'),
        ('sem_permissao', 'Você não tem permissão para ver esta região.'),
    ],
)
def test_modelo_de_estado_do_mapa_traz_o_texto_do_contrato(estado, esperado):
    assert esperado in _modelos_de_estado_do_mapa()[estado]


def test_erro_do_mapa_e_alerta_com_texto_vazio_que_o_javascript_preenche():
    # Texto vazio de propósito: `mapa.js` (falharRegioes) põe a mensagem de cada falha; sem ela o alerta sairia em branco.
    erro = _modelos_de_estado_do_mapa()['erro']
    assert 'role="alert"' in erro
    assert 'class="ag-aviso-texto"></p>' in erro


def test_sem_informacao_do_mapa_nunca_vira_zero():
    for corpo in _modelos_de_estado_do_mapa().values():
        assert '>0<' not in corpo


def _estados_que_o_js_usa(js):
    """Estados que o mapa.js põe numa região, sem lista fixa: o literal de `definirEstado(id, 'x')`, o de `falharRegioes('x', ...)`
    e os que `estadoDaResposta` devolve. O `pronto` é o sucesso que o próprio JS testa com `estado !== 'pronto'` antes de ir à região."""
    achado = re.search(r'export function estadoDaResposta[\s\S]*?\n\}', js)
    assert achado is not None, 'estadoDaResposta não encontrada no mapa.js'
    corpo_resposta = achado.group(0)
    devolvidos = re.findall(r"'(\w+)'", corpo_resposta)
    passados = re.findall(r"definirEstado\([^,)]+, '(\w+)'", js) + re.findall(r"falharRegioes\('(\w+)'", js)
    return (set(devolvidos) | set(passados)) - set(re.findall(r"estado !== '(\w+)'", js))


def test_extracao_sem_estadoDaResposta_falha_alto_em_vez_de_none():
    # Caso negativo: JS sem `estadoDaResposta` tem que parar o teste com mensagem clara, não com AttributeError.
    with pytest.raises(AssertionError, match='estadoDaResposta não encontrada'):
        _estados_que_o_js_usa("function outra() { definirEstado('camadas', 'vazio'); }")


def test_estado_que_o_mapa_js_usa_tem_modelo_no_html():
    # Um estado escrito no JavaScript sem modelo no HTML quebra a troca em produção, então o teste o acusa antes.
    js = (PROJETO / 'static' / 'projeto' / 'mapa.js').read_text(encoding='utf-8')
    usados = _estados_que_o_js_usa(js)
    assert set(ESTADOS_DE_REGIAO) <= usados  # os cinco atuais seguem na extração: se sumirem, a extração quebrou
    assert usados <= set(_modelos_de_estado_do_mapa())


def test_estado_inventado_no_js_sintetico_e_acusado_sem_modelo():
    # Caso negativo: estado que não está na lista de ninguém (nem nos cinco) tem que sair como sem modelo.
    js = """export function estadoDaResposta(status) {
if (status === 503) return 'manutencao';
if (status >= 300) return 'erro';
return 'pronto';
}
function atualizar() {
const estado = estadoDaResposta(200);
if (estado !== 'pronto') falharRegioes(estado);
definirEstado('camadas', 'inventado');
definirEstado('ficha', 'vazio', 'texto');
}
"""
    usados = _estados_que_o_js_usa(js)
    assert {'manutencao', 'inventado'} <= usados
    assert usados - set(_modelos_de_estado_do_mapa()) == {'manutencao', 'inventado'}


def test_regiao_dinamica_recolhivel_tem_titulo_fora_do_summary_e_vazio_visivel_sem_javascript():
    html = render_to_string('componentes/regiao_dinamica.html', {'id': 'ficha', 'titulo': 'Ficha', 'texto': 'A ficha aparece aqui.'})
    assert '<h2 class="regiao-titulo" id="regiao-ficha-titulo">Ficha</h2>' in html
    assert '<details class="regiao-recolhivel" open><summary>Mostrar ou ocultar ficha</summary>' in html  # h2 em summary perde o papel de título
    assert 'A ficha aparece aqui.' in html  # sem JavaScript o vazio segue à vista, nunca região em branco


def test_cor_de_camada_mora_so_em_camadas_css():
    estaticos = PROJETO / 'static' / 'projeto'
    # A paleta do pacote (`--camada-*`, Q25) e o CSS próprio não trazem a cor provisória; ela mora só em camadas.css.
    assert '--cor-camada' not in (estaticos / 'agrion' / 'tokens' / 'colors.css').read_text(encoding='utf-8')
    assert '--cor-camada' not in (estaticos / 'agrion-proprio.css').read_text(encoding='utf-8')
    assert '--cor-camada-provisoria-1' in (estaticos / 'camadas.css').read_text(encoding='utf-8')


def test_regioes_so_viram_duas_colunas_com_o_menu_lateral_ja_descontado():
    css = (PROJETO / 'static' / 'projeto' / 'componentes.css').read_text(encoding='utf-8')
    assert re.search(r'@media \(min-width: 64rem\) \{\s*\.regioes \{ grid-template-columns', css)
