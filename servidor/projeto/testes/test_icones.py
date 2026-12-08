"""Tag `{% icone %}` (spec 012, R4 e R12): caminho feliz, entrada inválida e leitura confinada à pasta de ícones."""

import re
import sys
from pathlib import Path

import pytest
from django.template import Context, Template, TemplateSyntaxError

from projeto.templatetags import icones

PASTA = icones.PASTA_ICONES


def _renderizar(trecho, **contexto):
    # Sem `{% load %}`: a tag vem de `builtins` em settings.py. Sem o registro, o engine recusa o bloco.
    return Template(trecho).render(Context(contexto))


@pytest.fixture(autouse=True)
def _cache_limpo():
    icones._conteudo.cache_clear()
    yield
    icones._conteudo.cache_clear()


def test_padrao_traco_175_16px_e_decorativo():
    html = _renderizar('{% icone "house" %}')
    assert html.startswith('<svg class="ag-icone" width="16" height="16"')
    assert 'stroke-width="1.75"' in html
    assert 'aria-hidden="true"' in html
    assert 'role=' not in html
    assert 'style=' not in html
    assert '<path' in html


def test_tamanho_e_traco_viram_atributos_svg():
    html = _renderizar('{% icone "chevron-right" tamanho=12 traco=2.5 %}')
    assert 'width="12" height="12"' in html
    assert 'stroke-width="2.5"' in html


@pytest.mark.parametrize('tamanho', [12, 14, 16, 18, 20])
def test_todo_tamanho_permitido_renderiza(tamanho):
    html = _renderizar('{% icone "house" tamanho=tamanho %}', tamanho=tamanho)
    assert f'width="{tamanho}" height="{tamanho}"' in html


def test_rotulo_vira_imagem_com_nome_escapado_e_sem_aria_hidden():
    html = _renderizar('{% icone "log-out" rotulo=valor %}', valor='Sair "agora" <b>')
    assert 'role="img"' in html
    assert 'aria-label="Sair &quot;agora&quot; &lt;b&gt;"' in html
    assert 'aria-hidden' not in html
    assert '<b>' not in html


def test_rotulo_hostil_nao_injeta_marcacao():
    html = _renderizar('{% icone "house" rotulo=valor %}', valor='"><script>alert(1)</script>')
    assert '<script>' not in html
    assert '&lt;script&gt;' in html


def test_classe_extra_entra_depois_da_base_e_e_escapada():
    html = _renderizar('{% icone "house" classe=valor %}', valor='extra" onload="x')
    assert 'class="ag-icone extra&quot; onload=&quot;x"' in html
    # Aspa sem escape fecharia o valor e abriria um atributo `onload`.
    assert 'extra" onload' not in html


def test_todos_os_arquivos_da_pasta_renderizam_svg_valido():
    arquivos = sorted(PASTA.glob('*.svg'))
    assert arquivos, 'a pasta de ícones não tem SVG'
    for arquivo in arquivos:
        html = icones.icone(arquivo.stem)
        assert html.startswith('<svg ')
        assert html.endswith('</svg>'), arquivo.name


@pytest.mark.parametrize('nome', ['../segredo', '..', '', 'a/b', 'House', 'casa.svg', 'x y', None, 7])
def test_nome_invalido_levanta_erro_sem_ler_o_disco(nome):
    with pytest.raises(TemplateSyntaxError):
        icones.icone(nome)


def test_nome_com_traversal_nao_le_arquivo_fora_da_pasta(tmp_path, monkeypatch):
    # Arquivo real fora da pasta de ícones: sem a validação, `../segredo` o leria e renderizaria.
    pasta = tmp_path / 'icones'
    pasta.mkdir()
    (tmp_path / 'segredo.svg').write_text('<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>', encoding='utf-8')
    monkeypatch.setattr(icones, 'PASTA_ICONES', pasta)
    with pytest.raises(TemplateSyntaxError):
        _renderizar('{% icone "../segredo" %}')


def test_nome_inexistente_levanta_erro():
    with pytest.raises(TemplateSyntaxError, match='inexistente'):
        _renderizar('{% icone "nao-existe" %}')


@pytest.mark.parametrize('tamanho', [13, 0, '16', 16.0, True, None, 36])  # 36: fora do R4 desde a remoção do uso morto
def test_tamanho_fora_da_lista_levanta_erro(tamanho):
    with pytest.raises(TemplateSyntaxError, match='tamanho'):
        icones.icone('house', tamanho=tamanho)


@pytest.mark.parametrize('traco', [0, -1, 5, True, '2.5', None])
def test_traco_invalido_levanta_erro(traco):
    with pytest.raises(TemplateSyntaxError, match='traço'):
        icones.icone('house', traco=traco)


def test_cache_evita_reler_o_arquivo():
    icones.icone('house')
    icones.icone('house', tamanho=12)
    assert icones._conteudo.cache_info().hits == 1
    assert icones._conteudo.cache_info().misses == 1


