"""Resumo de uma chamada do Claude Code CLI (--output-format json) para o log público do workflow.

Só sai o motivo do fim (subtype, terminal_reason, api_error_status), os turnos, o custo e os tokens. O texto do modelo
(`result`) e o log bruto ficam fora: o log é público e o código da PR não pode vazar por aqui.
"""
import json
import os
import re
import sys
import tempfile

CAMPOS = ("subtype", "is_error", "terminal_reason", "api_error_status", "num_turns", "total_cost_usd")
SEM_RESULTADO = "sem JSON de resultado do CLI"
# Texto de saldo ou cota no `result` de um erro. Só vale com is_error: número 402 em tokens ou custo não conta.
PADRAO_SALDO = re.compile(r"\b402\b|[Ii]nsufficient[ _][Bb]alance|insufficient_quota|quota exceeded|saldo insuficiente")
MOTIVO_STATUS = "HTTP 402 (api_error_status)"
MOTIVO_TEXTO = "texto de saldo ou cota no erro do CLI"


def resultado_do_texto(texto):
    """Último objeto `type: result` do texto. O log pode trazer linhas de aviso do CLI antes ou depois do JSON."""
    for linha in reversed(texto.splitlines()):
        linha = linha.strip()
        if not linha.startswith("{"):
            continue
        try:
            dados = json.loads(linha)
        except ValueError:
            continue
        if isinstance(dados, dict) and dados.get("type") == "result":
            return dados
    return None


def motivo_saldo(texto):
    """Motivo fixo da parada por saldo ou cota, ou None. Nunca devolve o texto do erro (pode trazer conteúdo do modelo)."""
    dados = resultado_do_texto(texto)
    if dados is None:
        return None
    if str(dados.get("api_error_status")) == "402":
        return MOTIVO_STATUS
    if dados.get("is_error") is True and PADRAO_SALDO.search(str(dados.get("result") or "")):
        return MOTIVO_TEXTO
    return None


def resumo(texto):
    dados = resultado_do_texto(texto)
    if dados is None:
        return SEM_RESULTADO
    uso_bruto = dados.get("usage")
    uso = uso_bruto if isinstance(uso_bruto, dict) else {}
    partes = [f"{campo}={dados.get(campo)}" for campo in CAMPOS]
    partes += [f"input_tokens={uso.get('input_tokens')}", f"output_tokens={uso.get('output_tokens')}"]
    return " ".join(partes)


def diretorio_de_logs():
    """Pasta dos logs do passo: RUNNER_TEMP no CI; fora do CI, a pasta temporária do sistema."""
    return os.path.realpath(os.environ.get("RUNNER_TEMP") or tempfile.gettempdir())


def caminho_permitido(caminho, base):
    """Caminho resolvido (sem `..` nem link simbólico para fora) que é arquivo regular dentro de `base`."""
    real = os.path.realpath(caminho)
    try:
        dentro = os.path.commonpath([real, base]) == base
    except ValueError:
        return False
    return dentro and os.path.isfile(real)


def principal(argv):
    # `--saldo <log>`: imprime o motivo e sai 0 só em parada por saldo ou cota; sai 1 nos demais casos.
    saldo = len(argv) == 3 and argv[1] == "--saldo"
    if len(argv) != 2 and not saldo:
        print("uso: resumo_chamada_claude.py [--saldo] <log-da-chamada>", file=sys.stderr)
        return 2
    caminho = argv[2] if saldo else argv[1]
    try:
        # Fora da pasta de logs o caminho é tratado como ilegível: não se lê arquivo arbitrário do disco.
        real = os.path.realpath(caminho)
        if not caminho_permitido(real, diretorio_de_logs()):
            raise OSError("caminho fora da pasta de logs")
        with open(real, encoding="utf-8", errors="replace") as f:
            texto = f.read()
    except OSError:
        if saldo:
            return 1
        print(SEM_RESULTADO)
        return 0
    if saldo:
        motivo = motivo_saldo(texto)
        if motivo is None:
            return 1
        print(motivo)
        return 0
    print(resumo(texto))
    return 0


if __name__ == "__main__":
    sys.exit(principal(sys.argv))
