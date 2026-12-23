#!/usr/bin/env python3
"""Publica a revisão automática de PR (workflow pr-code-review.yml) a partir das partes revisadas pelo agente.

O agente só escreve um JSON por parte do diff (review-parte-N.json). Quem fala com o GitHub é este script, que
roda do branch base (nunca do checkout da PR): valida cada JSON, sanitiza o texto antes de publicar, lê o estado
anterior do comentário-resumo do bot, marca cada achado como novo, ainda aberto ou resolvido, posta inline só em
linhas do diff e mantém um único comentário-resumo. Sem `gh` de verdade nos testes: GH_BIN aponta para um substituto.
"""

import argparse
import base64
import binascii
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile

MARCADOR = "<!-- pr-code-review-deepseek -->"
MARCADOR_INLINE = "<!-- pr-code-review-deepseek:inline -->"
# \S* (e não só base64): marcador malformado também precisa chegar à leitura para gerar o aviso de estado ilegível.
RE_ESTADO = re.compile(r"<!-- pr-code-review-deepseek:estado=(\S*) -->")
RE_CHAVE = re.compile(r"[0-9a-f]{16}")
RE_SHA = re.compile(r"[0-9a-f]{40}")
# Padrões de credencial que não podem sair no comentário público, mesmo que o modelo os copie de um arquivo lido.
# Fronteira à esquerda só no sk-: `sk-` dentro de `task-priority-scheduler` não é credencial. Os demais padrões
# não têm essa fronteira, para token colado logo depois de `_` ou de outro caractere ainda sair redigido.
REDACAO_PADROES = [
    re.compile(r"(?<![A-Za-z0-9_\-])sk-[A-Za-z0-9_\-]{16,}"),
    re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"Bearer\s+[A-Za-z0-9._\-]{16,}", re.IGNORECASE),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
]
AUTOR_BOT = "github-actions[bot]"
SEVERIDADES = ["CRITICAL", "HIGH", "MEDIUM"]
LENTES = ["seguranca_dados", "bugs_regressao"]  # qualidade_performance saiu do revisor (teto de gasto, 2026-12-23)
STATUS = ["novo", "aberto", "resolvido"]
RISCOS = ["low", "medium", "high"]
RECOMENDACOES = ["approve", "approve_with_changes", "do_not_merge"]
# Estado: até 500 itens ao ler; ao gravar, cabe no orçamento de caracteres codificados (o que não cabe é contado no aviso).
LIMITE_ITENS_ESTADO = 500
LIMITE_ESTADO_CODIFICADO = 40000
# Linha de achado e de estado: o mesmo teto nos dois lados (o que o estado aceita, a revisão também grava).
LIMITE_LINHA = 10_000_000
LIMITE_FALHAS_MODO = 3
LIMITE_CORPO = 60000
OPCIONAIS_TEXTO = ("impacto", "causa", "cenario", "correcao", "verificacao", "patch")


class ErroPublicacao(Exception):
    """Falha na API do GitHub ou em arquivo de entrada que impede continuar sem estado parcial."""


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


def filtro_bot(marcador):
    """Expressão jq: só comentário do bot esperado e com o marcador no corpo. Saída: id<TAB>autor."""
    return (f'.[] | select((.user.login // "") == "{AUTOR_BOT}")'
            f' | select((.body // "") | contains("{marcador}")) | [.id, .user.login] | @tsv')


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


def filtro_bot_resumo():
    """Expressão jq: autor github-actions[bot] antes de ler o corpo. Saída: id<TAB>corpo em base64."""
    return (f'.[] | select((.user.login // "") == "{AUTOR_BOT}")'
            f' | select((.body // "") | contains("{MARCADOR}"))'
            f' | [.id, ((.body // "") | @base64)] | @tsv')


def resumo_do_bot(repo, pr):
    """(id, corpo) do comentário-resumo do bot, ou (None, "") se ainda não existe. Falha de API interrompe."""
    r = gh(f"repos/{repo}/issues/{pr}/comments", "--paginate", "--jq", filtro_bot_resumo())
    if r.returncode != 0:
        raise ErroPublicacao(f"falha ao consultar comentário-resumo (rc={r.returncode})")
    achados = []
    for linha in r.stdout.splitlines():
        if not linha.strip():
            continue
        partes = linha.split("\t")
        if len(partes) != 2 or not partes[0].isdigit():
            raise ErroPublicacao("resposta inesperada ao consultar comentário-resumo")
        try:
            corpo = base64.b64decode(partes[1], validate=True).decode("utf-8")
        except (binascii.Error, UnicodeDecodeError):
            corpo = ""
        achados.append((partes[0], corpo))
    if not achados:
        return None, ""
    return achados[0]


