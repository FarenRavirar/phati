"""Testes de publicar_revisao.py com um gh substituto (sem rede, sem API).

Rodar: python3 -m unittest discover -s .github/scripts -p 'test_*.py'
"""

import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import linhas_validas_diff as lvd
import montar_diff as md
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
if "--paginate" in args:
    if os.environ.get("FAKE_FALHA_QUERY") == "1" or (
        os.environ.get("FAKE_FALHA_QUERY_RESUMO") == "1" and any("/issues/" in a for a in args)
    ):
        print("HTTP 500", file=sys.stderr)
        sys.exit(1)
    print(os.environ.get("FAKE_COMENTARIOS", "777\\tgithub-actions[bot]\\n778\\tgithub-actions[bot]"))
    sys.exit(0)
if "--paginate" not in args and "DELETE" in args and os.environ.get("FAKE_FALHA_DELETE") == "1":
    print("HTTP 404", file=sys.stderr)
    sys.exit(1)
if "POST" in args and os.environ.get("FAKE_FALHA_POST") == "1":
    print("HTTP 422", file=sys.stderr)
    sys.exit(1)
if "PATCH" in args and os.environ.get("FAKE_FALHA_PATCH") == "1":
    print("HTTP 500", file=sys.stderr)
    sys.exit(1)
if "POST" in args and any("FALHA" in a for a in args):
    print("HTTP 422", file=sys.stderr)
    sys.exit(1)
