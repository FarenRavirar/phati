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

    def manifesto(self, partes=1, revisados=("app/a.py", "app/b.py"), nao=(), vazio=False, total=20, linhas_nao=2):
        dados = {"total_linhas": total, "partes": partes, "linhas_revisadas": total - linhas_nao,
                 "linhas_nao_revisadas": linhas_nao, "arquivos_revisados": list(revisados),
                 "arquivos_nao_revisados": list(nao), "vazio": vazio}
        with open(self.manifesto_arq, "w", encoding="utf-8") as f:
            json.dump(dados, f)

    def mudancas(self, arquivos, com_arquivo=True, por_head=None):
        """Escreve a lista de arquivos alterados desde o head revisado anterior (entrada do publicador).

        por_head: {sha: [arquivos]} alterados desde cada head guardado nos achados (campo `head` do estado).
        """
        dados = {"head_anterior": "cd" * 20, "arquivos_mudados": list(arquivos)}
        if por_head is not None:
            dados["por_head"] = por_head
        with open(self.mudancas_arq, "w", encoding="utf-8") as f:
            json.dump(dados, f)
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

    def estado_gravado(self):
        """Estado do último comentário publicado, lido de volta pelo mesmo leitor da revisão seguinte."""
        marcador = pr.RE_ESTADO.findall(self.corpo())[-1]
        estado, avisos = pr.ler_estado("<!-- pr-code-review-deepseek -->\n<!-- pr-code-review-deepseek:estado="
                                       + marcador + " -->")
        assert estado is not None, f"estado gravado não relido: {avisos}"
        return estado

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

    def test_approve_rebaixado_com_linha_nao_revisada_no_manifesto(self):
        self.manifesto(partes=1, linhas_nao=2)
        self.parte(1, {"resumo": "R.", "achados": [], "merge_recommendation": "approve"})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("- merge_recommendation: approve_with_changes", self.corpo())
        self.assertNotIn("- merge_recommendation: approve\n", self.corpo())

    def test_approve_rebaixado_com_arquivo_nao_revisado_no_manifesto(self):
        self.manifesto(partes=1, nao=("app/b.py",), linhas_nao=0)
        self.parte(1, {"resumo": "R.", "achados": [], "merge_recommendation": "approve"})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("- merge_recommendation: approve_with_changes", self.corpo())
        self.assertNotIn("- merge_recommendation: approve\n", self.corpo())

    def test_approve_mantido_com_cobertura_total_do_manifesto(self):
        # controle: sem linha nem arquivo fora da revisão, o approve de todas as partes continua approve
        self.manifesto(partes=1, linhas_nao=0)
        self.parte(1, {"resumo": "R.", "achados": [], "merge_recommendation": "approve"})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertIn("- merge_recommendation: approve\n", self.corpo() + "\n")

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
        # Manifesto e TSV ficam dentro da raiz; só o JSON da revisão vem de fora. Controle: o mesmo JSON dentro é aceito.
        outro = tempfile.mkdtemp()
        achado = self.achado("HIGH", "app/a.py", 10, "vindo de fora")
        try:
            self.manifesto()
            with open(os.path.join(outro, "review-parte-1.json"), "w", encoding="utf-8") as f:
                json.dump({"resumo": "R.", "achados": [achado]}, f)
            rc, chamadas = self.rodar(args_extra=["--revisoes", outro])
            self.assertEqual(rc, 1)
            self.assertIn("Parte 1: o agente não gerou um JSON de revisão válido.", self.corpo())
            self.assertNotIn("vindo de fora", self.corpo())
            self.assertFalse(any("pulls/5/comments" in c and "POST" in c for c in chamadas))
            self.parte(1, {"resumo": "R.", "achados": [achado]})
            rc, chamadas = self.rodar()
            self.assertEqual(rc, 0)
            self.assertTrue(any("pulls/5/comments" in c and "POST" in c for c in chamadas), "dentro da raiz é aceito")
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


def corpo_com_estado(obj):
    codigo = base64.b64encode(json.dumps(obj, ensure_ascii=False).encode("utf-8")).decode("ascii")
    return f"<!-- pr-code-review-deepseek -->\n<!-- pr-code-review-deepseek:estado={codigo} -->\n"


