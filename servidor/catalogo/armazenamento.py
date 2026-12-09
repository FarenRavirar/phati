"""Armazenamento de anexos (016 R1, R2, R5, R9, R12).

A interface `ArmazenamentoDeAnexos` é o único contrato que o serviço de documentos enxerga. Só este módulo conhece a
Cloudinary: a URL do provedor, a assinatura e o HTTP. O adaptador S3 da 017 entra como outra subclasse, sem segundo padrão.
"""

import abc
import base64
import hashlib
import http.client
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
from datetime import datetime, timezone
from typing import Any

from django.conf import settings
from django.core.exceptions import ImproperlyConfigured

log = logging.getLogger(__name__)

PREFIXO_ANEXOS = 'anexos/'  # constante de código, não configuração (R5): o delete e a limpeza dependem dele
TAG_ANEXO = 'phati-anexo'  # marca de todo upload; a limpeza só apaga asset com esta tag
TIPO_AUTENTICADO = 'authenticated'  # protege o original e os derivados (Cloudinary, "Authenticated media assets")
MENSAGEM_ANEXOS_DESLIGADOS = 'Anexos desligados: configure CLOUDINARY_URL no servidor'  # uma só mensagem (R2)
TIPOS_DE_RECURSO_LISTADOS = ('image', 'raw')  # PDF/JPG/PNG são `image`; DOCX/XLSX são `raw` (R5)
TAMANHO_DE_PAGINA = 100
API_CLOUDINARY = 'https://api.cloudinary.com/v1_1'
_RESPOSTA_INVALIDA = 'Resposta inválida do armazenamento.'
_INDISPONIVEL = 'Armazenamento indisponível: rede ou prazo estourado.'
_CLOUDINARY_URL = re.compile(r'cloudinary://(?P<chave>[^:/@\s]+):(?P<segredo>[^@/\s]+)@(?P<nuvem>[A-Za-z0-9_-]+)/?')
# `public_id` e tags entram no corpo multipart: sem charset estrito, CR/LF/aspas injetam cabeçalho (R5, R12).
_PUBLIC_ID_VALIDO = re.compile(r'anexos/(?:[A-Za-z0-9][A-Za-z0-9_.-]*/)*[A-Za-z0-9][A-Za-z0-9_.-]*')
_TAG_VALIDA = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]*')


class AnexosDesligados(Exception):
    """Recurso sem `CLOUDINARY_URL` válida: o chamador mostra a mensagem de desligamento (R2)."""


class FalhaDeArmazenamento(Exception):
    """Falha do provedor ou de rede. A mensagem nunca traz URL, chave nem assinatura (R12)."""

    def __init__(self, mensagem: str, codigo: int | None = None):
        super().__init__(mensagem)
        self.codigo = codigo


class ArquivoRecusadoPeloArmazenamento(FalhaDeArmazenamento):
    """HTTP 400 do provedor: ele recusou o conteúdo do arquivo; não está indisponível. Quem envia responde 400 no campo do
    arquivo, e só as demais falhas (rede, 5xx, autenticação, limite) viram 503. Única fonte dessa distinção: `_chamar`."""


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
    # Data de criação do asset (`created_at`, UTC). Nulo quando a resposta não a traz: a limpeza não apaga sem idade (016 T3.3).
    criado_em: datetime | None = None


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
        raise AnexosDesligados(MENSAGEM_ANEXOS_DESLIGADOS)

    def url_de_download(self, public_id: str, resource_type: str, formato: str, expires_em: int) -> str:
        raise AnexosDesligados(MENSAGEM_ANEXOS_DESLIGADOS)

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


def _extensao(public_id: str) -> str:
    ultimo = public_id.rsplit('/', 1)[-1]
    return ultimo.rsplit('.', 1)[1].lower() if '.' in ultimo else ''


