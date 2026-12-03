"""Migração 0007 e regras de banco da revisão (spec 015, T1.6; A13, A30b, A40).

Roda em transação real porque as políticas RESTRICTIVE e os privilégios do papel `app` só valem em conexão própria.
"""

from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from django.db import DatabaseError, IntegrityError, connections, transaction
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone

from catalogo.models import Camada, Estudo, ItemRevisao, RevisaoEstudo, Tema, VersaoCamada
from identidade.models import Pessoa
from permissao.contexto import fixar_contexto

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

TABELAS_REVISAO = ('catalogo_revisao_estudo', 'catalogo_item_revisao')


@pytest.fixture
def mundo(catalogo_da_corrida, cenario, cpf_novo):
    m = SimpleNamespace()
    m.pessoa = Pessoa.objects.criar('Pessoa Revisão', 'revisao@exemplo.test', cpf_novo(), empresa_origem=cenario.x)
    m.tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    m.estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=m.tema, nome='Estudo Revisão')
    m.camada = Camada.objects.create(estudo=m.estudo, empresa=cenario.x, fazenda=cenario.f1, nome='Camada Revisão')
    m.versao = VersaoCamada.objects.create(
        camada=m.camada, empresa=cenario.x, fazenda=cenario.f1, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='a' * 64, caminho_original='originais/x.bin',
        enviada_por=m.pessoa,
    )
    return m


def _revisao(mundo, numero=1, estado='em_analise', **extra):
    campos = {'decidida_por': mundo.pessoa, 'decidida_em': timezone.now(), 'justificativa': 'Decisão sintética',
              'resumo_mudanca': 'Resumo sintético'}
    campos.update(extra)
    if estado == 'em_analise':
        for campo in ('decidida_por', 'decidida_em', 'justificativa', 'resumo_mudanca'):
            campos.pop(campo, None)
    return RevisaoEstudo.objects.create(
        empresa=mundo.estudo.empresa, fazenda=mundo.estudo.fazenda, estudo=mundo.estudo, numero=numero,
        estado=estado, criada_por=mundo.pessoa, **campos,
    )


def _decidida(mundo, estado, numero=1):
    extra = {'substituida_em': timezone.now()} if estado == 'substituida' else {}
    return _revisao(mundo, numero=numero, estado=estado, **extra)


def _item(mundo, revisao, **extra):
    campos = {'coluna_no': None, 'coluna_cultura': None, 'limite': False}
    campos.update(extra)
    return ItemRevisao.objects.create(
        revisao=revisao, camada=mundo.camada, versao=mundo.versao, empresa=mundo.estudo.empresa,
        fazenda=mundo.estudo.fazenda, **campos,
    )


@contextmanager
def _como_app(mundo):
    """Transação com o papel `app` no escopo da fazenda, como a aplicação roda em produção."""
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(mundo.estudo.empresa_id), '', str(mundo.estudo.fazenda_id))
        yield consulta


def test_revisao_vigente_sem_decisao_e_recusada_pelo_banco(mundo):
    with pytest.raises(IntegrityError), transaction.atomic():
        _revisao(mundo, estado='vigente', decidida_por=None, decidida_em=None, justificativa=None)


def test_segunda_revisao_em_analise_e_recusada_pelo_banco(mundo):
    _revisao(mundo, numero=1)
    with pytest.raises(IntegrityError), transaction.atomic():
        _revisao(mundo, numero=2)


def test_segunda_revisao_vigente_e_recusada_pelo_banco(mundo):
    _revisao(mundo, numero=1, estado='vigente')
    with pytest.raises(IntegrityError), transaction.atomic():
        _revisao(mundo, numero=2, estado='vigente')


def test_revisao_substituida_exige_data_da_substituicao(mundo):
    with pytest.raises(IntegrityError), transaction.atomic():
        _revisao(mundo, estado='substituida')


def test_conferencia_parcial_e_recusada_e_completa_e_aceita(mundo):
    with pytest.raises(IntegrityError), transaction.atomic():
        _revisao(mundo, conferida_por=mundo.pessoa)
    revisao = _revisao(mundo, conferida_por=mundo.pessoa, conferida_em=timezone.now(), edicao_conferida=1)
    assert revisao.conferida_por_id == mundo.pessoa.pk


@pytest.mark.parametrize('estado', ['vigente', 'substituida', 'arquivada'])
def test_item_inserido_em_revisao_decidida_viola_a_politica(mundo, estado):
    revisao = _decidida(mundo, estado)
    with _como_app(mundo) as consulta:
        with pytest.raises(DatabaseError, match='row-level security'):
            with transaction.atomic(using='app'):
                consulta.execute(
                    'INSERT INTO catalogo_item_revisao '
                    '(revisao_id, camada_id, versao_id, empresa_id, fazenda_id, limite) VALUES (%s, %s, %s, %s, %s, false)',
                    [revisao.pk, mundo.camada.pk, mundo.versao.pk, mundo.estudo.empresa_id, mundo.estudo.fazenda_id],
                )


