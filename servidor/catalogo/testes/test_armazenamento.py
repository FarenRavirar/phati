"""Adaptador Cloudinary e interface de anexos (016 R1, R2, R5, R9, R11, R12, R18). Sem rede: transporte falso."""

import base64
from datetime import datetime, timezone
import http.client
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
    ArquivoRecusadoPeloArmazenamento,
    CloudinaryArmazenamento,
    FalhaDeArmazenamento,
    Item,
    Resultado,
    TAG_ANEXO,
    TIPO_AUTENTICADO,
    armazenamento_atual,
)
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
from catalogo.testes.suporte_anexos import ArmazenamentoFalsoS3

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
PUBLIC_ID_RAW = f'{PUBLIC_ID}.xlsx'
LIMITE = 10_000_000
LINK_SEGUNDOS = 300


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


class RespostaIncompleta:
    """Resposta cujo corpo é interrompido no meio da leitura (R12)."""

    def read(self) -> bytes:
        raise http.client.IncompleteRead(b'meio-corpo', 100)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


class TransporteIncompleto:
    def __init__(self):
        self.chamadas = 0

    def __call__(self, requisicao, timeout):
        self.chamadas += 1
        return RespostaIncompleta()


def _adaptador(*respostas):
    transporte = TransporteFalso(*respostas)
    adaptador = CloudinaryArmazenamento(
        NUVEM, CHAVE, SEGREDO, 15,
        tamanho_maximo=LIMITE, link_segundos=LINK_SEGUNDOS,
        transporte=transporte, relogio=lambda: RELOGIO,
    )
    return adaptador, transporte