class RevertidoEHeadPorAchado(PublicarBase):
    """Achado de arquivo revertido à base; head por achado; head global que só anda com cobertura completa."""

    def test_arquivo_revertido_a_base_vira_resolvido(self):
        self.manifesto(partes=1, revisados=("app/a.py",))  # app/gone.py saiu do diff
        self.mudancas(["app/gone.py"])
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(achado_estado("app/gone.py", "bug revertido")))})
        self.assertEqual(rc, 0)
        self.assertIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("bug revertido", self.corpo())

    def test_arquivo_fora_do_diff_sem_mudanca_na_lista_continua_aberto(self):
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas(["app/a.py"])
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(achado_estado("app/gone.py", "sem mudança")))})
        self.assertEqual(rc, 0)
        self.assertNotIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("Ainda abertos, fora do trecho revisado", self.corpo())

    def test_achado_com_head_so_resolve_se_mudou_desde_o_proprio_head(self):
        head_achado = "ef" * 20
        self.manifesto(partes=1, revisados=("app/a.py",))
        # Global diz que mudou, mas desde o head do achado nada mudou: continua aberto.
        self.mudancas(["app/a.py"], por_head={head_achado: []})
        self.parte(1, {"resumo": "R.", "achados": []})
        estado = estado_com({**achado_estado("app/a.py", "bug antigo"), "head": head_achado})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)})
        self.assertEqual(rc, 0)
        self.assertNotIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("Ainda abertos, fora do trecho revisado", self.corpo())

    def test_achado_com_head_resolve_quando_mudou_desde_o_proprio_head(self):
        head_achado = "ef" * 20
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas([], por_head={head_achado: ["app/a.py"]})
        self.parte(1, {"resumo": "R.", "achados": []})
        estado = estado_com({**achado_estado("app/a.py", "bug antigo"), "head": head_achado})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)})
        self.assertEqual(rc, 0)
        self.assertIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("bug antigo", self.corpo())

    def test_achado_com_head_sem_lista_fica_aberto_com_aviso(self):
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas(["app/a.py"], por_head={})  # head do achado não foi alcançado: não dá para provar a mudança
        self.parte(1, {"resumo": "R.", "achados": []})
        estado = estado_com({**achado_estado("app/a.py", "bug antigo"), "head": "ef" * 20})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)})
        self.assertEqual(rc, 0)
        self.assertNotIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("Sem a lista de arquivos alterados desde a revisão anterior", self.corpo())

    def test_head_por_achado_novo_e_do_head_atual_e_mantido_preserva_o_seu(self):
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10, "bug novo")]})
        mantido = {**achado_estado("app/a.py", "bug mantido"), "head": "ef" * 20}
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(mantido))})
        self.assertEqual(rc, 0)
        por_titulo = {a["titulo"]: a for a in self.estado_gravado()["achados"]}
        self.assertEqual(por_titulo["bug novo"]["head"], HEAD)
        self.assertEqual(por_titulo["bug mantido"]["head"], "ef" * 20)

    def test_falha_parcial_com_arquivo_fora_da_revisao_nao_avanca_o_head(self):
        self.manifesto(partes=1, revisados=("app/a.py",), nao=("app/b.py",))
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot({"versao": 1, "head_revisado": HEAD_ANTERIOR, "achados": []})})
        self.assertEqual(rc, 0)
        self.assertEqual(self.estado_gravado()["head_revisado"], HEAD_ANTERIOR, "sobra do manifesto: head não anda")

    def test_cobertura_completa_avanca_o_head(self):
        self.manifesto(partes=1, revisados=("app/a.py",), nao=())
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot({"versao": 1, "head_revisado": HEAD_ANTERIOR, "achados": []})})
        self.assertEqual(rc, 0)
        self.assertEqual(self.estado_gravado()["head_revisado"], HEAD)

    def test_ler_head_imprime_o_global_e_os_heads_distintos_dos_achados(self):
        estado = estado_com(
            {**achado_estado("app/a.py", "um"), "head": "ef" * 20},
            {**achado_estado("app/a.py", "dois"), "head": "ef" * 20},
            {**achado_estado("app/b.py", "tres"), "head": "aa" * 20},
            achado_estado("app/b.py", "sem head"))
        estado["head_revisado"] = HEAD_ANTERIOR
        saida = io.StringIO()
        with mock.patch.dict(os.environ, {**self.env, "FAKE_RESUMO": resumo_do_bot(estado)}), \
                mock.patch("sys.stdout", saida), mock.patch("sys.stderr", io.StringIO()):
            rc = pr.principal_ler_head("o/r", "5")
        self.assertEqual(rc, 0)
        self.assertEqual(saida.getvalue().splitlines(), [HEAD_ANTERIOR, "ef" * 20, "aa" * 20])

    def test_head_invalido_em_item_do_estado_e_ignorado_com_aviso(self):
        self.manifesto(partes=1)
        self.parte(1, {"resumo": "R.", "achados": []})
        ruim = estado_com({**achado_estado("app/a.py", "bug"), "head": "nao-e-sha"})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(ruim)})
        self.assertEqual(rc, 0)
        self.assertIn("Estado da revisão anterior com formato inválido", self.corpo())