print("{}")
sys.exit(0)
"""


class PublicarRevisao(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.gh = os.path.join(self.dir, "gh")
        with open(self.gh, "w", encoding="utf-8") as f:
            f.write(FAKE_GH)
        os.chmod(self.gh, os.stat(self.gh).st_mode | stat.S_IEXEC)
        self.log = os.path.join(self.dir, "log.jsonl")
        self.body_log = os.path.join(self.dir, "body.jsonl")
        if os.path.exists(self.body_log):
            os.unlink(self.body_log)
        self.linhas = os.path.join(self.dir, "linhas.tsv")
        with open(self.linhas, "w", encoding="utf-8") as f:
            f.write("app/a.py\t10\napp/a.py\t11\n")
        self.review = os.path.join(self.dir, "review.json")
        self.env = {"GH_BIN": self.gh, "GH_LOG": self.log, "GH_BODY_LOG": self.body_log, "RUNNER_TEMP": self.dir}

    def rodar(self, outcome="success", corpo_review=None, texto=None, **extras):
        if texto is not None:
            with open(self.review, "w", encoding="utf-8") as f:
                f.write(texto)
        elif corpo_review is not None:
            with open(self.review, "w", encoding="utf-8") as f:
                json.dump(corpo_review, f)
        args = ["--review", self.review, "--valid-lines", self.linhas, "--repo", "o/r",
                "--pr", "5", "--head-sha", "abc123", "--claude-outcome", outcome, "--modelo", "deepseek-flash"]
        ambiente = {**self.env, **extras}
        with mock.patch.dict(os.environ, ambiente), mock.patch("sys.stdout"), mock.patch("sys.stderr"):
            rc = pr.main(args)
        chamadas = []
        if os.path.exists(self.log):
            with open(self.log, encoding="utf-8") as f:
                chamadas = [json.loads(l) for l in f if l.strip()]
        self.corpos = []
        if os.path.exists(self.body_log):
            with open(self.body_log, encoding="utf-8") as f:
                self.corpos = [json.loads(l) for l in f if l.strip()]
        return rc, chamadas

    def corpo_resumo(self):
        return "\n".join(item["body"] for item in self.corpos)

    def achado(self, sev, arq, linha, titulo="problema"):
        return {"severidade": sev, "arquivo": arq, "linha": linha, "titulo": titulo,
                "evidencia": "trecho", "impacto": "perda de dado"}

    def test_falha_do_agente_publica_aviso_e_falha(self):
        rc, chamadas = self.rodar(outcome="failure")
        self.assertEqual(rc, 1)
        self.assertTrue(any("POST" in c or "PATCH" in c for c in chamadas))
        self.assertFalse(any("pulls/5/comments" in " ".join(c) for c in chamadas))
        self.assertIn("Revisão automática não concluída", self.corpo_resumo())
        self.assertIn("`failure`", self.corpo_resumo())

    def test_json_invalido_publica_aviso_e_falha(self):
        rc, chamadas = self.rodar(texto="{não é json")
        self.assertEqual(rc, 1)
        self.assertFalse(any("DELETE" in " ".join(c) for c in chamadas))
        self.assertFalse(any("pulls/5/comments" in " ".join(c) for c in chamadas))
        self.assertIn("O agente não gerou um JSON de revisão válido.", self.corpo_resumo())

    def test_caminho_feliz_inline_so_em_linha_do_diff_e_limite_de_oito(self):
        achados = [self.achado("CRITICAL", "app/a.py", 10, "ok inline")]
        achados.append(self.achado("HIGH", "app/z.py", 99, "fora do diff"))
        achados += [self.achado("MEDIUM", "app/a.py", 11, f"m{i}") for i in range(8)]
        rc, chamadas = self.rodar(corpo_review={"resumo": "Resumo.", "achados": achados})
        self.assertEqual(rc, 0)
        texto = [" ".join(c) for c in chamadas]
        inline = [c for c in texto if "repos/o/r/pulls/5/comments" in c and "POST" in c and "issues" not in c]
        # 8 escolhidos: CRITICAL linha 10 + HIGH fora do diff + 6 MEDIUM linha 11 (no diff).
        self.assertEqual(len(inline), 7, "só linhas do diff viram inline; HIGH fora do diff fica no corpo")
        self.assertIn("line=10", inline[0])
        self.assertIn("side=RIGHT", inline[0])
        self.assertIn("commit_id=abc123", inline[0])
        self.assertFalse(any("line=99" in c for c in inline))
        self.assertEqual(sum("DELETE" in c for c in texto), 2, "apaga inline antigos")
        self.assertTrue(any("PATCH" in c or ("POST" in c and "issues/5/comments" in c) for c in texto))
        self.assertIn("Mostrados 8 de 10 achados", self.corpo_resumo())
        self.assertIn("fora do diff", self.corpo_resumo())

    def test_inline_rejeitado_pela_api_cai_no_corpo(self):
        achados = [self.achado("HIGH", "app/a.py", 10, "FALHA da API")]
        rc, chamadas = self.rodar(corpo_review={"resumo": "R.", "achados": achados})
        self.assertEqual(rc, 0)
        self.assertEqual(sum("pulls/5/comments" in " ".join(c) and "POST" in c for c in chamadas), 1)
        resumo = self.corpo_resumo()
        self.assertIn("FALHA da API", resumo)
        self.assertIn("fora do diff", resumo)
        self.assertIn("Evidência: trecho", resumo)

    def test_sem_achados_registra_ausencia_de_problema(self):
        rc, chamadas = self.rodar(corpo_review={"resumo": "Tudo certo.", "achados": []})
        self.assertEqual(rc, 0)
        self.assertFalse(any("pulls/5/comments" in " ".join(c) and "POST" in c for c in chamadas))
        self.assertIn("Sem problemas reais no escopo revisado.", self.corpo_resumo())

    def test_achado_com_tipo_errado_invalida_json_sem_apagar(self):
        achados = [{"severidade": "HIGH", "arquivo": "app/a.py", "linha": "10", "titulo": "t",
                    "evidencia": "e"}]
        rc, chamadas = self.rodar(corpo_review={"resumo": "R.", "achados": achados})
        self.assertEqual(rc, 1)
        texto = [" ".join(c) for c in chamadas]
        self.assertFalse(any("DELETE" in c or "pulls/5/comments" in c for c in texto))
        self.assertIn("O agente não gerou um JSON de revisão válido.", self.corpo_resumo())

    def test_campos_invalidos_invalidam_antes_de_apagar_inline(self):
        invalidos = [
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 10},
            {"severidade": [], "arquivo": "app/a.py", "linha": 10, "titulo": "t", "evidencia": "e"},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": True, "titulo": "t", "evidencia": "e"},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 0, "titulo": "t", "evidencia": "e"},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 10, "titulo": "", "evidencia": "e"},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 10, "titulo": "t", "evidencia": 1},
            {"severidade": "HIGH", "arquivo": "app/a.py", "linha": 10, "titulo": "t", "evidencia": "e", "impacto": []},
        ]
        for item in invalidos:
            with self.subTest(item=item):
                if os.path.exists(self.log):
                    os.unlink(self.log)
                if os.path.exists(self.body_log):
                    os.unlink(self.body_log)
                rc, chamadas = self.rodar(corpo_review={"resumo": "R.", "achados": [item, self.achado("HIGH", "app/a.py", 10, "válido")]})
                self.assertEqual(rc, 1)
                texto = [" ".join(c) for c in chamadas]
                self.assertFalse(any("DELETE" in c or "pulls/5/comments" in c for c in texto))
                self.assertIn("O agente não gerou um JSON de revisão válido.", self.corpo_resumo())

    def test_so_comenta_e_apaga_do_bot_esperado(self):
        rc, chamadas = self.rodar(
            corpo_review={"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10)]},
            FAKE_COMENTARIOS="777\tgithub-actions[bot]\n778\tpessoa\n779\toutro-bot[bot]",
        )
        self.assertEqual(rc, 0)
        texto = [" ".join(c) for c in chamadas]
        deletes = [c for c in texto if "DELETE" in c]
        self.assertEqual(len(deletes), 1)
        self.assertIn("comments/777", deletes[0])
        self.assertFalse(any("comments/778" in c or "comments/779" in c for c in texto))

    def test_comentario_humano_com_marcador_nao_recebe_patch(self):
        rc, chamadas = self.rodar(
            corpo_review={"resumo": "R.", "achados": []},
            FAKE_COMENTARIOS="778\tpessoa\n",
        )
        self.assertEqual(rc, 0)
        texto = [" ".join(c) for c in chamadas]
        self.assertFalse(any("PATCH" in c for c in texto))
        self.assertFalse(any("comments/778" in c for c in texto))
        self.assertTrue(any("POST" in c and "issues/5/comments" in c for c in texto))

    def test_falha_na_consulta_interrompe_sem_publicar(self):
        rc, chamadas = self.rodar(
            corpo_review={"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10)]},
            FAKE_FALHA_QUERY="1",
        )
        self.assertEqual(rc, 1)
        texto = [" ".join(c) for c in chamadas]
        self.assertFalse(any("DELETE" in c or "POST" in c or "PATCH" in c for c in texto))

    def test_falha_no_delete_interrompe_sem_publicar(self):
        rc, chamadas = self.rodar(
            corpo_review={"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10)]},
            FAKE_FALHA_DELETE="1",
        )
        self.assertEqual(rc, 1)
        texto = [" ".join(c) for c in chamadas]
        self.assertFalse(any("pulls/5/comments" in c and "POST" in c for c in texto))
        self.assertFalse(any("issues/5/comments" in c or "issues/comments" in c for c in texto))

    def test_falha_no_patch_nao_cria_resumo_duplicado(self):
        rc, chamadas = self.rodar(
            corpo_review={"resumo": "R.", "achados": []},
            FAKE_FALHA_PATCH="1",
        )
        self.assertEqual(rc, 1)
        texto = [" ".join(c) for c in chamadas]
        self.assertEqual(sum("PATCH" in c for c in texto), 1)
        self.assertFalse(any("POST" in c and "issues/5/comments" in c for c in texto))

    def test_falha_no_aviso_ainda_retorna_erro(self):
        rc, chamadas = self.rodar(outcome="failure", FAKE_FALHA_PATCH="1")
        self.assertEqual(rc, 1)
        self.assertTrue(any("PATCH" in c for c in chamadas))

    def test_falha_na_consulta_do_resumo_depois_de_apagar_nao_cria_outro_post(self):
        rc, chamadas = self.rodar(
            corpo_review={"resumo": "R.", "achados": []},
            FAKE_FALHA_QUERY_RESUMO="1",
        )
        self.assertEqual(rc, 1)
        texto = [" ".join(c) for c in chamadas]
        self.assertTrue(any("DELETE" in c for c in texto))
        self.assertFalse(any("POST" in c and "issues/5/comments" in c for c in texto))

    def test_revisao_fora_do_diretorio_temporario_e_recusada(self):
        outro = tempfile.mkdtemp()
        try:
            with open(self.review, "w", encoding="utf-8") as f:
                json.dump({"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10)]}, f)
            args = ["--review", self.review, "--valid-lines", self.linhas, "--repo", "o/r",
                    "--pr", "5", "--head-sha", "abc123", "--claude-outcome", "success", "--modelo", "m"]
            with mock.patch.dict(os.environ, {**self.env, "RUNNER_TEMP": outro}), \
                    mock.patch("sys.stdout"), mock.patch("sys.stderr"):
                rc = pr.main(args)
            with open(self.log, encoding="utf-8") as f:
                chamadas = [json.loads(l) for l in f if l.strip()]
            self.assertEqual(rc, 1)
            texto = [" ".join(c) for c in chamadas]
            self.assertFalse(any("DELETE" in c for c in texto))
            self.assertFalse(any("pulls/5/comments" in c and "POST" in c for c in texto))
        finally:
            import shutil
            shutil.rmtree(outro)

    def test_linhas_validas_fora_do_diretorio_temporario_sao_recusadas(self):
        outro = tempfile.mkdtemp()
        try:
            with open(self.review, "w", encoding="utf-8") as f:
                json.dump({"resumo": "R.", "achados": [self.achado("HIGH", "app/a.py", 10)]}, f)
            linhas_fora = os.path.join(outro, "linhas.tsv")
            with open(linhas_fora, "w", encoding="utf-8") as f:
                f.write("app/a.py\t10\n")
            args = ["--review", self.review, "--valid-lines", linhas_fora, "--repo", "o/r",
                    "--pr", "5", "--head-sha", "abc123", "--claude-outcome", "success", "--modelo", "m"]
            saida = io.StringIO()
            erro = io.StringIO()
            with mock.patch.dict(os.environ, self.env), mock.patch("sys.stdout", saida), mock.patch("sys.stderr", erro):
                rc = pr.main(args)
            self.assertEqual(rc, 1)
            self.assertIn("linhas válidas fora do diretório temporário permitido", saida.getvalue() + erro.getvalue())
            chamadas = []
            if os.path.exists(self.log):
                with open(self.log, encoding="utf-8") as f:
                    chamadas = [json.loads(l) for l in f if l.strip()]
            self.assertEqual(chamadas, [], "nenhuma chamada de publicação deveria ocorrer")
        finally:
            import shutil
            shutil.rmtree(outro)


class MontagemDoDiff(unittest.TestCase):
    AQUI = os.path.dirname(os.path.abspath(__file__))

    def linhas(self, diff):
        with tempfile.TemporaryDirectory() as d:
            origem = os.path.join(d, "diff")
            destino = os.path.join(d, "linhas.tsv")
            with open(origem, "wb") as f:
                f.write(diff)
            r = subprocess.run(
                [sys.executable, os.path.join(self.AQUI, "linhas_validas_diff.py"), origem, destino],
                capture_output=True,
                env={**os.environ, "RUNNER_TEMP": d},
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(destino, "rb") as f:
                return f.read().splitlines()

    def test_cabecalhos_multiplos_hunks_e_caminho_citado(self):
        diff = (
            b'diff --git "a/a\\303\\247\\303\\243o.py" "b/a\\303\\247\\303\\243o.py"\n'
            b'--- "a/a\\303\\247\\303\\243o.py"\n'
            b'+++ "b/a\\303\\247\\303\\243o.py"\n'
            b'@@ -1,2 +1,2 @@\n'
            b' contexto\n'
            b'-antigo\n'
            b'+novo\n'
            b'@@ -8,0 +10,2 @@\n'
            b'+extra 1\n'
            b'+extra 2\n'
            b'diff --git a/comum.py b/comum.py\n'
            b'--- a/comum.py\n'
            b'+++ b/comum.py\n'
            b'@@ -1 +1 @@\n'
            b'-a\n'
            b'+b\n'
        )
        self.assertEqual(self.linhas(diff), ["ação.py\t2".encode(), "ação.py\t10".encode(), "ação.py\t11".encode(), b"comum.py\t1"])

    def test_remocao_sem_novo_nao_gera_linha(self):
        diff = b'--- a/removido.py\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n'
        self.assertEqual(self.linhas(diff), [])

    def test_limite_de_quatro_mil_linhas_trunca_e_avisa(self):
        linhas = b"".join(f"linha {i}\n".encode() for i in range(4005))
        truncado, total, truncou = md.montar(linhas)
        self.assertEqual(total, 4005)
        self.assertTrue(truncou)
        self.assertTrue(truncado.endswith(b"\n[diff truncado pelo workflow: mostradas 4000 de 4005 linhas]\n"))
        self.assertEqual(truncado.count(b"\n"), 4000 + 2)
        self.assertEqual(md.montar(b"curto\n"), (b"curto\n", 1, False))

    def test_cli_recusa_caminho_fora_do_diretorio_temporario(self):
        with tempfile.TemporaryDirectory() as d:
            fora = tempfile.mkdtemp()
            try:
                origem_fora = os.path.join(fora, "fora.diff")
                destino = os.path.join(d, "saida")
                with open(origem_fora, "wb") as f:
                    f.write(b"diff\n")
                env = {**os.environ, "RUNNER_TEMP": d}
                r = subprocess.run(
                    [sys.executable, os.path.join(self.AQUI, "linhas_validas_diff.py"), origem_fora, destino],
                    capture_output=True,
                    env=env,
                )
                self.assertEqual(r.returncode, 2)
                self.assertIn("fora do diretório temporário permitido", r.stderr.decode())
                r2 = subprocess.run(
                    [sys.executable, os.path.join(self.AQUI, "montar_diff.py"), origem_fora, destino],
                    capture_output=True,
                    env=env,
                )
                self.assertEqual(r2.returncode, 2)
                self.assertIn("fora do diretório temporário permitido", r2.stderr.decode())
                self.assertFalse(os.path.exists(destino))
            finally:
                import shutil
                shutil.rmtree(fora)

    def test_cli_montar_diff_respeita_limite_e_nao_trunca_abaixo_dele(self):
        with tempfile.TemporaryDirectory() as d:
            origem = os.path.join(d, "completo.diff")
            saida = os.path.join(d, "pr.diff")
            with open(origem, "wb") as f:
                f.write(b"a\nb\nc\n")
            env = {**os.environ, "RUNNER_TEMP": d}
            r = subprocess.run(
                [sys.executable, os.path.join(self.AQUI, "montar_diff.py"), origem, saida, "2"],
                capture_output=True,
                env=env,
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn(b"::warning::Diff com 3 linhas", r.stdout)
            with open(saida, "rb") as f:
                self.assertEqual(f.read(), b"a\nb\n\n[diff truncado pelo workflow: mostradas 2 de 3 linhas]\n")
            r2 = subprocess.run(
                [sys.executable, os.path.join(self.AQUI, "montar_diff.py"), origem, saida, "5"],
                capture_output=True,
                env=env,
            )
            self.assertEqual(r2.returncode, 0, r2.stderr)
            self.assertNotIn(b"::warning::", r2.stdout)
            with open(saida, "rb") as f:
                self.assertEqual(f.read(), b"a\nb\nc\n")


class WorkflowPublicacao(unittest.TestCase):
    def test_workflow_publica_so_com_script_da_base(self):
        caminho = os.path.join(os.path.dirname(__file__), "..", "workflows", "pr-code-review.yml")
        with open(caminho, encoding="utf-8") as f:
            texto = f.read()
        self.assertIn('git cat-file -e "$BASE_SHA:.github/scripts/publicar_revisao.py"', texto)
        self.assertIn('git show "$BASE_SHA:.github/scripts/publicar_revisao.py"', texto)
        self.assertIn("publicação pulada", texto)
        self.assertNotIn("cp .github/scripts/publicar_revisao.py", texto)
        self.assertNotIn("elif [ -f .github/scripts/publicar_revisao.py ]", texto)
        self.assertNotIn("issues: write", texto)
        self.assertIn("linhas_validas_diff.py", texto)
        self.assertIn("montar_diff.py", texto)
        self.assertIn("--ignore-scripts", texto)
        self.assertIn("install.cjs", texto)

    def test_filtro_seleciona_apenas_bot_esperado(self):
        self.assertIn('select((.user.login // "") == "github-actions[bot]")', pr.filtro_bot(pr.MARCADOR))
        self.assertIn('contains("' + pr.MARCADOR_INLINE + '")', pr.filtro_bot(pr.MARCADOR_INLINE))


if __name__ == "__main__":
    unittest.main()
