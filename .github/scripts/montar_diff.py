#!/usr/bin/env python3
"""Divide o diff do PR em até N partes para a revisão automática, sem cortar arquivo no meio quando ele cabe.

Uso: montar_diff.py <diff-completo> <dir-saida> [limite_por_parte=4000] [max_partes=3]

Escreve parte-1.diff ... parte-K.diff e manifesto.json dentro de <dir-saida> (que precisa estar sob RUNNER_TEMP).
O manifesto declara o que ficou de fora: arquivos que não couberam nas partes e um arquivo maior que uma parte
(a parte recebe só o começo e uma nota no texto). Nada sai em silêncio: cada sobra aparece no manifesto e no aviso.
Imprime `partes=K` na saída padrão para o workflow ler.
"""

import json
import os
import sys
import tempfile

# Importado do mesmo diretório (o workflow copia os três scripts da base para o mesmo lugar).
import linhas_validas_diff as lvd

LIMITE_PADRAO = 4000
MAX_PARTES_PADRAO = 3


def caminho_permitido(caminho, rotulo):
    """Resolve o caminho e recusa qualquer arquivo ou pasta fora do diretório temporário permitido."""
    raiz = os.path.realpath(os.environ.get("RUNNER_TEMP") or tempfile.gettempdir())
    real = os.path.realpath(caminho)
    try:
        dentro = real != raiz and os.path.commonpath((raiz, real)) == raiz
    except ValueError:
        dentro = False
    if not dentro:
        raise ValueError(f"{rotulo} fora do diretório temporário permitido")
    return real


def _caminho_do_diff_git(linha):
    """Lado novo (b/) do cabeçalho `diff --git`, para bloco sem `---`/`+++` (modo, rename, binário).

    Sem aspas, o separador é o último ` b/` (caminho com ` b/` dentro é o limite conhecido). Citado: lvd decodifica.
    """
    resto = linha[len(b"diff --git "):].rstrip(b"\n")
    try:
        if resto.startswith(b'"'):
            resto = resto[lvd._fim_das_aspas(resto) + 1:].lstrip(b" ")
        else:
            indice = resto.rfind(b" b/")
            if indice < 0:
                indice = resto.rfind(b' "b/')
            if indice < 0:
                return None
            resto = resto[indice + 1:]
        return lvd.caminho_do_cabecalho(b"+++ " + resto + b"\n")
    except ValueError:
        return None


def _caminho_do_lado(linha):
    """Caminho de uma linha `--- a/...` (lado antigo) ou `+++ b/...` (lado novo); None para /dev/null."""
    try:
        if linha.startswith(b"+++ "):
            return lvd.caminho_do_cabecalho(linha)
        resto = linha[4:]
        if resto.startswith(b'"a/'):
            resto = b'"b/' + resto[3:]
        elif resto.startswith(b"a/"):
            resto = b"b/" + resto[2:]
        return lvd.caminho_do_cabecalho(b"+++ " + resto)
    except ValueError:
        return None


def blocos_por_arquivo(conteudo):
    """Quebra o diff em blocos, um por `diff --git`. Devolve [(caminho ou None, bytes do bloco)].

    Caminho: lado novo (`+++`); arquivo removido (`+++ /dev/null`) usa o lado antigo (`---`); sem nenhum dos
    dois (modo, rename sem mais, binário), o cabeçalho `diff --git`. `---` e `+++` só valem antes do primeiro
    `@@`: depois, uma linha `--- x` é conteúdo removido. None só se nem o cabeçalho se decodifica.
    """
    blocos = []
    atual = None
    cabecalho = False
    for linha in conteudo.splitlines(keepends=True):
        if linha.startswith(b"diff --git "):
            atual = {"dc": _caminho_do_diff_git(linha), "antigo": None, "novo": None, "linhas": [linha]}
            blocos.append(atual)
            cabecalho = True
            continue
        if atual is None:
            continue
        if linha.startswith(b"@@"):
            cabecalho = False
        elif cabecalho and linha.startswith(b"--- "):
            atual["antigo"] = _caminho_do_lado(linha)
        elif cabecalho and linha.startswith(b"+++ "):
            atual["novo"] = _caminho_do_lado(linha)
        atual["linhas"].append(linha)
    saida = []
    for b in blocos:
        cru = b["novo"] or b["antigo"] or b["dc"]
        saida.append((cru.decode("utf-8", "replace") if cru else None, b"".join(b["linhas"])))
    return saida


