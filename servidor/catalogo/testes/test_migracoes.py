"""Reversão da migração do catálogo (008, revisão PR #66; consolidada na `0001_initial`). Reverter tira as políticas e os
grants do papel `app`, as chaves compostas, a leitura do tema e, por fim, as tabelas (com as colunas de metadado, as CHECKs e
o índice parcial da divisão). Cada reversão roda numa transação que é desfeita no fim, então o banco de teste volta ao
estado migrado."""

import importlib

import pytest
from django.conf import settings
from django.db import DatabaseError, connection, connections, transaction
from django.db.migrations.executor import MigrationExecutor

pytestmark = pytest.mark.django_db

APP = settings.DATABASES['app']['USER']


def _app_tabela(tabela, privilegio):
    with connection.cursor() as consulta:
        consulta.execute('SELECT has_table_privilege(%s, %s, %s)', [APP, tabela, privilegio])
        return consulta.fetchone()[0]


def _app_sequencia(sequencia):
    with connection.cursor() as consulta:
        consulta.execute("SELECT has_sequence_privilege(%s, %s, 'USAGE')", [APP, sequencia])
        return consulta.fetchone()[0]


def _rls_ligado(tabela):
    with connection.cursor() as consulta:
        consulta.execute('SELECT relrowsecurity FROM pg_class WHERE relname = %s', [tabela])
        return consulta.fetchone()[0]


def _existe_restricao(nome):
    with connection.cursor() as consulta:
        consulta.execute('SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = %s)', [nome])
        return consulta.fetchone()[0]


def _existe_politica(tabela, nome):
    with connection.cursor() as consulta:
        consulta.execute('SELECT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = %s AND policyname = %s)',
                         [tabela, nome])
        return consulta.fetchone()[0]


def _existe_tabela(tabela):
    with connection.cursor() as consulta:
        consulta.execute('SELECT to_regclass(%s) IS NOT NULL', [tabela])
        return consulta.fetchone()[0]


def _colunas(tabela):
    with connection.cursor() as consulta:
        consulta.execute('SELECT column_name FROM information_schema.columns WHERE table_name = %s', [tabela])
        return {linha[0] for linha in consulta.fetchall()}


def _app_coluna(tabela, coluna, privilegio):
    with connection.cursor() as consulta:
        consulta.execute('SELECT has_column_privilege(%s, %s, %s, %s)', [APP, tabela, coluna, privilegio])
        return consulta.fetchone()[0]


def _existe_indice(nome):
    with connection.cursor() as consulta:
        consulta.execute('SELECT EXISTS (SELECT 1 FROM pg_class WHERE relname = %s)', [nome])  # índice parcial não está em pg_constraint
        return consulta.fetchone()[0]


def _apagar_revisao_como_app(consulta):
    # O atomic fica na função auxiliar: dentro do `pytest.raises` só a chamada que deve falhar, e o erro desfaz o
    # savepoint antes de a exceção ser capturada (Sonar: uma única invocação que pode lançar).
    with transaction.atomic(using='app'):
        consulta.execute('DELETE FROM catalogo_revisao_estudo WHERE id = 0')


def test_reverter_as_politicas_tira_os_grants_do_papel_app_e_a_rls():
    migracao = importlib.import_module('catalogo.migrations.0001_initial')
    # Antes: o grant e a RLS existem (medido, não presumido).
    assert _app_tabela('catalogo_estudo', 'SELECT')
    assert _app_sequencia('catalogo_estudo_id_seq')
    assert _rls_ligado('catalogo_estudo')
    with transaction.atomic():
        with connection.schema_editor(atomic=False) as editor:
            migracao._desfazer_politicas(None, editor)
        assert not _app_tabela('catalogo_estudo', 'SELECT')
        assert not _app_tabela('catalogo_tema', 'INSERT')
        assert not _app_sequencia('catalogo_estudo_id_seq')
        assert not _rls_ligado('catalogo_estudo')
        transaction.set_rollback(True)
    assert _app_tabela('catalogo_estudo', 'SELECT')  # a transação desfeita devolve o grant


def test_reverter_as_chaves_tira_as_fks_compostas_do_estudo_e_a_leitura_do_tema():
    migracao = importlib.import_module('catalogo.migrations.0001_initial')
    assert _existe_restricao('estudo_tema_da_empresa')
    assert _existe_restricao('estudo_fazenda_da_empresa')
    assert _existe_politica('catalogo_tema', 'leitura_por_fazenda')
    with transaction.atomic():
        with connection.schema_editor(atomic=False) as editor:
            migracao._desfazer_politicas(None, editor)
            migracao._remover_chaves_compostas(None, editor)
        assert not _existe_restricao('estudo_tema_da_empresa')
        assert not _existe_restricao('estudo_fazenda_da_empresa')
        assert not _existe_politica('catalogo_tema', 'leitura_por_fazenda')
        transaction.set_rollback(True)
    assert _existe_restricao('estudo_tema_da_empresa')


