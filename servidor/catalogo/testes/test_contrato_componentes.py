"""Achado do CodeRabbit (api.py:572): toda `$ref` de componente do contrato tem o componente definido, e o do lote de decisão
(`ItemDecisaoLote`) entra pelo mecanismo `COMPONENTES_EXTRAS`, como o de `EntradaLinhaQuadro`."""

from projeto.api import api

PREFIXO = '#/components/schemas/'


def _refs(no):
    if isinstance(no, dict):
        for chave, valor in no.items():
            if chave == '$ref' and isinstance(valor, str):
                yield valor
            yield from _refs(valor)
    elif isinstance(no, list):
        for item in no:
            yield from _refs(item)


def test_componente_do_lote_de_decisao_esta_no_contrato_e_a_ref_resolve():
    esquema = api.get_openapi_schema()
    componentes = esquema['components']['schemas']
    refs = set(_refs(esquema))
    assert PREFIXO + 'ItemDecisaoLote' in refs  # a decisão em lote aponta para o item
    assert 'ItemDecisaoLote' in componentes
    quebradas = sorted(ref for ref in refs if ref.startswith(PREFIXO) and ref[len(PREFIXO):] not in componentes)
    assert quebradas == []