class ValidacaoDaLente(unittest.TestCase):
    def estado_com_lente(self, lente):
        obj = {"versao": 1, "head_revisado": None, "achados": [dict(achado_estado("app/a.py", "t"), lente=lente)]}
        return ("<!-- pr-code-review-deepseek -->\n<!-- pr-code-review-deepseek:estado="
                + base64.b64encode(json.dumps(obj).encode()).decode() + " -->")

    def test_lente_valida_e_lida_de_volta(self):
        estado, avisos = pr.ler_estado(self.estado_com_lente("bugs_regressao"))
        self.assertIsNotNone(estado, avisos)
        self.assertEqual(estado["achados"][0]["lente"], "bugs_regressao")

    def test_lente_retirada_ainda_e_lida(self):
        estado, avisos = pr.ler_estado(self.estado_com_lente("qualidade_performance"))
        self.assertIsNotNone(estado, avisos)
        self.assertEqual(estado["achados"][0]["lente"], "qualidade_performance")

    def test_lente_invalida_invalida_o_estado_inteiro_com_aviso(self):
        for lente in ["", 1, "x" * 41]:
            with self.subTest(lente=lente):
                estado, avisos = pr.ler_estado(self.estado_com_lente(lente))
                self.assertIsNone(estado)
                self.assertTrue(any("formato inválido" in aviso for aviso in avisos), avisos)


class LenteRetirada(PublicarBase):
    def test_achado_de_lente_retirada_fica_aberto_mesmo_com_arquivo_mudado(self):
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas(["app/a.py"])
        self.parte(1, {"resumo": "R.", "achados": []})
        antigo = dict(achado_estado("app/a.py", "achado da qualidade"), lente="qualidade_performance")
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(antigo))})
        self.assertEqual(rc, 0, self.stdout)
        self.assertNotIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("achado da qualidade", self.corpo())

    def test_achado_de_lente_atual_com_arquivo_mudado_ainda_resolve(self):
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas(["app/a.py"])
        self.parte(1, {"resumo": "R.", "achados": []})
        atual = dict(achado_estado("app/a.py", "achado de seguranca"), lente="seguranca_dados")
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(atual))})
        self.assertEqual(rc, 0, self.stdout)
        self.assertIn("Resolvidos desde a última revisão", self.corpo())


class ResolucaoDoEscopo(PublicarBase):
    """Achado sem lente atual não resolve (lente retirada ou versão antiga). O filtro de arquivos excluídos é do passo `mudancas` (testes node)."""
    LENTES_ATUAIS = "seguranca_dados,bugs_regressao"

    def escrever_lentes_vazias(self):
        for lente in ("seguranca_dados", "bugs_regressao"):
            with open(os.path.join(self.revisoes, f"review-parte-1-{lente}.json"), "w", encoding="utf-8") as f:
                json.dump({"resumo": f"R {lente}.", "achados": []}, f)

    def test_achado_sem_lente_com_lentes_atuais_nao_resolve(self):
        # Versão antiga gravava achado sem `lente`; a lente atual não o reavaliou, então fica aberto.
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas(["app/a.py"])
        self.escrever_lentes_vazias()
        antigo = achado_estado("app/a.py", "achado sem lente")
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(antigo))}, ["--lentes", self.LENTES_ATUAIS])
        self.assertEqual(rc, 0, self.stdout)
        self.assertNotIn("Resolvidos desde a última revisão", self.corpo())
        self.assertIn("achado sem lente", self.corpo())

    def test_achado_sem_lente_em_execucao_unica_ainda_resolve(self):
        # Regressão do legado: a execução `unica` (sem lentes) mantém a resolução dos achados sem lente.
        self.manifesto(partes=1, revisados=("app/a.py",))
        self.mudancas(["app/a.py"])
        self.parte(1, {"resumo": "R.", "achados": []})
        antigo = achado_estado("app/a.py", "achado legado")
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado_com(antigo))})
        self.assertEqual(rc, 0, self.stdout)
        self.assertIn("Resolvidos desde a última revisão", self.corpo())


