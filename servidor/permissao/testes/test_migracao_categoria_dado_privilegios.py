"""Migração `permissao/0016` (spec 016): a volta não revoga o INSERT nem o UPDATE do papel `app` em categoria_dado.
Esses privilégios vêm do privilégio padrão de `comum/0001`, que vale para tabela criada depois dela (categoria_dado é de
0003). A premissa é medida com uma tabela nova, que não depende de 0016; a volta é medida pelo privilégio que sobra."""

from uuid import uuid4

import pytest
from django.conf import settings
from django.db import connection
from django.db.migrations.executor import MigrationExecutor

pytestmark = pytest.mark.django_db(transaction=True)

ANTES = ('permissao', '0015_ver_revisao_em_analise')
DEPOIS = ('permissao', '0016_categoria_dado_fabrica')
PAPEL = settings.DATABASES['app']['USER']


def _migrar_para(alvo):
    executor = MigrationExecutor(connection)
    executor.migrate([alvo])


def _privilegios(tabela):
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT has_table_privilege(%s, %s, 'INSERT'), has_table_privilege(%s, %s, 'UPDATE')",
            [PAPEL, tabela, PAPEL, tabela],
        )
        return cursor.fetchone()


def _politicas_de_escrita():
    with connection.cursor() as cursor:
        cursor.execute("SELECT policyname FROM pg_policies WHERE tablename = 'categoria_dado' AND policyname LIKE 'escrita_categoria%'")
        return sorted(linha[0] for linha in cursor.fetchall())


def test_premissa_tabela_nova_ja_nasce_com_insert_e_update_do_app():
    tabela = f'tmp_privilegio_padrao_{uuid4().hex[:8]}'
    with connection.cursor() as cursor:
        cursor.execute(f'CREATE TABLE {tabela} (id integer)')
        try:
            assert _privilegios(tabela) == (True, True)
        finally:
            cursor.execute(f'DROP TABLE {tabela}')


def test_reverter_0016_nao_tira_os_privilegios_do_app_em_categoria_dado():
    try:
        _migrar_para(ANTES)
        assert _privilegios('categoria_dado') == (True, True)
        assert _politicas_de_escrita() == []

        _migrar_para(DEPOIS)
        assert _privilegios('categoria_dado') == (True, True)
        assert _politicas_de_escrita() == ['escrita_categoria_insert', 'escrita_categoria_update']

        _migrar_para(ANTES)
        assert _privilegios('categoria_dado') == (True, True)
        assert _politicas_de_escrita() == []
    finally:
        executor = MigrationExecutor(connection)
        executor.migrate(executor.loader.graph.leaf_nodes())