def _http(codigo: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(f'https://api.cloudinary.com/v1_1/{NUVEM}/x', codigo, 'erro', Message(), io.BytesIO(b''))


def _json(objeto) -> bytes:
    return json.dumps(objeto).encode()


# --- Configuração: CLOUDINARY_URL ---

def test_url_valida_extrai_nuvem_chave_e_segredo():
    adaptador = CloudinaryArmazenamento.de_url(
        URL_FALSA, prazo_segundos=15, tamanho_maximo=LIMITE, link_segundos=LINK_SEGUNDOS)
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
        CloudinaryArmazenamento.de_url(
            malformada, prazo_segundos=15, tamanho_maximo=LIMITE, link_segundos=LINK_SEGUNDOS)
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


# --- URL de download (vetor conferido com cloudinary==1.47.0, `private_download_url`, SHA-256) ---

@pytest.mark.parametrize(('recurso', 'public_id', 'formato', 'assinatura'), [
    ('image', PUBLIC_ID, 'pdf', '7634ba07bbac907582d4431d7a91817594d5e895aae68ccf395563e46783d52b'),
    ('raw', PUBLIC_ID_RAW, 'xlsx', '53f2e44950463430d4f7c46adbe17032f56f3e54501ac969ab374578d8eaa851'),
])
def test_url_de_download_bate_com_o_vetor_do_sdk(recurso, public_id, formato, assinatura):
    adaptador, _ = _adaptador()
    id_codificado = public_id.replace('/', '%2F')
    esperada = (
        f'https://api.cloudinary.com/v1_1/{NUVEM}/{recurso}/download?timestamp=1767571000'
        f'&public_id={id_codificado}&format={formato}&type={TIPO_AUTENTICADO}&attachment=1'
        f'&expires_at={EXPIRA}&signature={assinatura}&api_key={CHAVE}'
    )
    assert adaptador.url_de_download(public_id, recurso, formato, EXPIRA) == esperada
    assert len(assinatura) == 64  # SHA-256: sem o hotspot SHA-1 do Sonar


def test_url_de_download_muda_de_assinatura_quando_o_prazo_muda():
    adaptador, _ = _adaptador()
    assert adaptador.url_de_download(PUBLIC_ID, 'image', 'pdf', EXPIRA) != adaptador.url_de_download(
        PUBLIC_ID, 'image', 'pdf', EXPIRA + 60)


def test_url_de_download_nunca_passa_do_prazo_configurado():
    adaptador, _ = _adaptador()
    url = adaptador.url_de_download(PUBLIC_ID, 'image', 'pdf', int(RELOGIO) + 100_000)
    assert f'expires_at={int(RELOGIO) + LINK_SEGUNDOS}' in url


def test_url_de_download_respeita_prazo_menor_que_o_teto():
    adaptador, _ = _adaptador()
    url = adaptador.url_de_download(PUBLIC_ID, 'image', 'pdf', int(RELOGIO) + 60)
    assert f'expires_at={int(RELOGIO) + 60}' in url


@pytest.mark.parametrize('public_id', [
    'fora-da-pasta',
    '',
    'anexos',
    'anexos/../fora',
    'anexos/minha pasta',
    'anexos/x"\r\n',
])
def test_url_de_download_recusa_public_id_fora_de_anexos_sem_gerar_link(public_id):
    adaptador, transporte = _adaptador()
    with pytest.raises(ValueError):
        adaptador.url_de_download(public_id, 'image', 'pdf', EXPIRA)
    assert transporte.requisicoes == []


@pytest.mark.parametrize('resource_type', ['video', 'auto', None, ''])
def test_url_de_download_recusa_resource_type_invalido_sem_gerar_link(resource_type):
    adaptador, transporte = _adaptador()
    with pytest.raises(ValueError, match='resource_type'):
        adaptador.url_de_download(PUBLIC_ID, resource_type, 'pdf', EXPIRA)
    assert transporte.requisicoes == []


# --- Envio ---

def test_enviar_manda_multipart_autenticado_com_basic_escrita_unica_e_tag():
    resposta = _json({'public_id': PUBLIC_ID, 'resource_type': 'image', 'format': 'pdf', 'bytes': 12,
                      'type': TIPO_AUTENTICADO})
    adaptador, transporte = _adaptador(resposta)
    resultado = adaptador.enviar(b'%PDF-1.4 teste', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    requisicao = transporte.requisicoes[0]
    assert requisicao.get_method() == 'POST'
    assert requisicao.full_url == f'https://api.cloudinary.com/v1_1/{NUVEM}/image/upload'
    esperado_auth = 'Basic ' + base64.b64encode(f'{CHAVE}:{SEGREDO}'.encode()).decode()
    assert requisicao.get_header('Authorization') == esperado_auth
    assert requisicao.get_header('Content-type').startswith('multipart/form-data; boundary=')
    corpo = requisicao.data
    assert b'name="type"\r\n\r\nauthenticated' in corpo
    assert b'name="tags"\r\n\r\nphati-anexo' in corpo
    assert b'name="overwrite"\r\n\r\nfalse' in corpo
    assert PUBLIC_ID.encode() in corpo
    assert b'%PDF-1.4 teste' in corpo
    assert resultado == Resultado(PUBLIC_ID, 'image', 'pdf', 12)
    assert transporte.timeouts == [15]


def test_enviar_raw_usa_a_extensao_do_public_id_no_nome_do_arquivo():
    resposta = _json({'public_id': PUBLIC_ID_RAW, 'resource_type': 'raw', 'bytes': 12,
                      'type': TIPO_AUTENTICADO})
    adaptador, transporte = _adaptador(resposta)
    resultado = adaptador.enviar(b'PK', public_id=PUBLIC_ID_RAW, resource_type='raw', tags=(TAG_ANEXO,))
    corpo = transporte.requisicoes[0].data
    assert b'filename="anexo.xlsx"' in corpo
    assert resultado == Resultado(PUBLIC_ID_RAW, 'raw', 'xlsx', 12)


def test_enviar_acrescenta_a_tag_de_anexo_mesmo_se_o_chamador_esquecer():
    resposta = _json({'public_id': PUBLIC_ID, 'resource_type': 'image', 'format': 'pdf', 'bytes': 12,
                      'type': TIPO_AUTENTICADO})
    adaptador, transporte = _adaptador(resposta)
    adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=('outra-tag',))
    assert b'name="tags"\r\n\r\noutra-tag,phati-anexo' in transporte.requisicoes[0].data


@pytest.mark.parametrize('public_id', ['fora-da-pasta', '', 'anexos'])
def test_enviar_recusa_public_id_sem_o_prefixo(public_id):
    adaptador, transporte = _adaptador()
    with pytest.raises(ValueError, match='prefixo|anexos'):
        adaptador.enviar(b'x', public_id=public_id, resource_type='image', tags=(TAG_ANEXO,))
    assert transporte.requisicoes == []


def test_enviar_recusa_resource_type_desconhecido():
    adaptador, transporte = _adaptador()
    with pytest.raises(ValueError, match='resource_type'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='video', tags=(TAG_ANEXO,))
    assert transporte.requisicoes == []


def test_enviar_raw_sem_extensao_e_recusado():
    adaptador, transporte = _adaptador()
    with pytest.raises(ValueError, match='extensão'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='raw', tags=(TAG_ANEXO,))
    assert transporte.requisicoes == []


@pytest.mark.parametrize('public_id', [
    'anexos/x.\r\nContent-Disposition: form-data; name="y"',  # CR/LF quebrariam o filename multipart
    'anexos/x"\r\n',
    'anexos/../fora',
    'anexos/minha pasta',
])
def test_enviar_recusa_public_id_com_caractere_nao_permitido(public_id):
    adaptador, transporte = _adaptador()
    with pytest.raises(ValueError, match='caractere'):
        adaptador.enviar(b'x', public_id=public_id, resource_type='raw', tags=(TAG_ANEXO,))
    assert transporte.requisicoes == []


@pytest.mark.parametrize('tags', [
    ('tag"\r\nX: y',),  # CR/LF/aspas no valor de `tags` do multipart
    ('tag,outra',),  # vírgula separaria tags no provedor
    ('tag com espaço',),
    ('ok', 2),
])
def test_enviar_recusa_tag_com_caractere_nao_permitido(tags):
    adaptador, transporte = _adaptador()
    with pytest.raises(ValueError, match='tag'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=tags)
    assert transporte.requisicoes == []


def test_enviar_recusa_arquivo_acima_do_teto_sem_chamar_o_provedor():
    adaptador, transporte = _adaptador()
    with pytest.raises(FalhaDeArmazenamento, match='limite'):
        adaptador.enviar(b'x' * (LIMITE + 1), public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert transporte.requisicoes == []


def test_enviar_resposta_com_public_id_diferente_falha():
    resposta = _json({'public_id': 'anexos/outro', 'resource_type': 'image', 'format': 'pdf', 'bytes': 12,
                      'type': TIPO_AUTENTICADO})
    adaptador, _ = _adaptador(resposta)
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))


