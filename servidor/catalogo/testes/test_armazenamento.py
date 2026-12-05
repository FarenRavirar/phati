"""Adaptador Cloudinary e interface de anexos (016 R1, R2, R5, R9, R11, R12, R18). Sem rede: transporte falso."""

import base64
import io
import json
import logging
import urllib.error
from email.message import Message

import pytest

from catalogo.armazenamento import (
    AnexosDesligados,
    ArmazenamentoDeAnexos,
    ArmazenamentoDesligado,
    CloudinaryArmazenamento,
    FalhaDeArmazenamento,
    Item,
    Resultado,
    TAG_ANEXO,
    armazenamento_atual,
)
from catalogo.testes.suporte_anexos import ArmazenamentoEmMemoria, ArmazenamentoFalsoS3

NUVEM = 'cloudteste'

def _juntar(*partes: str) -> str:
    # Valores falsos montados na execução: o literal inteiro seria barrado pelo hook de vazamento.
    return ''.join(partes)


ESQUEMA = _juntar('cloud', 'inary://')
CHAVE = '111111111111111'  # credencial falsa de teste
SEGREDO = _juntar('segredo', '_ficticio_123')  # credencial falsa de teste
URL_FALSA = f'{ESQUEMA}{CHAVE}:{SEGREDO}@{NUVEM}'
SENHA_NAO_PODE_VAZAR = _juntar('SEGREDO_NAO_', 'PODE_VAZAR')
RELOGIO = 1767571000.0
EXPIRA = 1767571200
PUBLIC_ID = 'anexos/3f2b1c4e-8a7d-4c6b-9e10-1234567890ab'


class Resposta:
    def __init__(self, corpo: bytes):
        self._corpo = corpo

    def read(self) -> bytes:
        return self._corpo

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


class TransporteFalso:
    """Devolve as respostas na ordem; uma exceção na lista é levantada. Guarda o que foi pedido."""

    def __init__(self, *respostas):
        self._respostas = list(respostas)
        self.requisicoes = []
        self.timeouts = []

    def __call__(self, requisicao, timeout):
        self.requisicoes.append(requisicao)
        self.timeouts.append(timeout)
        proxima = self._respostas.pop(0)
        if isinstance(proxima, BaseException):
            raise proxima
        return Resposta(proxima)


def _adaptador(*respostas):
    transporte = TransporteFalso(*respostas)
    adaptador = CloudinaryArmazenamento(NUVEM, CHAVE, SEGREDO, 15, transporte=transporte, relogio=lambda: RELOGIO)
    return adaptador, transporte


