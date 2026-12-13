"""Grants por tabela das tabelas da fase 0.5 (spec 017, T05.5; R44, C6; A27). A lista esperada é a da migração 0009, lida
do próprio módulo, e a verificação é feita em `information_schema.role_table_grants` (tabela) e
`role_column_grants` (coluna). Sem DELETE em nenhuma tabela do acervo."""

import importlib

import pytest
from django.conf import settings
from django.db import connection

migracao = importlib.import_module('catalogo.migrations.0009_regras_e_marca_atributo')
pytestmark = pytest.mark.django_db


def _privilegios_da_tabela(tabela):
    with connection.cursor() as consulta:
        consulta.execute(
            'SELECT privilege_type FROM information_schema.role_table_grants WHERE table_name = %s AND grantee = %s',
            [tabela, settings.DATABASES['app']['USER']],
        )
        return {linha[0] for linha in consulta.fetchall()}


def test_grants_de_tabela_batem_com_a_lista_da_migracao():
    for tabela, esperados in migracao.GRANTS.items():
        assert _privilegios_da_tabela(tabela) == set(esperados), tabela


def test_nenhuma_tabela_do_acervo_da_fase_recebe_delete():
    for tabela in migracao.TABELAS_NOVAS:
        assert 'DELETE' not in _privilegios_da_tabela(tabela), tabela


def test_privilegios_por_coluna_sao_so_os_da_tabela_e_o_update_da_decisao():
    # `role_column_grants` expande cada grant de tabela por coluna (cada privilégio aparece em todas as colunas da tabela).
    # O conjunto de privilégios por coluna é o da lista de tabela mais o UPDATE por coluna da proposta (fase 7a), nem mais nem menos.
    esperados = {privilegio for privilegios in migracao.GRANTS.values() for privilegio in privilegios}
    esperados |= {'UPDATE'} if migracao.GRANTS_DE_COLUNA else set()
    with connection.cursor() as consulta:
        consulta.execute(
            'SELECT DISTINCT privilege_type FROM information_schema.role_column_grants '
            'WHERE table_name = ANY(%s) AND grantee = %s',
            [list(migracao.TABELAS_NOVAS), settings.DATABASES['app']['USER']],
        )
        assert {linha[0] for linha in consulta.fetchall()} == esperados


def test_update_da_proposta_so_nas_quatro_colunas_de_decisao():
    # A27 (fase 7a, C6): `UPDATE` por coluna só em estado, decidido_por_id, decidido_em e justificativa; nenhum UPDATE de tabela.
    tabela = migracao.TABELA_PROPOSTA
    with connection.cursor() as consulta:
        consulta.execute(
            "SELECT column_name FROM information_schema.role_column_grants "
            "WHERE table_name = %s AND grantee = %s AND privilege_type = 'UPDATE'",
            [tabela, settings.DATABASES['app']['USER']],
        )
        # Lista independente da migração (achado 13 da PR 172): se alguém pôr `valor_proposto` em COLUNAS_DECISAO_PROPOSTA, falha.
        assert {linha[0] for linha in consulta.fetchall()} == {'estado', 'decidido_por_id', 'decidido_em', 'justificativa'}
    assert 'UPDATE' not in _privilegios_da_tabela(tabela)
    assert 'UPDATE' not in _privilegios_da_tabela(migracao.TABELA_VALOR)


def _colunas_com_update(tabela):
    with connection.cursor() as consulta:
        consulta.execute(
            "SELECT column_name FROM information_schema.role_column_grants "
            "WHERE table_name = %s AND grantee = %s AND privilege_type = 'UPDATE'",
            [tabela, settings.DATABASES['app']['USER']],
        )
        return {linha[0] for linha in consulta.fetchall()}


def test_valor_validado_e_append_only_sem_nenhuma_coluna_com_update():
    # Achado CodeRabbit: `ValorAtributoValidado` é só `SELECT, INSERT` (C6); nenhuma coluna pode receber UPDATE.
    assert _colunas_com_update(migracao.TABELA_VALOR) == set()
    assert 'UPDATE' not in _privilegios_da_tabela(migracao.TABELA_VALOR)


def test_lote_de_edicao_nao_tem_update_de_tabela_nem_de_coluna():
    # Lote é imutável depois de criado: `SELECT, INSERT`, sem UPDATE em tabela nem em coluna (achado 6).
    assert _privilegios_da_tabela(migracao.TABELA_LOTE) == {'SELECT', 'INSERT'}
    assert _colunas_com_update(migracao.TABELA_LOTE) == set()
