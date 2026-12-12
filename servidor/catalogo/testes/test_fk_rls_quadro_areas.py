"""Quadro de áreas no banco (spec 017, fase 5; T5.1): as FKs compostas recusam fazenda divergente do estudo e do quadro, e a RLS
do papel `app` esconde e recusa o que está fora da fazenda do escopo. Dado sintético. UPDATE e DELETE ficam em
`test_grants_acervo.py`; aqui só FK e RLS de leitura e de escrita.
"""

import pytest
from django.db import DatabaseError, IntegrityError, connections, transaction

from catalogo.models import ItemQuadroArea, QuadroAreas
from catalogo.testes.test_regras_acervo import _estudo, mundo  # noqa: F401 (fixture)
from permissao.contexto import fixar_contexto

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

SQL_INSERIR_QUADRO = ('INSERT INTO catalogo_quadro_areas (empresa_id, fazenda_id, estudo_id, versao, origem, metodo_calculo, criado_em) '
                      "VALUES (%s, %s, %s, 1, %s, '', now()) RETURNING id")
SQL_INSERIR_ITEM = ('INSERT INTO catalogo_item_quadro_area (empresa_id, fazenda_id, quadro_id, classe, sobreposta, ordem) '
                    'VALUES (%s, %s, %s, %s, false, 1)')


@pytest.fixture(autouse=True)
def _catalogo_recarregado(catalogo_da_corrida):
    """O teste transacional esvazia o catálogo de permissões; recarrega antes do `cenario` (conftest)."""


def _quadro(mundo, fazenda):
    return QuadroAreas.objects.create(empresa=mundo.cenario.x, fazenda=fazenda, estudo=_estudo(mundo, fazenda), versao=1,
                                      origem='digitado')


def _item(mundo, quadro, fazenda):
    return ItemQuadroArea.objects.create(empresa=mundo.cenario.x, fazenda=fazenda, quadro=quadro, classe='Cultivo', ordem=1)


def _sqlstate_como_app(sql, params, fazenda):
    """SQLSTATE da recusa do papel `app` com o escopo da fazenda dada; `None` se gravou. Erro que não é de banco propaga."""
    try:
        with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
            fixar_contexto(consulta, '', '', '', str(fazenda.pk))
            consulta.execute(sql, params)
    except DatabaseError as erro:
        return getattr(erro.__cause__ or erro, 'sqlstate', None)
    return None


def _ids_visiveis_como_app(tabela, ids, fazenda):
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', '', str(fazenda.pk))
        consulta.execute(f'SELECT id FROM {tabela} WHERE id = ANY(%s)', [list(ids)])
        return sorted(linha[0] for linha in consulta.fetchall())


# --- FK composta: o estudo e o quadro são da mesma fazenda que a linha ----------------------------------------------------------


def test_quadro_da_fazenda_do_proprio_estudo_e_gravado(mundo):
    assert _quadro(mundo, mundo.cenario.f1).pk is not None


def test_quadro_com_fazenda_divergente_do_estudo_e_recusado(mundo):
    estudo_f1 = _estudo(mundo, mundo.cenario.f1)
    with pytest.raises(IntegrityError) as erro, transaction.atomic():
        QuadroAreas.objects.create(empresa=mundo.cenario.x, fazenda=mundo.cenario.f2, estudo=estudo_f1, versao=1, origem='digitado')
    assert 'quadro_estudo_da_fazenda' in str(erro.value)


def test_item_da_mesma_fazenda_do_quadro_e_gravado(mundo):
    quadro = _quadro(mundo, mundo.cenario.f1)
    assert _item(mundo, quadro, mundo.cenario.f1).pk is not None


def test_item_com_fazenda_divergente_do_quadro_e_recusado(mundo):
    quadro = _quadro(mundo, mundo.cenario.f1)
    with pytest.raises(IntegrityError) as erro, transaction.atomic():
        _item(mundo, quadro, mundo.cenario.f2)
    assert 'item_quadro_da_fazenda' in str(erro.value)


# --- RLS do papel app: só a fazenda do escopo lê e grava -----------------------------------------------------------------------


def test_papel_app_com_escopo_da_f1_so_le_quadro_da_f1(mundo):
    q1 = _quadro(mundo, mundo.cenario.f1)
    q2 = _quadro(mundo, mundo.cenario.f2)
    assert _ids_visiveis_como_app('catalogo_quadro_areas', [q1.pk, q2.pk], mundo.cenario.f1) == [q1.pk]


def test_papel_app_com_escopo_da_f1_nao_le_item_da_f2(mundo):
    item_f2 = _item(mundo, _quadro(mundo, mundo.cenario.f2), mundo.cenario.f2)
    assert _ids_visiveis_como_app('catalogo_item_quadro_area', [item_f2.pk], mundo.cenario.f1) == []


def test_papel_app_com_escopo_da_f1_nao_grava_quadro_da_f2(mundo):
    estudo_f2 = _estudo(mundo, mundo.cenario.f2)
    params = [mundo.cenario.x.pk, mundo.cenario.f2.pk, estudo_f2.pk, 'digitado']
    assert _sqlstate_como_app(SQL_INSERIR_QUADRO, params, mundo.cenario.f1) == '42501'


def test_papel_app_com_escopo_da_f1_grava_quadro_da_f1(mundo):
    estudo_f1 = _estudo(mundo, mundo.cenario.f1)
    params = [mundo.cenario.x.pk, mundo.cenario.f1.pk, estudo_f1.pk, 'digitado']
    assert _sqlstate_como_app(SQL_INSERIR_QUADRO, params, mundo.cenario.f1) is None


def test_papel_app_com_escopo_da_f1_nao_grava_item_da_f2(mundo):
    quadro_f2 = _quadro(mundo, mundo.cenario.f2)
    params = [mundo.cenario.x.pk, mundo.cenario.f2.pk, quadro_f2.pk, 'Cultivo']
    assert _sqlstate_como_app(SQL_INSERIR_ITEM, params, mundo.cenario.f1) == '42501'
