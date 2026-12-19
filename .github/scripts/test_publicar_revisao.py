"""Testes de publicar_revisao.py com um gh substituto (sem rede, sem API) e de linhas_validas_diff.py.

Rodar: python3 -m unittest discover -s .github/scripts -p 'test_*.py'
"""

import base64
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import linhas_validas_diff as lvd
import publicar_revisao as pr

FAKE_GH = """#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["GH_LOG"], "a", encoding="utf-8") as f:
    f.write(json.dumps(args) + "\\n")
for arg in args:
    if arg.startswith("body=@"):
        with open(arg[len("body=@"):], encoding="utf-8") as corpo:
            texto = corpo.read()
        with open(os.environ["GH_BODY_LOG"], "a", encoding="utf-8") as f:
            f.write(json.dumps({"args": args, "body": texto}) + "\\n")
consulta = "--paginate" in args
if consulta and "@base64" in " ".join(args):
    if os.environ.get("FAKE_FALHA_QUERY") == "1":
        print("HTTP 500", file=sys.stderr)
        sys.exit(1)
    print(os.environ.get("FAKE_RESUMO", ""), end="")
    sys.exit(0)
if consulta:
    if os.environ.get("FAKE_FALHA_QUERY") == "1":
        print("HTTP 500", file=sys.stderr)
        sys.exit(1)
    print(os.environ.get("FAKE_COMENTARIOS", ""), end="")
    sys.exit(0)
if "DELETE" in args and os.environ.get("FAKE_FALHA_DELETE") == "1":
    print("HTTP 404", file=sys.stderr)
    sys.exit(1)
if "PATCH" in args and os.environ.get("FAKE_FALHA_PATCH") == "1":
    print("HTTP 500", file=sys.stderr)
    sys.exit(1)
if "POST" in args and any(a.startswith("line=") for a in args) and os.environ.get("FAKE_FALHA_INLINE") == "1":
    print("HTTP 422", file=sys.stderr)
    sys.exit(1)
print("{}")
sys.exit(0)
"""


def resumo_do_bot(estado=None, texto="resumo anterior"):
    """Linha que o fake devolve para o comentário-resumo do bot, com estado (dict) opcional no corpo."""
    corpo = f"<!-- pr-code-review-deepseek -->\n{texto}\n"
    if estado is not None:
        codigo = base64.b64encode(json.dumps(estado).encode("utf-8")).decode("ascii")
        corpo += f"<!-- pr-code-review-deepseek:estado={codigo} -->\n"
    return "777\t" + base64.b64encode(corpo.encode("utf-8")).decode("ascii")


def estado_com(*achados):
    return {"versao": 1, "achados": list(achados)}


def achado_estado(arquivo, titulo, linha=10, severidade="HIGH", status="aberto"):
    return {"chave": pr.chave_de(arquivo, titulo), "arquivo": arquivo, "linha": linha,
            "severidade": severidade, "titulo": titulo, "status": status}


class PublicarBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.gh = os.path.join(self.dir, "gh")
        with open(self.gh, "w", encoding="utf-8") as f:
            f.write(FAKE_GH)
        os.chmod(self.gh, os.stat(self.gh).st_mode | stat.S_IEXEC)
        self.log = os.path.join(self.dir, "log.jsonl")
        self.body_log = os.path.join(self.dir, "body.jsonl")
        self.revisoes = os.path.join(self.dir, "revisao")
        os.makedirs(self.revisoes)
        self.linhas = os.path.join(self.dir, "linhas.tsv")
        with open(self.linhas, "w", encoding="utf-8") as f:
            f.write("app/a.py\t10\napp/a.py\t11\napp/b.py\t3\n")
        self.manifesto_arq = os.path.join(self.dir, "manifesto.json")
        self.mudancas_arq = os.path.join(self.dir, "mudancas.json")
        self.mudancas([])  # padrão: nenhum arquivo mudou desde o head anterior (testes de resolvido ajustam)
        self.env = {"GH_BIN": self.gh, "GH_LOG": self.log, "GH_BODY_LOG": self.body_log,
                    "RUNNER_TEMP": self.dir}

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def manifesto(self, partes=1, revisados=("app/a.py", "app/b.py"), nao=(), vazio=False, total=20):
        dados = {"total_linhas": total, "partes": partes, "linhas_revisadas": total - 2,
                 "linhas_nao_revisadas": 2, "arquivos_revisados": list(revisados),
                 "arquivos_nao_revisados": list(nao), "vazio": vazio}
        with open(self.manifesto_arq, "w", encoding="utf-8") as f:
            json.dump(dados, f)

    def mudancas(self, arquivos, com_arquivo=True):
        """Escreve a lista de arquivos alterados desde o head revisado anterior (entrada do publicador)."""
        with open(self.mudancas_arq, "w", encoding="utf-8") as f:
            json.dump({"head_anterior": "cd" * 20, "arquivos_mudados": list(arquivos)}, f)
        self.com_mudancas = com_arquivo

    def parte(self, n, dados):
        with open(os.path.join(self.revisoes, f"review-parte-{n}.json"), "w", encoding="utf-8") as f:
            if isinstance(dados, str):
                f.write(dados)
            else:
                json.dump(dados, f)

    def rodar(self, extras_env=None, args_extra=None):
        args = ["--revisoes", self.revisoes, "--manifesto", self.manifesto_arq, "--valid-lines", self.linhas,
                "--repo", "o/r", "--pr", "5", "--head-sha", "abababababababababababababababababababab", "--modelo", "deepseek-flash"]
        if self.com_mudancas:
            args += ["--mudancas", self.mudancas_arq]
        ambiente = {**self.env, **(extras_env or {})}
        saida, erro = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, ambiente), mock.patch("sys.stdout", saida), \
                mock.patch("sys.stderr", erro):
            rc = pr.main(args + (args_extra or []))
        self.stdout = saida.getvalue() + erro.getvalue()
        chamadas = []
        if os.path.exists(self.log):
            with open(self.log, encoding="utf-8") as f:
                chamadas = [" ".join(json.loads(l)) for l in f if l.strip()]
        self.corpos = []
        if os.path.exists(self.body_log):
            with open(self.body_log, encoding="utf-8") as f:
                self.corpos = [json.loads(l)["body"] for l in f if l.strip()]
        return rc, chamadas

    def corpo(self):
        return "\n".join(self.corpos)

    def achado(self, sev, arq, linha, titulo="problema", **extra):
        return {"severidade": sev, "arquivo": arq, "linha": linha, "titulo": titulo,
                "evidencia": "trecho", "impacto": "perda de dado", **extra}

    def _sem_postagem(self, chamadas):
        return not any("POST" in c or "PATCH" in c or "DELETE" in c for c in chamadas)


