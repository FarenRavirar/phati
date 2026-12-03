"""Versão anterior de pé com o banco migrado (spec 009 R4; migrações 0003 e 0005 do catálogo). A versão anterior insere em
`catalogo_tema` sem `descricao` e em `catalogo_envio_camada` com `tipo`; a CHECK do `tipo` segue no banco. A troca da
unicidade do nome do tema (sem caixa, só entre os ativos) também é conferida aqui."""

import uuid

import pytest
from django.db import IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor

pytestmark = pytest.mark.django_db


def _colunas(tabela):
    with connection.cursor() as consulta:
        consulta.execute('SELECT column_name FROM information_schema.columns WHERE table_name = %s', [tabela])
        return {linha[0] for linha in consulta.fetchall()}


def _existe_indice(nome):
    with connection.cursor() as consulta:
        consulta.execute('SELECT EXISTS (SELECT 1 FROM pg_class WHERE relname = %s)', [nome])
        return consulta.fetchone()[0]


def _inserir_tema_antigo(empresa_id, nome):
    # Formato da versão anterior: sem `descricao`.
    with connection.cursor() as consulta:
        consulta.execute('INSERT INTO catalogo_tema (empresa_id, nome) VALUES (%s, %s) RETURNING id', [empresa_id, nome])
        return consulta.fetchone()[0]


def _inserir_envio_antigo(pessoa, cenario, tipo):
    # Formato da versão anterior: com `tipo`, sem estudo nem camada esperada.
    with connection.cursor() as consulta:
        consulta.execute(
            'INSERT INTO catalogo_envio_camada (publico_id, criado_por_id, empresa_id, fazenda_id, arquivo_temporario, '
            'hash_original, expira_em, criado_em, tipo) '
            "VALUES (%s, %s, %s, %s, 'x.gpkg', %s, '2099-01-01T00:00:00Z', now(), %s) RETURNING id",
            [uuid.uuid4(), pessoa.id, cenario.x.id, cenario.f1.id, 'a' * 64, tipo],
        )
        return consulta.fetchone()[0]


def test_insert_de_tema_no_formato_anterior_recebe_descricao_vazia(cenario):
    tema_id = _inserir_tema_antigo(cenario.x.id, 'Tema antigo')
    with connection.cursor() as consulta:
        consulta.execute('SELECT descricao FROM catalogo_tema WHERE id = %s', [tema_id])
        assert consulta.fetchone() == ('',)


def test_insert_de_envio_com_tipo_valido_no_formato_anterior_funciona(cenario, fabrica_pessoa):
    envio_id = _inserir_envio_antigo(fabrica_pessoa(), cenario, 'Divisão')
    with connection.cursor() as consulta:
        consulta.execute('SELECT tipo FROM catalogo_envio_camada WHERE id = %s', [envio_id])
        assert consulta.fetchone() == ('Divisão',)


def test_insert_de_envio_sem_tipo_no_formato_novo_funciona(cenario, fabrica_pessoa):
    # Caso da versão nova: `tipo` nulo passa na CHECK (`tipo IS NULL OR tipo IN (...)`).
    assert _inserir_envio_antigo(fabrica_pessoa(), cenario, None)


def test_tipo_invalido_segue_recusado_pela_check_no_banco(cenario, fabrica_pessoa):
    pessoa = fabrica_pessoa()
    with pytest.raises(IntegrityError), transaction.atomic():
        _inserir_envio_antigo(pessoa, cenario, 'Inexistente')


def test_coluna_tipo_fica_no_banco_nula_depois_das_migracoes():
    assert 'tipo' in _colunas('catalogo_envio_camada')
    with connection.cursor() as consulta:
        consulta.execute('SELECT is_nullable FROM information_schema.columns WHERE table_name = %s AND column_name = %s',
                         ['catalogo_envio_camada', 'tipo'])
        assert consulta.fetchone() == ('YES',)


def test_restricao_antiga_de_nome_do_tema_sai_do_banco():
    # A unicidade antiga (sensível à caixa, em todos os temas) sai de fato: o índice some do banco.
    assert not _existe_indice('tema_nome_unico_na_empresa')
    assert _existe_indice('catalogo_tema_nome_ativo_unico')


def test_nome_repetido_entre_ativos_e_recusado_sem_caixa(cenario):
    _inserir_tema_antigo(cenario.x.id, 'Duplicado')
    with pytest.raises(IntegrityError), transaction.atomic():
        _inserir_tema_antigo(cenario.x.id, 'DUPLICADO')


def test_arquivar_libera_o_nome_do_tema(cenario, fabrica_pessoa):
    # Caso que motivou a troca: com a unicidade antiga, o tema arquivado segurava o nome.
    pessoa = fabrica_pessoa()
    tema_id = _inserir_tema_antigo(cenario.x.id, 'Libera nome')
    with connection.cursor() as consulta:
        consulta.execute('UPDATE catalogo_tema SET arquivada_em = now(), arquivada_por_id = %s, arquivamento = %s WHERE id = %s',
                         [pessoa.id, uuid.uuid4(), tema_id])
    assert _inserir_tema_antigo(cenario.x.id, 'Libera nome')


def test_ida_e_volta_das_migracoes_0003_e_0005_passa():
    # Volta até 0002 e até zero, depois avança de novo; tudo numa transação desfeita no fim. Sem fixture que grave linhas:
    # o PostgreSQL recusa ALTER TABLE com eventos de trigger pendentes na mesma transação.
    with transaction.atomic():
        MigrationExecutor(connection).migrate([('catalogo', '0002_envio_nome_camada_tipo')])
        assert 'tipo' in _colunas('catalogo_envio_camada')
        assert 'descricao' not in _colunas('catalogo_tema')
        MigrationExecutor(connection).migrate([('catalogo', None)])
        executor = MigrationExecutor(connection)
        executor.migrate(executor.loader.graph.leaf_nodes())
        assert 'descricao' in _colunas('catalogo_tema')
        assert 'tipo' in _colunas('catalogo_envio_camada')
        transaction.set_rollback(True)
