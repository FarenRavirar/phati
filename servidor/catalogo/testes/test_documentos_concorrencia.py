"""Ativação do anexo e arquivamento do estudo sob concorrência (016 R6, R11): a ativação serializa com o arquivamento.

Banco transacional: threads com conexões próprias. Armazenamento falso sem rede. A trava da linha do estudo é a mesma
regra `_estudo_para_escrita` do envio, relida dentro da transação do CAS. Dado sintético."""

import threading
from datetime import datetime, timezone

import pytest
from django.db import connection

from catalogo import documentos, estudos
from catalogo.models import CategoriaDocumento, Documento, Estudo, RevisaoEstudo, Tema
from catalogo.testes.suporte_anexos import ArmazenamentoEmMemoria
from permissao.models import CategoriaDado

pytestmark = pytest.mark.django_db(transaction=True)

AGORA = datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)
PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def mundo(catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Administrador sintético')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=None)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')
    return {'admin': admin, 'categoria': categoria, 'dado': dado, 'estudo': estudo, 'cenario': cenario}


def _enviar(mundo):
    return documentos.enviar_documento(
        mundo['admin'], mundo['cenario'].f1, PDF, 'laudo.pdf', mundo['categoria'], mundo['dado'],
        estudo=mundo['estudo'], agora=AGORA)


def test_estudo_arquivado_durante_o_upload_nao_impede_a_ativacao(mundo, arm, monkeypatch):
    """Decisão do mantenedor (2026-12-06): estudo arquivado segue aceito nos anexos. O upload pausa, o estudo é
    arquivado e o envio ainda vira `ativo`, sem compensação e com o asset preservado. Regressão: se a ativação voltar a
    recusar estudo arquivado, este teste cai (o envio viraria `falhou`)."""
    entrou = threading.Event()
    liberar = threading.Event()
    enviar_original = arm.enviar

    def enviar_com_pausa(dados, **campos):
        entrou.set()
        liberar.wait(timeout=30)
        return enviar_original(dados, **campos)

    monkeypatch.setattr(arm, 'enviar', enviar_com_pausa)
    resultado = {}

    def enviar():
        try:
            resultado['documento'] = _enviar(mundo)
        except Exception as erro:  # qualquer erro aparece na asserção, não some na thread
            resultado['erro'] = erro
        finally:
            connection.close()

    thread = threading.Thread(target=enviar)
    thread.start()
    try:
        assert entrou.wait(timeout=30)
        estudos.arquivar_estudo(mundo['admin'], mundo['estudo'])
    finally:
        liberar.set()  # solta o upload mesmo se o arquivamento falhar: a thread não fica presa
        thread.join(timeout=60)
    assert resultado.get('erro') is None, resultado.get('erro')
    (documento,) = Documento.objects.all()
    assert documento.estado == 'ativo'
    assert len(arm.objetos) == 1


def test_ativacao_trava_o_estudo_contra_arquivamento_concorrente(mundo, arm, monkeypatch):
    """A ativação trava a linha do estudo antes do CAS: o arquivamento concorrente espera a transação terminar. Sem a
    trava, o arquivamento terminaria enquanto a ativação está pausada (regressão)."""
    ativado = threading.Event()
    liberar = threading.Event()
    auditar_original = documentos.auditar

    def auditar_com_pausa(*argumentos, **campos):
        ativado.set()  # a transação de ativação já travou o estudo e ainda não commitou
        liberar.wait(timeout=30)
        return auditar_original(*argumentos, **campos)

    monkeypatch.setattr(documentos, 'auditar', auditar_com_pausa)
    resultado, arquivamento = {}, {}

    def enviar():
        try:
            resultado['documento'] = _enviar(mundo)
        except Exception as erro:
            resultado['erro'] = erro
        finally:
            connection.close()

    def arquivar():
        try:
            estudos.arquivar_estudo(mundo['admin'], mundo['estudo'])
            arquivamento['ok'] = True
        except Exception as erro:
            arquivamento['erro'] = erro
        finally:
            connection.close()

    envio = threading.Thread(target=enviar)
    arquivo = None
    envio.start()
    try:
        assert ativado.wait(timeout=60), 'a ativação não chegou à pausa'
        arquivo = threading.Thread(target=arquivar)
        arquivo.start()
        arquivo.join(timeout=1)
        assert arquivo.is_alive(), 'o arquivamento não esperou a trava do estudo da ativação'
    finally:
        liberar.set()
        envio.join(timeout=60)
        if arquivo is not None:
            arquivo.join(timeout=60)
    documento = resultado.get('documento')
    assert documento is not None, resultado.get('erro')
    assert documento.estado == 'ativo'
    assert arquivamento.get('ok') is True
    mundo['estudo'].refresh_from_db()
    assert mundo['estudo'].arquivada_em is not None


def test_envio_pausado_na_ativacao_e_desarquivar_na_mesma_revisao_terminam_sem_deadlock(mundo, arm, monkeypatch):
    """Achado 3: ativação e desarquivar travam a mesma revisão com `FOR NO KEY UPDATE`. O desarquivar espera a ativação
    terminar (a trava é a mesma), não entra em deadlock e as duas gravações terminam. Só a thread do envio pausa."""
    cenario = mundo['cenario']
    revisao = RevisaoEstudo.objects.create(
        empresa=cenario.x, fazenda=cenario.f1, estudo=mundo['estudo'], numero=3, criada_por=mundo['admin'])
    arquivado = documentos.enviar_documento(
        mundo['admin'], cenario.f1, PDF, 'antigo.pdf', mundo['categoria'], mundo['dado'], revisao=revisao, agora=AGORA)
    documentos.arquivar_documento(mundo['admin'], arquivado, agora=AGORA)
    ativado = threading.Event()
    liberar = threading.Event()
    auditar_original = documentos.auditar

    def auditar_com_pausa(*argumentos, **campos):
        if threading.current_thread().name == 'envio':
            ativado.set()  # a ativação já travou a revisão e ainda não commitou
            liberar.wait(timeout=30)
        return auditar_original(*argumentos, **campos)

    monkeypatch.setattr(documentos, 'auditar', auditar_com_pausa)
    resultado = {}

    def executar(nome, acao):
        try:
            resultado[nome] = acao()
        except Exception as erro:  # o erro aparece na asserção, não some na thread
            resultado[nome] = erro
        finally:
            connection.close()

    envio = threading.Thread(target=executar, name='envio', args=(
        'envio', lambda: documentos.enviar_documento(
            mundo['admin'], cenario.f1, PDF, 'novo.pdf', mundo['categoria'], mundo['dado'], revisao=revisao, agora=AGORA)))
    envio.start()
    desarquivo = None
    try:
        assert ativado.wait(timeout=60), 'a ativação não chegou à pausa'
        desarquivo = threading.Thread(target=executar, name='desarquivar', args=(
            'desarquivar', lambda: documentos.desarquivar_documento(mundo['admin'], arquivado)))
        desarquivo.start()
        desarquivo.join(timeout=1)
        assert desarquivo.is_alive(), 'o desarquivar não esperou a trava da revisão da ativação'
    finally:
        liberar.set()
        envio.join(timeout=60)
        if desarquivo is not None:
            desarquivo.join(timeout=60)
    assert not isinstance(resultado.get('envio'), Exception), resultado.get('envio')
    assert not isinstance(resultado.get('desarquivar'), Exception), resultado.get('desarquivar')
    arquivado.refresh_from_db()
    assert arquivado.estado == 'ativo'
    assert Documento.objects.filter(revisao=revisao, estado='ativo').count() == 2