def test_reverter_a_0001_tira_as_colunas_de_metadado_as_checks_e_o_indice_da_divisao():
    # Antes: colunas de metadado, CHECKs de origem e de hash, coluna da divisão e índice parcial existem (medido).
    assert 'origem' in _colunas('catalogo_versao_camada')
    assert 'data_publicacao' in _colunas('catalogo_versao_camada')
    assert _existe_restricao('versao_camada_origem_nao_vazia')
    assert _existe_restricao('envio_camada_hash_valido')
    assert 'coluna_no' in _colunas('catalogo_camada')
    assert _existe_indice('camada_divisao_unica_por_fazenda')
    assert _app_coluna('catalogo_camada', 'coluna_no', 'UPDATE')  # herda o grant da tabela (0001), sem grant próprio
    with transaction.atomic():
        MigrationExecutor(connection).migrate([('catalogo', None)])
        assert not _existe_tabela('catalogo_versao_camada')  # a tabela cai com as colunas, as CHECKs e o índice
        assert not _existe_restricao('versao_camada_origem_nao_vazia')
        assert not _existe_restricao('envio_camada_hash_valido')
        assert not _existe_indice('camada_divisao_unica_por_fazenda')
        assert not _existe_tabela('catalogo_camada')
        transaction.set_rollback(True)
    # A transação desfeita devolve tudo.
    assert 'origem' in _colunas('catalogo_versao_camada')
    assert _existe_restricao('envio_camada_hash_valido')
    assert _existe_indice('camada_divisao_unica_por_fazenda')


def test_colunas_de_metadado_herdam_o_grant_do_papel_app_pela_tabela():
    # O grant é por tabela (0001): coluna nova não precisa de grant próprio. Medido com has_column_privilege.
    assert _app_coluna('catalogo_versao_camada', 'origem', 'INSERT')
    assert _app_coluna('catalogo_versao_camada', 'data_publicacao', 'UPDATE')


def test_aplicar_e_reverter_a_0003_tira_camada_esperada_politica_grant_e_chave_composta():
    # Antes (medido): a tabela nova tem RLS, política de leitura por fazenda, grant do papel app e a FK composta.
    assert _existe_tabela('catalogo_camada_esperada')
    assert _rls_ligado('catalogo_camada_esperada')
    assert _existe_politica('catalogo_camada_esperada', 'leitura_por_fazenda')
    assert _app_tabela('catalogo_camada_esperada', 'SELECT')
    assert _existe_restricao('camada_esperada_tema_da_empresa')
    assert _existe_indice('catalogo_tema_nome_ativo_unico')
    with transaction.atomic():
        MigrationExecutor(connection).migrate([('catalogo', '0002_envio_nome_camada_tipo')])
        assert not _existe_tabela('catalogo_camada_esperada')
        assert 'descricao' not in _colunas('catalogo_tema')
        assert not _existe_indice('catalogo_tema_nome_ativo_unico')
        assert _existe_indice('tema_nome_unico_na_empresa')  # a restrição antiga volta ao reverter
        transaction.set_rollback(True)
    assert _existe_tabela('catalogo_camada_esperada')  # a transação desfeita devolve a tabela da 0003


ANTES_DOS_INDICES = ('catalogo', '0002_envio_nome_camada_tipo')
DEPOIS_DOS_INDICES = ('catalogo', '0003_tipo_estudo_camada_esperada')


def _migrar_para(alvo):
    executor = MigrationExecutor(connection)
    executor.migrate([alvo])
    return executor.loader.project_state([alvo]).apps


def _restaurar_migracoes():
    executor = MigrationExecutor(connection)
    executor.migrate(executor.loader.graph.leaf_nodes())


