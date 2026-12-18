"""Testes de linhas_validas_diff.py com diffs reais no formato do Git.

Rodar: python3 -m unittest discover -s .github/scripts -p 'test_*.py'
"""

import os
import subprocess
import sys
import tempfile
import unittest

import linhas_validas_diff as lvd

AQUI = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(AQUI, "linhas_validas_diff.py")


class LinhasValidasDiff(unittest.TestCase):
    def extrair(self, dados):
        with tempfile.TemporaryDirectory() as d:
            origem = os.path.join(d, "diff")
            destino = os.path.join(d, "linhas.tsv")
            with open(origem, "wb") as f:
                f.write(dados)
            r = subprocess.run(
                [sys.executable, SCRIPT, origem, destino],
                capture_output=True,
                env={**os.environ, "RUNNER_TEMP": d},
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(destino, "rb") as f:
                return f.read().splitlines()

    def test_caminho_citado_com_octais_e_adicoes(self):
        diff = (
            b'diff --git "a/a\\303\\247\\303\\243o.py" "b/a\\303\\247\\303\\243o.py"\n'
            b'--- "a/a\\303\\247\\303\\243o.py"\n'
            b'+++ "b/a\\303\\247\\303\\243o.py"\n'
            b'@@ -1,0 +2,3 @@\n'
            b'+um\n+++ dentro do hunk\n+tr\\xc3\\xaas\n'
        )
        self.assertEqual(self.extrair(diff), [b"a\xc3\xa7\xc3\xa3o.py\t2", b"a\xc3\xa7\xc3\xa3o.py\t3", b"a\xc3\xa7\xc3\xa3o.py\t4"])

    def test_escapes_usuais_em_caminho_citado(self):
        diff = (
            b'--- "a/x\\ty.py"\n'
            b'+++ "b/x\\ty.py"\n'
            b'@@ -0,0 +1,1 @@\n'
            b'+valor\n'
            b'--- a/quota.py\n'
            b'+++ "b/aspa\\"barra\\\\fim.py"\n'
            b'@@ -0,0 +1 @@\n'
            b'+outro\n'
        )
        self.assertEqual(self.extrair(diff), [b'x\ty.py\t1', b'aspa"barra\\fim.py\t1'])

    def test_ignora_remocao_e_respeita_contagem_do_hunk(self):
        diff = (
            b'--- a/removido.py\n'
            b'+++ /dev/null\n'
            b'@@ -1,2 +0,0 @@\n'
            b'-a\n-b\n'
            b'diff --git a/novo.py b/novo.py\n'
            b'--- /dev/null\n'
            b'+++ b/novo.py\n'
            b'@@ -0,0 +1,2 @@\n'
            b'+linha 1\n'
            b'+linha 2\n'
            b'diff --git a/outro.py b/outro.py\n'
            b'--- a/outro.py\n'
            b'+++ b/outro.py\n'
            b'@@ -5,2 +5,3 @@\n'
            b' contexto\n'
            b'-antigo\n'
            b'+novo 1\n'
            b'+novo 2\n'
        )
        self.assertEqual(self.extrair(diff), [b"novo.py\t1", b"novo.py\t2", b"outro.py\t6", b"outro.py\t7"])

    def test_git_real_quote_path(self):
        with tempfile.TemporaryDirectory() as d:
            def git(*args):
                return subprocess.run(
                    ["git", "-c", "user.email=t@e", "-c", "user.name=t", "-C", d, *args],
                    check=True,
                    capture_output=True,
                    env={**os.environ, "RUNNER_TEMP": d},
                )
            git("init", "-q")
            with open(os.path.join(d, "a\u00e7\u00e3o.py"), "w", encoding="utf-8") as f:
                f.write("um\n")
            git("add", ".")
            git("commit", "-qm", "base")
            with open(os.path.join(d, "a\u00e7\u00e3o.py"), "a", encoding="utf-8") as f:
                f.write("dois\n")
            diff = git("diff", "--no-color", "-U0").stdout
            self.assertIn(b'+++ "b/a\\303\\247\\303\\243o.py"', diff)
            self.assertEqual(self.extrair(diff), ["ação.py\t2".encode("utf-8")])


if __name__ == "__main__":
    unittest.main()