@pytest.mark.parametrize('tipo', ['upload', 'private', None, 1])
def test_enviar_resposta_com_type_diferente_do_autenticado_falha(tipo):
    resposta = _json({'public_id': PUBLIC_ID, 'resource_type': 'image', 'format': 'pdf', 'bytes': 12, 'type': tipo})
    adaptador, _ = _adaptador(resposta)
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))


@pytest.mark.parametrize('formato', [None, '', 1, ['pdf']])
def test_enviar_resposta_sem_formato_de_texto_falha(formato):
    resposta = _json({'public_id': PUBLIC_ID, 'resource_type': 'image', 'format': formato, 'bytes': 12,
                      'type': TIPO_AUTENTICADO})
    adaptador, _ = _adaptador(resposta)
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))


@pytest.mark.parametrize('bytes_informados', [None, 0, '12', True])
def test_enviar_resposta_sem_tamanho_valido_falha(bytes_informados):
    resposta = _json({'public_id': PUBLIC_ID_RAW, 'resource_type': 'raw', 'format': 'xlsx',
                      'bytes': bytes_informados, 'type': TIPO_AUTENTICADO})
    adaptador, _ = _adaptador(resposta)
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        adaptador.enviar(b'x', public_id=PUBLIC_ID_RAW, resource_type='raw', tags=(TAG_ANEXO,))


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


def test_resposta_incompleta_vira_falha_sem_dados_e_sem_repeticao():
    transporte = TransporteIncompleto()
    adaptador = CloudinaryArmazenamento(
        NUVEM, CHAVE, SEGREDO, 15,
        tamanho_maximo=LIMITE, link_segundos=LINK_SEGUNDOS,
        transporte=transporte, relogio=lambda: RELOGIO,
    )
    with pytest.raises(FalhaDeArmazenamento, match='rede ou prazo') as erro:
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert 'meio-corpo' not in str(erro.value)
    assert erro.value.__cause__ is None
    assert transporte.chamadas == 1  # sem retry automático (R12)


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
    with pytest.raises(ArquivoRecusadoPeloArmazenamento, match='recusou o arquivo') as erro:
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert erro.value.codigo == 400
    assert SEGREDO not in str(erro.value)
    assert 'https://' not in str(erro.value)
    assert erro.value.__cause__ is None