class CaminhoFeliz(PublicarBase):
    def test_inline_so_em_linha_do_diff_e_resumo_com_estado(self):
        self.manifesto()
        self.parte(1, {"resumo": "Achados da parte.", "achados": [
            self.achado("CRITICAL", "app/a.py", 10, "ok inline"),
            self.achado("HIGH", "app/z.py", 99, "fora do diff"),
        ]})
        rc, chamadas = self.rodar()
        self.assertEqual(rc, 0, self.stdout)
        inline = [c for c in chamadas if "pulls/5/comments" in c and "POST" in c]
        self.assertEqual(len(inline), 1, "só a linha 10 existe no diff")
        self.assertIn("line=10", inline[0])
        self.assertIn("side=RIGHT", inline[0])
        self.assertIn("commit_id=abababababababababababababababababababab", inline[0])
        self.assertTrue(any("issues/5/comments" in c and "POST" in c for c in chamadas))
        self.assertIn("fora do diff", self.corpo())
        self.assertIn("Achados da parte.", self.corpo())
        self.assertIn("pr-code-review-deepseek:estado=", self.corpo())

    def test_sem_teto_de_achados_publica_todos(self):
        self.manifesto()
        achados = [self.achado("MEDIUM", "app/a.py", 10 + (i % 2), f"m{i}") for i in range(12)]
        self.parte(1, {"resumo": "R.", "achados": achados})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertNotIn("Mostrados", self.corpo())
        self.assertNotIn("Fora do limite", self.corpo())
        self.assertEqual(self.corpo().count("### [MEDIUM]"), 12, "os 12 achados saem")

    def test_diff_vazio_publica_nada_a_revisar_sem_inline(self):
        self.manifesto(partes=0, revisados=(), vazio=True, total=0)
        rc, chamadas = self.rodar()
        self.assertEqual(rc, 0)
        self.assertFalse(any("pulls/5/comments" in c and "POST" in c for c in chamadas))
        self.assertIn("nada a revisar", self.corpo())
        self.assertNotIn("Campos da revisão", self.corpo())

    def test_campos_estruturados_saem_no_resumo_com_ausente_nao_informado(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [], "risk_level": "high", "score": 40,
                       "merge_recommendation": "do_not_merge", "relevant_tests": "No"})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("- risk_level: high", self.corpo())
        self.assertIn("- score: 40", self.corpo())
        self.assertIn("- merge_recommendation: do_not_merge", self.corpo())
        self.assertIn("- failure_modes: não informado", self.corpo())


