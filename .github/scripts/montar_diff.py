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


def blocos_por_arquivo(conteudo):
    """Quebra o diff em blocos, um por `diff --git`. Devolve [(caminho ou None, bytes do bloco)].

    O caminho vem do cabeçalho `+++` (lado novo, decodificado como o TSV de linhas válidas). Arquivo removido
    não tem lado novo: caminho None, e então não entra na lista de arquivos revisados.
    """
    blocos = []
    atual = None
    for linha in conteudo.splitlines(keepends=True):
        if linha.startswith(b"diff --git "):
            atual = {"caminho": None, "linhas": [linha]}
            blocos.append(atual)
            continue
        if atual is None:
            continue
        if atual["caminho"] is None and linha.startswith(b"+++ "):
            try:
                cru = lvd.caminho_do_cabecalho(linha)
            except ValueError:
                cru = None
            atual["caminho"] = cru.decode("utf-8", "replace") if cru else None
        atual["linhas"].append(linha)
    return [(b["caminho"], b"".join(b["linhas"])) for b in blocos]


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
