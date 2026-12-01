"""CSS próprio da AgriOn e ligação dos moldes (spec 012, T1.4; R1, R11, R12, R13).

O pacote copiado em agrion/ não traz o alvo de 44 px, a troca do texto terciário nem a proteção de movimento que o
protótipo põe em estilo inline; isso mora em `agrion-proprio.css`, carregado por último pelos moldes.
"""

import re
from pathlib import Path

RAIZ = Path(__file__).resolve().parent.parent
ESTATICOS = RAIZ / 'static' / 'projeto'
AGRION = ESTATICOS / 'agrion'
PROPRIO = ESTATICOS / 'agrion-proprio.css'
TEMPLATES = RAIZ / 'templates'


def _sem_comentarios(texto):
    return re.sub(r'/\*.*?\*/', '', texto, flags=re.S)


def _regras(texto):
    """Pares (seletor, corpo) sem comentário. A regra dentro de `@media` sai do mesmo jeito."""
    return re.findall(r'([^{}]+)\{([^{}]*)\}', _sem_comentarios(texto))


def _corpo(texto, seletor):
    """Corpo da regra cujo seletor (uma das partes separadas por vírgula) é `seletor`; None se não existe."""
    for sel, corpo in _regras(texto):
        if seletor in [parte.strip() for parte in sel.split(',')]:
            return corpo
    return None


def _bloco(texto, condicao):
    """Conteúdo de `@media <condicao> { ... }`; None se o bloco não existe."""
    achado = re.search(rf'@media\s*{re.escape(condicao)}\s*\{{((?:[^{{}}]*\{{[^{{}}]*\}})*)\s*\}}', _sem_comentarios(texto))
    return achado.group(1) if achado else None


def _hrefs(texto):
    return re.findall(r"static '(projeto/[^']+\.css)'", texto)


def _alvo_de_44(texto):
    """Botão e campo com 44 px (`--controle-lg`) abaixo de 64rem, e os mesmos nas telas públicas."""
    media = _bloco(texto, '(max-width: 64rem)') or ''
    return _zoom_44_vence_a_base(texto) and all('var(--controle-lg)' in (corpo or '') for corpo in (
        _corpo(media, '.ag-botao'),
        _corpo(media, '.ag-controle'),
        _corpo(texto, '.ag-publica .ag-botao'),
        _corpo(texto, '.ag-publica .ag-controle'),
    ))


def _alvo_de_24_no_desktop(texto):
    """Link de atalho inline-flex com 24 px (`1.5rem`) fora de `@media`: a regra da tela larga, não a da estreita."""
    return re.search(r'\.ag-atalhos a \{[^}]*display:\s*inline-flex[^}]*min-height:\s*1\.5rem', _sem_comentarios(texto)) is not None


def _todos_os_blocos(texto, condicao):
    """Conteúdo de todo `@media <condicao> { ... }` (um arquivo pode ter mais de um), na ordem em que aparecem."""
    return [m.group(1) for m in re.finditer(rf'@media\s*{re.escape(condicao)}\s*\{{((?:[^{{}}]*\{{[^{{}}]*\}})*)\s*\}}', _sem_comentarios(texto))]


def _regras_do_seletor(texto, seletor, condicao):
    """(dentro_da_media, posicao, corpo) de cada regra do seletor, na ordem do texto. `dentro_da_media` = dentro de `@media <condicao>`."""
    limpo = _sem_comentarios(texto)
    medias = [m.span() for m in re.finditer(rf'@media\s*{re.escape(condicao)}\s*\{{(?:[^{{}}]*\{{[^{{}}]*\}})*\s*\}}', limpo)]
    achados = []
    for m in re.finditer(r'([^{}]+)\{([^{}]*)\}', limpo):
        if seletor in [parte.strip() for parte in m.group(1).split(',')]:
            achados.append((any(ini <= m.start() < fim for ini, fim in medias), m.start(), m.group(2)))
    return achados


def _vem_depois_da_base(texto, seletor, condicao='(max-width: 48rem)'):
    """A regra da média do seletor vem depois de TODAS as regras base dele: com a mesma especificidade, a última declaração ganha.
    Base depois da média reverte a média, então reprova."""
    regras = _regras_do_seletor(texto, seletor, condicao)
    base = [pos for dentro, pos, _ in regras if not dentro]
    na_media = [pos for dentro, pos, _ in regras if dentro]
    return bool(base) and bool(na_media) and max(na_media) > max(base)


