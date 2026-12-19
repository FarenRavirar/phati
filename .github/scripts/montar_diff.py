#!/usr/bin/env python3
"""Monta o diff revisado, truncando no limite configurado (padrão 4000 linhas).

Uso: montar_diff.py <diff-completo> <diff-saida> [maximo]
Quando o diff passa do limite, a saída recebe o mesmo aviso textual da truncagem e o passo do workflow imprime `::warning::`.
"""

import os
import sys
import tempfile

LIMITE_PADRAO = 4000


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


def montar(conteudo, limite=LIMITE_PADRAO):
    """Devolve (diff_truncado, total_linhas, truncou)."""
    linhas = conteudo.splitlines(keepends=True)
    total = len(linhas)
    if limite < 0:
        raise ValueError("limite negativo")
    if total <= limite:
        return conteudo, total, False
    recorte = b"".join(linhas[:limite])
    aviso = f"\n[diff truncado pelo workflow: mostradas {limite} de {total} linhas]\n".encode("utf-8")
    return recorte + aviso, total, True


def principal(argv):
    if len(argv) not in (3, 4):
        print("uso: montar_diff.py <diff-completo> <diff-saida> [maximo]", file=sys.stderr)
        return 2
    limite = LIMITE_PADRAO
    if len(argv) == 4:
        try:
            limite = int(argv[3])
        except ValueError:
            print("maximo precisa ser inteiro", file=sys.stderr)
            return 2
    try:
        origem = caminho_permitido(argv[1], "diff")
        destino = caminho_permitido(argv[2], "saida")
    except ValueError as erro:
        print(erro, file=sys.stderr)
        return 2
    with open(origem, "rb") as f:
        conteudo = f.read()
    truncado, total, truncou = montar(conteudo, limite)
    with open(destino, "wb") as f:
        f.write(truncado)
    if truncou:
        print(f"::warning::Diff com {total} linhas; revisão limitada às primeiras {limite}.")
    return 0


if __name__ == "__main__":
    sys.exit(principal(sys.argv))