class StatusDoArtefato(unittest.TestCase):
    def test_status_dentro_do_temporario_gera_aviso(self):
        with tempfile.TemporaryDirectory() as temp:
            with open(os.path.join(temp, "status.txt"), "w", encoding="utf-8") as f:
                f.write("parada por saldo ou cota após 1 de 9 chamadas\n")
            with mock.patch.dict(os.environ, {"RUNNER_TEMP": temp}):
                avisos = pr.avisos_status(temp)
        self.assertEqual(avisos, ["Revisão interrompida: parada por saldo ou cota após 1 de 9 chamadas."])

    def test_status_fora_do_temporario_nao_e_lido(self):
        # Entrada --revisoes apontando para fora do diretório temporário: nada é lido, nada vai ao resumo.
        with tempfile.TemporaryDirectory() as temp, tempfile.TemporaryDirectory() as fora:
            with open(os.path.join(fora, "status.txt"), "w", encoding="utf-8") as f:
                f.write("parada por saldo ou cota após 1 de 9 chamadas\n")
            with mock.patch.dict(os.environ, {"RUNNER_TEMP": temp}):
                avisos = pr.avisos_status(fora)
        self.assertEqual(avisos, [])


class ParadaPorSaldo(PublicarBase):
    def test_parada_no_status_do_artefato_sai_no_resumo_publicado(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": []})
        with open(os.path.join(self.revisoes, "status.txt"), "w", encoding="utf-8") as f:
            f.write("outcome=failure\nparada por saldo ou cota após 1 de 9 chamadas\n")
        rc, _ = self.rodar()
        self.assertEqual(rc, 0, self.stdout)
        self.assertIn("Revisão interrompida: parada por saldo ou cota após 1 de 9 chamadas.", self.corpo())

    def test_sem_parada_no_status_nao_ha_aviso(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": []})
        with open(os.path.join(self.revisoes, "status.txt"), "w", encoding="utf-8") as f:
            f.write("outcome=success\n")
        rc, _ = self.rodar()
        self.assertEqual(rc, 0, self.stdout)
        self.assertNotIn("Revisão interrompida", self.corpo())


class EstadoSemCredencial(PublicarBase):
    def test_credencial_no_titulo_nao_vai_ao_estado_publicado(self):
        chave = "sk-" + "x" * 24  # credencial sintética de fixture
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10, f"vazou {chave}")]})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertNotIn(chave, self.corpo(), "corpo visível sem a credencial")
        achado = self.estado_gravado()["achados"][0]
        self.assertNotIn(chave, achado["titulo"], "estado decodificado sem a credencial")
        self.assertIn("[redigido]", achado["titulo"])
        self.assertEqual(achado["chave"], pr.chave_de("app/a.py", f"vazou {chave}"), "chave usa o título original")


class FronteiraERedacao(PublicarBase):
    def test_prefixo_sk_dentro_de_nome_de_arquivo_nao_e_redigido(self):
        nome = "app/task-priority-scheduler.py"
        self.assertEqual(pr.redigir(nome), nome)
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", nome, 10, "t")]})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertEqual(self.estado_gravado()["achados"][0]["arquivo"], nome)

    def test_credencial_isolada_ainda_e_redigida(self):
        chave = "sk-" + "x" * 24
        self.assertEqual(pr.redigir(f"chave {chave} fim"), "chave [redigido] fim")

    def test_token_github_colado_depois_de_underscore_e_redigido(self):
        # Fronteira à esquerda só no sk-: gh[pousr]_ precedido de "_" ainda é token e tem que sair.
        token = "_ghp_" + "a" * 30 + "_"
        self.assertEqual(pr.redigir(token), "_[redigido]_")

    def test_prefixo_sk_dentro_de_nome_de_arquivo_nao_e_redigido_com_regras_novas(self):
        nome = "app/task-priority-scheduler.py"
        self.assertEqual(pr.redigir(nome), nome)

    def test_titulo_redigido_antes_de_truncar_nao_deixa_pedaco_da_chave(self):
        chave = "sk-" + "x" * 24
        titulo = "a" * 190 + " " + chave  # 215 caracteres: cortar em 200 antes deixaria "sk-xxxxxxx" sem redação
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10, titulo)]})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        gravado = self.estado_gravado()["achados"][0]["titulo"]
        self.assertNotIn("sk-", gravado)
        self.assertNotIn("xxx", gravado)
        self.assertEqual(len(gravado), 200)

    def test_por_head_que_nao_e_objeto_nao_estoura(self):
        for valor in (["x"], "texto", 7):
            with self.subTest(por_head=valor):
                with open(self.mudancas_arq, "w", encoding="utf-8") as f:
                    json.dump({"arquivos_mudados": ["app/a.py"], "por_head": valor}, f)
                with mock.patch.dict(os.environ, self.env):
                    globais, por_head = pr.carregar_mudancas(self.mudancas_arq)
                self.assertEqual(globais, {"app/a.py"})
                self.assertEqual(por_head, {})

    def test_lista_global_null_com_head_do_achado_resolve_sem_aviso(self):
        head = "ef" * 20
        self.manifesto(partes=1, revisados=("app/a.py",))
        with open(self.mudancas_arq, "w", encoding="utf-8") as f:
            json.dump({"head_anterior": None, "arquivos_mudados": None, "por_head": {head: ["app/a.py"]}}, f)
        self.parte(1, {"resumo": "R.", "achados": []})
        estado = estado_com({**achado_estado("app/a.py", "bug antigo"), "head": head})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)})
        self.assertEqual(rc, 0)
        self.assertIn("Resolvidos desde a última revisão", self.corpo())
        self.assertNotIn("Sem a lista de arquivos alterados", self.corpo())