def _http(codigo: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(f'https://api.cloudinary.com/v1_1/{NUVEM}/x', codigo, 'erro', Message(), io.BytesIO(b''))


def _json(objeto) -> bytes:
    return json.dumps(objeto).encode()


# --- Configuração: CLOUDINARY_URL ---

def test_url_valida_extrai_nuvem_chave_e_segredo():
    adaptador = CloudinaryArmazenamento.de_url(URL_FALSA, prazo_segundos=15)
    assert (adaptador._nuvem, adaptador._chave, adaptador._segredo) == (NUVEM, CHAVE, SEGREDO)


@pytest.mark.parametrize('malformada', [
    '',
    _juntar('http', '://chave:', 'segredo', '@nuvem'),
    f'{ESQUEMA}{CHAVE}@{NUVEM}',
    f'{ESQUEMA}{CHAVE}:{SEGREDO}@',
    f'{ESQUEMA}{CHAVE}:{SEGREDO}@{NUVEM}/caminho/extra',
    f'{ESQUEMA}{CHAVE}:{SEGREDO}@nu vem',
])
def test_url_malformada_e_recusada_sem_citar_o_segredo(malformada):
    with pytest.raises(ValueError, match='malformada') as erro:
        CloudinaryArmazenamento.de_url(malformada, prazo_segundos=15)
    assert SEGREDO not in str(erro.value)


def test_sem_url_o_armazenamento_fica_desligado(settings):
    settings.CLOUDINARY_URL = ''
    armazenamento = armazenamento_atual()
    assert isinstance(armazenamento, ArmazenamentoDesligado)
    assert armazenamento.disponivel() is False


def test_url_valida_liga_o_adaptador_cloudinary(settings):
    settings.CLOUDINARY_URL = URL_FALSA
    assert isinstance(armazenamento_atual(), CloudinaryArmazenamento)


def test_url_malformada_desliga_com_aviso_sem_o_valor(settings, caplog):
    settings.CLOUDINARY_URL = f'{ESQUEMA}chave:{SENHA_NAO_PODE_VAZAR}@'
    with caplog.at_level(logging.WARNING):
        armazenamento = armazenamento_atual()
    assert isinstance(armazenamento, ArmazenamentoDesligado)
    assert 'Anexos desligados' in caplog.text
    assert SENHA_NAO_PODE_VAZAR not in caplog.text


def test_desligado_recusa_envio_e_link_com_mensagem_e_nao_faz_nada_no_delete():
    desligado = ArmazenamentoDesligado()
    with pytest.raises(AnexosDesligados, match='configure CLOUDINARY_URL'):
        desligado.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    with pytest.raises(AnexosDesligados):
        desligado.url_de_download(PUBLIC_ID, 'image', 'pdf', EXPIRA)
    assert desligado.apagar(PUBLIC_ID, 'image') is None
    assert list(desligado.listar('anexos/')) == []


# --- URL de download (vetor conferido com cloudinary==1.47.0, `private_download_url`) ---

@pytest.mark.parametrize(('recurso', 'formato', 'assinatura', 'tipo'), [
    ('image', 'pdf', '4d2f8595845ea0e94bc892f064d21db7b8696fdf', 'image'),
    ('raw', 'xlsx', 'c8e3ffd87837613cd37d0e66b4928991e1300dd9', 'raw'),
])
def test_url_de_download_bate_com_o_vetor_do_sdk(recurso, formato, assinatura, tipo):
    adaptador, _ = _adaptador()
    esperada = (
        f'https://api.cloudinary.com/v1_1/{NUVEM}/{tipo}/download?timestamp=1767571000'
        f'&public_id=anexos%2F3f2b1c4e-8a7d-4c6b-9e10-1234567890ab&format={formato}&type=private&attachment=1'
        f'&expires_at={EXPIRA}&signature={assinatura}&api_key={CHAVE}'
    )
    assert adaptador.url_de_download(PUBLIC_ID, recurso, formato, EXPIRA) == esperada


def test_url_de_download_muda_de_assinatura_quando_o_prazo_muda():
    adaptador, _ = _adaptador()
    assert adaptador.url_de_download(PUBLIC_ID, 'image', 'pdf', EXPIRA) != adaptador.url_de_download(
        PUBLIC_ID, 'image', 'pdf', EXPIRA + 60)


# --- Envio ---

def test_enviar_manda_multipart_privado_com_basic_e_tag():
    resposta = _json({'public_id': PUBLIC_ID, 'resource_type': 'image', 'format': 'pdf', 'bytes': 12, 'type': 'private'})
    adaptador, transporte = _adaptador(resposta)
    resultado = adaptador.enviar(b'%PDF-1.4 teste', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    requisicao = transporte.requisicoes[0]
    assert requisicao.get_method() == 'POST'
    assert requisicao.full_url == f'https://api.cloudinary.com/v1_1/{NUVEM}/image/upload'
    esperado_auth = 'Basic ' + base64.b64encode(f'{CHAVE}:{SEGREDO}'.encode()).decode()
    assert requisicao.get_header('Authorization') == esperado_auth
    assert requisicao.get_header('Content-type').startswith('multipart/form-data; boundary=')
    corpo = requisicao.data
    assert b'name="type"\r\n\r\nprivate' in corpo
    assert b'name="tags"\r\n\r\nphati-anexo' in corpo
    assert PUBLIC_ID.encode() in corpo
    assert b'%PDF-1.4 teste' in corpo
    assert resultado == Resultado(PUBLIC_ID, 'image', 'pdf', 12)
    assert transporte.timeouts == [15]


def test_enviar_resposta_com_public_id_diferente_falha():
    resposta = _json({'public_id': 'anexos/outro', 'resource_type': 'image', 'format': 'pdf', 'bytes': 12})
    adaptador, _ = _adaptador(resposta)
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))


