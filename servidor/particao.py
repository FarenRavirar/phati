"""Partição dos testes de pytest entre shards do CI (`PHATI_SHARD='i/N'`, o mesmo formato do Playwright).

A fatia é contígua e por arquivo: um arquivo inteiro cai no mesmo shard, na ordem da coleta, para que a dependência de
ordem entre testes do mesmo arquivo (ex.: `test_conftest.py`) não se quebre. Coleta igual em todo shard dá a mesma
partição, então a união dos shards é a lista completa, sem repetir e sem deixar de fora (prova em `scripts/particao.js`).
"""

import os
import re

_FORMATO = re.compile(r'([1-9][0-9]*)/([1-9][0-9]*)')
_NOME_DE_SHARD = re.compile(r'[A-Za-z0-9_-]+')


def especificacao(valor):
    """Devolve (indice, total) de 'i/N'; vazio devolve None (sem partição). Valor inválido levanta ValueError."""
    if not valor:
        return None
    casou = _FORMATO.fullmatch(valor)
    if not casou or int(casou.group(1)) > int(casou.group(2)):
        raise ValueError(f"PHATI_SHARD inválido: {valor!r} (esperado 'i/N' com 1 <= i <= N)")
    return int(casou.group(1)), int(casou.group(2))


def selecionar(nodeids, valor):
    """Nodeids do shard `valor`, na ordem da coleta. Sem `valor`, devolve todos."""
    esp = especificacao(valor)
    if esp is None:
        return list(nodeids)
    indice, total_shards = esp
    total = len(nodeids)
    escolhidos = []
    inicio_do_grupo = 0
    for posicao, nodeid in enumerate(nodeids):
        arquivo = nodeid.split('::', 1)[0]
        if posicao > 0 and arquivo != nodeids[posicao - 1].split('::', 1)[0]:
            inicio_do_grupo = posicao
        if min(total_shards - 1, inicio_do_grupo * total_shards // total) == indice - 1:
            escolhidos.append(nodeid)
    return escolhidos


def escrever_listas(pasta, nome, completos, parte):
    """Grava a lista completa e a do shard em `pasta`, para a prova de partição no CI."""
    if not _NOME_DE_SHARD.fullmatch(nome):
        raise ValueError(f"nome de shard inválido: {nome!r}")
    os.makedirs(pasta, exist_ok=True)
    for prefixo, linhas in (('completa', completos), ('parte', parte)):
        with open(os.path.join(pasta, f'{prefixo}-{nome}.txt'), 'w', encoding='utf-8') as arquivo:
            arquivo.write(''.join(f'{linha}\n' for linha in linhas))
