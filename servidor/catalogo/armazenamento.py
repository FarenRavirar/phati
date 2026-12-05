"""Armazenamento de anexos (016 R1, R2, R5, R9, R12).

A interface `ArmazenamentoDeAnexos` é o único contrato que o serviço de documentos enxerga. Só este módulo conhece a
Cloudinary: a URL do provedor, a assinatura e o HTTP. O adaptador S3 da 017 entra como outra subclasse, sem segundo padrão.
"""

import abc
import base64
import hashlib
import json
import logging
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any

from django.conf import settings

log = logging.getLogger(__name__)

PREFIXO_ANEXOS = 'anexos/'  # constante de código, não configuração (R5): o delete e a limpeza dependem dele
TAG_ANEXO = 'phati-anexo'  # marca de todo upload; a limpeza só apaga asset com esta tag
TIPO_PRIVADO = 'private'
TIPOS_DE_RECURSO_LISTADOS = ('image', 'raw')  # PDF/JPG/PNG são `image`; DOCX/XLSX são `raw` (R5)
TAMANHO_DE_PAGINA = 100
API_CLOUDINARY = 'https://api.cloudinary.com/v1_1'
_CLOUDINARY_URL = re.compile(r'cloudinary://(?P<chave>[^:/@\s]+):(?P<segredo>[^@/\s]+)@(?P<nuvem>[A-Za-z0-9_-]+)/?')


class AnexosDesligados(Exception):
    """Recurso sem `CLOUDINARY_URL` válida: o chamador mostra a mensagem de desligamento (R2)."""


class FalhaDeArmazenamento(Exception):
    """Falha do provedor ou de rede. A mensagem nunca traz URL, chave nem assinatura (R12)."""

    def __init__(self, mensagem: str, codigo: int | None = None):
        super().__init__(mensagem)
        self.codigo = codigo


@dataclass(frozen=True)
class Resultado:
    public_id: str
    resource_type: str
    formato: str
    tamanho_bytes: int


@dataclass(frozen=True)
class Item:
    public_id: str
    resource_type: str
    type: str
    tags: tuple[str, ...]


class ArmazenamentoDeAnexos(abc.ABC):
    """Contrato de um provedor de anexos. Todo driver implementa as cinco operações."""

    @abc.abstractmethod
    def disponivel(self) -> bool: ...

    @abc.abstractmethod
    def enviar(self, dados: bytes, *, public_id: str, resource_type: str, tags: tuple[str, ...]) -> Resultado: ...

    @abc.abstractmethod
    def url_de_download(self, public_id: str, resource_type: str, formato: str, expires_em: int) -> str: ...

    @abc.abstractmethod
    def apagar(self, public_id: str, resource_type: str) -> None: ...

    @abc.abstractmethod
    def listar(self, prefixo: str) -> Iterator[Item]: ...


class ArmazenamentoDesligado(ArmazenamentoDeAnexos):
    """Usado quando não há `CLOUDINARY_URL` válida: nada é enviado, e o delete e a listagem não fazem nada."""

    def disponivel(self) -> bool:
        return False

    def enviar(self, dados: bytes, *, public_id: str, resource_type: str, tags: tuple[str, ...]) -> Resultado:
        raise AnexosDesligados('Anexos desligados: configure CLOUDINARY_URL no servidor')

    def url_de_download(self, public_id: str, resource_type: str, formato: str, expires_em: int) -> str:
        raise AnexosDesligados('Anexos desligados: configure CLOUDINARY_URL no servidor')

    def apagar(self, public_id: str, resource_type: str) -> None:
        return None

    def listar(self, prefixo: str) -> Iterator[Item]:
        return iter(())


def _mensagem_do_codigo(codigo: int) -> str:
    if codigo in (420, 429):
        return 'Armazenamento com limite de taxa; tente de novo mais tarde.'  # backoff, nunca mensagem de cota (R12)
    if codigo in (401, 403):
        return 'Armazenamento recusou a credencial.'
    if codigo == 400:
        return 'Armazenamento recusou o arquivo.'
    if codigo >= 500:
        return 'Armazenamento indisponível.'
    return 'Falha no armazenamento.'


