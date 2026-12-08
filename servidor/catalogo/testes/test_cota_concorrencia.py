"""Cota sob concorrência (016 R24, T3.5): duas conexões reais disputam a mesma cota.

Banco transacional: as threads precisam enxergar o que a thread principal já confirmou. Armazenamento falso sem rede.

A disputa é determinística, não depende de sorte de agendamento: o primeiro envio pausa dentro da seção crítica, logo
depois de ler o uso (valor já lido, ainda sem a linha `pendente`). O segundo envio só pode seguir se a trava por fazenda
o deixar passar; sem a trava, ele lê o mesmo uso antigo, também passa, e o teste cai (mutação M10 registrada)."""

import threading
from datetime import datetime, timezone

import pytest
from django.db import connection

from catalogo import documentos
from catalogo.documentos import CotaExcedida
from catalogo.models import CategoriaDocumento, Documento
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
from comum.models import EventoAuditoria
from permissao.models import CategoriaDado

pytestmark = pytest.mark.django_db(transaction=True)

AGORA = datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)
PDF_A = b'%PDF-1.4\n% A sintetico ' + b'x' * 40
PDF_B = b'%PDF-1.4\n% B sintetico ' + b'y' * 40  # mesmo tamanho de PDF_A: a cota cabe um dos dois


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


def _executar(alvos):
    """Roda cada alvo numa thread (conexão própria) e devolve {nome: 'ok' | '409' | 'erro: ...'}."""
    resultados = {}

    def executar(nome, alvo):
        try:
            alvo()
            resultados[nome] = 'ok'
        except CotaExcedida:
            resultados[nome] = '409'
        except Exception as erro:  # erro inesperado vai para o resultado; a asserção recusa qualquer valor fora de ok/409
            resultados[nome] = f'erro: {type(erro).__name__}: {erro}'
        finally:
            connection.close()

    threads = {nome: threading.Thread(target=executar, args=(nome, alvo)) for nome, alvo in alvos.items()}
    for thread in threads.values():
        thread.start()
    for thread in threads.values():
        thread.join(timeout=60)
    return resultados


@pytest.fixture
def cenario_de_disputa(catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):  # o transacional esvazia o catálogo
    admin = fabrica_pessoa('Administrador sintético')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=None)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    return {'admin': admin, 'categoria': categoria, 'dado': dado, 'cenario': cenario}


def _envio(cenario_de_disputa, conteudo):
    def enviar():
        documentos.enviar_documento(cenario_de_disputa['admin'], cenario_de_disputa['cenario'].f1, conteudo, 'laudo.pdf',
                                    cenario_de_disputa['categoria'], cenario_de_disputa['dado'], agora=AGORA)
    return enviar


def test_trava_faz_o_segundo_envio_esperar_e_ver_o_primeiro(cenario_de_disputa, arm, monkeypatch):
    uso_real = documentos.uso_bytes
    dentro = threading.Event()  # A leu o uso e está parado na seção crítica
    liberar = threading.Event()  # libera A
    b_leu = threading.Event()  # B chegou a ler o uso: só acontece sem a trava, antes de A commitar
    chamadas = []
    trava = threading.Lock()

    def uso_com_pausa(fazenda):
        valor = uso_real(fazenda)  # valor lido agora, antes do envio A gravar a própria linha
        with trava:
            chamadas.append(True)
            primeira = len(chamadas) == 1
        if primeira:
            dentro.set()
            liberar.wait(timeout=30)  # A fica parado na seção crítica enquanto B tenta entrar
        else:
            b_leu.set()
        return valor

    monkeypatch.setattr(documentos, 'uso_bytes', uso_com_pausa)
    cota_fazenda = cenario_de_disputa['cenario'].f1
    documentos.ajustar_cota(cenario_de_disputa['admin'], cota_fazenda, len(PDF_A))
    resultado = {}
    a = threading.Thread(target=lambda: resultado.update(a=_executar({'a': _envio(cenario_de_disputa, PDF_A)})['a']))
    a.start()
    b = None
    try:
        assert dentro.wait(timeout=30)  # A está dentro da seção crítica
        b = threading.Thread(target=lambda: resultado.update(b=_executar({'b': _envio(cenario_de_disputa, PDF_B)})['b']))
        b.start()
        # Determinístico sem depender de agendamento: com a trava, B fica bloqueado no advisory lock e não chega a ler o uso;
        # sem a trava, B lê o uso antigo e sinaliza `b_leu`, e o teste cai aqui mesmo que B ainda não tenha terminado.
        assert not b_leu.wait(timeout=2), 'o segundo envio leu o uso antes de a trava liberar: falta a trava por fazenda'
    finally:
        liberar.set()  # solta A e B mesmo se uma asserção falhar: nenhuma thread fica presa no `wait`
        a.join(timeout=60)
        if b is not None:
            b.join(timeout=60)
    assert sorted(resultado.values()) == ['409', 'ok']  # um passa, o outro vê a linha do primeiro e recebe 409
    assert Documento.objects.filter(estado__in=('pendente', 'ativo', 'arquivado')).count() == 1