def dividir(conteudo, limite=LIMITE_PADRAO, max_partes=MAX_PARTES_PADRAO):
    """Devolve o dict do manifesto e a lista de partes (bytes). Sem diff, zero partes e `vazio` True."""
    if limite <= 0 or max_partes <= 0:
        raise ValueError("limite e max_partes precisam ser positivos")
    total = len(conteudo.splitlines())
    pacotes = []
    atual, usadas = [], 0

    def fechar():
        nonlocal atual, usadas
        if atual:
            pacotes.append(atual)
        atual, usadas = [], 0

    for caminho, bloco in blocos_por_arquivo(conteudo):
        linhas = bloco.splitlines(keepends=True)
        n = len(linhas)
        if n > limite:
            # Arquivo maior que uma parte inteira: a parte recebe o começo; o resto fica declarado.
            fechar()
            inicio = b"".join(linhas[:limite])
            nota = f"\n[arquivo cortado pelo workflow: {n - limite} de {n} linhas deste arquivo não foram revisadas]\n"
            pacotes.append([(caminho, inicio + nota.encode("utf-8"), False, limite)])
            continue
        if usadas + n > limite:
            fechar()
        atual.append((caminho, bloco, True, n))
        usadas += n
    fechar()

    mantidos, descartados = pacotes[:max_partes], pacotes[max_partes:]
    revisados, nao_revisados, linhas_revisadas = [], [], 0
    partes = []
    for pacote in mantidos:
        partes.append(b"".join(bloco for _, bloco, _, _ in pacote))
        for caminho, _, completo, n in pacote:
            linhas_revisadas += n
            if caminho is None:
                continue
            (revisados if completo else nao_revisados).append(caminho)
    for pacote in descartados:
        for caminho, _, _, _ in pacote:
            if caminho is not None:
                nao_revisados.append(caminho)

    manifesto = {
        "total_linhas": total,
        "partes": len(partes),
        "linhas_revisadas": linhas_revisadas,
        "linhas_nao_revisadas": max(total - linhas_revisadas, 0),
        "arquivos_revisados": sorted(set(revisados) - set(nao_revisados)),
        "arquivos_nao_revisados": sorted(set(nao_revisados)),
        "vazio": total == 0,
    }
    return manifesto, partes


def principal(argv):
    if len(argv) not in (3, 4, 5):
        print("uso: montar_diff.py <diff-completo> <dir-saida> [limite] [max_partes]", file=sys.stderr)
        return 2
    try:
        limite = int(argv[3]) if len(argv) >= 4 else LIMITE_PADRAO
        max_partes = int(argv[4]) if len(argv) == 5 else MAX_PARTES_PADRAO
    except ValueError:
        print("limite e max_partes precisam ser inteiros", file=sys.stderr)
        return 2
    try:
        origem = caminho_permitido(argv[1], "diff")
        destino = caminho_permitido(argv[2], "saida")
    except ValueError as erro:
        print(erro, file=sys.stderr)
        return 2
    try:
        with open(origem, "rb") as f:
            conteudo = f.read()
        manifesto, partes = dividir(conteudo, limite, max_partes)
    except ValueError as erro:
        print(erro, file=sys.stderr)
        return 2
    os.makedirs(destino, exist_ok=True)
    for numero, bloco in enumerate(partes, start=1):
        with open(os.path.join(destino, f"parte-{numero}.diff"), "wb") as f:
            f.write(bloco)
    with open(os.path.join(destino, "manifesto.json"), "w", encoding="utf-8") as f:
        json.dump(manifesto, f, ensure_ascii=False, indent=2)
    if manifesto["linhas_nao_revisadas"] > 0:
        print(
            f"::warning::Diff com {manifesto['total_linhas']} linhas; revisão cobriu "
            f"{manifesto['linhas_revisadas']} em {manifesto['partes']} partes. Sem revisão: "
            + ", ".join(manifesto["arquivos_nao_revisados"] or ["trecho final do arquivo"])
        )
    print(f"partes={manifesto['partes']}")
    return 0


if __name__ == "__main__":
    sys.exit(principal(sys.argv))