def _validar_public_id(public_id: Any, resource_type: Any) -> None:
    """Mesma trava do envio para toda operação que aceita `public_id`: o adaptador não assina nem apaga fora de `anexos/`."""
    if not isinstance(public_id, str) or not public_id.startswith(PREFIXO_ANEXOS):
        raise ValueError('public_id de anexo precisa começar com anexos/')
    if _PUBLIC_ID_VALIDO.fullmatch(public_id) is None:
        raise ValueError('public_id de anexo tem caractere não permitido')
    if resource_type not in TIPOS_DE_RECURSO_LISTADOS:
        raise ValueError('resource_type de anexo inválido')


class CloudinaryArmazenamento(ArmazenamentoDeAnexos):
    """Adaptador REST da Cloudinary com `urllib` (decisão registrada no plan.md, §Registro das escolhas)."""

    def __init__(
        self,
        nuvem: str,
        chave: str,
        segredo: str,
        prazo_segundos: int,
        *,
        tamanho_maximo: int,
        link_segundos: int,
        transporte: Callable[..., Any] = urllib.request.urlopen,
        relogio: Callable[[], float] = time.time,
    ):
        self._nuvem = nuvem
        self._chave = chave
        self._segredo = segredo
        self._prazo = prazo_segundos
        self._tamanho_maximo = tamanho_maximo
        self._link_segundos = link_segundos
        self._transporte = transporte
        self._relogio = relogio

    @classmethod
    def de_url(cls, url: str, prazo_segundos: int, *, tamanho_maximo: int, link_segundos: int,
               **opcoes: Any) -> 'CloudinaryArmazenamento':
        casa = _CLOUDINARY_URL.fullmatch(url)
        if casa is None:
            raise ValueError('CLOUDINARY_URL malformada')  # a mensagem não cita o valor (segredo)
        return cls(casa['nuvem'], casa['chave'], casa['segredo'], prazo_segundos,
                   tamanho_maximo=tamanho_maximo, link_segundos=link_segundos, **opcoes)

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
            classe = ArquivoRecusadoPeloArmazenamento if erro.code == 400 else FalhaDeArmazenamento
            raise classe(_mensagem_do_codigo(erro.code), codigo=erro.code) from None
        except http.client.HTTPException:  # resposta truncada/incompleta; sem repetição automática (R12)
            raise FalhaDeArmazenamento(_INDISPONIVEL) from None
        except OSError:  # inclui URLError, timeout, DNS e TLS; `from None` tira a URL do traceback
            raise FalhaDeArmazenamento(_INDISPONIVEL) from None
        return _json_de_objeto(bruto)

    def enviar(self, dados: bytes, *, public_id: str, resource_type: str, tags: tuple[str, ...]) -> Resultado:
        _validar_public_id(public_id, resource_type)
        if not all(isinstance(tag, str) and _TAG_VALIDA.fullmatch(tag) for tag in tags):
            raise ValueError('tag de anexo tem caractere não permitido')
        if len(dados) > self._tamanho_maximo:
            raise FalhaDeArmazenamento('Arquivo acima do limite de anexo.')  # antes de qualquer chamada (R3)
        tags = tuple(dict.fromkeys((*tags, TAG_ANEXO)))  # a limpeza só apaga asset marcado (R5, R11)
        extensao = _extensao(public_id)
        if resource_type == 'raw' and not extensao:
            raise ValueError('public_id de raw precisa da extensão')  # em raw a extensão faz parte do ID
        nome_do_arquivo = f'anexo.{extensao}' if resource_type == 'raw' else 'anexo'
        fronteira = uuid.uuid4().hex.encode()
        campos = {
            'public_id': public_id.encode(),
            'type': TIPO_AUTENTICADO.encode(),
            'tags': ','.join(tags).encode(),
            'overwrite': b'false',  # upload assinado sobrescreve por padrão; o anexo nunca sobrescreve (R5)
        }
        corpo = b''.join(
            b'--' + fronteira + b'\r\nContent-Disposition: form-data; name="' + nome.encode() + b'"\r\n\r\n' + valor + b'\r\n'
            for nome, valor in campos.items()
        )
        corpo += (b'--' + fronteira + b'\r\nContent-Disposition: form-data; name="file"; filename="'
                  + nome_do_arquivo.encode() + b'"\r\nContent-Type: application/octet-stream\r\n\r\n'
                  + dados + b'\r\n--' + fronteira + b'--\r\n')
        resposta = self._chamar('POST', f'{resource_type}/upload', corpo=corpo,
                                cabecalhos={'Content-Type': f'multipart/form-data; boundary={fronteira.decode()}'})
        if (resposta.get('public_id') != public_id or resposta.get('resource_type') != resource_type
                or resposta.get('type') != TIPO_AUTENTICADO):
            raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
        tamanho = resposta.get('bytes')
        if isinstance(tamanho, bool) or not isinstance(tamanho, int) or tamanho <= 0:
            raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
        formato = resposta.get('format')
        if resource_type == 'raw':
            formato = extensao  # a resposta de upload raw não traz `format`; a extensão já exigida no public_id (R5) é o formato
        elif not isinstance(formato, str) or not formato:
            raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
        return Resultado(public_id, resource_type, formato, tamanho)

    def url_de_download(self, public_id: str, resource_type: str, formato: str, expires_em: int) -> str:
        _validar_public_id(public_id, resource_type)  # não assina link para asset fora de `anexos/`
        # Assinatura igual à do SDK 1.47.0 (`private_download_url`, signature_version 2, `signature_algorithm='sha256'`):
        # cada `k=v` com `&` trocado por `%26`, ordenado, unido por `&`, com o segredo no fim, SHA-256. A Cloudinary
        # valida SHA-1 e SHA-256 por padrão, então SHA-256 não exige configuração na conta. Todos os parâmetros não
        # nulos entram (R9, T1.4).
        agora = int(self._relogio())
        expira = min(int(expires_em), agora + self._link_segundos)  # o chamador nunca emite link maior que o configurado
        parametros = {
            'timestamp': str(agora),
            'public_id': public_id,
            'format': formato,
            'type': TIPO_AUTENTICADO,
            'attachment': '1',
            'expires_at': str(expira),
        }
        para_assinar = '&'.join(sorted(f'{k}={v.replace("&", "%26")}' for k, v in parametros.items() if v))
        assinatura = hashlib.sha256((para_assinar + self._segredo).encode()).hexdigest()
        query = {**parametros, 'signature': assinatura, 'api_key': self._chave}
        return f'{API_CLOUDINARY}/{self._nuvem}/{resource_type}/download?' + urllib.parse.urlencode(query)

    def apagar(self, public_id: str, resource_type: str) -> None:
        _validar_public_id(public_id, resource_type)  # o delete só alcança asset sob `anexos/`
        corpo = urllib.parse.urlencode({'public_id': public_id, 'type': TIPO_AUTENTICADO, 'invalidate': 'true'}).encode()
        resposta = self._chamar('POST', f'{resource_type}/destroy', corpo=corpo,
                                cabecalhos={'Content-Type': 'application/x-www-form-urlencoded'})
        # `not found` é sucesso: apagar de novo não pode falhar (idempotente, R11/R12).
        if resposta.get('result') not in ('ok', 'not found'):
            raise FalhaDeArmazenamento('Falha ao apagar o anexo no armazenamento.')

    def listar(self, prefixo: str) -> Iterator[Item]:
        for tipo in TIPOS_DE_RECURSO_LISTADOS:
            yield from self._listar_tipo(prefixo, tipo)

    def _listar_tipo(self, prefixo: str, tipo: str) -> Iterator[Item]:
        cursor: str | None = None
        vistos: set[str] = set()
        while True:
            pagina = self._pagina(prefixo, tipo, cursor)
            recursos = pagina.get('resources')
            if not isinstance(recursos, list):
                raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
            for recurso in recursos:
                yield _item_de(recurso, tipo)
            cursor = _cursor_de(pagina)
            if cursor is None:
                return
            if cursor in vistos:  # cursor repetido: sem teto, a listagem giraria para sempre
                raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
            vistos.add(cursor)

    def _pagina(self, prefixo: str, tipo: str, cursor: str | None) -> dict[str, Any]:
        query = {'prefix': prefixo, 'max_results': str(TAMANHO_DE_PAGINA), 'tags': 'true'}
        if cursor:
            query['next_cursor'] = cursor
        return self._chamar('GET', f'resources/{tipo}/{TIPO_AUTENTICADO}', query=query)