def _sem_sobreposicao_estreita(texto):
    """Em tela estreita (spec 012, R22 e linha 140): camadas na base com 45% da altura, ficha abaixo do seletor de fundo e o grupo
    de controles (coordenadas, posição e zoom) acima do painel."""
    estreita = ''.join(_todos_os_blocos(texto, '(max-width: 48rem)'))
    return (
        'max-height: 45%' in (_corpo(estreita, '.ag-camadas') or '')
        and 'bottom: 0' in (_corpo(estreita, '.ag-camadas') or '')
        and 'top: 25%' in (_corpo(estreita, '.ag-ficha-flutuante') or '')
        and 'bottom: 0' in (_corpo(estreita, '.ag-ficha-flutuante') or '')
        and 'overflow-y: auto' in (_corpo(estreita, '.ag-ficha-flutuante') or '')
        and 'bottom: calc(45% + var(--espaco-3))' in (_corpo(estreita, '.ag-mapa-controles') or '')
        and _vem_depois_da_base(texto, '.ag-mapa-controles')
    )


COR_LITERAL = re.compile(r'#[0-9A-Fa-f]{3,8}\b|\b(rgb|rgba|hsl|hsla)\(')
MOVIMENTO = re.compile(r'\b(transition|animation)\s*:')
PREFERENCIA = r'@media[^{]*prefers-reduced-motion:\s*no-preference[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}'


def _violacoes_de_estilo(texto):
    """Cor literal, `!important` e movimento fora de `no-preference` num CSS próprio."""
    limpo = _sem_comentarios(texto)
    achados = []
    if COR_LITERAL.search(limpo):
        achados.append('cor literal')
    if '!important' in limpo:
        achados.append('!important')
    if MOVIMENTO.search(re.sub(PREFERENCIA, '', limpo)):
        achados.append('movimento fora de no-preference')
    return achados


def _variaveis_sem_definicao(textos_usados, textos_todos):
    definidas = {nome for texto in textos_todos for nome in re.findall(r'(--[A-Za-z0-9-]+)\s*:', _sem_comentarios(texto))}
    usadas = {nome for texto in textos_usados for nome in re.findall(r'var\((--[A-Za-z0-9-]+)\)', _sem_comentarios(texto))}
    return sorted(usadas - definidas)


def _css_do_projeto():
    return sorted(p for p in ESTATICOS.rglob('*.css') if 'terceiros' not in p.relative_to(ESTATICOS).parts)


def _integros():
    from projeto.testes.test_agrion_copia import integros_do_pacote

    return integros_do_pacote()


def test_css_proprio_existe_e_o_tokens_antigo_saiu():
    assert PROPRIO.is_file()
    assert not (ESTATICOS / 'tokens.css').exists()
    for molde in ('casca.html', 'publica.html'):
        assert 'projeto/tokens.css' not in _hrefs((TEMPLATES / molde).read_text(encoding='utf-8'))


def test_nenhuma_variavel_usada_fica_sem_definicao():
    # Nome antigo (`--cor-primaria`, `--fonte-titulo-1`) sobrando num arquivo nosso quebraria o estilo sem erro visível.
    integros = _integros()
    todos = [p.read_text(encoding='utf-8') for p in _css_do_projeto()]
    usados = [p.read_text(encoding='utf-8') for p in _css_do_projeto() if p not in integros]
    assert _variaveis_sem_definicao(usados, todos) == []


def test_o_teste_de_variavel_reprova_nome_antigo_sem_definicao():
    assert _variaveis_sem_definicao(['.x { color: var(--cor-primaria); }'], [':root { --acao-primaria: #1B5E3C; }']) == ['--cor-primaria']


def test_moldes_carregam_pacote_fontes_e_o_proprio_por_ultimo():
    for molde in ('casca.html', 'publica.html'):
        hrefs = _hrefs((TEMPLATES / molde).read_text(encoding='utf-8'))
        assert hrefs[-1] == 'projeto/agrion-proprio.css', molde
        # Primeiro CSS do projeto no molde (base na casca; na publica, sem CSS antigo, o próprio): o pacote e as fontes vêm antes dele.
        primeiro = next((h for h in hrefs if h in ('projeto/base.css', 'projeto/componentes.css', 'projeto/casca.css')), 'projeto/agrion-proprio.css')
        assert hrefs.index('projeto/agrion/tokens/colors.css') < hrefs.index(primeiro), molde
        assert hrefs.index('projeto/fontes.css') < hrefs.index(primeiro), molde