class PartesEMerge(PublicarBase):
    def test_duas_partes_uma_falha_publica_aviso_e_nao_resolve(self):
        self.manifesto(partes=2, revisados=("app/a.py", "app/b.py"))
        self.parte(1, {"resumo": "P1.", "achados": [self.achado("HIGH", "app/a.py", 10, "x")]})
        # parte 2 ausente: o agente não gerou JSON
        estado = estado_com(achado_estado("app/b.py", "antigo"))
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)})
        self.assertEqual(rc, 0)
        self.assertIn("Parte 2: o agente não gerou um JSON de revisão válido.", self.corpo())
        self.assertIn("Partes sem revisão válida: 1 de 2", self.corpo())
        self.assertNotIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("Ainda abertos, fora do trecho revisado", self.corpo())
        self.assertIn("antigo", self.corpo())

    def test_resolvido_quando_arquivo_foi_revisado_mudou_e_achado_sumiu(self):
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas(["app/a.py"])
        self.parte(1, {"resumo": "R.", "achados": []})
        estado = estado_com(achado_estado("app/a.py", "bug antigo"))
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)})
        self.assertEqual(rc, 0)
        self.assertIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("bug antigo", self.corpo())

    def test_ainda_aberto_quando_arquivo_ficou_fora_do_trecho(self):
        self.manifesto(partes=1, revisados=("app/a.py",), nao=("app/b.py",))
        self.parte(1, {"resumo": "R.", "achados": []})
        estado = estado_com(achado_estado("app/b.py", "fora do trecho"))
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)})
        self.assertEqual(rc, 0)
        self.assertIn("Ainda abertos, fora do trecho revisado", self.corpo())
        self.assertNotIn("Resolvidos desde a última revisão", self.corpo())

    def test_achado_repetido_vira_ainda_aberto_e_novo_aparece_como_novo(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [
            self.achado("HIGH", "app/a.py", 10, "bug antigo"),
            self.achado("HIGH", "app/a.py", 11, "bug novo")]})
        estado = estado_com(achado_estado("app/a.py", "bug antigo"))
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)})
        self.assertEqual(rc, 0)
        self.assertIn("ainda aberto", self.corpo())
        self.assertIn("· novo", self.corpo())

    def test_aprovar_exige_todas_as_partes(self):
        self.manifesto(partes=2)
        self.parte(1, {"resumo": "R.", "achados": [], "merge_recommendation": "approve"})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("- merge_recommendation: approve_with_changes", self.corpo())
        self.assertNotIn("- merge_recommendation: approve\n", self.corpo())

    def test_agregacao_pega_o_pior_risco_entre_partes(self):
        self.manifesto(partes=2)
        self.parte(1, {"resumo": "A.", "achados": [], "risk_level": "low"})
        self.parte(2, {"resumo": "B.", "achados": [], "risk_level": "high"})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("- risk_level: high", self.corpo())


