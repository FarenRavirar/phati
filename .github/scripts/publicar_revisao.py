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
AUTOR_BOT = "github-actions[bot]"
SEVERIDADES = ["CRITICAL", "HIGH", "MEDIUM"]
LIMITE_ACHADOS = 8


class ErroPublicacao(Exception):
    """Falha na API do GitHub que impede continuar a publicação sem estado parcial."""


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


def caminho_sob_temporario(caminho, rotulo):
    """Resolve um arquivo de entrada e recusa qualquer caminho fora do diretório temporário permitido."""
    raiz = os.path.realpath(os.environ.get("RUNNER_TEMP") or tempfile.gettempdir())
    real = os.path.realpath(caminho)
    try:
        dentro = real != raiz and os.path.commonpath((raiz, real)) == raiz
    except ValueError:
        dentro = False
    if not dentro:
        raise ErroPublicacao(f"{rotulo} fora do diretório temporário permitido")
    return real


def ler_linhas_validas(caminho):
    """Linhas (arquivo, número) que existem no lado novo do diff, uma por linha: arquivo<TAB>linha."""
    validas = set()
    with open(caminho_sob_temporario(caminho, "linhas válidas"), encoding="utf-8") as f:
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


def comentarios_do_bot(args):
    """IDs dos comentários do bot cujo corpo traz o marcador; falha de API interrompe."""
    r = gh(*args)
    if r.returncode != 0:
        raise ErroPublicacao(f"falha ao consultar comentários (rc={r.returncode})")
    ids = []
    for linha in r.stdout.splitlines():
        if not linha.strip():
            continue
        partes = linha.split("\t")
        if len(partes) != 2:
            raise ErroPublicacao("resposta inesperada ao consultar comentários")
        cid, autor = partes
        if autor == AUTOR_BOT and cid.isdigit():
            ids.append(cid)
    return ids


def filtro_bot(marcador):
    """Expressão jq: só comentário do bot esperado e com o marcador no corpo."""
    return (f'.[] | select((.user.login // "") == "{AUTOR_BOT}")'
            f' | select((.body // "") | contains("{marcador}")) | [.id, .user.login] | @tsv')


def atualizar_resumo(repo, pr, corpo):
    """Um único comentário-resumo: PATCH no existente do bot (pelo marcador), senão POST."""
    jq = filtro_bot(MARCADOR)
    try:
        ids = comentarios_do_bot([f"repos/{repo}/issues/{pr}/comments", "--paginate", "--jq", jq])
    except ErroPublicacao:
        return False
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
    jq = filtro_bot(MARCADOR_INLINE)
    ids = comentarios_do_bot([f"repos/{repo}/pulls/{pr}/comments", "--paginate", "--jq", jq])
    for cid in ids:
        r = gh(f"repos/{repo}/pulls/comments/{cid}", "-X", "DELETE")
        if r.returncode != 0:
            raise ErroPublicacao(f"falha ao apagar comentário inline {cid} (rc={r.returncode})")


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
    achados = dados.get("achados")
    if not isinstance(achados, list):
        return None
    ordem = {s: i for i, s in enumerate(SEVERIDADES)}
    if any(not achado_valido(item, ordem) for item in achados):
        return None
    return dados


def achado_valido(item, ordem):
    if not isinstance(item, dict):
        return False
    severidade = item.get("severidade")
    if not isinstance(severidade, str) or severidade not in ordem:
        return False
    if not isinstance(item.get("arquivo"), str) or not item["arquivo"].strip():
        return False
    linha = item.get("linha")
    if type(linha) is not int or linha <= 0:
        return False
    for campo in ("titulo", "evidencia"):
        valor = item.get(campo)
        if not isinstance(valor, str) or not valor.strip():
            return False
    if "impacto" in item and not isinstance(item["impacto"], str):
        return False
    return True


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
        with open(caminho_sob_temporario(a.review, "revisão"), encoding="utf-8") as f:
            dados = validar_revisao(json.load(f))
    except (OSError, ValueError, json.JSONDecodeError, ErroPublicacao):
        dados = None
    if dados is None:
        return aviso_falha(a.repo, a.pr, "O agente não gerou um JSON de revisão válido.")

    try:
        validas = ler_linhas_validas(a.valid_lines)
    except (OSError, ValueError, ErroPublicacao) as erro:
        print(f"::error::Falha ao ler linhas válidas do diff: {erro}")
        return 1
    ordem = {s: i for i, s in enumerate(SEVERIDADES)}
    candidatos = sorted(dados["achados"], key=lambda x: ordem[x["severidade"]])
    escolhidos = candidatos[:LIMITE_ACHADOS]
    avisos = []
    if len(candidatos) > LIMITE_ACHADOS:
        avisos.append(f"Mostrados {LIMITE_ACHADOS} de {len(candidatos)} achados (limite do revisor).")

    try:
        apagar_inline_antigos(a.repo, a.pr)
    except ErroPublicacao as erro:
        print(f"::error::{erro}")
        return 1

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
    print(f"publicados inline={len(publicados)} no_corpo={len(no_corpo)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
