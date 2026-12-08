"""Verificação real do armazenamento de anexos (016 T5.1, R3, R18, R19, A18).

Envia PDF, PNG, DOCX e XLSX sintéticos, gera URL de download curta, baixa, confere tamanho e sha256 e apaga o asset no
`finally`. Os bytes são gerados aqui: nenhum dado de cliente. A saída traz só o resultado de cada etapa: sem chave, sem URL
assinada, sem `Location` e sem mensagem de exceção do provedor (a URL vai no `from None` do download).
"""

import hashlib
import http.client
import io
import struct
import time
import urllib.error
import urllib.request
import uuid
import zlib
import zipfile
from collections.abc import Callable
from typing import TypeVar

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError

from catalogo.armazenamento import (
    MENSAGEM_ANEXOS_DESLIGADOS,
    PREFIXO_ANEXOS,
    TAG_ANEXO,
    ArmazenamentoDeAnexos,
    FalhaDeArmazenamento,
    armazenamento_atual,
)

# Prefixo próprio da verificação. Um asset que sobre por falha do `apagar` tem a tag de anexo e sai pela limpeza de órfãos,
# que só apaga com idade mínima (ver `limpar_anexos_orfaos`).
PREFIXO_VERIFICACAO = f'{PREFIXO_ANEXOS}verificacao/'
_PASSO_OK = 'ok'
_PASSOS = ('envio', 'download', 'apagar')
T = TypeVar('T')


def _pdf() -> bytes:
    """PDF mínimo válido (catálogo, Pages, MediaBox) com xref de offsets calculados: o provedor recusa PDF incompleto."""
    objetos = (
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>',
    )
    pdf = bytearray(b'%PDF-1.4\n')
    offsets = []
    for numero, corpo in enumerate(objetos, 1):
        offsets.append(len(pdf))
        pdf += b'%d 0 obj\n%s\nendobj\n' % (numero, corpo)
    xref = len(pdf)
    pdf += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objetos) + 1)
    for offset in offsets:
        pdf += b'%010d 00000 n \n' % offset
    pdf += b'trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objetos) + 1, xref)
    return bytes(pdf)


def _png() -> bytes:
    """PNG 1x1 RGB mínimo, com CRC de cada bloco calculado (o provedor confere a estrutura)."""
    def bloco(tipo: bytes, dados: bytes) -> bytes:
        return struct.pack('>I', len(dados)) + tipo + dados + struct.pack('>I', zlib.crc32(tipo + dados))

    ihdr = struct.pack('>IIBBBBB', 1, 1, 8, 2, 0, 0, 0)
    return (b'\x89PNG\r\n\x1a\n' + bloco(b'IHDR', ihdr) + bloco(b'IDAT', zlib.compress(b'\x00\xff\x00\x00'))
            + bloco(b'IEND', b''))