class Falhas(PublicarBase):
    def test_todas_as_partes_sem_json_publica_aviso_e_falha(self):
        self.manifesto(partes=2)
        rc, chamadas = self.rodar()
        self.assertEqual(rc, 1)
        self.assertIn("O agente não gerou um JSON de revisão válido em nenhuma parte do diff.", self.corpo())
        self.assertFalse(any("pulls/5/comments" in c and "POST" in c for c in chamadas))

    def test_json_invalido_na_parte_publica_aviso(self):
        self.manifesto(partes=1)
        self.parte(1, "{não é json")
        rc, chamadas = self.rodar()
        self.assertEqual(rc, 1)
        self.assertFalse(any("DELETE" in c or "pulls/5/comments" in c for c in chamadas))

    def test_achado_invalido_derruba_a_parte_inteira_sem_apagar_inline(self):
        invalidos = [
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 10, "titulo": "t"},
            {"severidade": [], "arquivo": "app/a.py", "linha": 10, "titulo": "t", "evidencia": "e"},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": True, "titulo": "t", "evidencia": "e"},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 0, "titulo": "t", "evidencia": "e"},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 10, "titulo": "", "evidencia": "e"},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 10, "titulo": "t", "evidencia": 1},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 10, "titulo": "t", "evidencia": "e",
             "impacto": []},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 10, "titulo": "t", "evidencia": "e",
             "lente": "inventada"},
            {"severidade": "HIGH", "arquivo": "a" * 301 + ".py", "linha": 10, "titulo": "t", "evidencia": "e"},
        ]
        for item in invalidos:
            with self.subTest(item=item):
                self.manifesto(partes=1)
                for arq in (self.log, self.body_log):
                    if os.path.exists(arq):
                        os.unlink(arq)
                self.parte(1, {"resumo": "R.", "achados": [item, self.achado("HIGH", "app/a.py", 10, "ok")]})
                rc, chamadas = self.rodar()
                self.assertEqual(rc, 1)
                self.assertFalse(any("DELETE" in c or "pulls/5/comments" in c for c in chamadas))
                self.assertIn("O agente não gerou um JSON de revisão válido", self.corpo())

    def test_campo_estrutural_invalido_e_ignorado_com_aviso(self):
        self.manifesto(partes=1)
        self.parte(1, {"resumo": "R.", "achados": [], "risk_level": "extreme",
                       "failure_modes": [{"what": "x"}] * 4})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("Campo `risk_level` inválido", self.corpo())
        self.assertIn("Campo `failure_modes` inválido", self.corpo())
        self.assertIn("- risk_level: não informado", self.corpo())

    def test_manifesto_ausente_ou_invalido_falha_sem_publicar(self):
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, chamadas = self.rodar()  # manifesto ainda não existe
        self.assertEqual(rc, 1)
        self.assertIn("O manifesto do diff está ausente ou inválido.", self.corpo())
        self.assertFalse(any("DELETE" in c for c in chamadas))

    def test_falha_na_consulta_do_resumo_nao_publica_nada(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10)]})
        rc, chamadas = self.rodar({"FAKE_FALHA_QUERY": "1"})
        self.assertEqual(rc, 1)
        self.assertTrue(self._sem_postagem(chamadas))

    def test_falha_no_delete_interrompe_sem_publicar(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10)]})
        rc, chamadas = self.rodar({"FAKE_FALHA_DELETE": "1", "FAKE_COMENTARIOS": "778\tgithub-actions[bot]"})
        self.assertEqual(rc, 1)
        self.assertFalse(any("pulls/5/comments" in c and "POST" in c for c in chamadas))
        self.assertFalse(any("issues/5/comments" in c and "POST" in c for c in chamadas))

    def test_falha_no_patch_do_resumo_nao_cria_duplicado(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, chamadas = self.rodar({"FAKE_RESUMO": resumo_do_bot(), "FAKE_FALHA_PATCH": "1"})
        self.assertEqual(rc, 1)
        self.assertEqual(sum("PATCH" in c for c in chamadas), 1)
        self.assertFalse(any("POST" in c and "issues/5/comments" in c for c in chamadas))

    def test_inline_rejeitado_pela_api_cai_no_corpo(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10, "FALHA da API")]})
        rc, _ = self.rodar({"FAKE_FALHA_INLINE": "1"})
        self.assertEqual(rc, 0)
        self.assertIn("fora do diff", self.corpo())
        self.assertIn("FALHA da API", self.corpo())

    def test_revisao_fora_do_temporario_e_recusada(self):
        outro = tempfile.mkdtemp()
        try:
            self.manifesto()
            self.parte(1, {"resumo": "R.", "achados": []})
            with mock.patch.dict(os.environ, {**self.env, "RUNNER_TEMP": outro}), \
                    mock.patch("sys.stdout"), mock.patch("sys.stderr"):
                rc = pr.main(["--revisoes", self.revisoes, "--manifesto", self.manifesto_arq,
                              "--valid-lines", self.linhas, "--repo", "o/r", "--pr", "5",
                              "--head-sha", "abc", "--modelo", "m"])
            self.assertEqual(rc, 1)
            chamadas = []
            if os.path.exists(self.log):
                with open(self.log, encoding="utf-8") as f:
                    chamadas = [" ".join(json.loads(l)) for l in f if l.strip()]
            self.assertFalse(any("DELETE" in c for c in chamadas))
            self.assertFalse(any("pulls/5/comments" in c and "POST" in c for c in chamadas))
        finally:
            shutil.rmtree(outro, ignore_errors=True)

    def test_linhas_validas_fora_do_temporario_sao_recusadas(self):
        outro = tempfile.mkdtemp()
        try:
            self.manifesto()
            self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10)]})
            fora = os.path.join(outro, "linhas.tsv")
            with open(fora, "w", encoding="utf-8") as f:
                f.write("app/a.py\t10\n")
            saida, erro = io.StringIO(), io.StringIO()
            with mock.patch.dict(os.environ, self.env), mock.patch("sys.stdout", saida), \
                    mock.patch("sys.stderr", erro):
                rc = pr.main(["--revisoes", self.revisoes, "--manifesto", self.manifesto_arq,
                              "--valid-lines", fora, "--repo", "o/r", "--pr", "5",
                              "--head-sha", "abc", "--modelo", "m"])
            self.assertEqual(rc, 1)
            self.assertIn("linhas válidas fora do diretório temporário permitido", saida.getvalue() + erro.getvalue())
            chamadas = []
            if os.path.exists(self.log):
                with open(self.log, encoding="utf-8") as f:
                    chamadas = [" ".join(json.loads(l)) for l in f if l.strip()]
            self.assertFalse(any(c.startswith("api repos/o/r/pulls") and ("POST" in c or "DELETE" in c)
                                 for c in chamadas), "nenhuma publicação inline")
            self.assertFalse(any("PATCH" in c or ("POST" in c and "issues/5/comments" in c) for c in chamadas))
        finally:
            shutil.rmtree(outro, ignore_errors=True)


class Seguranca(PublicarBase):
    def test_mencao_e_marcador_forjado_do_modelo_sao_neutralizados(self):
        self.manifesto()
        forjado = "<!-- pr-code-review-deepseek:estado=" + base64.b64encode(
            json.dumps(estado_com()).encode()).decode() + " -->"
        self.parte(1, {"resumo": f"Avise @fulano {forjado}", "achados": [
            self.achado("HIGH", "app/a.py", 10, "título @maria <!-- x -->", evidencia=f"e @joao {forjado}")]})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        corpo = self.corpo()
        self.assertNotIn("@fulano", corpo)
        self.assertNotIn("@maria", corpo)
        self.assertNotIn("@joao", corpo)
        self.assertEqual(corpo.count("<!-- pr-code-review-deepseek:estado="), 1, "só o marcador do bot")

    def test_filtro_do_resumo_so_aceita_comentario_do_bot(self):
        # O fake não aplica jq: o filtro é checado como texto. Comentário humano com o marcador fica de fora
        # porque o select exige o autor github-actions[bot] antes de ler o corpo.
        jq = pr.filtro_bot_resumo()
        self.assertIn('select((.user.login // "") == "github-actions[bot]")', jq)
        self.assertLess(jq.index("github-actions[bot]"), jq.index("@base64"))

    def test_estado_forjado_no_bot_com_formato_errado_e_ignorado_com_aviso(self):
        casos = [
            "%%%",
            base64.b64encode(b"{nao json").decode(),
            base64.b64encode(json.dumps({"versao": 2, "achados": []}).encode()).decode(),
            base64.b64encode(json.dumps({"versao": 1, "achados": [{"chave": "../x"}]}).encode()).decode(),
        ]
        for codigo in casos:
            with self.subTest(codigo=codigo[:20]):
                self.manifesto()
                self.parte(1, {"resumo": "R.", "achados": []})
                corpo = "<!-- pr-code-review-deepseek -->\n<!-- pr-code-review-deepseek:estado=" + codigo + " -->"
                fake = "777\t" + base64.b64encode(corpo.encode()).decode()
                rc, _ = self.rodar({"FAKE_RESUMO": fake})
                self.assertEqual(rc, 0)
                self.assertIn("Estado da revisão anterior", self.corpo())

    def test_estado_valido_com_resolvido_nao_e_reportado_de_novo(self):
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.parte(1, {"resumo": "R.", "achados": []})
        estado = estado_com(achado_estado("app/a.py", "velho", status="resolvido"))
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)})
        self.assertEqual(rc, 0)
        self.assertNotIn("Resolvidos desde a última revisão", self.corpo())


