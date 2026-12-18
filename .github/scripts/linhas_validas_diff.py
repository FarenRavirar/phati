#!/usr/bin/env python3
"""Gera o TSV arquivo<TAB>linha das linhas adicionadas do diff (lado novo).

Decodifica caminhos no formato C citado pelo Git (`"b/a\\303\\247\\303\\243o.py"`), inclusive
escapes octais e os usuais (tab, barra, aspas). Uso: linhas_validas_diff.py <diff> <tsv>.
"""

import os
import re
import sys
import tempfile

HUNK = re.compile(rb"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def caminho_permitido(caminho, rotulo):
    """Resolve o caminho e recusa qualquer arquivo fora do diretório temporário permitido."""
    raiz = os.path.realpath(os.environ.get("RUNNER_TEMP") or tempfile.gettempdir())
    real = os.path.realpath(caminho)
    try:
        dentro = real != raiz and os.path.commonpath((raiz, real)) == raiz
    except ValueError:
        dentro = False
    if not dentro:
        raise ValueError(f"{rotulo} fora do diretório temporário permitido")
    return real


def decodificar_citado(conteudo):
    """Decodifica bytes do corpo entre aspas de um caminho citado pelo Git."""
    saida = bytearray()
    i = 0
    simples = {
        ord("a"): 7, ord("b"): 8, ord("t"): 9, ord("n"): 10,
        ord("v"): 11, ord("f"): 12, ord("r"): 13, ord("\\"): 92, ord('"'): 34,
    }
    while i < len(conteudo):
        c = conteudo[i]
        if c != 92:  # barra invertida
            saida.append(c)
            i += 1
            continue
        i += 1
        if i >= len(conteudo):
            raise ValueError("escape incompleto")
        c = conteudo[i]
        if c in simples:
            saida.append(simples[c])
            i += 1
        elif ord("0") <= c <= ord("7"):
            fim = i
            while fim < len(conteudo) and fim < i + 3 and ord("0") <= conteudo[fim] <= ord("7"):
                fim += 1
            saida.append(int(conteudo[i:fim], 8))
            i = fim
        else:
            raise ValueError(f"escape desconhecido: \\{chr(c)}")
    return bytes(saida)


def _fim_das_aspas(texto):
    indice = 1
    while indice < len(texto):
        if texto[indice] == 92:
            indice += 2
        elif texto[indice] == 34:
            return indice
        else:
            indice += 1
    raise ValueError("caminho citado sem fechamento")


def _resto_do_cabecalho(linha):
    resto = linha[4:]
    return resto[:-1] if resto.endswith(b"\n") else resto


def caminho_do_cabecalho(linha):
    """Caminho do lado novo em uma linha `+++ ...`, ou None para /dev/null/ausente."""
    resto = _resto_do_cabecalho(linha)
    if resto == b"/dev/null":
        return None
    if resto.startswith(b'"'):
        fim = _fim_das_aspas(resto)
        resto = decodificar_citado(resto[1:fim])
    elif b"\t" in resto:
        resto = resto.split(b"\t", 1)[0]
    if resto.startswith(b"b/"):
        resto = resto[2:]
    if not resto or b"\n" in resto or b"\r" in resto:
        return None
    return resto


def _tratar_linha_hunk(linha, arquivo, hunk, saida):
    if linha.startswith(b"\\"):
        no_fim = linha.startswith(b"\\ No newline") or (hunk[1] == 0 and hunk[2] == 0)
        return hunk if no_fim else None
    origem = linha[:1]
    if origem == b"+":
        saida.append((arquivo, hunk[0]))
        hunk[0] += 1
        hunk[1] -= 1
    elif origem == b"-":
        hunk[2] -= 1
    elif origem == b" ":
        hunk[0] += 1
        hunk[1] -= 1
        hunk[2] -= 1
    else:
        return None
    return None if hunk[1] <= 0 and hunk[2] <= 0 else hunk


def _criar_hunk(linha):
    m = HUNK.match(linha)
    if not m:
        return None
    velhas = int(m.group(2)) if m.group(2) is not None else 1
    novas = int(m.group(4)) if m.group(4) is not None else 1
    if novas <= 0 and velhas <= 0:
        return None
    return [int(m.group(3)), novas, velhas]


def _extrair_limpo(dados):
    saida = []
    arquivo = None
    hunk = None  # [proxima_linha, novas_restantes, velhas_restantes]
    for linha in dados.split(b"\n"):
        if hunk is not None:
            hunk = _tratar_linha_hunk(linha, arquivo, hunk, saida)
            continue
        if linha.startswith(b"\\ No newline"):
            continue
        if linha.startswith(b"diff --git "):
            arquivo = None
            continue
        if linha.startswith(b"+++ "):
            try:
                arquivo = caminho_do_cabecalho(linha)
            except ValueError:
                arquivo = None
            continue
        if linha.startswith(b"@@") and arquivo is not None:
            hunk = _criar_hunk(linha)
    return saida


def principal(argv):
    if len(argv) != 3:
        print("uso: linhas_validas_diff.py <diff> <tsv>", file=sys.stderr)
        return 2
    try:
        origem = caminho_permitido(argv[1], "diff")
        destino = caminho_permitido(argv[2], "saida")
    except ValueError as erro:
        print(erro, file=sys.stderr)
        return 2
    with open(origem, "rb") as f:
        dados = f.read()
    with open(destino, "wb") as f:
        for arquivo, numero in _extrair_limpo(dados):
            if arquivo is None:
                continue
            f.write(arquivo + b"\t" + str(numero).encode("ascii") + b"\n")
    return 0


if __name__ == "__main__":
    sys.exit(principal(sys.argv))