@pytest.mark.django_db(transaction=True)
def test_temas_e_estudos_ativos_repetidos_sem_caixa_sao_renomeados_antes_dos_indices_unicos():
    # Repetido por caixa era válido antes: o índice antigo do tema era sensível à caixa e o estudo não tinha um.
    try:
        antigos = _migrar_para(ANTES_DOS_INDICES)
        Empresa = antigos.get_model('territorio', 'Empresa')
        Fazenda = antigos.get_model('territorio', 'Fazenda')
        Tema = antigos.get_model('catalogo', 'Tema')
        Estudo = antigos.get_model('catalogo', 'Estudo')
        empresa = Empresa.objects.create(nome='Empresa Repetida')
        fazenda = Fazenda.objects.create(empresa=empresa, nome='Fazenda Norte')
        solo = Tema.objects.create(empresa=empresa, nome='Solo')
        Tema.objects.create(empresa=empresa, nome='SOLO')
        Estudo.objects.create(empresa=empresa, fazenda=fazenda, tema=solo, nome='Estudo A')
        Estudo.objects.create(empresa=empresa, fazenda=fazenda, tema=solo, nome='Estudo A')
        ids_temas = list(Tema.objects.order_by('pk').values_list('pk', flat=True))
        ids_estudos = list(Estudo.objects.order_by('pk').values_list('pk', flat=True))

        novos = _migrar_para(DEPOIS_DOS_INDICES)
        TemaNovo = novos.get_model('catalogo', 'Tema')
        EstudoNovo = novos.get_model('catalogo', 'Estudo')
        # Nada é apagado: mesma contagem e mesmos ids.
        assert list(TemaNovo.objects.order_by('pk').values_list('pk', flat=True)) == ids_temas
        assert list(EstudoNovo.objects.order_by('pk').values_list('pk', flat=True)) == ids_estudos
        nomes_temas = list(TemaNovo.objects.order_by('pk').values_list('nome', flat=True))
        nomes_estudos = list(EstudoNovo.objects.order_by('pk').values_list('nome', flat=True))
        # O primeiro (menor id) mantém o nome; o resto ganha sufixo no formato da 0006.
        assert nomes_temas == ['Solo', 'SOLO (2)']
        assert nomes_estudos == ['Estudo A', 'Estudo A (2)']
        # Únicos sem diferenciar caixa, como no índice do banco.
        assert len({nome.lower() for nome in nomes_temas}) == len(nomes_temas)
        assert len({nome.lower() for nome in nomes_estudos}) == len(nomes_estudos)
    finally:
        _restaurar_migracoes()


@pytest.mark.django_db(transaction=True)
def test_sem_repetidos_nenhum_nome_muda_na_migracao():
    try:
        antigos = _migrar_para(ANTES_DOS_INDICES)
        Empresa = antigos.get_model('territorio', 'Empresa')
        Fazenda = antigos.get_model('territorio', 'Fazenda')
        Tema = antigos.get_model('catalogo', 'Tema')
        Estudo = antigos.get_model('catalogo', 'Estudo')
        empresa = Empresa.objects.create(nome='Empresa Unica')
        fazenda = Fazenda.objects.create(empresa=empresa, nome='Fazenda Sul')
        solo = Tema.objects.create(empresa=empresa, nome='Solo')
        Estudo.objects.create(empresa=empresa, fazenda=fazenda, tema=solo, nome='Estudo A')

        novos = _migrar_para(DEPOIS_DOS_INDICES)
        assert list(novos.get_model('catalogo', 'Tema').objects.values_list('nome', flat=True)) == ['Solo']
        assert list(novos.get_model('catalogo', 'Estudo').objects.values_list('nome', flat=True)) == ['Estudo A']
    finally:
        _restaurar_migracoes()


# Spec 015, T1.2, T1.6, A30: privilégio mínimo da revisão e do item no papel `app`.


def test_papel_app_nao_atualiza_a_tabela_de_revisao_nem_a_de_item():
    assert not _app_tabela('catalogo_revisao_estudo', 'UPDATE')
    assert not _app_tabela('catalogo_item_revisao', 'UPDATE')
    assert _app_tabela('catalogo_revisao_estudo', 'SELECT')
    assert _app_tabela('catalogo_item_revisao', 'INSERT')


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_papel_app_nao_apaga_revisao():
    # A revisão nunca é apagada (R1): DELETE é falso e a operação dá permission denied.
    assert not _app_tabela('catalogo_revisao_estudo', 'DELETE')
    with connections['app'].cursor() as consulta:
        with pytest.raises(DatabaseError, match='permission denied'):
            _apagar_revisao_como_app(consulta)


def test_papel_app_atualiza_so_as_colunas_mutaveis_da_revisao():
    for coluna in ('estado', 'justificativa', 'motivacao', 'substituida_em', 'edicao', 'conferida_em',
                   'edicao_conferida', 'observacao_conferencia', 'decidida_por_id', 'conferida_por_id',
                   'decidida_em', 'resumo_mudanca', 'referencia_autorizacao'):
        assert _app_coluna('catalogo_revisao_estudo', coluna, 'UPDATE'), coluna
    for coluna in ('base_id', 'precedente_id', 'criada_por_id', 'criada_em', 'numero', 'publico_id', 'estudo_id',
                   'empresa_id', 'fazenda_id'):
        assert not _app_coluna('catalogo_revisao_estudo', coluna, 'UPDATE'), coluna


def test_papel_app_grava_item_mas_nunca_o_atualiza():
    for coluna in ('coluna_no', 'coluna_cultura', 'limite', 'versao_id', 'camada_esperada_id'):
        assert _app_coluna('catalogo_item_revisao', coluna, 'INSERT'), coluna
        assert not _app_coluna('catalogo_item_revisao', coluna, 'UPDATE'), coluna
