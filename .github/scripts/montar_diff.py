#!/usr/bin/env python3
"""Monta o diff revisado, truncando no limite configurado (padrão 4000 linhas).

Uso: montar_diff.py <diff-completo> <diff-saida> [maximo]
Quando o diff passa do limite, a saída recebe o mesmo aviso textual da truncagem e o passo do workflow imprime `::warning::`.
"""

import sys

LIMITE_PADRAO = 4000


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
    with open(argv[1], "rb") as f:
        conteudo = f.read()
    truncado, total, truncou = montar(conteudo, limite)
    with open(argv[2], "wb") as f:
        f.write(truncado)
    if truncou:
        print(f"::warning::Diff com {total} linhas; revisão limitada às primeiras {limite}.")
    return 0


if __name__ == "__main__":
    sys.exit(principal(sys.argv))
