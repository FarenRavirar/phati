#!/usr/bin/env python3
"""Publica a revisão automática de PR feita pelo agente (workflow pr-code-review.yml).

O agente só escreve o JSON da revisão em disco. Quem fala com o GitHub é este script,
que valida o JSON, limita a 8 achados, posta inline só em linhas do diff e mantém um
único comentário-resumo atualizado a cada push. Sem `gh` de verdade nos testes:
GH_BIN aponta para um substituto (ver test_publicar_revisao.py).
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile

MARCADOR = "<!-- pr-code-review-deepseek -->"
MARCADOR_INLINE = "<!-- pr-code-review-deepseek:inline -->"
SEVERIDADES = ["CRITICAL", "HIGH", "MEDIUM"]
LIMITE_ACHADOS = 8


def gh(*args, campos=None):
    """Chama a API pelo gh. campos: dict de campos --field (arquivos com @ são lidos do disco)."""
    cmd = [os.environ.get("GH_BIN", "gh"), "api", *args]
    for chave, valor in (campos or {}).items():
        if chave == "body_arquivo":
            cmd += ["-F", "body=" + valor]  # @arquivo: gh lê o conteúdo do disco
        elif chave == "line":
            cmd += ["-F", "line=" + valor]  # a API exige inteiro
        else:
            cmd += ["-f", chave + "=" + valor]
    return subprocess.run(cmd, capture_output=True, text=True)


def ler_linhas_validas(caminho):
    """Linhas (arquivo, número) que existem no lado novo do diff, uma por linha: arquivo<TAB>linha."""
    validas = set()
    with open(caminho, encoding="utf-8") as f:
        for linha in f:
            arquivo, _, numero = linha.rstrip("\n").rpartition("\t")
            if arquivo and numero.isdigit():
                validas.add((arquivo, int(numero)))
    return validas


def escrever_temp(texto):
    fd, caminho = tempfile.mkstemp(suffix=".md")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(texto)
    return caminho


def atualizar_resumo(repo, pr, corpo):
    """Um único comentário-resumo: PATCH no existente (pelo marcador), senão POST."""
    achado = gh(f"repos/{repo}/issues/{pr}/comments", "--paginate",
                "--jq", f'.[] | select(.body | contains("{MARCADOR}")) | .id')
    ids = [i for i in achado.stdout.split() if i.isdigit()]
    caminho = escrever_temp(corpo)
    try:
        if ids:
            r = gh(f"repos/{repo}/issues/comments/{ids[0]}", "-X", "PATCH",
                   campos={"body_arquivo": "@" + caminho})
        else:
            r = gh(f"repos/{repo}/issues/{pr}/comments", "-X", "POST",
                   campos={"body_arquivo": "@" + caminho})
    finally:
        os.unlink(caminho)
    return r.returncode == 0


def apagar_inline_antigos(repo, pr):
    lista = gh(f"repos/{repo}/pulls/{pr}/comments", "--paginate",
               "--jq", f'.[] | select(.body | contains("{MARCADOR_INLINE}")) | .id')
    for cid in lista.stdout.split():
        if cid.isdigit():
            gh(f"repos/{repo}/pulls/comments/{cid}", "-X", "DELETE")


def montar_corpo(resumo, publicados, no_corpo, modelo, avisos):
    linhas = [MARCADOR, "", "## Revisão automática (DeepSeek)", "", resumo.strip(), ""]
    if not publicados and not no_corpo:
        linhas.append("Sem problemas reais no escopo revisado.")
    for a in publicados + no_corpo:
        onde = "comentário inline" if a in publicados else "fora do diff"
        linhas.append(f"- **[{a['severidade']}]** `{a['arquivo']}:{a['linha']}` ({onde}): {a['titulo']}. "
                      f"Evidência: {a['evidencia']}")
    for aviso in avisos:
        linhas += ["", f"> {aviso}"]
    linhas += ["", f"_Modelo: `{modelo}`. Só código; achados ordenados por severidade, máximo {LIMITE_ACHADOS}._"]
    return "\n".join(linhas) + "\n"


def aviso_falha(repo, pr, motivo):
    corpo = (f"{MARCADOR}\n\n## Revisão automática não concluída\n\n{motivo}\n\n"
             "Nenhum achado foi publicado nesta execução. Veja o log do job `revisar`.\n")
    atualizar_resumo(repo, pr, corpo)
    print(f"::error::{motivo}")
    return 1


def validar_revisao(dados):
    if not isinstance(dados, dict) or not isinstance(dados.get("resumo"), str):
        return None
    if not isinstance(dados.get("achados"), list):
        return None
    return dados


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("--review", required=True)
    p.add_argument("--valid-lines", required=True)
    p.add_argument("--repo", required=True)
    p.add_argument("--pr", required=True)
    p.add_argument("--head-sha", required=True)
    p.add_argument("--claude-outcome", required=True)
    p.add_argument("--modelo", required=True)
    a = p.parse_args(argv)

    if a.claude_outcome != "success":
        return aviso_falha(a.repo, a.pr, f"O passo de revisão terminou com resultado `{a.claude_outcome}`.")
    try:
        with open(a.review, encoding="utf-8") as f:
            dados = validar_revisao(json.load(f))
    except (OSError, json.JSONDecodeError):
        dados = None
    if dados is None:
        return aviso_falha(a.repo, a.pr, "O agente não gerou um JSON de revisão válido.")

    validas = ler_linhas_validas(a.valid_lines)
    ordem = {s: i for i, s in enumerate(SEVERIDADES)}
    candidatos = [x for x in dados["achados"]
                  if isinstance(x, dict) and x.get("severidade") in ordem
                  and isinstance(x.get("arquivo"), str) and isinstance(x.get("linha"), int)]
    descartados = len(dados["achados"]) - len(candidatos)
    candidatos.sort(key=lambda x: ordem[x["severidade"]])
    escolhidos = candidatos[:LIMITE_ACHADOS]
    avisos = []
    if descartados:
        avisos.append(f"{descartados} achado(s) descartado(s) por formato inválido ou severidade fora de CRITICAL/HIGH/MEDIUM.")
    if len(candidatos) > LIMITE_ACHADOS:
        avisos.append(f"Mostrados {LIMITE_ACHADOS} de {len(candidatos)} achados (limite do revisor).")

    apagar_inline_antigos(a.repo, a.pr)
    publicados, no_corpo = [], []
    for item in escolhidos:
        if (item["arquivo"], item["linha"]) in validas:
            corpo_inline = (f"{MARCADOR_INLINE}\n**[{item['severidade']}]** {item['titulo']}\n\n"
                            f"Evidência: {item['evidencia']}\n\nImpacto: {item.get('impacto', 'não informado')}")
            r = gh(f"repos/{a.repo}/pulls/{a.pr}/comments", "-X", "POST", campos={
                "commit_id": a.head_sha, "path": item["arquivo"], "line": str(item["linha"]),
                "side": "RIGHT", "body": corpo_inline})
            (publicados if r.returncode == 0 else no_corpo).append(item)
        else:
            no_corpo.append(item)

    corpo = montar_corpo(dados["resumo"], publicados, no_corpo, a.modelo, avisos)
    ok = atualizar_resumo(a.repo, a.pr, corpo)
    if not ok:
        print("::error::Falha ao publicar o comentário-resumo.")
        return 1
    print(f"publicados inline={len(publicados)} no_corpo={len(no_corpo)} descartados={descartados}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