def test_dois_envios_concorrentes_so_um_passa_com_cota_para_um(cenario_de_disputa, arm):
    documentos.ajustar_cota(cenario_de_disputa['admin'], cenario_de_disputa['cenario'].f1, len(PDF_A))
    resultado = _executar({'a': _envio(cenario_de_disputa, PDF_A), 'b': _envio(cenario_de_disputa, PDF_B)})
    assert sorted(resultado.values()) == ['409', 'ok']
    assert Documento.objects.filter(estado__in=('pendente', 'ativo', 'arquivado')).count() == 1
    assert arm.chamadas['enviar'] == 1  # o provedor só foi chamado para o que coube


def test_envios_concorrentes_com_cota_para_dois_passam_os_dois(cenario_de_disputa, arm):
    documentos.ajustar_cota(cenario_de_disputa['admin'], cenario_de_disputa['cenario'].f1, 2 * len(PDF_A))
    resultado = _executar({'a': _envio(cenario_de_disputa, PDF_A), 'b': _envio(cenario_de_disputa, PDF_B)})
    assert sorted(resultado.values()) == ['ok', 'ok']
    assert documentos.uso_bytes(cenario_de_disputa['cenario'].f1) == 2 * len(PDF_A)


def test_envio_e_ajuste_concorrentes_sao_consistentes_entre_si(cenario_de_disputa, arm):
    """Ou o envio entra antes do ajuste (ok, e o uso fica em PDF_A), ou o ajuste entra antes (409, uso zero).
    Qualquer outro desfecho (ok com uso zero, 409 com uso ocupado, erro de banco) cai."""
    fazenda = cenario_de_disputa['cenario'].f1
    admin = cenario_de_disputa['admin']
    resultado = _executar({'envio': _envio(cenario_de_disputa, PDF_A),
                           'ajuste': lambda: documentos.ajustar_cota(admin, fazenda, 1)})
    assert resultado['ajuste'] == 'ok'
    assert resultado['envio'] in ('ok', '409')
    enviados = EventoAuditoria.objects.filter(acao='documento_enviado').count()
    ativos = Documento.objects.filter(estado='ativo').count()
    envio_ok = resultado['envio'] == 'ok'
    assert enviados == (1 if envio_ok else 0)
    assert ativos == (1 if envio_ok else 0)
    assert documentos.uso_bytes(fazenda) == (len(PDF_A) if envio_ok else 0)


def test_linha_pendente_e_commitada_e_visivel_por_outra_conexao_durante_o_upload(cenario_de_disputa, arm, monkeypatch):
    """A reserva de cota existe antes do upload: outra conexão (a do teste) vê a linha `pendente` já commitada (#22)."""
    entrou = threading.Event()
    liberar = threading.Event()
    enviar_original = arm.enviar

    def enviar_com_pausa(dados, **campos):
        entrou.set()
        liberar.wait(timeout=30)  # segura o upload para a outra conexão ler o estado reservado
        return enviar_original(dados, **campos)

    monkeypatch.setattr(arm, 'enviar', enviar_com_pausa)
    resultado = {}

    def enviar():
        try:
            documentos.enviar_documento(
                cenario_de_disputa['admin'], cenario_de_disputa['cenario'].f1, PDF_A, 'laudo.pdf',
                cenario_de_disputa['categoria'], cenario_de_disputa['dado'], agora=AGORA)
            resultado['ok'] = True
        finally:
            connection.close()

    thread = threading.Thread(target=enviar)
    thread.start()
    try:
        assert entrou.wait(timeout=30)  # o upload está parado, depois do commit da linha `pendente`
        assert Documento.objects.filter(estado='pendente').count() == 1
        assert documentos.uso_bytes(cenario_de_disputa['cenario'].f1) == len(PDF_A)
    finally:
        liberar.set()  # solta o upload mesmo se uma asserção falhar: a thread não fica presa
        thread.join(timeout=60)
    assert resultado.get('ok') is True