HEAD = "ab" * 20
HEAD_ANTERIOR = "cd" * 20


class Resolucao(PublicarBase):
    """M1: resolvido só com o arquivo alterado desde o head revisado anterior."""

    def test_sumiu_mas_arquivo_nao_mudou_fica_ainda_aberto(self):
        # Antes da correção, o achado ia para resolvidos só porque o arquivo foi revisado e o achado sumiu.
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas([])
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(achado_estado("app/a.py", "bug antigo")))})
        self.assertEqual(rc, 0)
        self.assertNotIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("Ainda abertos, fora do trecho revisado", self.corpo())
        self.assertIn("bug antigo", self.corpo())

    def test_sem_lista_de_mudancas_nao_resolve_e_avisa(self):
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas([], com_arquivo=False)
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(achado_estado("app/a.py", "bug antigo")))})
        self.assertEqual(rc, 0)
        self.assertNotIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("Sem a lista de arquivos alterados desde a revisão anterior", self.corpo())

    def test_head_revisado_e_guardado_quando_todas_as_partes_valem(self):
        self.manifesto(partes=1)
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        marcador = pr.RE_ESTADO.findall(self.corpo())[-1]
        estado, _ = pr.ler_estado("<!-- pr-code-review-deepseek -->\n<!-- pr-code-review-deepseek:estado="
                                  + marcador + " -->")
        assert estado is not None, "estado gravado tem que ser lido de volta"
        self.assertEqual(estado["head_revisado"], HEAD)

    def test_falha_parcial_mantem_o_head_anterior(self):
        self.manifesto(partes=2)
        self.parte(1, {"resumo": "R.", "achados": []})
        estado = {"versao": 1, "head_revisado": HEAD_ANTERIOR, "achados": []}
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)})
        self.assertEqual(rc, 0)
        marcador = pr.RE_ESTADO.findall(self.corpo())[-1]
        lido, _ = pr.ler_estado("<!-- pr-code-review-deepseek -->\n<!-- pr-code-review-deepseek:estado="
                                + marcador + " -->")
        assert lido is not None, "estado gravado tem que ser lido de volta"
        self.assertEqual(lido["head_revisado"], HEAD_ANTERIOR, "parte falhou: o head não pode andar")

    def test_head_invalido_no_estado_e_ignorado_com_aviso(self):
        self.manifesto(partes=1)
        self.parte(1, {"resumo": "R.", "achados": []})
        ruim = {"versao": 1, "head_revisado": "nao-e-sha", "achados": []}
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(ruim)})
        self.assertEqual(rc, 0)
        self.assertIn("Estado da revisão anterior com formato inválido", self.corpo())

    def test_ler_head_anterior_imprime_so_o_head(self):
        saida = io.StringIO()
        with mock.patch.dict(os.environ, {**self.env, "FAKE_RESUMO": resumo_do_bot(
                {"versao": 1, "head_revisado": HEAD_ANTERIOR, "achados": []})}), \
                mock.patch("sys.stdout", saida), mock.patch("sys.stderr", io.StringIO()):
            rc = pr.principal_ler_head("o/r", "5")
        self.assertEqual(rc, 0)
        self.assertEqual(saida.getvalue().strip(), HEAD_ANTERIOR)

    def test_ler_head_sem_estado_imprime_vazio(self):
        saida = io.StringIO()
        with mock.patch.dict(os.environ, self.env), mock.patch("sys.stdout", saida), \
                mock.patch("sys.stderr", io.StringIO()):
            rc = pr.principal_ler_head("o/r", "5")
        self.assertEqual(rc, 0)
        self.assertEqual(saida.getvalue().strip(), "")

    def test_ler_head_com_falha_de_api_sai_com_erro(self):
        saida = io.StringIO()
        with mock.patch.dict(os.environ, {**self.env, "FAKE_FALHA_QUERY": "1"}), mock.patch("sys.stdout", saida), \
                mock.patch("sys.stderr", io.StringIO()):
            rc = pr.principal_ler_head("o/r", "5")
        self.assertEqual(rc, 1)
        self.assertEqual(saida.getvalue().strip(), "")


