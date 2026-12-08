"""Trava consultiva da fazenda com espera limitada (PR 138, achado G3 ii, 016 T8.5).

Antes, `pg_advisory_xact_lock` esperava sem limite: um envio parado segurava a fila inteira da fazenda. Agora a espera
tem teto (`settings.ANEXO_ESPERA_TRAVA_MS`) e o estouro vira recusa com texto claro, não um fio pendurado.
"""

import threading

import pytest
from django.db import DatabaseError, connection, connections, transaction

from catalogo import documentos
from catalogo.documentos import DocumentoRecusado
from permissao.categorias_dado import PREFIXO_TRAVA_CATEGORIA_DADO

FAZENDA_ID = 987_654
CATEGORIA_ID = 123_456
CHAVE_DA_TRAVA = (documentos._PREFIXO_TRAVA_COTA << 32) | (FAZENDA_ID & 0xFFFFFFFF)
# (prefixo, identificador, função que trava, mensagem da recusa): a cota da fazenda e a da categoria, cada uma com a sua.
TRAVAS = [
    pytest.param(documentos._PREFIXO_TRAVA_COTA, FAZENDA_ID, documentos._travar_cota,
                 documentos.MENSAGEM_TRAVA_OCUPADA, id='fazenda'),
    pytest.param(documentos._PREFIXO_TRAVA_CATEGORIA, CATEGORIA_ID, documentos._travar_categoria,
                 documentos.MENSAGEM_TRAVA_CATEGORIA_OCUPADA, id='categoria'),
    pytest.param(PREFIXO_TRAVA_CATEGORIA_DADO, CATEGORIA_ID, documentos._travar_categoria_dado,
                 documentos.MENSAGEM_TRAVA_CATEGORIA_DADO_OCUPADA, id='categoria_dado'),
]


def _segurar_trava_em_outra_conexao(segurando, liberar, chave=CHAVE_DA_TRAVA):
    """Outra sessão pega a trava (`chave`) e a mantém até `liberar`. A sessão é de outro fio, como um envio concorrente."""
    try:
        with transaction.atomic(), connection.cursor() as consulta:
            consulta.execute('SELECT pg_advisory_xact_lock(%s)', [chave])
            segurando.set()
            liberar.wait(timeout=60)
    finally:
        connections.close_all()


def test_trava_livre_passa_sem_recusa(transactional_db):
    """Caminho feliz: sem outra sessão segurando a trava, a fazenda é travada e a transação segue."""
    with transaction.atomic():
        documentos._travar_cota(FAZENDA_ID)


@pytest.mark.parametrize('prefixo, identificador, travar, mensagem', TRAVAS)
def test_trava_ocupada_recusa_com_mensagem_clara_em_vez_de_esperar_sem_fim(transactional_db, settings, prefixo, identificador,
                                                                          travar, mensagem):
    """Caminho infeliz: a trava está ocupada. A chamada tem de voltar dentro do teto com a mensagem da sua trava.

    Sem a correção a chamada fica bloqueada até a outra sessão soltar (aqui, para sempre): o fio não termina no prazo e o
    teste falha. A espera de teste é curta por `settings`, para o caso feliz do teto ser medido de verdade.
    """
    settings.ANEXO_ESPERA_TRAVA_MS = 200
    segurando, liberar = threading.Event(), threading.Event()
    dono = threading.Thread(target=_segurar_trava_em_outra_conexao,
                            args=(segurando, liberar, (prefixo << 32) | (identificador & 0xFFFFFFFF)))
    dono.start()
    resultado = []
    try:
        assert segurando.wait(timeout=30), 'a outra sessão não pegou a trava'

        def tentar():
            try:
                with transaction.atomic():
                    travar(identificador)
                resultado.append('travou')
            except BaseException as erro:  # noqa: BLE001 — o teste confere o que a chamada recebeu
                resultado.append(erro)
            finally:
                connections.close_all()

        tentativa = threading.Thread(target=tentar)
        tentativa.start()
        tentativa.join(timeout=10)
        assert not tentativa.is_alive(), 'a chamada ficou esperando a trava sem limite'
        (recebido,) = resultado
        assert isinstance(recebido, DocumentoRecusado)
        assert str(recebido) == mensagem
    finally:
        liberar.set()
        dono.join(timeout=30)