def chave_de(arquivo, titulo):
    """Identidade do achado entre execuções: arquivo e título normalizado (a linha muda com o código)."""
    return hashlib.sha256(f"{arquivo}\n{titulo.strip().lower()}".encode("utf-8")).hexdigest()[:16]


def redigir(texto):
    """Troca credencial por [redigido], sem o escape de markdown do sanear (usado no estado, que não é renderizado)."""
    for padrao in REDACAO_PADROES:
        texto = padrao.sub("[redigido]", texto)
    return texto


def sanear(texto):
    """Texto do modelo antes de publicar: sem menção `@`, sem marcador oculto forjado, sem cerca de código."""
    if not isinstance(texto, str):
        texto = str(texto)
    # Ordem importa: a barra escapa primeiro, senão a barra que protege `[` seria escapada de novo.
    texto = (texto.replace("\\", "\\\\").replace("<", "&lt;").replace(">", "&gt;")
             .replace("[", "\\[").replace("]", "\\]").replace("://", ":\u200b//")
             .replace("@", "@\u200b").replace("```", "'''"))
    # Redação depois do escape: o marcador [redigido] fica literal, sem barra antes do colchete.
    return redigir(texto)


def validar_estado(obj):
    """Estado do comentário anterior, ou None se não tem o formato exato. Estado é entrada não confiável."""
    if not isinstance(obj, dict) or obj.get("versao") != 1:
        return None
    itens = obj.get("achados")
    if not isinstance(itens, list) or len(itens) > LIMITE_ITENS_ESTADO:
        return None
    limpos = []
    for item in itens:
        if not isinstance(item, dict):
            return None
        chave, arquivo, linha = item.get("chave"), item.get("arquivo"), item.get("linha")
        severidade, titulo, status = item.get("severidade"), item.get("titulo"), item.get("status")
        head_item = item.get("head")
        if not (isinstance(chave, str) and RE_CHAVE.fullmatch(chave)):
            return None
        if not (isinstance(arquivo, str) and 0 < len(arquivo) <= 300):
            return None
        if type(linha) is not int or not 0 <= linha <= LIMITE_LINHA:
            return None
        if severidade not in SEVERIDADES or status not in STATUS:
            return None
        if not (isinstance(titulo, str) and 0 < len(titulo) <= 200):
            return None
        if head_item is not None and not (isinstance(head_item, str) and RE_SHA.fullmatch(head_item)):
            return None
        limpo = {"chave": chave, "arquivo": arquivo, "linha": linha,
                 "severidade": severidade, "titulo": titulo, "status": status}
        if head_item is not None:
            limpo["head"] = head_item  # head em que o achado foi observado; ausente = usa a lista global de mudanças
        lente_item = item.get("lente")
        if lente_item is not None:
            # Lente que observou o achado. Não se valida contra LENTES: lente retirada continua legível (fica aberta).
            if not (isinstance(lente_item, str) and 0 < len(lente_item) <= 40):
                return None
            limpo["lente"] = lente_item
        limpos.append(limpo)
    head = obj.get("head_revisado")
    if head is not None and not (isinstance(head, str) and RE_SHA.fullmatch(head)):
        return None
    return {"versao": 1, "head_revisado": head, "achados": limpos}


def ler_estado(corpo):
    """(estado validado ou None, avisos). Estado ilegível ou forjado é ignorado com aviso, nunca confiado."""
    achados = RE_ESTADO.findall(corpo or "")
    if not achados:
        return None, []
    try:
        obj = json.loads(base64.b64decode(achados[-1], validate=True).decode("utf-8"))
    except (binascii.Error, UnicodeDecodeError, ValueError):
        return None, ["Estado da revisão anterior ilegível; ignorado."]
    valido = validar_estado(obj)
    if valido is None:
        return None, ["Estado da revisão anterior com formato inválido; ignorado."]
    return valido, []


def _texto(valor):
    return isinstance(valor, str) and valor.strip() != ""


def erro_achado(item):
    """Motivo (nome do campo) se o achado não serve, ou None. Achado ruim invalida a parte inteira."""
    if not isinstance(item, dict):
        return "achado não é objeto"
    if item.get("severidade") not in SEVERIDADES:
        return "severidade"
    # Limite igual ao de validar_estado (300): arquivo maior seria gravado e descartado na revisão seguinte.
    if not _texto(item.get("arquivo")) or len(item["arquivo"]) > 300:
        return "arquivo"
    linha = item.get("linha")
    if type(linha) is not int or not 0 < linha <= LIMITE_LINHA:
        return "linha"
    for campo in ("titulo", "evidencia"):
        if not _texto(item.get(campo)):
            return campo
    for campo in OPCIONAIS_TEXTO:
        if campo in item and not isinstance(item[campo], str):
            return campo
    if "lente" in item and item["lente"] not in LENTES:
        return "lente"
    return None