class EstadoGravado(PublicarBase):
    """Título longo não pode gravar estado que a revisão seguinte descarta (validar_estado recusa > 200)."""

    def test_titulo_longo_grava_e_relê_o_estado_com_titulo_cortado_em_200(self):
        titulo = "t" * 250
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10, titulo)]})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        marcador = pr.RE_ESTADO.findall(self.corpo())[-1]
        lido, avisos = pr.ler_estado("<!-- pr-code-review-deepseek -->\n<!-- pr-code-review-deepseek:estado="
                                     + marcador + " -->")
        self.assertIsNotNone(lido, "estado com título longo tem que ser relido, não descartado")
        self.assertEqual(avisos, [])
        self.assertEqual(len(lido["achados"][0]["titulo"]), 200)
        self.assertEqual(lido["achados"][0]["chave"], pr.chave_de("app/a.py", titulo), "chave usa o título inteiro")

    def test_revisao_seguinte_le_o_estado_gravado_com_titulo_longo(self):
        titulo = "t" * 250
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10, titulo)]})
        self.rodar()
        lido, _ = pr.ler_estado("<!-- pr-code-review-deepseek -->\n<!-- pr-code-review-deepseek:estado="
                                + pr.RE_ESTADO.findall(self.corpo())[-1] + " -->")
        self.assertIsNotNone(lido)
        # Segunda revisão: o estado gravado volta como resumo anterior e tem que ser aceito, sem aviso de formato.
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(lido)})
        self.assertEqual(rc, 0)
        self.assertNotIn("Estado da revisão anterior com formato inválido", self.corpo())
        self.assertNotIn("Estado da revisão anterior ilegível", self.corpo())

    def test_arquivo_com_mais_de_300_caracteres_derruba_a_parte(self):
        self.manifesto(partes=1)
        self.parte(1, {"resumo": "R.", "achados": [
            {"severidade": "HIGH", "arquivo": "a" * 301, "linha": 10, "titulo": "t", "evidencia": "e"}]})
        rc, _ = self.rodar()
        self.assertEqual(rc, 1)
        self.assertIn("O agente não gerou um JSON de revisão válido", self.corpo())
        self.assertEqual(pr.erro_achado({"severidade": "HIGH", "arquivo": "a" * 301, "linha": 10,
                                         "titulo": "t", "evidencia": "e"}), "arquivo")

    def test_arquivo_de_300_caracteres_ainda_e_aceito(self):
        self.assertIsNone(pr.erro_achado({"severidade": "HIGH", "arquivo": "a" * 300, "linha": 10,
                                          "titulo": "t", "evidencia": "e"}))


class SanitizacaoEndToEnd(PublicarBase):
    """M2 e B2 no corpo publicado: o que o modelo escreve não vira link, imagem, HTML nem credencial."""

    def test_imagem_link_html_e_chave_no_resumo_sao_neutralizados(self):
        self.manifesto()
        # Credencial falsa de fixture (alfabeto), separada por concatenação por causa do gate de segredo.
        chave_falsa = "sk-" "ABCDEFGHIJKLMNOPQRSTUVWX"
        self.parte(1, {"resumo": "Veja ![x](http://evil.example/a.png) e [y](http://evil.example) "
                                 "<img src=x onerror=alert(1)> token " + chave_falsa,
                       "achados": []})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        corpo = self.corpo()
        self.assertNotIn("<img", corpo)
        self.assertNotIn(chave_falsa, corpo)
        self.assertIn("[redigido]", corpo)
        self.assertNotRegex(corpo, r"(?<!\\)!\[")
        self.assertNotRegex(corpo, r"(?<!\\)\]\(")


PAYLOAD = "[x](http://evil.example)"