class CloudinaryArmazenamento(ArmazenamentoDeAnexos):
    """Adaptador REST da Cloudinary com `urllib` (decisão registrada no plan.md, §Registro das escolhas)."""

    def __init__(
        self,
        nuvem: str,
        chave: str,
        segredo: str,
        prazo_segundos: int,
        transporte: Callable[..., Any] = urllib.request.urlopen,
        relogio: Callable[[], float] = time.time,
    ):
        self._nuvem = nuvem
        self._chave = chave
        self._segredo = segredo
        self._prazo = prazo_segundos
        self._transporte = transporte
        self._relogio = relogio

    @classmethod
    def de_url(cls, url: str, prazo_segundos: int, **opcoes: Any) -> 'CloudinaryArmazenamento':
        casa = _CLOUDINARY_URL.fullmatch(url)
        if casa is None:
            raise ValueError('CLOUDINARY_URL malformada')  # a mensagem não cita o valor (segredo)
        return cls(casa['nuvem'], casa['chave'], casa['segredo'], prazo_segundos, **opcoes)

    def disponivel(self) -> bool:
        return True

    def _chamar(self, metodo: str, caminho: str, corpo: bytes | None = None, cabecalhos: dict[str, str] | None = None,
                query: dict[str, str] | None = None) -> dict[str, Any]:
        url = f'{API_CLOUDINARY}/{self._nuvem}/{caminho}'
        if query:
            url += '?' + urllib.parse.urlencode(query)
        autorizacao = base64.b64encode(f'{self._chave}:{self._segredo}'.encode()).decode()
        requisicao = urllib.request.Request(
            url, data=corpo, method=metodo,
            headers={'Authorization': f'Basic {autorizacao}', **(cabecalhos or {})},
        )
        try:
            with self._transporte(requisicao, timeout=self._prazo) as resposta:
                bruto = resposta.read()
        except urllib.error.HTTPError as erro:
            raise FalhaDeArmazenamento(_mensagem_do_codigo(erro.code), codigo=erro.code) from None
        except (urllib.error.URLError, OSError):  # inclui timeout e DNS; `from None` tira a URL do traceback
            raise FalhaDeArmazenamento('Armazenamento indisponível: rede ou prazo estourado.') from None
        return _json_de_objeto(bruto)

    def enviar(self, dados: bytes, *, public_id: str, resource_type: str, tags: tuple[str, ...]) -> Resultado:
        fronteira = uuid.uuid4().hex.encode()
        campos = {'public_id': public_id.encode(), 'type': TIPO_PRIVADO.encode(), 'tags': ','.join(tags).encode()}
        corpo = b''.join(
            b'--' + fronteira + b'\r\nContent-Disposition: form-data; name="' + nome.encode() + b'"\r\n\r\n' + valor + b'\r\n'
            for nome, valor in campos.items()
        )
        corpo += (b'--' + fronteira + b'\r\nContent-Disposition: form-data; name="file"; filename="anexo"\r\n'
                  b'Content-Type: application/octet-stream\r\n\r\n' + dados + b'\r\n--' + fronteira + b'--\r\n')
        resposta = self._chamar('POST', f'{resource_type}/upload', corpo=corpo,
                                cabecalhos={'Content-Type': f'multipart/form-data; boundary={fronteira.decode()}'})
        if resposta.get('public_id') != public_id or resposta.get('resource_type') != resource_type:
            raise FalhaDeArmazenamento('Resposta inválida do armazenamento.')
        tamanho = resposta.get('bytes')
        if not isinstance(tamanho, int) or tamanho <= 0:
            raise FalhaDeArmazenamento('Resposta inválida do armazenamento.')
        return Resultado(public_id, resource_type, str(resposta.get('format', '')), tamanho)

    def url_de_download(self, public_id: str, resource_type: str, formato: str, expires_em: int) -> str:
        # Assinatura igual à do SDK 1.47.0 (`private_download_url`, signature_version 2): cada `k=v` com `&` trocado por
        # `%26`, ordenado, unido por `&`, com o segredo no fim, SHA-1. Todos os parâmetros não nulos entram (R9, T1.4).
        parametros = {
            'timestamp': str(int(self._relogio())),
            'public_id': public_id,
            'format': formato,
            'type': TIPO_PRIVADO,
            'attachment': '1',
            'expires_at': str(int(expires_em)),
        }
        para_assinar = '&'.join(sorted(f'{k}={v.replace("&", "%26")}' for k, v in parametros.items() if v))
        assinatura = hashlib.sha1((para_assinar + self._segredo).encode()).hexdigest()
        query = {**parametros, 'signature': assinatura, 'api_key': self._chave}
        return f'{API_CLOUDINARY}/{self._nuvem}/{resource_type}/download?' + urllib.parse.urlencode(query)

    def apagar(self, public_id: str, resource_type: str) -> None:
        corpo = urllib.parse.urlencode({'public_id': public_id, 'type': TIPO_PRIVADO, 'invalidate': 'true'}).encode()
        resposta = self._chamar('POST', f'{resource_type}/destroy', corpo=corpo,
                                cabecalhos={'Content-Type': 'application/x-www-form-urlencoded'})
        # `not found` é sucesso: apagar de novo não pode falhar (idempotente, R11/R12).
        if resposta.get('result') not in ('ok', 'not found'):
            raise FalhaDeArmazenamento('Falha ao apagar o anexo no armazenamento.')

    def listar(self, prefixo: str) -> Iterator[Item]:
        for tipo in TIPOS_DE_RECURSO_LISTADOS:
            cursor: str | None = None
            vistos: set[str] = set()
            while True:
                query = {'prefix': prefixo, 'max_results': str(TAMANHO_DE_PAGINA), 'tags': 'true'}
                if cursor:
                    query['next_cursor'] = cursor
                pagina = self._chamar('GET', f'resources/{tipo}/{TIPO_PRIVADO}', query=query)
                recursos = pagina.get('resources')
                if not isinstance(recursos, list):
                    raise FalhaDeArmazenamento('Resposta inválida do armazenamento.')
                for recurso in recursos:
                    yield _item_de(recurso, tipo)
                cursor = pagina.get('next_cursor')
                if not cursor:
                    break
                if cursor in vistos:  # cursor repetido: sem teto, a listagem giraria para sempre
                    raise FalhaDeArmazenamento('Resposta inválida do armazenamento.')
                vistos.add(cursor)


