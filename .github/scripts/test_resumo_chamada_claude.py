import json
import os
import subprocess
import sys
import tempfile
import unittest

import resumo_chamada_claude as rcc

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "resumo_chamada_claude.py")

# Forma medida no CLI 2.1.355 com o endpoint inacessível (chave sintética, sem chamada à API).
ERRO_MEDIDO = {
    "type": "result", "subtype": "success", "is_error": True, "api_error": "connection_failed",
    "api_error_status": None, "terminal_reason": "api_error", "num_turns": 1, "total_cost_usd": 0,
    "usage": {"input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 0},
    "result": "API Error: Connection refused (texto do modelo, não pode sair no log)",
}


def linha(dados):
    return json.dumps(dados, ensure_ascii=False)


class Resumo(unittest.TestCase):
    def test_caminho_feliz_traz_motivo_turnos_custo_e_tokens(self):
        dados = {"type": "result", "subtype": "error_max_turns", "is_error": True, "terminal_reason": "max_turns",
                 "api_error_status": None, "num_turns": 120, "total_cost_usd": 0.42,
                 "usage": {"input_tokens": 1000, "output_tokens": 50}}
        self.assertEqual(
            rcc.resumo(linha(dados)),
            "subtype=error_max_turns is_error=True terminal_reason=max_turns api_error_status=None "
            "num_turns=120 total_cost_usd=0.42 input_tokens=1000 output_tokens=50")

    def test_texto_do_modelo_e_codigo_nao_saem_no_resumo(self):
        dados = dict(ERRO_MEDIDO, result="def segredo_do_codigo(): return 'trecho da PR'")
        resultado = rcc.resumo(linha(dados))
        self.assertNotIn("segredo_do_codigo", resultado)
        self.assertNotIn("trecho da PR", resultado)
        self.assertIn("terminal_reason=api_error", resultado)

    def test_erro_medido_no_cli_vira_resumo_sem_resultado_textual(self):
        resultado = rcc.resumo(linha(ERRO_MEDIDO))
        self.assertIn("is_error=True", resultado)
        self.assertIn("api_error_status=None", resultado)
        self.assertIn("num_turns=1", resultado)
        self.assertIn("input_tokens=0", resultado)
        self.assertNotIn("Connection refused", resultado)

    def test_json_depois_de_linhas_de_aviso_do_cli_e_lido(self):
        texto = "[claude-code:unrecognized_model] {\"model\":\"x\"}\n" + linha(ERRO_MEDIDO) + "\n"
        self.assertIn("num_turns=1", rcc.resumo(texto))

    def test_sem_json_de_resultado_informa_isso(self):
        self.assertEqual(rcc.resumo(""), rcc.SEM_RESULTADO)
        self.assertEqual(rcc.resumo("saída de texto puro\n{nao é json"), rcc.SEM_RESULTADO)

    def test_objeto_que_nao_e_resultado_nao_conta(self):
        self.assertEqual(rcc.resumo(linha({"type": "assistant", "num_turns": 9})), rcc.SEM_RESULTADO)

    def test_usage_ausente_ou_malformado_nao_quebra(self):
        dados = {"type": "result", "subtype": "success", "usage": "quebrado"}
        resultado = rcc.resumo(linha(dados))
        self.assertIn("input_tokens=None", resultado)
        self.assertIn("output_tokens=None", resultado)

    def test_valor_ausente_fica_none_e_nao_vira_zero(self):
        resultado = rcc.resumo(linha({"type": "result"}))
        self.assertIn("num_turns=None", resultado)
        self.assertIn("total_cost_usd=None", resultado)


class MotivoSaldo(unittest.TestCase):
    def erro(self, **campos):
        dados = {"type": "result", "subtype": "success", "is_error": True, "api_error_status": None,
                 "usage": {"input_tokens": 0, "output_tokens": 0}, "result": "erro de rede"}
        dados.update(campos)
        return linha(dados)

    def test_402_real_no_status_para_com_motivo_fixo(self):
        motivo = rcc.motivo_saldo(self.erro(api_error_status=402, result="API Error: 402 Insufficient Balance"))
        self.assertEqual(motivo, rcc.MOTIVO_STATUS)

    def test_texto_de_saldo_no_result_de_erro_para(self):
        self.assertEqual(rcc.motivo_saldo(self.erro(result="Insufficient Balance: recarregue")), rcc.MOTIVO_TEXTO)

    def test_motivo_nunca_devolve_o_texto_do_erro(self):
        for texto in (self.erro(api_error_status=402, result="chave sk-secreta-123 e 402"),
                      self.erro(result="Insufficient Balance com chave sk-secreta-123")):
            motivo = rcc.motivo_saldo(texto)
            self.assertIsNotNone(motivo)
            self.assertNotIn("sk-secreta", motivo)
            self.assertNotIn("Insufficient", motivo)

    def test_402_em_tokens_de_outra_falha_nao_para(self):
        texto = self.erro(api_error_status=500, result="erro de rede", usage={"input_tokens": 402, "output_tokens": 0})
        self.assertIsNone(rcc.motivo_saldo(texto))

    def test_402_em_custo_ou_turnos_nao_para(self):
        self.assertIsNone(rcc.motivo_saldo(self.erro(num_turns=402, total_cost_usd=402)))

    def test_texto_de_saldo_em_sucesso_nao_para(self):
        self.assertIsNone(rcc.motivo_saldo(self.erro(is_error=False, result="402 Insufficient Balance citado")))

    def test_sem_json_nao_para(self):
        self.assertIsNone(rcc.motivo_saldo("API Error: 402 texto puro sem JSON"))
        self.assertIsNone(rcc.motivo_saldo(""))


class CaminhoPermitido(unittest.TestCase):
    def test_arquivo_dentro_da_base_e_permitido(self):
        with tempfile.TemporaryDirectory() as temp:
            base = os.path.realpath(temp)
            caminho = os.path.join(base, "claude.log")
            open(caminho, "w").close()
            self.assertTrue(rcc.caminho_permitido(caminho, base))

    def test_caminho_fora_da_base_e_recusado(self):
        with tempfile.TemporaryDirectory() as fora, tempfile.TemporaryDirectory() as base:
            caminho = os.path.join(fora, "segredo.log")
            open(caminho, "w").close()
            self.assertFalse(rcc.caminho_permitido(caminho, os.path.realpath(base)))

    def test_traversal_com_dois_pontos_e_recusado(self):
        with tempfile.TemporaryDirectory() as base:
            base = os.path.realpath(base)
            tentativa = os.path.join(base, "..", os.path.basename(base) + "-irmao", "x.log")
            self.assertFalse(rcc.caminho_permitido(tentativa, base))

    def test_link_simbolico_para_fora_e_recusado(self):
        with tempfile.TemporaryDirectory() as fora, tempfile.TemporaryDirectory() as base:
            alvo = os.path.join(fora, "alvo.log")
            open(alvo, "w").close()
            link = os.path.join(base, "link.log")
            os.symlink(alvo, link)
            self.assertFalse(rcc.caminho_permitido(link, os.path.realpath(base)))

    def test_diretorio_e_inexistente_sao_recusados(self):
        with tempfile.TemporaryDirectory() as base:
            base = os.path.realpath(base)
            self.assertFalse(rcc.caminho_permitido(base, base))
            self.assertFalse(rcc.caminho_permitido(os.path.join(base, "nao.log"), base))


class LinhaSaldo(unittest.TestCase):
    def rodar(self, texto):
        with tempfile.TemporaryDirectory() as temp:
            caminho = os.path.join(temp, "claude.log")
            with open(caminho, "w", encoding="utf-8") as f:
                f.write(texto)
            return subprocess.run([sys.executable, "-I", SCRIPT, "--saldo", caminho],
                                  capture_output=True, text=True, timeout=30, env=ambiente(temp))

    def test_log_fora_da_pasta_de_logs_nao_e_lido(self):
        with tempfile.TemporaryDirectory() as fora, tempfile.TemporaryDirectory() as temp:
            caminho = os.path.join(fora, "claude.log")
            with open(caminho, "w", encoding="utf-8") as f:
                f.write(linha({"type": "result", "is_error": True, "api_error_status": 402}))
            r = subprocess.run([sys.executable, "-I", SCRIPT, "--saldo", caminho],
                               capture_output=True, text=True, timeout=30, env=ambiente(temp))
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stdout, "")

    def test_parada_sai_0_com_motivo(self):
        r = self.rodar(linha({"type": "result", "is_error": True, "api_error_status": 402, "result": "402"}))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), rcc.MOTIVO_STATUS)

    def test_outra_falha_sai_1(self):
        r = self.rodar(linha({"type": "result", "is_error": True, "api_error_status": 500, "result": "x",
                              "usage": {"input_tokens": 402}}))
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stdout, "")

    def test_log_ilegivel_sai_1(self):
        r = subprocess.run([sys.executable, "-I", SCRIPT, "--saldo", "/nao/existe.log"], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 1)