class CaminhosDeTextoSaneados(PublicarBase):
    """B2: todo texto que vem do PR, do manifesto ou do estado chega ao comentário saneado. Um teste por caminho."""

    def assertSemLinkCru(self, corpo):
        self.assertNotIn("](http://evil.example)", corpo, "link do PR saiu sem escape")
        self.assertIn("evil.example", corpo, "o conteúdo continua visível, só sem virar link")

    def test_cobertura_nomes_de_arquivo_nao_revisado(self):
        self.manifesto(partes=1, nao=(PAYLOAD,))
        self.parte(1, {"resumo": "R.", "achados": []})
        self.rodar()
        self.assertSemLinkCru(self.corpo())

    def test_resolvido_titulo(self):
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas(["app/a.py"])
        self.parte(1, {"resumo": "R.", "achados": []})
        self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(achado_estado("app/a.py", PAYLOAD)))})
        self.assertIn("Resolvidos desde a última revisão", self.corpo())
        self.assertSemLinkCru(self.corpo())

    def test_ainda_aberto_nome_de_arquivo(self):
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.parte(1, {"resumo": "R.", "achados": []})
        self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(achado_estado(PAYLOAD, "bug"))) })
        self.assertIn("Ainda abertos", self.corpo())
        self.assertSemLinkCru(self.corpo())

    def test_fora_do_limite_arquivo_e_titulo(self):
        self.manifesto()
        achados = [self.achado("HIGH", "app/a.py", 10, f"alto {i}") for i in range(10)]
        achados.append(self.achado("MEDIUM", PAYLOAD, 3, PAYLOAD))
        self.parte(1, {"resumo": "R.", "achados": achados})
        self.rodar()
        self.assertEqual(self.corpo().count("### [MEDIUM]"), 1, "o 11º achado também sai")
        self.assertSemLinkCru(self.corpo())

    def test_achado_no_corpo_arquivo_titulo_evidencia(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", PAYLOAD, 3, PAYLOAD)]})
        self.rodar()
        self.assertSemLinkCru(self.corpo())

    def test_failure_modes_textos(self):
        self.manifesto()
        modo = {"what": PAYLOAD, "where": PAYLOAD, "trigger": PAYLOAD, "detected_by": PAYLOAD,
                "covered_in_this_pr": False}
        self.parte(1, {"resumo": "R.", "achados": [], "failure_modes": [modo]})
        self.rodar()
        self.assertSemLinkCru(self.corpo())

    def test_review_priority_files(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [], "review_priority_files": [PAYLOAD]})
        self.rodar()
        self.assertSemLinkCru(self.corpo())

    def test_key_issues_to_review(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [], "key_issues_to_review": [PAYLOAD]})
        self.rodar()
        self.assertSemLinkCru(self.corpo())

    def test_security_concerns(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [], "security_concerns": PAYLOAD})
        self.rodar()
        self.assertSemLinkCru(self.corpo())

    def test_resumo_do_modelo(self):
        self.manifesto()
        self.parte(1, {"resumo": PAYLOAD, "achados": []})
        self.rodar()
        self.assertSemLinkCru(self.corpo())

    def test_modelo_no_rodape(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": []})
        self.rodar(args_extra=None)  # modelo fixo no helper; o rodapé passa por sanear(modelo) no código
        self.assertIn("_Modelo: `deepseek-flash`", self.corpo())


class ManifestoTipos(PublicarBase):
    """M1: tipo errado no manifesto vira aviso e cai para o padrão. Só o número de partes derruba (sem ele não há JSON a esperar)."""

    def escrever_manifesto(self, dados):
        with open(self.manifesto_arq, "w", encoding="utf-8") as f:
            json.dump(dados, f)

    def base(self, **extra):
        dados = {"partes": 1, "total_linhas": 20, "linhas_revisadas": 18, "linhas_nao_revisadas": 2,
                 "arquivos_revisados": ["app/a.py"], "arquivos_nao_revisados": [], "vazio": False}
        dados.update(extra)
        self.escrever_manifesto(dados)
        self.parte(1, {"resumo": "R.", "achados": []})

    def test_total_linhas_texto_vira_aviso(self):
        self.base(total_linhas="vinte")
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("campo `total_linhas` com tipo inválido", self.corpo())

    def test_arquivos_revisados_nao_lista_vira_aviso(self):
        self.base(arquivos_revisados="app/a.py")
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("campo `arquivos_revisados` não é lista", self.corpo())

    def test_item_nao_texto_e_descartado_com_aviso(self):
        self.base(arquivos_nao_revisados=["app/z.py", 7, None])
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("2 item(ns) de `arquivos_nao_revisados` com tipo inválido", self.corpo())
        self.assertIn("app/z.py", self.corpo())

    def test_vazio_texto_vira_aviso_e_usa_derivado(self):
        self.base(vazio="sim")
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("campo `vazio` com tipo inválido", self.corpo())

    def test_partes_texto_derruba_com_aviso_claro(self):
        self.base(partes="um")
        rc, _ = self.rodar()
        self.assertEqual(rc, 1)
        self.assertIn("O manifesto do diff está ausente ou inválido.", self.corpo())


class Unitarios(unittest.TestCase):
    def test_sanear_bloqueia_imagem_link_autolink_e_html(self):
        import re as _re
        t = pr.sanear("![x](http://evil/a.png) [y](http://evil) <img src=x onerror=1> <https://evil.example> "
                      "https://e.example/x")
        self.assertNotRegex(t, r"(?<!\\)!\[")
        self.assertNotRegex(t, r"(?<!\\)\]\(")
        self.assertNotIn("<img", t)
        self.assertNotIn("<https", t)
        self.assertNotIn("://", t)
        self.assertIsNone(_re.search(r"(?<!\\)\[", t))

    def test_sanear_barra_antes_de_colchete_nao_vira_link(self):
        t = pr.sanear("\\[x](y)")
        self.assertNotRegex(t, r"(?<!\\)\]\(")
        self.assertIn("\\\\", t, "a barra do modelo é escapada antes do colchete")

    def test_sanear_redige_credenciais(self):
        # Credenciais falsas de fixture (alfabeto), separadas por concatenação por causa do gate de segredo.
        t = pr.sanear("sk-" "abcdefghijklmnopqrstu, Bearer abcdefghijklmnopqrstuv, " "ghp_" "abcdefghijklmnopqrstuvwxyz0123")
        self.assertEqual(t.count("[redigido]"), 3)
        self.assertNotIn("abcdefghijklmnop", t)

    def test_validar_estado_aceita_head_ausente_e_recusa_head_malformado(self):
        self.assertIsNotNone(pr.validar_estado({"versao": 1, "achados": []}))
        self.assertIsNone(pr.validar_estado({"versao": 1, "head_revisado": "x" * 40, "achados": []}))
        self.assertIsNone(pr.validar_estado({"versao": 1, "head_revisado": 123, "achados": []}))
    def test_validar_estado_recusa_formatos_fora_do_contrato(self):
        bom = estado_com(achado_estado("app/a.py", "t"))
        self.assertIsNotNone(pr.validar_estado(bom))
        self.assertIsNone(pr.validar_estado([]))
        self.assertIsNone(pr.validar_estado({"versao": 1, "achados": "x"}))
        ruim = estado_com(achado_estado("app/a.py", "t"))
        ruim["achados"][0]["status"] = "fechado"
        self.assertIsNone(pr.validar_estado(ruim))
        ruim = estado_com(achado_estado("app/a.py", "t"))
        ruim["achados"][0]["linha"] = True
        self.assertIsNone(pr.validar_estado(ruim))
        grande = estado_com(*[achado_estado("app/a.py", f"t{i}") for i in range(61)])
        self.assertIsNone(pr.validar_estado(grande))

    def test_chave_ignora_caixa_e_espacos_do_titulo(self):
        self.assertEqual(pr.chave_de("a.py", "Bug X"), pr.chave_de("a.py", "  bug x "))
        self.assertNotEqual(pr.chave_de("a.py", "Bug X"), pr.chave_de("b.py", "Bug X"))

    def test_sanear_neutraliza_mencao_comentario_e_cerca(self):
        texto = pr.sanear("@time <!-- x --> ```codigo```")
        self.assertNotIn("@time", texto)
        self.assertNotIn("<!--", texto)
        self.assertNotIn("-->", texto)
        self.assertNotIn("```", texto)

    def test_validar_parte_separa_campo_invalido_de_achado_invalido(self):
        limpa, avisos = pr.validar_parte({"resumo": "R.", "achados": [], "score": 101, "relevant_tests": "Maybe"})
        assert limpa is not None, "parte sem achados ruins tem que ser aceita"
        self.assertEqual(limpa["campos"], {})
        self.assertEqual(len(avisos), 2)
        limpa2, avisos2 = pr.validar_parte({"resumo": "R.", "achados": [{"severidade": "LOW"}]})
        self.assertIsNone(limpa2)
        self.assertIn("Achado 1 inválido", avisos2[0])

    def test_agregar_campos_sem_partes_nao_inventa_valor(self):
        self.assertEqual(pr.agregar_campos([], 1, 0), {})
        campos = pr.agregar_campos([{"score": 80}], 2, 1)
        self.assertEqual(campos["score"], 80)
        self.assertNotIn("risk_level", campos)


class LinhasValidas(unittest.TestCase):
    def extrair(self, diff):
        with tempfile.TemporaryDirectory() as d:
            origem = os.path.join(d, "diff")
            destino = os.path.join(d, "linhas.tsv")
            with open(origem, "wb") as f:
                f.write(diff)
            r = subprocess.run([sys.executable, os.path.join(os.path.dirname(lvd.__file__), "linhas_validas_diff.py"),
                                origem, destino], capture_output=True, env={**os.environ, "RUNNER_TEMP": d})
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(destino, "rb") as f:
                return f.read().splitlines()

    def test_cabecalhos_multiplos_hunks_e_caminho_citado(self):
        diff = (
            b'diff --git "a/a\\303\\247\\303\\243o.py" "b/a\\303\\247\\303\\243o.py"\n'
            b'--- "a/a\\303\\247\\303\\243o.py"\n'
            b'+++ "b/a\\303\\247\\303\\243o.py"\n'
            b'@@ -1,2 +1,2 @@\n contexto\n-antigo\n+novo\n'
            b'@@ -8,0 +10,2 @@\n+extra 1\n+extra 2\n'
            b'diff --git a/comum.py b/comum.py\n--- a/comum.py\n+++ b/comum.py\n@@ -1 +1 @@\n-a\n+b\n'
        )
        self.assertEqual(self.extrair(diff), ["ação.py\t2".encode(), "ação.py\t10".encode(),
                                              "ação.py\t11".encode(), b"comum.py\t1"])

    def test_remocao_sem_novo_nao_gera_linha(self):
        self.assertEqual(self.extrair(b'--- a/removido.py\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n'), [])


class WorkflowPublicacao(unittest.TestCase):
    def test_filtro_seleciona_apenas_bot_esperado(self):
        self.assertIn('select((.user.login // "") == "github-actions[bot]")', pr.filtro_bot(pr.MARCADOR_INLINE))
        self.assertIn('contains("' + pr.MARCADOR_INLINE + '")', pr.filtro_bot(pr.MARCADOR_INLINE))


if __name__ == "__main__":
    unittest.main()