def _inteiro_0_100(valor):
    return type(valor) is int and 0 <= valor <= 100


def _lista_de_texto(limite):
    return lambda valor: isinstance(valor, list) and len(valor) <= limite and all(_texto(x) for x in valor)


def _modos_de_falha(valor):
    if not isinstance(valor, list) or len(valor) > LIMITE_FALHAS_MODO:
        return False
    for modo in valor:
        if not isinstance(modo, dict) or type(modo.get("covered_in_this_pr")) is not bool:
            return False
        if not all(_texto(modo.get(c)) for c in ("what", "where", "trigger", "detected_by")):
            return False
    return True


# Campos estruturados da revisão. Campo inválido é ignorado com aviso que cita o nome (não invalida a parte).
VALIDADORES_CAMPO = {
    "risk_level": lambda v: v in RISCOS,
    "merge_recommendation": lambda v: v in RECOMENDACOES,
    "score": _inteiro_0_100,
    "relevant_tests": lambda v: v in ("Yes", "No"),
    "security_concerns": _texto,
    "failure_modes": _modos_de_falha,
    "review_priority_files": _lista_de_texto(20),
    "key_issues_to_review": _lista_de_texto(10),
}


def validar_parte(dados):
    """(parte limpa ou None, avisos). None quando o JSON da parte não serve: nenhum achado dela é publicado."""
    if not isinstance(dados, dict) or not isinstance(dados.get("resumo"), str):
        return None, ["JSON da parte fora do formato (resumo ou achados ausentes)."]
    achados = dados.get("achados")
    if not isinstance(achados, list):
        return None, ["JSON da parte fora do formato (achados não é lista)."]
    for indice, item in enumerate(achados):
        motivo = erro_achado(item)
        if motivo is not None:
            return None, [f"Achado {indice + 1} inválido no campo `{motivo}`; a parte inteira ficou sem publicação."]
    avisos, campos = [], {}
    for nome, validador in VALIDADORES_CAMPO.items():
        if nome not in dados:
            continue
        if validador(dados[nome]):
            campos[nome] = dados[nome]
        else:
            avisos.append(f"Campo `{nome}` inválido na revisão; ignorado.")
    return {"resumo": dados["resumo"], "achados": achados, "campos": campos}, avisos


def agregar_campos(campos_por_parte, partes_total, partes_ok, sobra_fora_da_revisao=False):
    """Junta os campos estruturados das partes. Ausente não vira zero; 'approve' exige todas as partes e cobertura total."""
    saida = {}
    if not campos_por_parte:
        return saida
    riscos = [c["risk_level"] for c in campos_por_parte if "risk_level" in c]
    if riscos:
        saida["risk_level"] = max(riscos, key=RISCOS.index)
    recs = [c["merge_recommendation"] for c in campos_por_parte if "merge_recommendation" in c]
    if recs:
        pior = max(recs, key=RECOMENDACOES.index)
        # Linha ou arquivo fora da revisão (sobra do manifesto) também impede approve, como parte que falhou.
        if pior == "approve" and (partes_ok < partes_total or sobra_fora_da_revisao):
            pior = "approve_with_changes"
        saida["merge_recommendation"] = pior
    scores = [c["score"] for c in campos_por_parte if "score" in c]
    if scores:
        saida["score"] = min(scores)
    testes = [c["relevant_tests"] for c in campos_por_parte if "relevant_tests" in c]
    if testes:
        saida["relevant_tests"] = "Yes" if "Yes" in testes else "No"
    seguranca = [c["security_concerns"] for c in campos_por_parte
                 if "security_concerns" in c and c["security_concerns"] != "No"]
    saida["security_concerns"] = " | ".join(seguranca) if seguranca else "No"
    modos = [m for c in campos_por_parte for m in c.get("failure_modes", [])]
    if any("failure_modes" in c for c in campos_por_parte):
        saida["failure_modes"] = modos[:LIMITE_FALHAS_MODO]
    for nome, limite in (("review_priority_files", 20), ("key_issues_to_review", 10)):
        itens = []
        for c in campos_por_parte:
            for x in c.get(nome, []):
                if x not in itens:
                    itens.append(x)
        if any(nome in c for c in campos_por_parte):
            saida[nome] = itens[:limite]
    return saida


