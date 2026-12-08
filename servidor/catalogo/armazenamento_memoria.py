"""Adaptador de anexos em memória para o ambiente de teste de navegador (016 T7.1). Nunca sai para a rede.

Ligado só por `PHATI_ARMAZENAMENTO_TESTE=memoria` em `PHATI_AMBIENTE=teste` (guard em `armazenamento_atual`).
Os testes unitários de anexo também o usam, por `catalogo.testes.suporte_anexos`.
"""

from collections.abc import Iterator
from datetime import datetime, timezone

from catalogo.armazenamento import (
    ArmazenamentoDeAnexos,
    FalhaDeArmazenamento,
    Item,
    Resultado,
    TIPO_AUTENTICADO,
)


def _formato_real(dados, public_id, resource_type):
    """Formato como o provedor o devolveria: pela assinatura em `image`, pela extensão do public_id em `raw` (adaptador)."""
    if resource_type == 'raw':
        return public_id.rsplit('.', 1)[-1]
    if bytes(dados).startswith(b'%PDF-'):
        return 'pdf'
    if bytes(dados).startswith(b'\xff\xd8\xff'):
        return 'jpg'
    if bytes(dados).startswith(b'\x89PNG\r\n\x1a\n'):
        return 'png'
    return ''


class ArmazenamentoEmMemoria(ArmazenamentoDeAnexos):
    """Guarda os bytes em dicionário. `falhar_em` aceita uma das operações para injetar a falha do provedor."""

    def __init__(self) -> None:
        self.objetos: dict[tuple[str, str], dict] = {}
        self.chamadas: dict[str, int] = {'enviar': 0, 'url_de_download': 0, 'apagar': 0, 'listar': 0}
        self.falhar_em: str | None = None

    def _checar(self, operacao: str) -> None:
        self.chamadas[operacao] += 1
        if self.falhar_em == operacao:
            raise FalhaDeArmazenamento('Falha injetada no armazenamento falso.')

    def disponivel(self) -> bool:
        return True

    def enviar(self, dados: bytes, *, public_id: str, resource_type: str, tags: tuple[str, ...]) -> Resultado:
        self._checar('enviar')
        self.objetos[(public_id, resource_type)] = {'dados': bytes(dados), 'tags': tuple(tags), 'criado_em': datetime.now(timezone.utc)}
        return Resultado(public_id, resource_type, _formato_real(dados, public_id, resource_type), len(dados))

    def url_de_download(self, public_id: str, resource_type: str, formato: str, expires_em: int) -> str:
        self._checar('url_de_download')
        return f'https://falso.invalido/{resource_type}/{public_id}?expires_at={int(expires_em)}&type={TIPO_AUTENTICADO}'

    def apagar(self, public_id: str, resource_type: str) -> None:
        self._checar('apagar')
        self.objetos.pop((public_id, resource_type), None)  # idempotente, como o adaptador real

    def listar(self, prefixo: str) -> Iterator[Item]:
        self._checar('listar')
        for (public_id, resource_type), objeto in sorted(self.objetos.items()):
            if public_id.startswith(prefixo):
                yield Item(public_id, resource_type, TIPO_AUTENTICADO, objeto['tags'], objeto['criado_em'])