# Barreira (homologação: `icone="paperclip"` em anexos_envio.html quebrou o 500 do envio sem categoria). Varre o código de
# produção: templates `{% icone "x" %}`, atributos `icone="x"` e dicionários `'icone': 'x'` em Python. Nome vazio não conta
# (a ausência de ícone é `icone=""`, tratada no template). Testes ficam de fora: usam nomes falsos de propósito.
RAIZ_SERVIDOR = Path(__file__).resolve().parents[2]
PADROES_ICONE = (
    re.compile(r"\{%\s*icone\s+['\"]([^'\"]+)['\"]"),
    re.compile(r"\bicone=['\"]([^'\"]+)['\"]"),
    re.compile(r"['\"]icone['\"]\s*:\s*['\"]([^'\"]+)['\"]"),
)


def _nomes_usados(arquivos):
    usados = []
    for arquivo in arquivos:
        texto = arquivo.read_text(encoding='utf-8')
        for padrao in PADROES_ICONE:
            usados.extend((arquivo, nome) for nome in padrao.findall(texto))
    return usados


def _codigo_de_producao(sufixo):
    # `templatetags/icones.py` fica de fora: é a definição da tag, e o exemplo `{% icone "nome" %}` da docstring não é uso.
    # Exclusões sobre o caminho relativo à raiz: uma pasta `testes` acima da raiz (ex.: o clone em `/x/testes/`) não some.
    return [arquivo for arquivo in RAIZ_SERVIDOR.rglob(f'*{sufixo}')
            if not {'testes', 'node_modules', '.venv'} & set(arquivo.relative_to(RAIZ_SERVIDOR).parts)
            and arquivo.name != 'icones.py']


def test_todo_icone_citado_no_codigo_existe_na_pasta():
    usados = _nomes_usados(_codigo_de_producao('.html') + _codigo_de_producao('.py'))
    assert len(usados) > 50, 'a varredura achou poucos ícones: o padrão deixou de casar'
    faltando = sorted({f'{arquivo.relative_to(RAIZ_SERVIDOR)}: {nome}' for arquivo, nome in usados
                       if not (PASTA / f'{nome}.svg').is_file()})
    assert faltando == [], 'ícone citado sem SVG na pasta:\n' + '\n'.join(faltando)


def test_barreira_pega_o_paperclip_da_homologacao(tmp_path):
    # Mesmo padrão sobre o trecho original do bug: a barreira tem que achar `paperclip` e não o achar existente.
    trecho = tmp_path / 'anexos_envio_original.html'
    trecho.write_text('{% include "componentes/vazio.html" with icone="paperclip" titulo="x" only %}', encoding='utf-8')
    usados = _nomes_usados([trecho])
    assert usados == [(trecho, 'paperclip')]
    assert not (PASTA / 'paperclip.svg').is_file()


# Cada formato que a varredura reconhece casa o nome (válido e inexistente, para a barreira pegar o inexistente) e o vazio não conta.
FORMATOS_DE_ICONE = (
    '{%% icone "%s" %%}',
    'icone="%s"',
    "'icone': '%s'",
)


@pytest.mark.parametrize('trecho', FORMATOS_DE_ICONE)
@pytest.mark.parametrize('nome', ['house', 'nao-existe-x'])
def test_cada_formato_captura_o_nome_valido_e_o_inexistente(tmp_path, trecho, nome):
    arquivo = tmp_path / 'uso.txt'
    arquivo.write_text(trecho % nome, encoding='utf-8')
    assert _nomes_usados([arquivo]) == [(arquivo, nome)]


@pytest.mark.parametrize('trecho', FORMATOS_DE_ICONE)
def test_nome_vazio_em_qualquer_formato_nao_conta(tmp_path, trecho):
    arquivo = tmp_path / 'uso.txt'
    arquivo.write_text(trecho % '', encoding='utf-8')
    assert _nomes_usados([arquivo]) == []


def test_codigo_de_producao_inclui_html_e_py_e_exclui_testes_dependencias_e_a_tag(tmp_path, monkeypatch):
    # Monta uma árvore falsa: só o que é código de produção entra na varredura da barreira.
    for pasta in ('app', 'app/testes', 'node_modules', '.venv', 'templatetags'):
        (tmp_path / pasta).mkdir(parents=True)
    for arquivo in ('app/v.html', 'app/v.py', 'app/testes/t.py', 'node_modules/n.py', '.venv/w.py', 'templatetags/icones.py'):
        (tmp_path / arquivo).write_text('x', encoding='utf-8')
    monkeypatch.setattr(sys.modules[__name__], 'RAIZ_SERVIDOR', tmp_path)
    assert {p.name for p in _codigo_de_producao('.py')} == {'v.py'}
    assert {p.name for p in _codigo_de_producao('.html')} == {'v.html'}


def test_raiz_dentro_de_pasta_testes_continua_varrendo_o_codigo(tmp_path, monkeypatch):
    # Regressão (CodeRabbit, PR 144): o filtro olhava o caminho absoluto, então a raiz dentro de uma pasta `testes` ficava vazia.
    raiz = tmp_path / 'testes' / 'servidor'
    (raiz / 'app' / 'testes').mkdir(parents=True)
    (raiz / 'app' / 'v.py').write_text('x', encoding='utf-8')
    (raiz / 'app' / 'testes' / 't.py').write_text('x', encoding='utf-8')
    monkeypatch.setattr(sys.modules[__name__], 'RAIZ_SERVIDOR', raiz)
    assert {p.name for p in _codigo_de_producao('.py')} == {'v.py'}