def ambiente(pasta_de_logs):
    """Ambiente do subprocesso com RUNNER_TEMP apontando para a pasta de logs do teste."""
    return dict(os.environ, RUNNER_TEMP=pasta_de_logs)


class LinhaDeComando(unittest.TestCase):
    def rodar(self, argumentos, pasta=None):
        return subprocess.run([sys.executable, "-I", SCRIPT, *argumentos], capture_output=True, text=True,
                              timeout=30, env=ambiente(pasta or tempfile.gettempdir()))

    def test_arquivo_de_log_gera_uma_linha(self):
        with tempfile.TemporaryDirectory() as temp:
            caminho = os.path.join(temp, "claude.log")
            with open(caminho, "w", encoding="utf-8") as f:
                f.write(linha(ERRO_MEDIDO) + "\n")
            r = self.rodar([caminho], pasta=temp)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(r.stdout.strip().splitlines()), 1)
        self.assertIn("terminal_reason=api_error", r.stdout)

    def test_arquivo_fora_da_pasta_de_logs_nao_vaza_conteudo(self):
        with tempfile.TemporaryDirectory() as fora, tempfile.TemporaryDirectory() as temp:
            caminho = os.path.join(fora, "claude.log")
            with open(caminho, "w", encoding="utf-8") as f:
                f.write(linha(ERRO_MEDIDO) + "\n")
            r = self.rodar([caminho], pasta=temp)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), rcc.SEM_RESULTADO)

    def test_arquivo_inexistente_nao_derruba_o_passo(self):
        r = self.rodar(["/nao/existe/claude.log"])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), rcc.SEM_RESULTADO)

    def test_sem_argumento_sai_com_erro_de_uso(self):
        r = self.rodar([])
        self.assertEqual(r.returncode, 2)
        self.assertIn("uso:", r.stderr)


if __name__ == "__main__":
    unittest.main()