def _json_de_objeto(bruto: bytes) -> dict[str, Any]:
    try:
        dados = json.loads(bruto)
    except ValueError:
        raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA) from None
    if not isinstance(dados, dict):
        raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
    return dados


def _cursor_de(pagina: dict[str, Any]) -> str | None:
    cursor = pagina.get('next_cursor')
    if cursor in (None, ''):
        return None
    if not isinstance(cursor, str):  # resposta externa: tipo conferido, nunca convertido (R12)
        raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
    return cursor


def _item_de(recurso: Any, tipo: str) -> Item:
    if not isinstance(recurso, dict):
        raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
    public_id = recurso.get('public_id')
    resource_type = recurso.get('resource_type')
    tipo_entrega = recurso.get('type')
    tags = recurso.get('tags', [])
    if not isinstance(public_id, str) or not public_id:
        raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
    if not isinstance(resource_type, str) or resource_type != tipo:
        raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
    if not isinstance(tipo_entrega, str) or tipo_entrega != TIPO_AUTENTICADO:
        raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
    if tags is None:
        tags = []
    if not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags):
        raise FalhaDeArmazenamento(_RESPOSTA_INVALIDA)
    return Item(public_id, resource_type, tipo_entrega, tuple(tags), _criado_em_de(recurso.get('created_at')))


