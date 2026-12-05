"""Armazenamentos falsos para os testes de anexo (016 R18): sem rede e com o mesmo contrato do adaptador real."""

from collections.abc import Iterator
from datetime import datetime, timezone

from catalogo.armazenamento import (
    ArmazenamentoDeAnexos,
    FalhaDeArmazenamento,
    Item,
    Resultado,
    TAG_ANEXO,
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


class ArmazenamentoFalsoS3(ArmazenamentoDeAnexos):
    """Segundo driver de mentira: prova que o contrato serve a outro provedor (adaptador S3 da 017) sem segundo padrão."""

    def __init__(self) -> None:
        self.baldes: dict[str, bytes] = {}
        self.etiquetas: dict[str, tuple[str, ...]] = {}
        self.tipos: dict[str, str] = {}

    def disponivel(self) -> bool:
        return True

    def enviar(self, dados: bytes, *, public_id: str, resource_type: str, tags: tuple[str, ...]) -> Resultado:
        self.baldes[public_id] = bytes(dados)
        self.etiquetas[public_id] = tuple(tags)
        self.tipos[public_id] = resource_type
        return Resultado(public_id, resource_type, '', len(dados))

    def url_de_download(self, public_id: str, resource_type: str, formato: str, expires_em: int) -> str:
        return f's3-falso://{public_id}?expires_at={int(expires_em)}&type={TIPO_AUTENTICADO}'

    def apagar(self, public_id: str, resource_type: str) -> None:
        self.baldes.pop(public_id, None)
        self.etiquetas.pop(public_id, None)
        self.tipos.pop(public_id, None)

    def listar(self, prefixo: str) -> Iterator[Item]:
        for public_id in sorted(self.baldes):
            if public_id.startswith(prefixo):
                yield Item(public_id, self.tipos[public_id], TIPO_AUTENTICADO,
                           self.etiquetas.get(public_id, (TAG_ANEXO,)))
