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
