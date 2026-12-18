#!/usr/bin/env python3
"""Gera o TSV arquivo<TAB>linha das linhas adicionadas do diff (lado novo).

Decodifica caminhos no formato C citado pelo Git (`"b/a\\303\\247\\303\\243o.py"`), inclusive
escapes octais e os usuais (tab, barra, aspas). Uso: linhas_validas_diff.py <diff> <tsv>.
"""

import re
import sys

HUNK = re.compile(rb"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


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


def caminho_do_cabecalho(linha):
    """Caminho do lado novo em uma linha `+++ ...`, ou None para /dev/null/ausente."""
    resto = linha[4:]
    if resto.endswith(b"\n"):
        resto = resto[:-1]
    if resto == b"/dev/null":
        return None
    if resto.startswith(b'"'):
        i = 1
        while i < len(resto):
            if resto[i] == 92:
                i += 2
                continue
            if resto[i] == 34:
                break
            i += 1
        if i >= len(resto):
            raise ValueError("caminho citado sem fechamento")
        resto = decodificar_citado(resto[1:i])
    else:
        if b"\t" in resto:
            resto = resto.split(b"\t", 1)[0]
    if resto.startswith(b"b/"):
        resto = resto[2:]
    if not resto or b"\n" in resto or b"\r" in resto:
        return None
    return resto


def _extrair_limpo(dados):
    saida = []
    arquivo = None
    hunk = None  # [proxima_linha, novas_restantes, velhas_restantes]
    for linha in dados.split(b"\n"):
        if hunk is not None:
            if linha.startswith(b"\\ No newline") or (linha.startswith(b"\\") and hunk[1] == 0 and hunk[2] == 0):
                continue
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
                hunk = None
                continue
            if hunk[1] <= 0 and hunk[2] <= 0:
                hunk = None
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
            hunk = None
            continue
        if linha.startswith(b"@@") and arquivo is not None:
            m = HUNK.match(linha)
            if m:
                velhas = int(m.group(2)) if m.group(2) is not None else 1
                novas = int(m.group(4)) if m.group(4) is not None else 1
                hunk = [int(m.group(3)), novas, velhas]
                if hunk[1] <= 0 and hunk[2] <= 0:
                    hunk = None
            continue
    return saida


def principal(argv):
    if len(argv) != 3:
        print("uso: linhas_validas_diff.py <diff> <tsv>", file=sys.stderr)
        return 2
    with open(argv[1], "rb") as f:
        dados = f.read()
    with open(argv[2], "wb") as f:
        for arquivo, numero in _extrair_limpo(dados):
            if arquivo is None:
                continue
            f.write(arquivo + b"\t" + str(numero).encode("ascii") + b"\n")
    return 0


if __name__ == "__main__":
    sys.exit(principal(sys.argv))