class LimiteLinha(PublicarBase):
    def achado_em(self, linha):
        return {"severidade": "HIGH", "arquivo": "app/a.py", "linha": linha, "titulo": "t", "evidencia": "e"}

    def test_erro_achado_aceita_o_limite_e_recusa_o_primeiro_acima(self):
        self.assertIsNone(pr.erro_achado(self.achado_em(pr.LIMITE_LINHA)))
        self.assertEqual(pr.erro_achado(self.achado_em(pr.LIMITE_LINHA + 1)), "linha")

    def test_estado_relido_aceita_o_limite_e_recusa_o_primeiro_acima(self):
        dentro = estado_com(achado_estado("app/a.py", "no limite", linha=pr.LIMITE_LINHA))
        lido, avisos = pr.ler_estado(corpo_com_estado(dentro))
        self.assertEqual(avisos, [])
        self.assertEqual(lido["achados"][0]["linha"], pr.LIMITE_LINHA)
        acima = estado_com(achado_estado("app/a.py", "acima", linha=pr.LIMITE_LINHA + 1))
        lido, avisos = pr.ler_estado(corpo_com_estado(acima))
        self.assertIsNone(lido)
        self.assertIn("Estado da revisão anterior com formato inválido; ignorado.", avisos)

    def test_publicacao_grava_no_limite_e_derruba_a_parte_acima(self):
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": [self.achado_em_parte(pr.LIMITE_LINHA + 1)]})
        rc, _ = self.rodar()
        self.assertEqual(rc, 1)
        self.parte(1, {"resumo": "R.", "achados": [self.achado_em_parte(pr.LIMITE_LINHA)]})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        self.assertEqual(self.estado_gravado()["achados"][0]["linha"], pr.LIMITE_LINHA)

    def achado_em_parte(self, linha):
        return self.achado("HIGH", "app/a.py", linha, "t")