def test_publica_nao_carrega_base_antigo_com_efeito_visivel():
    # Medido no navegador (2026-11-30): só o `projeto/base.css` mudava o estilo computado de página pública (altura do
    # cabeçalho, 1 px, em todas as páginas e nos dois tamanhos). `componentes.css` e `casca.css` não mudavam nada.
    assert 'projeto/base.css' not in _hrefs((TEMPLATES / 'publica.html').read_text(encoding='utf-8'))


def test_casca_carrega_toda_copia_do_pacote():
    hrefs = set(_hrefs((TEMPLATES / 'casca.html').read_text(encoding='utf-8')))
    copias = {f'projeto/{p.relative_to(ESTATICOS).as_posix()}' for p in AGRION.rglob('*.css')}
    assert copias
    assert copias <= hrefs, sorted(copias - hrefs)


def test_o_teste_de_ordem_reprova_proprio_antes_do_pacote():
    # Medido no mesmo caminho dos moldes: com o próprio antes do base, a ordem da regra falha.
    ordem_certa = _hrefs("{% static 'projeto/base.css' %}{% static 'projeto/agrion-proprio.css' %}")
    ordem_errada = _hrefs("{% static 'projeto/agrion-proprio.css' %}{% static 'projeto/base.css' %}")
    assert ordem_certa[-1] == 'projeto/agrion-proprio.css'
    assert ordem_errada[-1] != 'projeto/agrion-proprio.css'


def test_css_proprio_sem_cor_literal_important_nem_movimento_solto():
    assert _violacoes_de_estilo(PROPRIO.read_text(encoding='utf-8')) == []


def test_o_teste_de_estilo_reprova_cor_important_e_movimento_solto():
    assert _violacoes_de_estilo('.x { color: #fff !important; }') == ['cor literal', '!important']
    assert _violacoes_de_estilo('.x { transition: all 1s; }') == ['movimento fora de no-preference']
    assert _violacoes_de_estilo('@media (prefers-reduced-motion: no-preference) { .x { transition: all 1s; } }') == []


def test_html_hidden_e_links_sublinhados():
    texto = PROPRIO.read_text(encoding='utf-8')
    assert 'html [hidden] { display: none; }' in texto
    assert 'text-decoration: underline' in (_corpo(texto, 'a') or '')
    sem_sublinhado = _corpo('a { color: red; }', 'a')
    assert sem_sublinhado is not None
    assert 'underline' not in sem_sublinhado


def test_meta_da_arvore_troca_para_o_texto_secundario_no_hover_e_no_selecionado():
    texto = PROPRIO.read_text(encoding='utf-8')
    for seletor in ('.ag-arvore-no:hover .ag-arvore-meta', '.ag-arvore-no[aria-current="true"] .ag-arvore-meta'):
        assert 'color: var(--texto-secundario)' in (_corpo(texto, seletor) or ''), seletor
    assert _corpo('.x { }', '.ag-arvore-meta') is None


def test_alvo_de_44_px_abaixo_de_64rem_e_nas_telas_publicas():
    assert _alvo_de_44(PROPRIO.read_text(encoding='utf-8'))
    assert not _alvo_de_44('@media (max-width: 64rem) { .ag-botao { --h: 36px; } .ag-controle { height: 36px; } }')


def _zoom_44_vence_a_base(texto):
    """O botão de zoom de 44 px em @media 64rem vem depois da regra base (`.ag-mapa-zoom .ag-mapa-zoom-botao`, 0,2,0): com a mesma especificidade, a última ganha."""
    seletor = '.ag-mapa-zoom .ag-mapa-zoom-botao'
    na_media = sorted((pos, corpo) for dentro, pos, corpo in _regras_do_seletor(texto, seletor, '(max-width: 64rem)') if dentro)
    return _vem_depois_da_base(texto, seletor, '(max-width: 64rem)') and 'var(--controle-lg)' in na_media[-1][1]