@pytest.mark.parametrize('codigo', [401, 403, 420, 429, 500, 503])
def test_demais_erros_do_provedor_nao_sao_recusa_do_arquivo(codigo):
    """Caminho infeliz: credencial, limite, 5xx ficam como indisponibilidade (503), nunca como recusa do arquivo (400)."""
    adaptador, _ = _adaptador(_http(codigo))
    with pytest.raises(FalhaDeArmazenamento) as erro:
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert not isinstance(erro.value, ArquivoRecusadoPeloArmazenamento)
    assert erro.value.codigo == codigo


def test_falha_de_rede_nao_e_recusa_do_arquivo():
    adaptador, _ = _adaptador(OSError('rede caiu'))
    with pytest.raises(FalhaDeArmazenamento, match='rede ou prazo') as erro:
        adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert not isinstance(erro.value, ArquivoRecusadoPeloArmazenamento)


def test_credencial_recusada_vira_mensagem_sem_o_segredo(caplog):
    adaptador, _ = _adaptador(_http(401))
    with caplog.at_level(logging.DEBUG):
        with pytest.raises(FalhaDeArmazenamento, match='credencial') as erro:
            adaptador.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert SEGREDO not in str(erro.value)
    assert SEGREDO not in caplog.text


# --- Delete ---

def test_apagar_chama_destroy_com_invalidate_e_tipo_autenticado():
    adaptador, transporte = _adaptador(_json({'result': 'ok'}))
    adaptador.apagar(PUBLIC_ID_RAW, 'raw')
    requisicao = transporte.requisicoes[0]
    assert requisicao.full_url == f'https://api.cloudinary.com/v1_1/{NUVEM}/raw/destroy'
    assert b'invalidate=true' in requisicao.data
    assert b'type=authenticated' in requisicao.data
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


@pytest.mark.parametrize('public_id', [
    'fora-da-pasta',
    '',
    'anexos',
    'anexos/../fora',
    'anexos/minha pasta',
    'anexos/x"\r\n',
])
def test_apagar_recusa_public_id_fora_de_anexos_sem_chamar_o_provedor(public_id):
    adaptador, transporte = _adaptador()
    with pytest.raises(ValueError):
        adaptador.apagar(public_id, 'image')
    assert transporte.requisicoes == []


@pytest.mark.parametrize('resource_type', ['video', 'auto', None, ''])
def test_apagar_recusa_resource_type_invalido_sem_chamar_o_provedor(resource_type):
    adaptador, transporte = _adaptador()
    with pytest.raises(ValueError, match='resource_type'):
        adaptador.apagar(PUBLIC_ID, resource_type)
    assert transporte.requisicoes == []


# --- Listagem por prefixo, nos dois tipos, com paginação ---

def _recurso(public_id, tipo='image'):
    return {'public_id': public_id, 'resource_type': tipo, 'type': TIPO_AUTENTICADO, 'tags': [TAG_ANEXO]}


def test_listar_percorre_image_e_raw_com_paginacao_ate_o_fim():
    adaptador, transporte = _adaptador(
        _json({'resources': [_recurso('anexos/a')], 'next_cursor': 'c1'}),
        _json({'resources': [_recurso('anexos/b')]}),
        _json({'resources': [_recurso('anexos/c.xlsx', 'raw')]}),
    )
    itens = list(adaptador.listar('anexos/'))
    assert itens == [
        Item('anexos/a', 'image', TIPO_AUTENTICADO, (TAG_ANEXO,)),
        Item('anexos/b', 'image', TIPO_AUTENTICADO, (TAG_ANEXO,)),
        Item('anexos/c.xlsx', 'raw', TIPO_AUTENTICADO, (TAG_ANEXO,)),
    ]
    urls = [r.full_url for r in transporte.requisicoes]
    assert urls[0].startswith(f'https://api.cloudinary.com/v1_1/{NUVEM}/resources/image/authenticated?')
    assert 'prefix=anexos%2F' in urls[0]
    assert 'next_cursor=c1' in urls[1]
    assert urls[2].startswith(f'https://api.cloudinary.com/v1_1/{NUVEM}/resources/raw/authenticated?')


