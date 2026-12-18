"""Testes de publicar_revisao.py com um gh substituto (sem rede, sem API).

Rodar: python3 -m unittest discover -s .github/scripts -p 'test_*.py'
"""

import json
import os
import stat
import tempfile
import unittest
from unittest import mock

import publicar_revisao as pr

FAKE_GH = """#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["GH_LOG"], "a", encoding="utf-8") as f:
    f.write(json.dumps(args) + "\\n")
if "--paginate" in args:
    print(os.environ.get("FAKE_IDS", ""))
    sys.exit(0)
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
        self.linhas = os.path.join(self.dir, "linhas.tsv")
        with open(self.linhas, "w", encoding="utf-8") as f:
            f.write("app/a.py\t10\napp/a.py\t11\n")
        self.review = os.path.join(self.dir, "review.json")
        self.env = {"GH_BIN": self.gh, "GH_LOG": self.log, "FAKE_IDS": "777\n778"}

    def rodar(self, outcome="success", corpo_review=None, texto=None):
        if texto is not None:
            with open(self.review, "w", encoding="utf-8") as f:
                f.write(texto)
        elif corpo_review is not None:
            with open(self.review, "w", encoding="utf-8") as f:
                json.dump(corpo_review, f)
        args = ["--review", self.review, "--valid-lines", self.linhas, "--repo", "o/r",
                "--pr", "5", "--head-sha", "abc123", "--claude-outcome", outcome, "--modelo", "deepseek-flash"]
        with mock.patch.dict(os.environ, self.env), mock.patch("sys.stdout"), mock.patch("sys.stderr"):
            rc = pr.main(args)
        chamadas = []
        if os.path.exists(self.log):
            with open(self.log, encoding="utf-8") as f:
                chamadas = [json.loads(l) for l in f if l.strip()]
        return rc, chamadas

    def achado(self, sev, arq, linha, titulo="problema"):
        return {"severidade": sev, "arquivo": arq, "linha": linha, "titulo": titulo,
                "evidencia": "trecho", "impacto": "perda de dado"}

    def test_falha_do_agente_publica_aviso_e_falha(self):
        rc, chamadas = self.rodar(outcome="failure")
        self.assertEqual(rc, 1)
        self.assertTrue(any("POST" in c or "PATCH" in c for c in chamadas))
        self.assertFalse(any("pulls/5/comments" in " ".join(c) for c in chamadas))

    def test_json_invalido_publica_aviso_e_falha(self):
        rc, chamadas = self.rodar(texto="{não é json")
        self.assertEqual(rc, 1)
        self.assertFalse(any("pulls/5/comments" in " ".join(c) for c in chamadas))

    def test_caminho_feliz_inline_so_em_linha_do_diff_e_limite_de_oito(self):
        achados = [self.achado("CRITICAL", "app/a.py", 10, "ok inline")]
        achados.append(self.achado("HIGH", "app/z.py", 99, "fora do diff"))
        achados.append(self.achado("LOW", "app/a.py", 10, "severidade inválida"))
        achados += [self.achado("MEDIUM", "app/a.py", 11, f"m{i}") for i in range(8)]
        rc, chamadas = self.rodar(corpo_review={"resumo": "Resumo.", "achados": achados})
        self.assertEqual(rc, 0)
        texto = [" ".join(c) for c in chamadas]
        inline = [c for c in texto if "repos/o/r/pulls/5/comments" in c and "POST" in c]
        # 8 escolhidos: CRITICAL linha 10 + HIGH fora do diff + 6 MEDIUM linha 11 (no diff).
        self.assertEqual(len(inline), 7, "só linhas do diff viram inline; HIGH fora do diff fica no corpo")
        self.assertIn("line=10", inline[0])
        self.assertIn("side=RIGHT", inline[0])
        self.assertIn("commit_id=abc123", inline[0])
        self.assertFalse(any("line=99" in c for c in inline))
        self.assertFalse(any("severidade inválida" in c for c in texto))
        self.assertEqual(sum("DELETE" in c for c in texto), 2, "apaga inline antigos")
        self.assertTrue(any("PATCH" in c or ("POST" in c and "issues/5/comments" in c) for c in texto))

    def test_inline_rejeitado_pela_api_cai_no_corpo(self):
        achados = [self.achado("HIGH", "app/a.py", 10, "FALHA da API")]
        rc, chamadas = self.rodar(corpo_review={"resumo": "R.", "achados": achados})
        self.assertEqual(rc, 0)
        self.assertEqual(sum("pulls/5/comments" in " ".join(c) and "POST" in c for c in chamadas), 1)

    def test_sem_achados_registra_ausencia_de_problema(self):
        rc, chamadas = self.rodar(corpo_review={"resumo": "Tudo certo.", "achados": []})
        self.assertEqual(rc, 0)
        self.assertFalse(any("pulls/5/comments" in " ".join(c) and "POST" in c for c in chamadas))

    def test_achado_com_tipo_errado_e_descartado(self):
        achados = [{"severidade": "HIGH", "arquivo": "app/a.py", "linha": "10", "titulo": "t",
                    "evidencia": "e"}]
        rc, _ = self.rodar(corpo_review={"resumo": "R.", "achados": achados})
        self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