def test_zoom_44_px_abaixo_de_64rem_vence_a_regra_base_na_cascata():
    assert _zoom_44_vence_a_base(PROPRIO.read_text(encoding='utf-8'))
    # negativo: a mesma regra de 64rem antes da base perde na cascata (o bug medido no navegador: 36 px em 320 px)
    assert not _zoom_44_vence_a_base('@media (max-width: 64rem) { .ag-mapa-zoom .ag-mapa-zoom-botao { width: var(--controle-lg); } } .ag-mapa-zoom .ag-mapa-zoom-botao { width: var(--controle-md); }')
    # negativo: base → média → base; a última base vence na cascata
    assert not _zoom_44_vence_a_base('.ag-mapa-zoom .ag-mapa-zoom-botao { width: var(--controle-md); } @media (max-width: 64rem) { .ag-mapa-zoom .ag-mapa-zoom-botao { width: var(--controle-lg); } } .ag-mapa-zoom .ag-mapa-zoom-botao { width: var(--controle-md); }')
    # positivo: base → média com 44 px
    assert _zoom_44_vence_a_base('.ag-mapa-zoom .ag-mapa-zoom-botao { width: var(--controle-md); } @media (max-width: 64rem) { .ag-mapa-zoom .ag-mapa-zoom-botao { width: var(--controle-lg); } }')


def _sm_em_44_abaixo_de_64rem(texto):
    """`.ag-botao[data-tamanho="sm"]` com `--controle-lg` no @media: sem regra própria, a especificidade 0,2,0 do sm vence o 0,1,0 do botão."""
    media = _bloco(texto, '(max-width: 64rem)') or ''
    return 'var(--controle-lg)' in (_corpo(media, '.ag-botao[data-tamanho="sm"]') or '')


def _sidebar_rola_na_estreita(texto):
    """`.ag-sidebar` com `overflow-y: auto` no @media de 64rem, sem mexer na altura (100vh vem do casca.css)."""
    corpo = _corpo(_bloco(texto, '(max-width: 64rem)') or '', '.ag-sidebar') or ''
    return 'overflow-y: auto' in corpo and 'height' not in corpo


def test_botao_sm_tambem_tem_44_px_abaixo_de_64rem():
    assert _sm_em_44_abaixo_de_64rem(PROPRIO.read_text(encoding='utf-8'))
    # Caso negativo: o botão comum com 44 px não cobre a variante sm.
    assert not _sm_em_44_abaixo_de_64rem('@media (max-width: 64rem) { .ag-botao { --h: var(--controle-lg); } }')


def test_sidebar_rola_na_tela_estreita_sem_alterar_a_altura():
    assert _sidebar_rola_na_estreita(PROPRIO.read_text(encoding='utf-8'))
    # Caso negativo: gaveta sem rolagem (conteúdo cortado em tela baixa) reprova.
    assert not _sidebar_rola_na_estreita('@media (max-width: 64rem) { .ag-sidebar { width: 280px; } }')
    assert not _sidebar_rola_na_estreita('@media (max-width: 64rem) { .ag-sidebar { overflow-y: auto; height: 50vh; } }')


def test_link_de_atalho_e_alvo_de_24_px_e_44_abaixo_de_64rem():
    # Link inline não tem altura de alvo: com 14 px de corpo a medição deu 113x18 e axe reprovou (target-size).
    texto = PROPRIO.read_text(encoding='utf-8')
    assert _alvo_de_24_no_desktop(texto)
    assert 'var(--controle-lg)' in (_corpo(_bloco(texto, '(max-width: 64rem)') or '', '.ag-atalhos a') or '')
    # Ordem: a regra de 24 px vem antes do @media; depois dele venceria a de 44 px só na tela larga (regra de cascata).
    limpo = _sem_comentarios(texto)
    assert limpo.index('.ag-atalhos a {') < limpo.index('@media (max-width: 64rem)')
    # Caso negativo: link inline sem altura mínima, como estava antes da correção, reprova.
    assert not _alvo_de_24_no_desktop('.ag-atalhos a { display: inline; }')


def test_mapa_sem_sobreposicao_em_tela_estreita():
    assert _sem_sobreposicao_estreita(PROPRIO.read_text(encoding='utf-8'))
    assert not _sem_sobreposicao_estreita('@media (max-width: 48rem) { .ag-camadas { bottom: 0; } }')
    # Caso negativo da ordem: regra de tela estreita antes da base perde para a base e reprova.
    assert not _vem_depois_da_base('@media (max-width: 48rem) { .ag-mapa-controles { bottom: 0; } } .ag-mapa-controles { bottom: 1px; }', '.ag-mapa-controles')
    assert _vem_depois_da_base('.ag-mapa-controles { bottom: 1px; } @media (max-width: 48rem) { .ag-mapa-controles { bottom: 0; } }', '.ag-mapa-controles')