class OrcamentoEstado(PublicarBase):
    def test_duas_execucoes_com_mais_de_60_achados_mantem_todos(self):
        self.manifesto()
        achados = [self.achado("MEDIUM", "app/a.py", 10, f"achado {i:03d}") for i in range(70)]
        self.parte(1, {"resumo": "R.", "achados": achados})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        primeiro = self.estado_gravado()
        self.assertEqual(len(primeiro["achados"]), 70)
        self.assertNotIn("deixam de ser rastreados", self.corpo())
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": achados})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(primeiro)})
        self.assertEqual(rc, 0)
        self.assertEqual(len(self.estado_gravado()["achados"]), 70, "a segunda execução não pode perder achados")
        self.assertNotIn("Estado da revisão anterior com formato inválido", self.corpo())

    def test_estado_acima_do_orcamento_avisa_e_prioriza_a_severidade(self):
        self.manifesto()
        achados = [self.achado("MEDIUM", "app/a.py", 10, f"{i:03d} " + "t" * 60) for i in range(200)]
        achados.append(self.achado("CRITICAL", "app/a.py", 11, "critico final"))
        self.parte(1, {"resumo": "R.", "achados": achados})
        rc, _ = self.rodar()
        self.assertEqual(rc, 0)
        estado = self.estado_gravado()
        gravados = len(estado["achados"])
        self.assertGreater(gravados, 60, "o teto antigo de 60 não existe mais")
        self.assertLess(gravados, 201)
        self.assertIn(f"{201 - gravados} achado(s) não couberam no estado e deixam de ser rastreados", self.corpo())
        self.assertIn("critico final", [a["titulo"] for a in estado["achados"]], "severidade mais alta fica")
        marcador = pr.RE_ESTADO.findall(self.corpo())[-1]
        self.assertLessEqual(len(marcador), pr.LIMITE_ESTADO_CODIFICADO)
        self.assertIn("critico final", self.corpo())

    def test_segunda_execucao_le_o_estado_cheio_sem_recusar(self):
        self.manifesto()
        achados = [self.achado("MEDIUM", "app/a.py", 10, f"{i:03d} " + "t" * 60) for i in range(200)]
        self.parte(1, {"resumo": "R.", "achados": achados})
        self.rodar()
        cheio = self.estado_gravado()
        self.manifesto()
        self.parte(1, {"resumo": "R.", "achados": []})
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(cheio)})
        self.assertEqual(rc, 0)
        self.assertNotIn("Estado da revisão anterior com formato inválido", self.corpo())


class LentesDuasChamadas(PublicarBase):
    LENTES = ["seguranca_dados", "bugs_regressao"]

    def escrever_lente(self, lente):
        with open(os.path.join(self.revisoes, f"review-parte-1-{lente}.json"), "w", encoding="utf-8") as f:
            json.dump({"resumo": f"R {lente}.", "achados": [self.achado("HIGH", "app/a.py", 10, f"achado {lente}")]}, f)

    def test_duas_lentes_sao_publicadas_e_o_head_avanca(self):
        self.manifesto(partes=1)
        for lente in self.LENTES:
            self.escrever_lente(lente)
        rc, _ = self.rodar(args_extra=["--lentes", ",".join(self.LENTES)])
        self.assertEqual(rc, 0)
        for lente in self.LENTES:
            self.assertIn(f"achado {lente}", self.corpo())
            self.assertIn(f"lente `{lente}`", self.corpo())
        self.assertEqual(self.estado_gravado()["head_revisado"], HEAD)

    def test_sem_o_arquivo_de_uma_lente_a_outra_sai_e_o_head_nao_avanca(self):
        self.manifesto(partes=1)
        self.escrever_lente("seguranca_dados")
        estado = {"versao": 1, "head_revisado": HEAD_ANTERIOR, "achados": []}
        rc, _ = self.rodar({"FAKE_RESUMO": resumo_do_bot(estado)}, args_extra=["--lentes", ",".join(self.LENTES)])
        self.assertEqual(rc, 0)
        self.assertIn("achado seguranca_dados", self.corpo())
        self.assertIn("Parte 1, lente bugs_regressao: o agente não gerou um JSON", self.corpo())
        self.assertEqual(self.estado_gravado()["head_revisado"], HEAD_ANTERIOR)

    def test_estado_gravado_guarda_a_lente_de_cada_achado(self):
        self.manifesto(partes=1)
        for lente in self.LENTES:
            self.escrever_lente(lente)
        rc, _ = self.rodar(args_extra=["--lentes", ",".join(self.LENTES)])
        self.assertEqual(rc, 0, self.stdout)
        achados = {e["titulo"]: e.get("lente") for e in self.estado_gravado()["achados"]}
        self.assertEqual(achados, {f"achado {lente}": lente for lente in self.LENTES})

    def test_lente_retirada_e_recusada_pelo_publicador(self):
        self.manifesto(partes=1)
        rc, _ = self.rodar(args_extra=["--lentes", "seguranca_dados,qualidade_performance,bugs_regressao"])
        self.assertEqual(rc, 1)
        self.assertIn("lentes inválidas", self.stdout)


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
        # Teto de itens do estado ao ler: 500 passam, 501 são recusados (o antigo teto de 60 não existe mais).
        no_teto = estado_com(*[achado_estado("app/a.py", f"t{i}") for i in range(pr.LIMITE_ITENS_ESTADO)])
        self.assertIsNotNone(pr.validar_estado(no_teto))
        acima = estado_com(*[achado_estado("app/a.py", f"t{i}") for i in range(pr.LIMITE_ITENS_ESTADO + 1)])
        self.assertIsNone(pr.validar_estado(acima))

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