def _linha_campo(nome, valor):
    if valor is None:
        return f"- {nome}: não informado"
    if isinstance(valor, list):
        if not valor:
            return f"- {nome}: nenhum"
        if nome == "failure_modes":
            itens = "; ".join(f"{m['what']} em {m['where']} (gatilho: {m['trigger']}; detectado por: "
                              f"{m['detected_by']}; coberto nesta PR: {'sim' if m['covered_in_this_pr'] else 'não'})"
                              for m in valor)
            return f"- {nome}: {sanear(itens)}"
        return f"- {nome}: {sanear(', '.join(str(x) for x in valor))}"
    return f"- {nome}: {sanear(valor)}"


def bloco_campos(campos):
    nomes = ["risk_level", "merge_recommendation", "score", "relevant_tests", "security_concerns",
             "failure_modes", "review_priority_files", "key_issues_to_review"]
    return ["**Campos da revisão**"] + [_linha_campo(n, campos.get(n)) for n in nomes]


def achado_bloco(item, status, onde):
    partes = [f"### [{item['severidade']}] {sanear(item['titulo'])} · {status}"
              + (f" · lente `{sanear(item['lente'])}`" if "lente" in item else ""),
              f"`{sanear(item['arquivo'])}:{item['linha']}` ({onde})", ""]
    for rotulo, campo in (("Evidência", "evidencia"), ("Impacto", "impacto"), ("Causa raiz", "causa"),
                          ("Cenário", "cenario"), ("Correção recomendada", "correcao"),
                          ("Como verificar", "verificacao")):
        if campo in item:
            partes.append(f"{rotulo}: {sanear(item[campo])}")
            partes.append("")
    if "patch" in item:
        partes += ["Patch sugerido:", "```diff", sanear(item["patch"]), "```", ""]
    return partes


def achado_inline(item, status):
    linhas = [MARCADOR_INLINE, f"**[{item['severidade']}]** {sanear(item['titulo'])} ({status})", "",
              f"Evidência: {sanear(item['evidencia'])}", "",
              f"Impacto: {sanear(item.get('impacto', 'não informado'))}"]
    if "correcao" in item:
        linhas += ["", f"Correção recomendada: {sanear(item['correcao'])}"]
    return "\n".join(linhas)


def _marcador_estado(achados, head):
    obj = {"versao": 1, "achados": achados}
    if head:
        obj["head_revisado"] = head  # head da última revisão com todas as partes válidas (base da regra de resolvido)
    codificado = base64.b64encode(json.dumps(obj, ensure_ascii=False).encode("utf-8")).decode("ascii")
    return f"<!-- pr-code-review-deepseek:estado={codificado} -->"


def montar_estado(achados_ativos, head=None):
    """(marcador do estado, quantos achados ficaram de fora). Mais severo primeiro; o marcador cabe em
    LIMITE_ESTADO_CODIFICADO caracteres. Achado que não cabe sai do estado e é contado para o aviso."""
    ordenados = sorted(achados_ativos, key=lambda e: SEVERIDADES.index(e["severidade"]))
    escolhidos = []
    for item in ordenados:
        if len(escolhidos) >= LIMITE_ITENS_ESTADO:
            break
        candidatos = escolhidos + [item]
        if len(_marcador_estado(candidatos, head)) <= LIMITE_ESTADO_CODIFICADO:
            escolhidos = candidatos
    return _marcador_estado(escolhidos, head), len(ordenados) - len(escolhidos)


def montar_corpo(*, resumos, campos, achados_mostrados, fora_do_corpo, resolvidos, ainda_abertos,
                 avisos, cobertura, modelo, estado, com_revisao):
    linhas = [MARCADOR, "", "## Revisão automática (DeepSeek)", ""]
    for resumo in resumos:
        linhas += [sanear(resumo.strip()), ""]
    if com_revisao:
        linhas += bloco_campos(campos) + [""]
    linhas += [f"**Cobertura:** {cobertura}", ""]
    if com_revisao and not achados_mostrados and not ainda_abertos and not fora_do_corpo:
        linhas += ["Sem problemas reais no escopo revisado.", ""]
    for item, status, onde in achados_mostrados:
        linhas += achado_bloco(item, status, onde)
    if ainda_abertos:
        linhas += ["**Ainda abertos, fora do trecho revisado nesta execução:**"]
        linhas += [f"- `{sanear(e['arquivo'])}:{e['linha']}` {sanear(e['titulo'])}" for e in ainda_abertos]
        linhas.append("")
    if resolvidos:
        linhas += ["**Resolvidos desde a última revisão:**"]
        linhas += [f"- `{sanear(e['arquivo'])}` {sanear(e['titulo'])}" for e in resolvidos]
        linhas.append("")
    for aviso in avisos:
        linhas += [f"> {sanear(aviso)}"]
    linhas += ["", f"_Modelo: `{sanear(modelo)}`. Só código._", "",
               estado]
    texto = "\n".join(linhas) + "\n"
    if len(texto) > LIMITE_CORPO:
        corte = LIMITE_CORPO - len(estado) - 200
        texto = texto[:corte] + "\n\n> Resumo cortado pelo limite do GitHub.\n\n" + estado + "\n"
    return texto


