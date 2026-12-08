"""RLS da escrita de categoria de dado sob o papel `app` (spec 016, decisão de 2026-12-08).

A escrita passa só pela variável assinada `app.empresas_categoria` (a mesma de categoria de documento, 016 A2). Sem a
assinatura, com a assinatura de outra empresa, ou só com o escopo de fazenda, o banco recusa. Dado sintético; o papel
`app` é o de produção, sujeito à RLS.
"""

import pytest
from django.db import DatabaseError, connections, transaction

from permissao.contexto import fixar_categoria, fixar_contexto
from permissao.models import CategoriaDado
from territorio.models import Empresa

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])


@pytest.fixture
def empresas(db):
    x = Empresa.objects.create(nome='Empresa X')
    y = Empresa.objects.create(nome='Empresa Y')
    CategoriaDado.objects.create(empresa=x, nome='Geral')
    CategoriaDado.objects.create(empresa=y, nome='Geral')
    return x, y


def _inserir_como_app(empresa, *, contexto, assinada_para=None, nome='Solo'):
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        if contexto == 'so_fazenda':
            fixar_contexto(consulta, '', '', str(empresa.pk), '')
        else:
            fixar_contexto(consulta, '', str(empresa.pk), str(empresa.pk), '')
        if contexto == 'assinado':
            fixar_categoria(consulta, str(assinada_para.pk if assinada_para else empresa.pk))
        elif contexto == 'sem_assinatura':
            consulta.execute("SELECT set_config('app.empresas_categoria', %s, true)", [str(empresa.pk)])
        consulta.execute('INSERT INTO categoria_dado (empresa_id, nome) VALUES (%s, %s) RETURNING id', [empresa.pk, nome])
        return consulta.fetchone()[0]


def test_inserir_com_assinatura_da_propria_empresa_grava(empresas):
    x, _ = empresas
    assert _inserir_como_app(x, contexto='assinado')  # RETURNING devolve o id da categoria nova


def test_inserir_so_com_escopo_de_fazenda_nao_grava(empresas):
    x, _ = empresas
    with pytest.raises(DatabaseError):
        _inserir_como_app(x, contexto='so_fazenda')


def test_inserir_com_variavel_sem_assinatura_nao_grava(empresas):
    x, _ = empresas
    with pytest.raises(DatabaseError):
        _inserir_como_app(x, contexto='sem_assinatura')


def test_assinada_para_outra_empresa_nao_grava_na_empresa_alheia(empresas):
    x, y = empresas
    with pytest.raises(DatabaseError):
        _inserir_como_app(x, contexto='assinado', assinada_para=y)


def test_arquivar_com_assinatura_da_propria_empresa_grava(empresas, fabrica_pessoa):
    x, _ = empresas
    quem = fabrica_pessoa('Arquivadora sintética')
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(x.pk), str(x.pk), '')
        fixar_categoria(consulta, str(x.pk))
        # As três colunas andam juntas (CHECK `categoria_dado_arquivamento_coerente`), como no serviço.
        consulta.execute(
            "UPDATE categoria_dado SET arquivada_em = now(), arquivada_por_id = %s, arquivamento = gen_random_uuid() "
            "WHERE empresa_id = %s AND nome = 'Geral'", [quem.pk, x.pk])
        consulta.execute("SELECT count(*) FROM categoria_dado WHERE empresa_id = %s AND arquivada_em IS NOT NULL", [x.pk])
        assert consulta.fetchone()[0] == 1


def test_arquivar_sem_assinatura_nao_altera_a_linha(empresas):
    # Sem a assinatura de categoria a política restritiva deixa a linha fora do UPDATE: zero linhas, nada gravado.
    x, _ = empresas
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(x.pk), str(x.pk), '')
        consulta.execute("UPDATE categoria_dado SET arquivada_em = now() WHERE empresa_id = %s", [x.pk])
        assert consulta.rowcount == 0
    assert not CategoriaDado.objects.filter(empresa=x, arquivada_em__isnull=False).exists()