def _criado_em_de(bruto: Any) -> datetime | None:
    """`created_at` em ISO UTC (`AAAA-MM-DDTHH:MM:SSZ`, doc da Admin API). Ausente ou mal formado vira None (sem idade):
    a limpeza não apaga sem idade, e uma data ruim num asset não pode interromper a listagem (PR 133, G3)."""
    if not isinstance(bruto, str):
        return None
    try:
        return datetime.strptime(bruto, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc)
    except ValueError:
        return None


_memoria_de_teste: ArmazenamentoDeAnexos | None = None  # um por processo: gunicorn sobe com 1 worker (Dockerfile)


def armazenamento_atual() -> ArmazenamentoDeAnexos:
    global _memoria_de_teste
    if settings.ARMAZENAMENTO_TESTE:
        # Guard: o adaptador em memória só vale no ambiente de teste de navegador; fora dele, recusa na hora.
        if settings.ARMAZENAMENTO_TESTE != 'memoria' or settings.AMBIENTE != 'teste':
            raise ImproperlyConfigured('PHATI_ARMAZENAMENTO_TESTE só vale como memoria, com PHATI_AMBIENTE=teste.')
        if _memoria_de_teste is None:
            from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria  # import tardio: o módulo importa este

            _memoria_de_teste = ArmazenamentoEmMemoria()
        return _memoria_de_teste
    url = settings.CLOUDINARY_URL
    if not url:
        return ArmazenamentoDesligado()
    try:
        return CloudinaryArmazenamento.de_url(
            url,
            prazo_segundos=settings.ANEXO_PRAZO_SEGUNDOS,
            tamanho_maximo=settings.ANEXO_TAMANHO_MAXIMO_BYTES,
            link_segundos=settings.ANEXO_LINK_SEGUNDOS,
        )
    except ValueError:
        log.warning('Anexos desligados: CLOUDINARY_URL inválida')  # sem o valor, sem o segredo
        return ArmazenamentoDesligado()