@pytest.mark.parametrize('estado', ['vigente', 'substituida', 'arquivada'])
def test_item_de_revisao_decidida_nao_apaga_e_conta_continua(mundo, estado):
    revisao = _decidida(mundo, estado)
    item = _item(mundo, revisao)
    with _como_app(mundo) as consulta:
        consulta.execute('DELETE FROM catalogo_item_revisao WHERE id = %s', [item.pk])
        assert consulta.rowcount == 0
    assert ItemRevisao.objects.filter(pk=item.pk).exists()


def test_item_entra_e_sai_de_revisao_em_analise(mundo):
    em_analise = _revisao(mundo)
    with _como_app(mundo) as consulta:
        with transaction.atomic(using='app'):
            consulta.execute(
                'INSERT INTO catalogo_item_revisao '
                '(revisao_id, camada_id, versao_id, empresa_id, fazenda_id, limite) VALUES (%s, %s, %s, %s, %s, false)',
                [em_analise.pk, mundo.camada.pk, mundo.versao.pk, mundo.estudo.empresa_id, mundo.estudo.fazenda_id],
            )
        consulta.execute('DELETE FROM catalogo_item_revisao WHERE revisao_id = %s', [em_analise.pk])
        assert consulta.rowcount == 1


@pytest.mark.parametrize('estado', ['substituida', 'arquivada'])
def test_update_de_revisao_decidida_nao_atinge_linha(mundo, estado):
    decidida = _decidida(mundo, estado)
    with _como_app(mundo) as consulta:
        consulta.execute("UPDATE catalogo_revisao_estudo SET justificativa = 'mudou' WHERE id = %s", [decidida.pk])
        assert consulta.rowcount == 0


def test_base_e_precedente_nao_recebem_update_do_papel_app(mundo):
    revisao = _revisao(mundo)
    base = _revisao(mundo, numero=2, estado='arquivada')
    with _como_app(mundo) as consulta:
        for coluna, valor in (('base_id', base.pk), ('precedente_id', base.pk), ('criada_por_id', mundo.pessoa.pk)):
            with pytest.raises(DatabaseError, match='permission denied'):
                with transaction.atomic(using='app'):
                    consulta.execute(f'UPDATE catalogo_revisao_estudo SET {coluna} = %s WHERE id = %s', [valor, revisao.pk])


def test_reversao_da_0007_roda_em_banco_de_teste():
    assert _existe_tabela('catalogo_revisao_estudo')
    with transaction.atomic():
        MigrationExecutor(connections['default']).migrate([('catalogo', '0006_envio_camada_vinculada')])
        assert not _existe_tabela('catalogo_revisao_estudo')
        assert not _existe_tabela('catalogo_item_revisao')
        transaction.set_rollback(True)
    assert _existe_tabela('catalogo_revisao_estudo')  # a transação desfeita devolve as tabelas


def test_migracao_unica_aplica_sobre_0006_com_estudo_e_versoes_e_reverte(mundo):
    # Dado real do deploy: o estudo e a versão existem em transação já commitada antes da migração. Assim o ALTER TABLE
    # e a carga da 0007 não dividem transação com o INSERT, e não há gatilho de FK pendente para a 0007 encontrar.
    executor = MigrationExecutor(connections['default'])
    executor.migrate([('catalogo', '0006_envio_camada_vinculada')])
    assert not _existe_tabela('catalogo_revisao_estudo')
    try:
        executor = MigrationExecutor(connections['default'])
        executor.migrate(executor.loader.graph.leaf_nodes())
        revisao = RevisaoEstudo.objects.get(estudo=mundo.estudo)
        assert revisao.estado == 'em_analise'
        assert revisao.numero == 1
        assert revisao.criada_por_id == mundo.pessoa.pk
        item = ItemRevisao.objects.get(revisao=revisao)
        assert item.camada_id == mundo.camada.pk
        assert item.versao_id == mundo.versao.pk
        assert item.coluna_no is None
        mundo.versao.refresh_from_db()
        assert mundo.versao.revisao_de_entrada_id == revisao.pk

        executor = MigrationExecutor(connections['default'])
        executor.migrate([('catalogo', '0006_envio_camada_vinculada')])
        assert not _existe_tabela('catalogo_revisao_estudo')
        assert not _existe_tabela('catalogo_item_revisao')
    finally:
        executor = MigrationExecutor(connections['default'])
        executor.migrate(executor.loader.graph.leaf_nodes())


def _existe_tabela(tabela):
    with connections['default'].cursor() as consulta:
        consulta.execute('SELECT to_regclass(%s) IS NOT NULL', [tabela])
        return consulta.fetchone()[0]
