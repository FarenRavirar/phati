"""Contrato publicado do quadro de áreas (spec 017, fase 5; achados do CodeRabbit). Sem banco: lê o esquema que a API gera.

Planilha: `arquivo` e `estudo_id` obrigatórios e sem alternativa nula; `referencia` segue opcional. Quadro em JSON: a `$ref` de
`EntradaLinhaQuadro` resolve num componente do próprio documento, sem `$defs` solto.
"""

import json

import pytest

from projeto.api import api

CAMINHO_QUADRO = '/api/v1/fazendas/{fazenda_id}/quadros-de-areas'
CAMINHO_PLANILHA = CAMINHO_QUADRO + '/planilha'


def _documento():
    return api.get_openapi_schema()


def _resolver(documento, ref):
    """Componente apontado por `#/components/schemas/<nome>`; referência que não existe levanta `KeyError`."""
    prefixo = '#/components/schemas/'
    assert ref.startswith(prefixo), ref
    return documento['components']['schemas'][ref[len(prefixo):]]


def _refs(objeto):
    if isinstance(objeto, dict):
        for chave, valor in objeto.items():
            if chave == '$ref':
                yield valor
            else:
                yield from _refs(valor)
    elif isinstance(objeto, list):
        for item in objeto:
            yield from _refs(item)


def test_planilha_declara_arquivo_e_estudo_obrigatorios_sem_null():
    corpo = _documento()['paths'][CAMINHO_PLANILHA]['post']['requestBody']
    schema = corpo['content']['multipart/form-data']['schema']
    assert corpo['required'] is True
    assert schema['required'] == ['arquivo', 'estudo_id']
    assert 'null' not in json.dumps(schema)


def test_planilha_mantem_referencia_opcional():
    schema = _documento()['paths'][CAMINHO_PLANILHA]['post']['requestBody']['content']['multipart/form-data']['schema']
    assert 'referencia' in schema['properties']
    assert 'referencia' not in schema['required']


def test_quadro_em_json_referencia_entrada_linha_do_componente():
    documento = _documento()
    schema = documento['paths'][CAMINHO_QUADRO]['post']['requestBody']['content']['application/json']['schema']
    assert '$defs' not in schema
    componente = _resolver(documento, schema['properties']['linhas']['items']['$ref'])
    assert componente['title'] == 'EntradaLinhaQuadro'
    assert componente['required'] == ['classe']


def test_toda_referencia_do_quadro_resolve_no_documento():
    documento = _documento()
    refs = [ref for caminho in (CAMINHO_QUADRO, CAMINHO_PLANILHA) for ref in _refs(documento['paths'][caminho])]
    assert refs
    for ref in refs:
        _resolver(documento, ref)


def test_referencia_que_nao_existe_no_componente_nao_resolve():
    with pytest.raises(KeyError):
        _resolver(_documento(), '#/components/schemas/EntradaQueNaoExiste')