def test_vem_depois_da_base_olha_todas_as_base_e_nao_so_a_primeira():
    # Achado do CodeRabbit: base → média → base. A última base vence a média na cascata, então reprova (o helper antigo, que
    # lia só a primeira ocorrência da base, aprovava este caso).
    assert not _vem_depois_da_base('.ag-mapa-controles { bottom: 1px; } @media (max-width: 48rem) { .ag-mapa-controles { bottom: 0; } } .ag-mapa-controles { bottom: 2px; }', '.ag-mapa-controles')
    # negativo: sem regra base do seletor, a média sozinha não conta
    assert not _vem_depois_da_base('@media (max-width: 48rem) { .ag-mapa-controles { bottom: 0; } }', '.ag-mapa-controles')
    # negativo: a média de outra largura não é a de 48rem
    assert not _vem_depois_da_base('.ag-mapa-controles { bottom: 1px; } @media (max-width: 64rem) { .ag-mapa-controles { bottom: 0; } }', '.ag-mapa-controles')
    # seletor que só aparece dentro de outro seletor não é a regra do seletor
    assert not _vem_depois_da_base('.outro .ag-mapa-controles { bottom: 1px; } @media (max-width: 48rem) { .outro .ag-mapa-controles { bottom: 0; } }', '.ag-mapa-controles')


def test_painel_em_tela_estreita_cabe_a_primeira_camada_e_a_atribuicao_sai_dele():
    # Painel de 45%: topo e cabeçalho de grupo mais justos, para a primeira camada caber (spec 012, R22). Em tela estreita a atribuição do
    # MapLibre vai para o topo, fora do painel e acima da folha. Caso negativo: sem essas regras a atribuição fica sob o painel e toca o
    # botão "Descer" (medido em 320×568). A legenda rolar junto com a lista é conferida no navegador (`navegador/mapa.spec.js`).
    texto = _sem_comentarios(PROPRIO.read_text(encoding='utf-8'))
    estreita = ''.join(_todos_os_blocos(texto, '(max-width: 48rem)'))
    assert '.ag-camadas-topo { padding-block: var(--espaco-2); }' in estreita
    assert '.ag-camadas-lista > .ag-camadas-grupo { margin: 0; padding-top: var(--espaco-2); }' in estreita
    assert '.regiao-mapa .maplibregl-ctrl-bottom-right { top: var(--espaco-16); bottom: auto; }' in estreita


def test_ficha_encolhe_ate_a_folga_do_painel_e_nao_cobre_as_camadas():
    # R11: painel (300 px + margem 16), seletor do topo e ficha não se sobrepõem; a ficha desce do seletor e para acima da faixa de controles. Caso negativo: sem a regra, a ficha de 360 px cobre.
    texto = PROPRIO.read_text(encoding='utf-8')
    assert re.search(r'@media \(min-width: 48\.0625rem\) \{ \.ag-ficha-flutuante \{ top: calc\(var\(--espaco-4\) \+ 44px\); width: min\(var\(--largura-painel\), calc\(100% - 352px\)\); max-height: calc\(100% - 144px\); \} \}', _sem_comentarios(texto))
    assert re.search(r'@media \(min-width: 48\.0625rem\) \{ \.ag-camadas \{[^}]*\} \.ag-mapa-fundo-seletor \{ left: calc', _sem_comentarios(texto))
    assert not re.search(r'@media \(min-width: 48\.0625rem\) \{ \.ag-ficha-flutuante', _sem_comentarios('.ag-ficha-flutuante { width: 360px; }'))


def test_pacote_zera_movimento_com_reduced_motion():
    # Cópia íntegra: o movimento dela é coberto aqui, por isso test_componentes não a cobra no no-preference.
    def zera(texto):
        return re.search(r'@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*animation-duration[^}]*transition-duration', texto) is not None

    assert zera((AGRION / 'styles' / 'base.css').read_text(encoding='utf-8'))
    assert not zera('.x { transition: all 1s; }')


def test_seta_da_arvore_so_gira_com_movimento_permitido():
    # telas.md §4 (Divisão): a seta gira com transição só em no-preference; o transition do pacote (componentes.css) é zerado aqui.
    texto = PROPRIO.read_text(encoding='utf-8')
    assert 'transition-property: none' in (_corpo(texto, '.ag-arvore-seta') or '')
    blocos = [m.group(0) for m in re.finditer(PREFERENCIA, texto)]
    assert any('.ag-arvore-seta' in bloco and 'transition: transform' in bloco for bloco in blocos)
    assert _violacoes_de_estilo('.ag-arvore-seta { transition: transform 1s; }') == ['movimento fora de no-preference']  # negativo
