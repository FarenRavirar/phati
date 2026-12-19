"""Testes de montar_diff.py: divisão do diff em até 3 partes, com a sobra declarada no manifesto.

Rodar: python3 -m unittest discover -s .github/scripts -p 'test_*.py'
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

import montar_diff as md

AQUI = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(AQUI, "montar_diff.py")


def arquivo_diff(caminho, linhas_novas):
    """Bloco de diff de um arquivo com `linhas_novas` linhas adicionadas (lado novo começa em 1)."""
    corpo = "".join(f"+linha {i}\n" for i in range(1, linhas_novas + 1))
    return (f"diff --git a/{caminho} b/{caminho}\n"
            f"--- a/{caminho}\n"
            f"+++ b/{caminho}\n"
            f"@@ -0,0 +1,{linhas_novas} @@\n" + corpo).encode("utf-8")


class Dividir(unittest.TestCase):
    def test_caminho_feliz_dois_arquivos_cabem_em_uma_parte(self):
        diff = arquivo_diff("app/a.py", 3) + arquivo_diff("app/b.py", 2)
        manifesto, partes = md.dividir(diff)
        self.assertEqual(len(partes), 1)
        self.assertEqual(partes[0], diff)
        self.assertEqual(manifesto["partes"], 1)
        self.assertEqual(manifesto["arquivos_revisados"], ["app/a.py", "app/b.py"])
        self.assertEqual(manifesto["arquivos_nao_revisados"], [])
        self.assertEqual(manifesto["linhas_nao_revisadas"], 0)
        self.assertFalse(manifesto["vazio"])

    def test_diff_vazio_zero_partes_e_marcado(self):
        manifesto, partes = md.dividir(b"")
        self.assertEqual(partes, [])
        self.assertEqual(manifesto["partes"], 0)
        self.assertTrue(manifesto["vazio"])

    def test_arquivo_removido_entra_na_lista_de_revisados_pelo_lado_antigo(self):
        diff = b"diff --git a/velho.py b/velho.py\n--- a/velho.py\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n"
        manifesto, partes = md.dividir(diff)
        self.assertEqual(manifesto["arquivos_revisados"], ["velho.py"])
        self.assertEqual(manifesto["arquivos_nao_revisados"], [])
        self.assertEqual(len(partes), 1)

    def test_removido_excedente_entra_em_nao_revisados(self):
        # Bloco 1 ocupa 7 linhas; o removido tem 6. Com limite 8 e uma parte, o removido sobra e precisa ser declarado.
        cabe = arquivo_diff("app/a.py", 3)
        removido = b"diff --git a/velho.py b/velho.py\n--- a/velho.py\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n"
        manifesto, partes = md.dividir(cabe + removido, limite=8, max_partes=1)
        self.assertEqual(manifesto["arquivos_revisados"], ["app/a.py"])
        self.assertEqual(manifesto["arquivos_nao_revisados"], ["velho.py"])
        self.assertEqual(len(partes), 1)

    def test_mudanca_so_de_modo_entra_pelo_cabecalho_diff_git(self):
        diff = b"diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n"
        manifesto, _ = md.dividir(diff)
        self.assertEqual(manifesto["arquivos_revisados"], ["run.sh"])

    def test_rename_sem_mais_usa_o_destino(self):
        diff = (b"diff --git a/antigo.py b/novo.py\nsimilarity index 100%\n"
                b"rename from antigo.py\nrename to novo.py\n")
        manifesto, _ = md.dividir(diff)
        self.assertEqual(manifesto["arquivos_revisados"], ["novo.py"])

    def test_modo_com_caminho_citado_pelo_git_vira_texto(self):
        diff = (b'diff --git "a/a\\303\\247\\303\\243o.py" "b/a\\303\\247\\303\\243o.py"\nold mode 100644\nnew mode 100755\n')
        manifesto, _ = md.dividir(diff)
        self.assertEqual(manifesto["arquivos_revisados"], ["ação.py"])

    def test_linha_de_conteudo_que_parece_cabecalho_nao_muda_o_caminho(self):
        # Após o `@@`, `--- sql` é conteúdo removido, não cabeçalho: o caminho continua c.sql.
        diff = (b"diff --git a/c.sql b/c.sql\n--- a/c.sql\n+++ /dev/null\n@@ -1,1 +0,0 @@\n--- sql\n")
        manifesto, _ = md.dividir(diff)
        self.assertEqual(manifesto["arquivos_revisados"], ["c.sql"])

    def test_caminho_acentuado_citado_pelo_git_vira_texto(self):
        diff = (b'diff --git "a/a\\303\\247\\303\\243o.py" "b/a\\303\\247\\303\\243o.py"\n'
                b'--- "a/a\\303\\247\\303\\243o.py"\n'
                b'+++ "b/a\\303\\247\\303\\243o.py"\n'
                b"@@ -0,0 +1 @@\n+x\n")
        manifesto, _ = md.dividir(diff)
        self.assertEqual(manifesto["arquivos_revisados"], ["ação.py"])

    def test_muitos_arquivos_respeitam_max_partes_e_declaram_a_sobra(self):
        diff = b"".join(arquivo_diff(f"app/m{i}.py", 3000) for i in range(5))
        manifesto, partes = md.dividir(diff, limite=4000, max_partes=3)
        self.assertEqual(len(partes), 3)
        self.assertEqual(manifesto["partes"], 3)
        self.assertEqual(manifesto["arquivos_revisados"], ["app/m0.py", "app/m1.py", "app/m2.py"])
        self.assertEqual(manifesto["arquivos_nao_revisados"], ["app/m3.py", "app/m4.py"])
        # Cada bloco tem 4 linhas de cabeçalho (diff, ---, +++, @@) mais 3000 linhas adicionadas.
        self.assertEqual(manifesto["linhas_revisadas"], 3 * 3004)
        self.assertEqual(manifesto["linhas_nao_revisadas"], 5 * 3004 - 3 * 3004)
        self.assertGreater(manifesto["linhas_nao_revisadas"], 0)

    def test_arquivo_maior_que_uma_parte_fica_parcial_com_nota(self):
        diff = arquivo_diff("app/gigante.py", 20000)
        manifesto, partes = md.dividir(diff, limite=4000, max_partes=3)
        self.assertEqual(len(partes), 1)
        self.assertIn("[arquivo cortado pelo workflow: 16004 de 20004 linhas".encode(), partes[0])
        self.assertEqual(manifesto["arquivos_revisados"], [])
        self.assertEqual(manifesto["arquivos_nao_revisados"], ["app/gigante.py"])

    def test_diff_gigante_em_muitos_arquivos_mostra_o_que_sobrou(self):
        # 3990 linhas adicionadas + 4 de cabeçalho = 3994: cada arquivo ocupa uma parte inteira.
        diff = b"".join(arquivo_diff(f"app/g{i}.py", 3990) for i in range(40))
        manifesto, partes = md.dividir(diff, limite=4000, max_partes=3)
        self.assertEqual(len(partes), 3)
        self.assertEqual(len(manifesto["arquivos_revisados"]), 3)
        self.assertEqual(len(manifesto["arquivos_nao_revisados"]), 37)
        self.assertEqual(manifesto["total_linhas"], 40 * 3994)

    def test_limite_invalido_e_recusado(self):
        with self.assertRaises(ValueError):
            md.dividir(b"x\n", limite=0)
        with self.assertRaises(ValueError):
            md.dividir(b"x\n", max_partes=0)


class LinhaDeComando(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.mkdtemp()
        self.env = {**os.environ, "RUNNER_TEMP": self.temp}

    def tearDown(self):
        shutil.rmtree(self.temp, ignore_errors=True)

    def test_escreve_partes_manifesto_e_avisa_a_sobra(self):
        origem = os.path.join(self.temp, "completo.diff")
        with open(origem, "wb") as f:
            f.write(b"".join(arquivo_diff(f"app/m{i}.py", 3000) for i in range(5)))
        saida = os.path.join(self.temp, "revisao")
        r = subprocess.run([sys.executable, SCRIPT, origem, saida], capture_output=True, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(b"partes=3", r.stdout)
        self.assertIn(b"::warning::Diff com 15020 linhas", r.stdout)
        self.assertTrue(os.path.exists(os.path.join(saida, "parte-3.diff")))
        self.assertFalse(os.path.exists(os.path.join(saida, "parte-4.diff")))
        with open(os.path.join(saida, "manifesto.json"), encoding="utf-8") as f:
            manifesto = json.load(f)
        self.assertEqual(manifesto["arquivos_nao_revisados"], ["app/m3.py", "app/m4.py"])

    def test_diff_vazio_pela_linha_de_comando_da_zero_partes(self):
        origem = os.path.join(self.temp, "vazio.diff")
        with open(origem, "wb") as f:
            f.write(b"")
        saida = os.path.join(self.temp, "revisao")
        r = subprocess.run([sys.executable, SCRIPT, origem, saida], capture_output=True, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(b"partes=0", r.stdout)
        self.assertFalse(os.path.exists(os.path.join(saida, "parte-1.diff")))

    def test_recusa_saida_e_entrada_fora_do_temporario(self):
        fora = tempfile.mkdtemp()
        try:
            origem = os.path.join(fora, "fora.diff")
            with open(origem, "wb") as f:
                f.write(b"x\n")
            r = subprocess.run([sys.executable, SCRIPT, origem, os.path.join(self.temp, "s")],
                               capture_output=True, env=self.env)
            self.assertEqual(r.returncode, 2)
            self.assertIn(b"fora do diret", r.stderr)
            origem_ok = os.path.join(self.temp, "ok.diff")
            with open(origem_ok, "wb") as f:
                f.write(b"x\n")
            r2 = subprocess.run([sys.executable, SCRIPT, origem_ok, os.path.join(fora, "s")],
                                capture_output=True, env=self.env)
            self.assertEqual(r2.returncode, 2)
            self.assertFalse(os.path.exists(os.path.join(fora, "s")))
        finally:
            shutil.rmtree(fora, ignore_errors=True)

    def test_argumentos_invalidos_dao_rc_2(self):
        origem = os.path.join(self.temp, "a.diff")
        with open(origem, "wb") as f:
            f.write(b"x\n")
        r = subprocess.run([sys.executable, SCRIPT, origem, os.path.join(self.temp, "s"), "abc"],
                           capture_output=True, env=self.env)
        self.assertEqual(r.returncode, 2)
        r2 = subprocess.run([sys.executable, SCRIPT], capture_output=True, env=self.env)
        self.assertEqual(r2.returncode, 2)


if __name__ == "__main__":
    unittest.main()