def _zip(arquivo: str, conteudo: bytes) -> bytes:
    """Pacote OOXML mínimo (DOCX e XLSX são zip). Sintético, sem dado de cliente."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as pacote:
        pacote.writestr(arquivo, conteudo)
    return buffer.getvalue()


# (rótulo, resource_type, formato de referência, bytes). PDF e PNG são `image`; DOCX e XLSX são `raw` (R5).
FORMATOS = (
    ('PDF', 'image', 'pdf', _pdf()),
    ('PNG', 'image', 'png', _png()),
    ('DOCX', 'raw', 'docx', _zip('word/document.xml', b'<w:document/>')),
    ('XLSX', 'raw', 'xlsx', _zip('xl/workbook.xml', b'<workbook/>')),
)


def _motivo(erro: Exception) -> str:
    # Só a mensagem do próprio adaptador (sem URL nem segredo, por contrato); qualquer outra exceção vira o nome do tipo.
    if isinstance(erro, FalhaDeArmazenamento):
        return str(erro)
    return f'erro inesperado ({type(erro).__name__})'


def _tentar(estados: dict[str, str], passo: str, acao: Callable[[], T]) -> T | None:
    try:
        valor = acao()
    except Exception as erro:
        estados[passo] = f'falhou: {_motivo(erro)}'
        return None
    estados[passo] = _PASSO_OK
    return valor


def _conferir(recebido: bytes, enviado: bytes) -> None:
    if len(recebido) != len(enviado) or hashlib.sha256(recebido).digest() != hashlib.sha256(enviado).digest():
        raise FalhaDeArmazenamento('conteúdo baixado difere do enviado (tamanho ou sha256)')


def _baixar(url: str) -> bytes:
    """Baixa a URL assinada. Erro sai sem a URL: `HTTPError` e `OSError` carregam o endereço na mensagem."""
    try:
        with urllib.request.urlopen(url, timeout=settings.ANEXO_PRAZO_SEGUNDOS) as resposta:
            return resposta.read()
    except urllib.error.HTTPError as erro:
        raise FalhaDeArmazenamento(f'download recusado pelo armazenamento (HTTP {erro.code})', codigo=erro.code) from None
    except (OSError, http.client.HTTPException):
        raise FalhaDeArmazenamento('download sem resposta: rede ou prazo estourado.') from None


def _verificar_formato(arm: ArmazenamentoDeAnexos, rotulo: str, resource_type: str, formato: str, dados: bytes,
                       baixar: Callable[[str], bytes]) -> tuple[bool, str]:
    extensao = f'.{formato}' if resource_type == 'raw' else ''  # em raw a extensão faz parte do public_id (R5)
    public_id = f'{PREFIXO_VERIFICACAO}{uuid.uuid4().hex}{extensao}'
    estados: dict[str, str] = dict.fromkeys(_PASSOS, 'não executado')
    try:
        enviado = _tentar(estados, 'envio', lambda: arm.enviar(dados, public_id=public_id, resource_type=resource_type,
                                                              tags=(TAG_ANEXO,)))
        if enviado is not None:
            expira_em = int(time.time()) + settings.ANEXO_LINK_SEGUNDOS  # o adaptador ainda limita ao link configurado

            def baixar_e_conferir() -> None:
                url = arm.url_de_download(public_id, resource_type, enviado.formato, expira_em)
                _conferir(baixar(url), dados)

            _tentar(estados, 'download', baixar_e_conferir)
    finally:
        # Apaga sempre, inclusive com exceção que escapa do `_tentar` (ex.: KeyboardInterrupt). Delete de asset inexistente
        # é sucesso no adaptador, então apagar depois de um envio falho não falha por isso.
        _tentar(estados, 'apagar', lambda: arm.apagar(public_id, resource_type))
    ok = all(estado == _PASSO_OK for estado in estados.values())
    linha = f'{rotulo} ({resource_type}): ' + '; '.join(f'{passo} {estados[passo]}' for passo in _PASSOS)
    return ok, linha


def verificar_anexos(arm: ArmazenamentoDeAnexos, baixar: Callable[[str], bytes],
                     formatos: tuple = FORMATOS) -> list[tuple[bool, str]]:
    """Uma entrada `(ok, linha)` por formato. Nunca para no primeiro erro: cada formato é verificado e apagado."""
    return [_verificar_formato(arm, rotulo, resource_type, formato, dados, baixar)
            for rotulo, resource_type, formato, dados in formatos]


class Command(BaseCommand):
    help = 'Verificação real do armazenamento de anexos: envia, baixa e apaga PDF, PNG, DOCX e XLSX sintéticos.'

    def handle(self, *args, **opcoes):
        arm = armazenamento_atual()
        if not arm.disponivel():
            raise CommandError(MENSAGEM_ANEXOS_DESLIGADOS)
        resultados = verificar_anexos(arm, _baixar)
        for _ok, linha in resultados:
            self.stdout.write(linha)
        falhas = sum(1 for ok, _linha in resultados if not ok)
        if falhas:
            raise CommandError(f'verificação de anexos falhou em {falhas} de {len(resultados)} formato(s)')
        self.stdout.write(f'verificação de anexos ok: {len(resultados)} de {len(resultados)} formato(s)')