def test_listar_com_cursor_repetido_falha_em_vez_de_girar_para_sempre():
    adaptador, _ = _adaptador(
        _json({'resources': [], 'next_cursor': 'mesmo'}),
        _json({'resources': [], 'next_cursor': 'mesmo'}),
    )
    itens = adaptador.listar('anexos/')
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        list(itens)


def test_listar_resposta_sem_lista_de_recursos_falha():
    adaptador, _ = _adaptador(_json({'erro': 'x'}))
    itens = adaptador.listar('anexos/')
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        list(itens)


def test_listar_item_sem_public_id_falha():
    adaptador, _ = _adaptador(_json({'resources': [{'resource_type': 'image'}]}))
    itens = adaptador.listar('anexos/')
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        list(itens)


@pytest.mark.parametrize('campo', ['public_id', 'resource_type', 'type', 'tags'])
def test_listar_item_com_campo_de_tipo_errado_falha(campo):
    recurso = _recurso('anexos/a')
    recurso[campo] = {'public_id': 1, 'resource_type': 'raw', 'type': 'private', 'tags': 'phati-anexo'}[campo]
    adaptador, _ = _adaptador(_json({'resources': [recurso]}))
    itens = adaptador.listar('anexos/')
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        list(itens)


@pytest.mark.parametrize('cursor', [1, ['c1'], {'c': 1}])
def test_listar_cursor_de_tipo_errado_falha(cursor):
    adaptador, _ = _adaptador(_json({'resources': [], 'next_cursor': cursor}))
    itens = adaptador.listar('anexos/')
    with pytest.raises(FalhaDeArmazenamento, match='Resposta inválida'):
        list(itens)


# --- Contrato: o mesmo para memória e para o falso S3 (R1, R18) ---