def atualizar_resumo(repo, pr, id_existente, corpo):
    """Um único comentário-resumo: PATCH no existente do bot, senão POST. Retorna True se gravou."""
    caminho = escrever_temp(corpo)
    try:
        if id_existente:
            r = gh(f"repos/{repo}/issues/comments/{id_existente}", "-X", "PATCH",
                   campos={"body_arquivo": "@" + caminho})
        else:
            r = gh(f"repos/{repo}/issues/{pr}/comments", "-X", "POST",
                   campos={"body_arquivo": "@" + caminho})
    finally:
        os.unlink(caminho)
    return r.returncode == 0


def apagar_inline_antigos(repo, pr):
    ids = comentarios_do_bot([f"repos/{repo}/pulls/{pr}/comments", "--paginate", "--jq", filtro_bot(MARCADOR_INLINE)])
    for cid in ids:
        r = gh(f"repos/{repo}/pulls/comments/{cid}", "-X", "DELETE")
        if r.returncode != 0:
            raise ErroPublicacao(f"falha ao apagar comentário inline {cid} (rc={r.returncode})")


def aviso_falha(repo, pr, id_resumo, anteriores, motivos, head=None):
    """Resumo de falha: nenhum achado novo; os ativos anteriores seguem abertos e o head revisado anterior é mantido."""
    ativos = [dict(e, status="aberto") for e in anteriores if e["status"] in ("novo", "aberto")]
    marcador, fora = montar_estado(ativos, head)
    if fora:
        motivos = list(motivos) + [f"{fora} achado(s) não couberam no estado e deixam de ser rastreados."]
    corpo = (f"{MARCADOR}\n\n## Revisão automática não concluída\n\n"
             + "\n".join(f"- {sanear(m)}" for m in motivos)
             + "\n\nNenhum achado novo foi publicado nesta execução. Veja o log do job `revisar`.\n\n"
             + marcador + "\n")
    atualizar_resumo(repo, pr, id_resumo, corpo)
    for motivo in motivos:
        print(f"::error::{motivo}")
    return 1


def carregar_manifesto(caminho):
    """(manifesto normalizado, avisos). Tipo errado de campo vira aviso e cai para o padrão seguro.

    Só o número de partes derruba a publicação: sem ele não há como saber quais JSON esperar.
    """
    with open(caminho_sob_temporario(caminho, "manifesto"), encoding="utf-8") as f:
        dados = json.load(f)
    if not isinstance(dados, dict):
        raise ErroPublicacao("manifesto não é objeto")
    partes = dados.get("partes")
    if type(partes) is not int or partes < 0:
        raise ErroPublicacao("manifesto sem o número de partes")
    avisos = []
    saida = {"partes": partes}
    for campo in ("total_linhas", "linhas_revisadas", "linhas_nao_revisadas"):
        valor = dados.get(campo, 0)
        if type(valor) is not int or valor < 0:
            avisos.append(f"Manifesto: campo `{campo}` com tipo inválido; usado 0.")
            valor = 0
        saida[campo] = valor
    for campo in ("arquivos_revisados", "arquivos_nao_revisados"):
        valor = dados.get(campo, [])
        if not isinstance(valor, list):
            avisos.append(f"Manifesto: campo `{campo}` não é lista; usada lista vazia.")
            valor = []
        limpa = [x for x in valor if isinstance(x, str)]
        if len(limpa) != len(valor):
            avisos.append(f"Manifesto: {len(valor) - len(limpa)} item(ns) de `{campo}` com tipo inválido, descartados.")
        saida[campo] = limpa
    vazio = dados.get("vazio", partes == 0)
    if type(vazio) is not bool:
        avisos.append("Manifesto: campo `vazio` com tipo inválido; usado o valor derivado de `partes`.")
        vazio = partes == 0
    saida["vazio"] = vazio
    return saida, avisos


