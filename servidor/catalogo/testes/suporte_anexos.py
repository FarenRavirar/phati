"""Armazenamentos falsos para os testes de anexo (016 R18): sem rede e com o mesmo contrato do adaptador real."""

from collections.abc import Iterator

from catalogo.armazenamento import (
    ArmazenamentoDeAnexos,
    Item,
    Resultado,
    TAG_ANEXO,
    TIPO_AUTENTICADO,
)
# Mesma regra de formato do driver em memória (extensão em raw, assinatura em image): um só mecanismo para os dois.
from catalogo.armazenamento_memoria import _formato_real
__all__ = ['ArmazenamentoFalsoS3']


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
        return Resultado(public_id, resource_type, _formato_real(dados, public_id, resource_type), len(dados))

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