def test_timeout_da_trava_nao_vaza_para_o_resto_da_transacao(transactional_db):
    """Caminho feliz: a espera de até `ANEXO_ESPERA_TRAVA_MS` vale só para a aquisição da trava. Depois de travar, o
    `lock_timeout` da transação volta ao valor que tinha antes (travas posteriores, como `select_for_update`, não herdam o teto)."""
    with transaction.atomic(), connection.cursor() as consulta:
        consulta.execute('SHOW lock_timeout')
        anterior = consulta.fetchone()[0]
        documentos._travar_cota(FAZENDA_ID)
        consulta.execute('SHOW lock_timeout')
        depois = consulta.fetchone()[0]
    assert depois == anterior


def test_estouro_da_trava_deixa_a_transacao_usavel_e_o_timeout_no_valor_anterior(transactional_db, settings):
    """Caminho infeliz: o estouro não aborta a transação (a recusa fica num savepoint) e o `lock_timeout` volta ao anterior,
    então a transação do chamador segue e as travas que vierem depois não estouram com o teto da trava da fazenda."""
    settings.ANEXO_ESPERA_TRAVA_MS = 200
    segurando, liberar = threading.Event(), threading.Event()
    dono = threading.Thread(target=_segurar_trava_em_outra_conexao, args=(segurando, liberar))
    dono.start()
    try:
        assert segurando.wait(timeout=30), 'a outra sessão não pegou a trava'
        with transaction.atomic(), connection.cursor() as consulta:
            consulta.execute('SHOW lock_timeout')
            anterior = consulta.fetchone()[0]
            with pytest.raises(DocumentoRecusado):
                documentos._travar_cota(FAZENDA_ID)
            consulta.execute('SELECT 1')
            assert consulta.fetchone() == (1,)
            consulta.execute('SHOW lock_timeout')
            assert consulta.fetchone()[0] == anterior
    finally:
        liberar.set()
        dono.join(timeout=30)


def _travar_com_chave_que_o_banco_recusa():
    """Único ponto que levanta no caso negativo (o `pytest.raises` envolve só esta chamada, Sonar)."""
    with transaction.atomic():
        documentos._travar_consultiva(1 << 40, 1)


def test_erro_de_banco_que_nao_e_espera_de_trava_continua_erro(transactional_db):
    """Caso negativo: só o SQLSTATE 55P03 (trava indisponível) vira recusa. Chave que o banco não aceita é erro real de
    banco (o SQLSTATE exato depende do driver, então só se confere que não é 55P03)."""
    with pytest.raises(DatabaseError) as informado:
        _travar_com_chave_que_o_banco_recusa()
    assert not isinstance(informado.value, DocumentoRecusado)
    assert getattr(informado.value.__cause__, 'sqlstate', None) != '55P03'


@pytest.mark.parametrize('mensagem', [documentos.MENSAGEM_TRAVA_OCUPADA, documentos.MENSAGEM_TRAVA_CATEGORIA_OCUPADA,
                                      documentos.MENSAGEM_TRAVA_CATEGORIA_DADO_OCUPADA])
def test_trava_ocupada_volta_como_409_na_casca(mensagem):
    """A recusa da trava é "em andamento" na tela (409), como o envio concorrente, para a fazenda e para a categoria."""
    from projeto.documentos_paginas import _recusa_de_documento

    assert _recusa_de_documento(DocumentoRecusado(mensagem))[0] == 409


def test_outra_recusa_segue_400_na_casca():
    """Caso negativo: recusa que não é trava continua 400."""
    from projeto.documentos_paginas import _recusa_de_documento

    assert _recusa_de_documento(DocumentoRecusado('Validade inválida.'))[0] == 400


def test_mensagem_da_trava_de_categoria_nao_fala_de_fazenda():
    """A categoria ocupada (de documento e de dado) tem texto próprio (não "fazenda") e entra no conjunto de recusas fixas da rota."""
    for mensagem in (documentos.MENSAGEM_TRAVA_CATEGORIA_OCUPADA, documentos.MENSAGEM_TRAVA_CATEGORIA_DADO_OCUPADA):
        assert 'fazenda' not in mensagem.lower()
        assert mensagem in documentos.MENSAGENS_DE_RECUSA