def _json_de_objeto(bruto: bytes) -> dict[str, Any]:
    try:
        dados = json.loads(bruto)
    except ValueError:
        raise FalhaDeArmazenamento('Resposta inválida do armazenamento.') from None
    if not isinstance(dados, dict):
        raise FalhaDeArmazenamento('Resposta inválida do armazenamento.')
    return dados


def _item_de(recurso: Any, tipo: str) -> Item:
    if not isinstance(recurso, dict) or not isinstance(recurso.get('public_id'), str):
        raise FalhaDeArmazenamento('Resposta inválida do armazenamento.')
    tags = recurso.get('tags') or []
    return Item(recurso['public_id'], str(recurso.get('resource_type', tipo)), str(recurso.get('type', TIPO_PRIVADO)),
                tuple(str(t) for t in tags))


def armazenamento_atual() -> ArmazenamentoDeAnexos:
    url = settings.CLOUDINARY_URL
    if not url:
        return ArmazenamentoDesligado()
    try:
        return CloudinaryArmazenamento.de_url(url, prazo_segundos=settings.ANEXO_PRAZO_SEGUNDOS)
    except ValueError:
        log.warning('Anexos desligados: CLOUDINARY_URL inválida')  # sem o valor, sem o segredo
        return ArmazenamentoDesligado()