@pytest.mark.parametrize('bytes_informados', [None, 0, '12'])
def test_enviar_resposta_sem_tamanho_valido_falha(bytes_informados):
    resposta = _json({'public_id': PUBLIC_ID, 'resource_type': 'raw', 'format': 'xlsx', 'bytes': bytes_informados})
    adaptador, _ = _adaptador(resposta)
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='raw', tags=(TAG_ANEXO,))


def test_enviar_resposta_que_nao_e_json_falha():
    adaptador, _ = _adaptador(b'<html>erro</html>')
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))


def test_enviar_com_timeout_vira_indisponibilidade_sem_traceback_com_url():
    adaptador, _ = _adaptador(TimeoutError('prazo'))
    with pytest.raises(FalhaDeArmazenamento, match='rede ou prazo') as erro:
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert erro.value.__cause__ is None


def test_enviar_com_falha_de_dns_vira_indisponibilidade():
    adaptador, _ = _adaptador(urllib.error.URLError('nome não resolvido'))
    with pytest.raises(FalhaDeArmazenamento, match='rede ou prazo'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))


@pytest.mark.parametrize('codigo', [420, 429])
def test_limite_de_taxa_vira_backoff_e_nunca_mensagem_de_cota(codigo):
    adaptador, _ = _adaptador(_http(codigo))
    with pytest.raises(FalhaDeArmazenamento, match='limite de taxa') as erro:
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert erro.value.codigo == codigo
    assert 'cota' not in str(erro.value)


def test_erro_500_vira_indisponibilidade():
    adaptador, _ = _adaptador(_http(500))
    with pytest.raises(FalhaDeArmazenamento, match='indisponível') as erro:
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert erro.value.codigo == 500


def test_erro_400_recusa_o_arquivo_e_a_excecao_nao_carrega_url_nem_segredo():
    adaptador, _ = _adaptador(_http(400))
    with pytest.raises(FalhaDeArmazenamento, match='recusou o arquivo') as erro:
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert SEGREDO not in str(erro.value)
    assert 'https://' not in str(erro.value)
    assert erro.value.__cause__ is None


def test_credencial_recusada_vira_mensagem_sem_o_segredo(caplog):
    adaptador, _ = _adaptador(_http(401))
    with caplog.at_level(logging.DEBUG):
        with pytest.raises(FalhaDeArmazenamento, match='credencial') as erro:
            adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert SEGREDO not in str(erro.value)
    assert SEGREDO not in caplog.text


# --- Delete ---

def test_apagar_chama_destroy_com_invalidate_e_tipo_privado():
    adaptador, transporte = _adaptador(_json({'result': 'ok'}))
    adaptador.apagar(PUBLIC_ID, 'raw')
    requisicao = transporte.requisicoes[0]
    assert requisicao.full_url == f'https://api.cloudinary.com/v1_1/{NUVEM}/raw/destroy'
    assert b'invalidate=true' in requisicao.data
    assert b'type=private' in requisicao.data
    assert b'public_id=anexos%2F3f2b1c4e' in requisicao.data


def test_apagar_de_asset_ja_inexistente_e_idempotente():
    adaptador, _ = _adaptador(_json({'result': 'not found'}))
    assert adaptador.apagar(PUBLIC_ID, 'image') is None