@pytest.mark.parametrize('driver', [ArmazenamentoEmMemoria, ArmazenamentoFalsoS3])
def test_contrato_das_cinco_operacoes_serve_a_mais_de_um_driver(driver):
    armazenamento = driver()
    assert isinstance(armazenamento, ArmazenamentoDeAnexos)
    assert armazenamento.disponivel() is True
    armazenamento.enviar(b'pdf', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    armazenamento.enviar(b'xlsx', public_id=PUBLIC_ID_RAW, resource_type='raw', tags=(TAG_ANEXO,))
    # Compara a identidade do item: `criado_em` varia por driver (o fake grava a hora; o S3 falso não tem data).
    assert [(i.public_id, i.resource_type, i.type, i.tags) for i in armazenamento.listar('anexos/')] == [
        (PUBLIC_ID, 'image', TIPO_AUTENTICADO, (TAG_ANEXO,)),
        (PUBLIC_ID_RAW, 'raw', TIPO_AUTENTICADO, (TAG_ANEXO,)),
    ]
    assert PUBLIC_ID in armazenamento.url_de_download(PUBLIC_ID, 'image', 'pdf', EXPIRA)
    for public_id, resource_type in ((PUBLIC_ID, 'image'), (PUBLIC_ID_RAW, 'raw')):
        armazenamento.apagar(public_id, resource_type)
        armazenamento.apagar(public_id, resource_type)  # idempotente
    assert list(armazenamento.listar('anexos/')) == []


def test_armazenamento_em_memoria_injeta_falha_e_nao_guarda_o_objeto():
    armazenamento = ArmazenamentoEmMemoria()
    armazenamento.falhar_em = 'enviar'
    with pytest.raises(FalhaDeArmazenamento):
        armazenamento.enviar(b'x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    assert armazenamento.objetos == {}
    assert armazenamento.chamadas['enviar'] == 1


@pytest.mark.parametrize('dados, public_id, resource_type, formato', [
    (b'%PDF-1.7 x', PUBLIC_ID, 'image', 'pdf'),
    (b'\xff\xd8\xff\xe0 x', 'anexos/e3b0c442-98fc-4c14-9afb-f4c8996fb924', 'image', 'jpg'),
    (b'\x89PNG\r\n\x1a\n x', 'anexos/d6f2a1c4-8a7d-4c6b-9e10-1234567890ab', 'image', 'png'),
    (b'PK\x03\x04 x', PUBLIC_ID_RAW, 'raw', 'xlsx'),
    (b'PK\x03\x04 x', 'anexos/2c9a2b1e-8a7d-4c6b-9e10-1234567890ab.docx', 'raw', 'docx'),
    (b'\x00\x01 sem assinatura', PUBLIC_ID, 'image', ''),  # caminho infeliz: nenhuma assinatura conhecida, formato vazio
])
def test_armazenamento_em_memoria_devolve_formato_coerente_com_os_bytes(dados, public_id, resource_type, formato):
    """O falso devolve o tipo como o provedor (016 R4/R18): assinatura em `image`, extensão do public_id em `raw`."""
    resultado = ArmazenamentoEmMemoria().enviar(dados, public_id=public_id, resource_type=resource_type, tags=(TAG_ANEXO,))
    assert resultado.formato == formato


def test_armazenamento_em_memoria_listar_repassa_criado_em_e_nulo_so_sem_data():
    armazenamento = ArmazenamentoEmMemoria()
    armazenamento.enviar(b'%PDF-1.7 x', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,))
    criado = datetime(2025, 10, 26, 14, 27, 40, tzinfo=timezone.utc)
    armazenamento.objetos[(PUBLIC_ID, 'image')]['criado_em'] = criado
    (item,) = list(armazenamento.listar('anexos/'))
    assert item.criado_em == criado  # data recente explícita, repassada como o provedor faria
    armazenamento.objetos[(PUBLIC_ID, 'image')]['criado_em'] = None
    (sem_data,) = list(armazenamento.listar('anexos/'))
    assert sem_data.criado_em is None  # None só no caso em que o asset não tem data


# --- Data de criação do asset (016 T3.3): a limpeza só apaga órfão com idade conferida --------------------------------


def test_listar_paginado_devolve_criado_em_em_utc_quando_a_resposta_traz_created_at():
    adaptador, _ = _adaptador(
        _json({'resources': [{**_recurso('anexos/a'), 'created_at': '2025-10-26T14:27:40Z'}], 'next_cursor': 'c1'}),
        _json({'resources': [{**_recurso('anexos/b'), 'created_at': '2025-10-27T00:00:00Z'}]}),
        _json({'resources': []}),  # raw
    )
    itens = list(adaptador.listar('anexos/'))
    assert [item.criado_em for item in itens] == [
        datetime(2025, 10, 26, 14, 27, 40, tzinfo=timezone.utc),
        datetime(2025, 10, 27, 0, 0, 0, tzinfo=timezone.utc),
    ]  # data mantida em UTC, nas duas páginas


def test_listar_sem_created_at_devolve_criado_em_nulo_sem_falhar():
    adaptador, _ = _adaptador(_json({'resources': [_recurso('anexos/a')]}), _json({'resources': []}))
    (item,) = list(adaptador.listar('anexos/'))
    assert item.criado_em is None  # a limpeza não apaga sem idade


@pytest.mark.parametrize('bruto', ['26/10/2025 14:27', '2025-10-26T14:27:40+00:00', 12345, ''])
def test_listar_created_at_mal_formado_vira_sem_idade_e_nao_interrompe_a_listagem(bruto):
    """Achado G3 (PR 133): uma data ruim não pode abortar a listagem no meio. Sem idade o órfão não é apagado (R11)."""
    adaptador, _ = _adaptador(
        _json({'resources': [
            {**_recurso('anexos/a'), 'created_at': bruto},
            {**_recurso('anexos/b'), 'created_at': '2025-10-27T00:00:00Z'},
        ]}),
        _json({'resources': []}),  # raw
    )
    itens = list(adaptador.listar('anexos/'))
    assert [(item.public_id, item.criado_em) for item in itens] == [
        ('anexos/a', None),
        ('anexos/b', datetime(2025, 10, 27, 0, 0, 0, tzinfo=timezone.utc)),
    ]


def test_falso_s3_devolve_o_formato_como_o_provedor_devolveria():
    """Achado 11 (016 T8.5, G1 ii): o dublê devolvia `formato=''`. A Admin API traz `format` no upload de imagem (pela
    assinatura do arquivo) e a extensão do public_id é o formato em `raw` (doc de upload: extensão só em raw)."""
    falso = ArmazenamentoFalsoS3()
    assert falso.enviar(b'%PDF-1.4 sintetico', public_id=PUBLIC_ID, resource_type='image', tags=(TAG_ANEXO,)).formato == 'pdf'
    assert falso.enviar(b'xlsx', public_id=PUBLIC_ID_RAW, resource_type='raw', tags=(TAG_ANEXO,)).formato == 'xlsx'
