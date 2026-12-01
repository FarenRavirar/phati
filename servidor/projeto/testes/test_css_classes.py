"""Classes próprias que os templates usam precisam de regra CSS (regressão da casca, spec 012).

A reescrita da casca tirou do CSS `.publica*`, `.convite*`, `.lista-convites` e `.rodape-termos`, e os templates continuaram
usando essas classes. A lista é das classes que o `origin/dev` estilizava e que os templates ainda usam.
"""

import re
from pathlib import Path

import pytest

RAIZ = Path(__file__).resolve().parents[1]
CLASSES_PROPRIAS = (
    'publica', 'publica-caixa', 'publica-produto', 'convite', 'convite-titulo', 'convite-detalhe', 'convite-acoes',
    'lista-convites', 'rodape-termos',
)


def _usa(marcacao, classe):
    return re.search(rf'class="[^"]*(?<![\w-]){re.escape(classe)}(?![\w-])[^"]*"', marcacao) is not None


def _tem_regra(css, classe):
    return re.search(rf'\.{re.escape(classe)}(?![\w-])', css) is not None


def sem_regra(marcacao, css):
    """Classes da lista que o template usa e o CSS não estiliza."""
    return [classe for classe in CLASSES_PROPRIAS if _usa(marcacao, classe) and not _tem_regra(css, classe)]


def _marcacao():
    return '\n'.join(p.read_text(encoding='utf-8') for p in (RAIZ / 'templates').rglob('*.html'))


def _css():
    return '\n'.join(p.read_text(encoding='utf-8') for p in (RAIZ / 'static').rglob('*.css'))


@pytest.mark.parametrize('classe', CLASSES_PROPRIAS)
def test_classe_propria_usada_em_template_tem_regra_css(classe):
    assert classe not in sem_regra(_marcacao(), _css())


# Classes do estilo antigo (`componentes.css` do projeto) que o painel de atalhos usava até a T10.4. Some dos templates;
# o CSS antigo sai só na T11.1. Teste de regressão: com `inicio_atalhos.html` no estilo antigo, reprova.
CLASSES_DO_ESTILO_ANTIGO_CONVERTIDAS = ('lista-atalhos', 'controles-atalho')


@pytest.mark.parametrize('classe', CLASSES_DO_ESTILO_ANTIGO_CONVERTIDAS)
def test_classe_do_estilo_antigo_convertida_nao_volta_ao_template(classe):
    assert not _usa(_marcacao(), classe)


def test_painel_de_atalhos_usa_classes_do_pacote():
    marcacao = (RAIZ / 'templates' / 'inicio_atalhos.html').read_text(encoding='utf-8')
    assert _usa(marcacao, 'ag-atalhos')
    assert _usa(marcacao, 'ag-atalho-acoes')


def test_uso_sem_regra_e_reprovado():
    assert sem_regra('<p class="convite-titulo">x</p>', '.outra { color: red; }') == ['convite-titulo']


def test_nome_parecido_na_regra_nao_conta_como_regra():
    # `.convite-titulo` não estiliza `.convite`: a regra precisa ser da classe exata.
    assert sem_regra('<li class="convite">', '.convite-titulo { margin: 0; }') == ['convite']


def test_classe_fora_da_lista_ou_sem_uso_nao_reprova():
    assert sem_regra('<p class="outro">x</p>', '') == []
    assert sem_regra('<p class="convite-titulo">x</p>', '.convite-titulo { margin: 0; }') == []


# Estilo antigo que saiu na T11.1 (sem uso em template, JS nem view). Nenhuma delas volta com regra no CSS do projeto
# nem com uso no template.
CLASSES_MORTAS = (
    'busca-vazia', 'grupo-empresa', 'lista-fazendas', 'lista-atalhos', 'controles-atalho', 'lista-convites',
    'lista-lugares', 'lista-pessoas', 'pessoa-nome', 'pessoa-detalhe', 'pessoa-concessoes', 'convite', 'convite-titulo',
    'convite-detalhe', 'convite-acoes', 'efeitos', 'acoes-pagina', 'lista-arquivadas', 'tipo-arquivada',
    'mapa-ferramentas', 'lista-camadas', 'legenda', 'legenda-item', 'legenda-titulo', 'legenda-amostra', 'camada',
    'camada-nome', 'camadas-resumo-topo',
)
# Componentes sem nenhum include nem render em produção: a legenda (T11.1, montada em `mapa.js`) e a região estática
# (os estados de região estão em `componentes/mapa.html`; só `test_ficha.py` renderizava `regiao.html`).
ARQUIVOS_MORTOS = ('componentes/legenda.html', 'componentes/regiao.html')
# Classes do estilo antigo que seguem em uso (template ou JS) e precisam de regra no CSS do projeto.
CLASSES_VIVAS_DO_ESTILO_ANTIGO = (
    'regioes', 'regiao', 'regiao-mapa', 'regiao-titulo', 'regiao-recolhivel', 'regiao-carregando', 'botao-camada',
    'consulta-botao', 'consulta-item', 'lista-consulta', 'mapa', 'mapa-atribuicao', 'mapa-logo-google',
    'camadas-etapa', 'camadas-arquivo', 'camadas-resumo', 'rodape-termos', 'so-leitor',
)


def _css_proprio():
    # Só os arquivos de `static/projeto/` (sem `agrion/`, que é cópia do pacote e não se edita).
    return '\n'.join(p.read_text(encoding='utf-8') for p in (RAIZ / 'static' / 'projeto').glob('*.css'))


@pytest.mark.parametrize('classe', CLASSES_MORTAS)
def test_classe_morta_nao_volta_com_regra_nem_uso(classe):
    assert not _tem_regra(_css_proprio(), classe)
    assert not _usa(_marcacao(), classe)


@pytest.mark.parametrize('arquivo', ARQUIVOS_MORTOS)
def test_arquivo_morto_nao_volta(arquivo):
    assert not (RAIZ / 'templates' / arquivo).exists()


@pytest.mark.parametrize('classe', CLASSES_VIVAS_DO_ESTILO_ANTIGO)
def test_classe_viva_do_estilo_antigo_mantem_regra(classe):
    assert _tem_regra(_css_proprio(), classe)


def test_regra_com_nome_parecido_nao_conta_como_regra_da_classe():
    # A checagem de `CLASSES_MORTAS` depende disso: `.lista-convites-extra` não é regra de `lista-convites`.
    assert _tem_regra('.lista-convites { display: grid; }', 'lista-convites')
    assert not _tem_regra('.lista-convites-extra { display: grid; }', 'lista-convites')