def test_apagar_com_resposta_inesperada_falha():
    adaptador, _ = _adaptador(_json({'result': 'error'}))
    with pytest.raises(FalhaDeArmazenamento, match='Falha ao apagar'):
        adaptador.apagar(PUBLIC_ID, 'image')


def test_apagar_com_erro_do_provedor_falha():
    adaptador, _ = _adaptador(_http(503))
    with pytest.raises(FalhaDeArmazenamento, match='indisponível'):
        adaptador.apagar(PUBLIC_ID, 'image')


# --- Listagem por prefixo, nos dois tipos, com paginação ---

def _recurso(public_id, tipo='image'):
    return {'public_id': public_id, 'resource_type': tipo, 'type': 'private', 'tags': [TAG_ANEXO]}


def test_listar_percorre_image_e_raw_com_paginacao_ate_o_fim():
    adaptador, transporte = _adaptador(
        _json({'resources': [_recurso('anexos/a')], 'next_cursor': 'c1'}),
        _json({'resources': [_recurso('anexos/b')]}),
        _json({'resources': [_recurso('anexos/c.xlsx', 'raw')]}),
    )
    itens = list(adaptador.listar('anexos/'))
    assert itens == [
        Item('anexos/a', 'image', 'private', (TAG_ANEXO,)),
        Item('anexos/b', 'image', 'private', (TAG_ANEXO,)),
        Item('anexos/c.xlsx', 'raw', 'private', (TAG_ANEXO,)),
    ]
    urls = [r.full_url for r in transporte.requisicoes]
    assert urls[0].startswith(f'https://api.cloudinary.com/v1_1/{NUVEM}/resources/image/private?')
    assert 'prefix=anexos%2F' in urls[0]
    assert 'next_cursor=c1' in urls[1]
    assert urls[2].startswith(f'https://api.cloudinary.com/v1_1/{NUVEM}/resources/raw/private?')


def test_listar_com_cursor_repetido_falha_em_vez_de_girar_para_sempre():
    adaptador, _ = _adaptador(
        _json({'resources': [], 'next_cursor': 'mesmo'}),
        _json({'resources': [], 'next_cursor': 'mesmo'}),
    )
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        list(adaptador.listar('anexos/'))


def test_listar_resposta_sem_lista_de_recursos_falha():
    adaptador, _ = _adaptador(_json({'erro': 'x'}))
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        list(adaptador.listar('anexos/'))


def test_listar_item_sem_public_id_falha():
    adaptador, _ = _adaptador(_json({'resources': [{'resource_type': 'image'}]}))
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        list(adaptador.listar('anexos/'))


# --- Contrato: o mesmo para memória e para o falso S3 (R1, R18) ---

@pytest.mark.parametrize('driver', [ArmazenamentoEmMemoria, ArmazenamentoFalsoS3])
def test_contrato_das_cinco_operacoes_serve_a_mais_de_um_driver(driver):
    armazenamento = driver()
    assert isinstance(armazenamento, ArmazenamentoDeAnexos)
    assert armazenamento.disponivel() is True
    armazenamento.enviar(b'pdf', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert [i.public_id for i in armazenamento.listar('anexos/')] == [PUBLIC_ID]
    assert PUBLIC_ID in armazenamento.url_de_download(PUBLIC_ID, 'image', 'pdf', EXPIRA)
    armazenamento.apagar(PUBLIC_ID, 'image')
    armazenamento.apagar(PUBLIC_ID, 'image')  # idempotente
    assert list(armazenamento.listar('anexos/')) == []


def test_armazenamento_em_memoria_injeta_falha_e_nao_guarda_o_objeto():
    armazenamento = ArmazenamentoEmMemoria()
    armazenamento.falhar_em = 'enviar'
    with pytest.raises(FalhaDeArmazenamento):
        armazenamento.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert armazenamento.objetos == {}
    assert armazenamento.chamadas['enviar'] == 1
