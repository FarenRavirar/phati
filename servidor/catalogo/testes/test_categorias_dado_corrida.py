"""Categoria de dado sob concorrência (spec 016, D180): renomear espera a trava da empresa e recusa se ela foi arquivada na
espera; arquivar categoria espera o envio que já a checou. Banco transacional: threads com conexões próprias. Armazenamento
falso sem rede. Dado sintético.
"""

import threading
import time
import uuid
from datetime import datetime, timezone as fuso

import pytest
from django.core.exceptions import PermissionDenied
from django.db import connection, transaction
from django.utils import timezone

from catalogo import documentos
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
from catalogo.models import CategoriaDocumento
from permissao import categorias_dado as servico_dado
from permissao.models import CategoriaDado
from territorio.models import Empresa

pytestmark = pytest.mark.django_db(transaction=True)

AGORA = datetime(2026, 12, 5, 12, 0, tzinfo=fuso.utc)
PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture(autouse=True)
def _catalogo(catalogo_da_corrida):  # o transacional esvazia o catálogo: recarrega antes de qualquer cenário
    return None


@pytest.fixture
def admin(cenario, fabrica_pessoa, conceder_direto):
    pessoa = fabrica_pessoa('Administrador sintético')
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    return pessoa


def _segurar_empresa(empresa_id, segurando, liberar, arquivar_por=None):
    """Outra conexão trava a empresa como o arquivamento faz (`FOR NO KEY UPDATE`) e a segura até `liberar`. Com
    `arquivar_por`, arquiva a empresa antes de soltar a trava (o que a espera de quem renomeia vai ler ao acordar)."""
    try:
        with transaction.atomic():
            list(Empresa.objects.select_for_update(no_key=True).filter(pk=empresa_id).values_list('pk', flat=True))
            if arquivar_por is not None:
                Empresa.objects.filter(pk=empresa_id).update(
                    arquivada_em=timezone.now(), arquivada_por=arquivar_por, arquivamento=uuid.uuid4())
            segurando.set()
            liberar.wait(timeout=30)
    finally:
        connection.close()


def _espera_na_trava(limite_s=10):
    """Confirma a espera real: uma outra sessão aparece em `pg_locks` com lock não concedido. A thread viva sozinha não
    prova isso (ela pode estar parada em outro ponto)."""
    fim = time.monotonic() + limite_s
    while time.monotonic() < fim:
        with connection.cursor() as consulta:
            consulta.execute('SELECT count(*) FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid()')
            if consulta.fetchone()[0] > 0:
                return True
        time.sleep(0.05)
    return False


def _em_thread(alvo, resultado):
    def rodar():
        try:
            resultado['valor'] = alvo()
        except Exception as erro:  # qualquer erro aparece na asserção, não some na thread
            resultado['erro'] = erro
        finally:
            connection.close()

    thread = threading.Thread(target=rodar)
    thread.start()
    return thread


def test_renomear_espera_a_trava_da_empresa(cenario, admin):
    geral = CategoriaDado.objects.create(empresa=cenario.x, nome='Geral')
    segurando, liberar = threading.Event(), threading.Event()
    holder = threading.Thread(target=_segurar_empresa, args=(cenario.x.pk, segurando, liberar))
    holder.start()
    assert segurando.wait(timeout=30), 'a trava da empresa não foi tomada'
    resultado = {}
    renomear = _em_thread(lambda: servico_dado.renomear_categoria_dado(admin, geral, 'Renomeada', nome_visto='Geral'), resultado)
    try:
        assert _espera_na_trava(), 'renomear não entrou em espera de trava (pg_locks)'
        assert renomear.is_alive(), 'renomear não esperou a trava da empresa'
    finally:
        liberar.set()
        holder.join(timeout=60)
        renomear.join(timeout=60)
    assert 'erro' not in resultado, resultado.get('erro')
    geral.refresh_from_db()
    assert geral.nome == 'Renomeada'


def test_renomear_recusa_empresa_arquivada_enquanto_esperava(cenario, admin):
    geral = CategoriaDado.objects.create(empresa=cenario.x, nome='Geral')
    segurando, liberar = threading.Event(), threading.Event()
    holder = threading.Thread(target=_segurar_empresa, args=(cenario.x.pk, segurando, liberar), kwargs={'arquivar_por': admin})
    holder.start()
    assert segurando.wait(timeout=30), 'a trava da empresa não foi tomada'
    resultado = {}
    renomear = _em_thread(lambda: servico_dado.renomear_categoria_dado(admin, geral, 'Renomeada', nome_visto='Geral'), resultado)
    try:
        assert _espera_na_trava(), 'renomear não entrou em espera de trava (pg_locks)'
        assert renomear.is_alive(), 'renomear não esperou o arquivamento da empresa'
    finally:
        liberar.set()
        holder.join(timeout=60)
        renomear.join(timeout=60)
    assert isinstance(resultado.get('erro'), PermissionDenied), resultado
    geral.refresh_from_db()
    assert geral.nome == 'Geral'


def test_arquivar_categoria_espera_envio_que_ja_a_checou(cenario, admin, arm, monkeypatch):
    """O envio checa a categoria de dado e a reserva na mesma transação, sob a trava da categoria. Arquivar espera essa
    transação terminar; sem a trava, a arquivação correria no meio do envio (regressão)."""
    categoria_documento = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=None)
    solo = CategoriaDado.objects.create(empresa=cenario.x, nome='Solo')
    CategoriaDado.objects.create(empresa=cenario.x, nome='Geral')
    entrou, liberar = threading.Event(), threading.Event()
    travar_cota_original = documentos._travar_cota

    def travar_cota_com_pausa(fazenda_id):
        entrou.set()  # a reserva já checou a categoria e segura a transação do envio
        liberar.wait(timeout=30)
        return travar_cota_original(fazenda_id)

    monkeypatch.setattr(documentos, '_travar_cota', travar_cota_com_pausa)
    envio_resultado, arquivo_resultado = {}, {}
    envio = _em_thread(lambda: documentos.enviar_documento(
        admin, cenario.f1, PDF, 'laudo.pdf', categoria_documento, solo, agora=AGORA), envio_resultado)
    arquivo = None
    try:
        assert entrou.wait(timeout=30), 'o envio não chegou à pausa'
        arquivo = _em_thread(lambda: servico_dado.arquivar_categoria_dado(admin, solo), arquivo_resultado)
        assert _espera_na_trava(), 'arquivar não entrou em espera de trava (pg_locks)'
        assert arquivo.is_alive(), 'arquivar não esperou o envio que checou a categoria'
    finally:
        liberar.set()
        envio.join(timeout=60)
        if arquivo is not None:
            arquivo.join(timeout=60)
    assert 'erro' not in envio_resultado, envio_resultado.get('erro')
    assert envio_resultado['valor'].estado == 'ativo'
    assert 'erro' not in arquivo_resultado, arquivo_resultado.get('erro')
    solo.refresh_from_db()
    assert solo.arquivada_em is not None