def carregar_mudancas(caminho):
    """(arquivos alterados desde o head global ou None, {head: arquivos} dos heads dos achados).

    None quando não dá para afirmar a lista global. O mapa por head vem do workflow e pode faltar (vazio).
    """
    if not caminho:
        return None, {}
    try:
        with open(caminho_sob_temporario(caminho, "mudanças"), encoding="utf-8") as f:
            dados = json.load(f)
    except (OSError, ValueError, ErroPublicacao):
        return None, {}
    if not isinstance(dados, dict):
        return None, {}
    arquivos = dados.get("arquivos_mudados")
    globais = set(arquivos) if isinstance(arquivos, list) and all(isinstance(x, str) for x in arquivos) else None
    por_head = {}
    brutos = dados.get("por_head")
    for head, lista in (brutos.items() if isinstance(brutos, dict) else []):
        if RE_SHA.fullmatch(str(head)) and isinstance(lista, list) and all(isinstance(x, str) for x in lista):
            por_head[head] = set(lista)
    return globais, por_head


def principal_ler_head(repo, pr):
    """Linha 1: head revisado global (vazia se não há). Linhas seguintes: heads distintos dos achados. Só leitura."""
    try:
        _, corpo = resumo_do_bot(repo, pr)
    except ErroPublicacao as erro:
        print(f"::error::{erro}", file=sys.stderr)  # stdout é o canal dos heads
        return 1
    estado, _ = ler_estado(corpo)
    estado = estado or {"achados": []}
    print(estado.get("head_revisado") or "")
    for head in dict.fromkeys(e["head"] for e in estado["achados"] if "head" in e):
        print(head)
    return 0


def avisos_status(revisoes):
    """Parada por saldo ou cota (linha de status.txt do artefato, gravada pelo passo revisar) vira aviso no resumo."""
    try:
        # Caminho de entrada (--revisoes) só é lido dentro do diretório temporário, como as outras entradas.
        with open(caminho_sob_temporario(os.path.join(revisoes, "status.txt"), "status"), encoding="utf-8") as f:
            linhas = f.read().splitlines()
    except (OSError, ErroPublicacao):
        return []
    return [f"Revisão interrompida: {sanear(linha)}." for linha in linhas
            if linha.startswith("parada por saldo ou cota")]


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("--revisoes", required=True, help="pasta com review-parte-N.json")
    p.add_argument("--manifesto", required=True)
    p.add_argument("--valid-lines", required=True)
    p.add_argument("--mudancas", default=None, help="JSON com arquivos_mudados desde o head revisado anterior")
    p.add_argument("--lentes", default="unica",
                   help="lentes separadas por vírgula, uma chamada do agente por lente (padrão: uma saída por parte)")
    p.add_argument("--repo", required=True)
    p.add_argument("--pr", required=True)
    p.add_argument("--head-sha", required=True)
    p.add_argument("--modelo", required=True)
    a = p.parse_args(argv)
    lentes = [x for x in a.lentes.split(",") if x]
    if not lentes or any(x != "unica" and x not in LENTES for x in lentes):
        print(f"::error::lentes inválidas: {a.lentes}")
        return 1
    a.lentes = lentes

    try:
        id_resumo, corpo_antigo = resumo_do_bot(a.repo, a.pr)
    except ErroPublicacao as erro:
        print(f"::error::{erro}")
        return 1
    estado, avisos = ler_estado(corpo_antigo)
    anteriores = estado["achados"] if estado else []
    head_anterior = estado.get("head_revisado") if estado else None
    mudados, por_head = carregar_mudancas(a.mudancas)

    try:
        manifesto, avisos_manifesto = carregar_manifesto(a.manifesto)
    except (OSError, ValueError, ErroPublicacao):
        return aviso_falha(a.repo, a.pr, id_resumo, anteriores,
                           ["O manifesto do diff está ausente ou inválido."], head_anterior)

    avisos = list(avisos) + avisos_manifesto + avisos_status(a.revisoes)
    total_partes = manifesto["partes"]
    if total_partes == 0:
        texto = ("Nenhuma alteração de código revisável neste PR depois dos filtros; nada a revisar."
                 if manifesto["vazio"] else "O diff não tem linhas de código para revisar.")
        return publicar(a, id_resumo, anteriores, avisos, [], [], [texto], 0, 0, manifesto, set(), True,
                        mudados, head_anterior, por_head)

    avisos = list(avisos)
    lentes = a.lentes
    total_unidades = total_partes * len(lentes)
    ok, achados_brutos, campos_ok = [], [], []
    resumos = []
    for n in range(1, total_partes + 1):
        for lente in lentes:
            nome = f"review-parte-{n}.json" if lente == "unica" else f"review-parte-{n}-{lente}.json"
            rotulo = f"Parte {n}" if lente == "unica" else f"Parte {n}, lente {lente}"
            caminho = os.path.join(a.revisoes, nome)
            try:
                with open(caminho_sob_temporario(caminho, "revisão"), encoding="utf-8") as f:
                    dados = json.load(f)
            except (OSError, ValueError, ErroPublicacao):
                dados = None
            if dados is None:
                avisos.append(f"{rotulo}: o agente não gerou um JSON de revisão válido.")
                continue
            limpa, avisos_parte = validar_parte(dados)
            avisos += [f"{rotulo}: {aviso}" for aviso in avisos_parte]
            if limpa is None:
                continue
            if lente != "unica":
                # A lente do arquivo manda: achado de outra lente ou sem lente recebe a lente da chamada.
                for achado in limpa["achados"]:
                    if achado.get("lente") != lente:
                        if "lente" in achado:
                            avisos.append(f"{rotulo}: achado com lente `{achado['lente']}` reclassificado para `{lente}`.")
                        achado["lente"] = lente
            ok.append((n, lente))
            resumos.append(limpa["resumo"])
            achados_brutos += limpa["achados"]
            campos_ok.append(limpa["campos"])
    if not ok:
        return aviso_falha(a.repo, a.pr, id_resumo, anteriores,
                           ["O agente não gerou um JSON de revisão válido em nenhuma parte do diff."] + avisos,
                           head_anterior)

    try:
        validas = ler_linhas_validas(a.valid_lines)
    except (OSError, ValueError, ErroPublicacao) as erro:
        print(f"::error::Falha ao ler linhas válidas do diff: {erro}")
        return 1

    return publicar(a, id_resumo, anteriores, avisos, achados_brutos, campos_ok, resumos,
                    total_unidades, len(ok), manifesto, validas, len(ok) == total_unidades, mudados, head_anterior,
                    por_head)


def publicar(a, id_resumo, anteriores, avisos, achados_brutos, campos_ok, resumos,
             total_partes, qtd_ok, manifesto, validas, estado_partes_ok, mudados, head_anterior, por_head=None):
    """Monta achados com status, publica inline e atualiza o resumo. Também atende o diff vazio (zero partes).

    mudados: arquivos alterados desde o head global (None = não dá para afirmar). por_head: {head: arquivos} para
    achados que guardam o próprio head; achado sem head usa a lista global.
    """
    por_head = por_head or {}
    ordem = {s: i for i, s in enumerate(SEVERIDADES)}
    unicos, vistos = [], set()
    for item in achados_brutos:
        chave = chave_de(item["arquivo"], item["titulo"])
        if chave not in vistos:
            vistos.add(chave)
            unicos.append((chave, item))
    unicos.sort(key=lambda par: ordem[par[1]["severidade"]])

    ativos_anteriores = {e["chave"]: e for e in anteriores if e["status"] in ("novo", "aberto")}
    atuais = {chave for chave, _ in unicos}
    nao_revisados = set(manifesto["arquivos_nao_revisados"])

    def mudou(e):
        """True/False se o arquivo mudou desde o head do próprio achado (ou o global); None se não dá para provar."""
        lista = por_head.get(e["head"]) if "head" in e else mudados
        return None if lista is None else e["arquivo"] in lista

    resolvidos, ainda_abertos = [], []
    candidatos_sem_diff = False
    for chave, e in ativos_anteriores.items():
        if chave in atuais:
            continue
        # Resolvido: arquivo do diff (revisado) ou fora do diff (revertido à base), com todas as partes válidas e
        # sem sobra no manifesto, e que mudou desde o head do achado. Sem prova de mudança, fica aberto com aviso.
        lente = e.get("lente")
        lente_atual = lente in LENTES or (lente is None and "unica" in a.lentes)
        if not lente_atual:
            # Lente retirada ou achado sem lente (versão antiga) não é reavaliado pela lente atual: fica aberto.
            ainda_abertos.append(e)
            continue
        mudanca = mudou(e) if estado_partes_ok and e["arquivo"] not in nao_revisados else False
        if mudanca is None:
            candidatos_sem_diff = True
            ainda_abertos.append(e)
        elif mudanca:
            resolvidos.append(e)
        else:
            ainda_abertos.append(e)
    if candidatos_sem_diff:
        avisos = list(avisos) + ["Sem a lista de arquivos alterados desde a revisão anterior: nenhum achado "
                                 "foi marcado como resolvido nesta execução."]

    # Sem teto de achados: todos os únicos são publicados (inline quando a linha existe no diff, senão no corpo).
    mostrados, fora = unicos, []

    estado_gravar = []
    for chave, item in unicos:
        status = "aberto" if chave in ativos_anteriores else "novo"
        # Arquivo e título são redigidos (credencial não vai ao estado público); a chave usa os originais.
        estado_gravar.append({"chave": chave, "arquivo": redigir(item["arquivo"]), "linha": item["linha"],
                              "severidade": item["severidade"], "titulo": redigir(item["titulo"])[:200],
                              "status": status, "head": a.head_sha,
                              **({"lente": item["lente"]} if "lente" in item else {})})
    estado_gravar += [dict(e, status="aberto") for e in ainda_abertos]
    # O head só anda com todas as partes válidas e sem arquivo fora da revisão (sobra do manifesto).
    head_gravar = a.head_sha if estado_partes_ok and not nao_revisados else head_anterior

    try:
        apagar_inline_antigos(a.repo, a.pr)
    except ErroPublicacao as erro:
        print(f"::error::{erro}")
        return 1

    mostrados_render, no_corpo = [], []
    for chave, item in mostrados:
        status = "ainda aberto" if chave in ativos_anteriores else "novo"
        if (item["arquivo"], item["linha"]) in validas:
            r = gh(f"repos/{a.repo}/pulls/{a.pr}/comments", "-X", "POST", campos={
                "commit_id": a.head_sha, "path": item["arquivo"], "line": str(item["linha"]),
                "side": "RIGHT", "body": achado_inline(item, status)})
            if r.returncode == 0:
                mostrados_render.append((item, status, "comentário inline"))
                continue
        mostrados_render.append((item, status, "fora do diff"))
        no_corpo.append(item)

    if total_partes and qtd_ok < total_partes:
        avisos = list(avisos) + [f"Partes sem revisão válida: {total_partes - qtd_ok} de {total_partes}. "
                                 "Nenhum achado foi marcado como resolvido nesta execução."]
        resolvidos = []
        ainda_abertos = [e for e in ativos_anteriores.values() if e["chave"] not in atuais]
    cobertura = (f"{manifesto['linhas_revisadas']} de {manifesto['total_linhas']} linhas do diff, "
                 f"em {total_partes} partes.")
    if manifesto["arquivos_nao_revisados"]:
        # Nome de arquivo do PR é texto do PR: sanear cada nome aqui (montar_corpo não sanitiza a cobertura de novo).
        cobertura += " Sem revisão: " + ", ".join(sanear(x) for x in manifesto["arquivos_nao_revisados"]) + "."
    sobra = manifesto["linhas_nao_revisadas"] > 0 or bool(manifesto["arquivos_nao_revisados"])
    campos = agregar_campos(campos_ok, total_partes, qtd_ok, sobra)
    marcador, fora_estado = montar_estado(estado_gravar, head_gravar)
    if fora_estado:
        # Na cobertura (antes dos achados), para o aviso sobreviver se o corpo for cortado pelo limite do GitHub.
        cobertura += (f" {fora_estado} achado(s) não couberam no estado e deixam de ser rastreados nesta execução.")
    corpo = montar_corpo(
        resumos=resumos, campos=campos, achados_mostrados=mostrados_render, fora_do_corpo=fora,
        resolvidos=resolvidos, ainda_abertos=ainda_abertos, avisos=avisos, cobertura=cobertura,
        modelo=a.modelo, estado=marcador, com_revisao=total_partes > 0)
    if not atualizar_resumo(a.repo, a.pr, id_resumo, corpo):
        print("::error::Falha ao publicar o comentário-resumo.")
        return 1
    print(f"publicados inline={len(mostrados_render) - len(no_corpo)} no_corpo={len(no_corpo)} "
          f"resolvidos={len(resolvidos)} abertos={len(ainda_abertos)}")
    return 0


if __name__ == "__main__":
    if sys.argv[1:2] == ["--ler-head-anterior"]:
        ap = argparse.ArgumentParser()
        ap.add_argument("--ler-head-anterior", action="store_true")
        ap.add_argument("--repo", required=True)
        ap.add_argument("--pr", required=True)
        leitura = ap.parse_args(sys.argv[1:])
        sys.exit(principal_ler_head(leitura.repo, leitura.pr))
    sys.exit(main())
