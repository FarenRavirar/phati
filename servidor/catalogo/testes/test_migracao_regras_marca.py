"""Migração 0009 (spec 017, T05.2): tabelas `catalogo_regra` e `catalogo_marca_atributo`, chaves, RLS, grants e backfill
do legado (C2, A24). Roda com o papel `app` em transação real porque a RLS só vale em conexão própria."""

import importlib
import uuid
from types import SimpleNamespace

import pytest
from django.apps import apps as apps_reais
from django.db import DatabaseError, IntegrityError, connection, connections, transaction
from django.utils import timezone

from catalogo.models import (
    AtributoVersao, Camada, CamadaEsperada, Estudo, ExcecaoRegra, ExecucaoValidacao, ItemRevisao, MarcaAtributo, Regra,
    ResultadoRegra, RevisaoEstudo, Tema, VersaoCamada,
)
from catalogo.padroes_pessoais import carregar_padroes_pessoais
from permissao.categorias_dado import NOME_CATEGORIA_PESSOAL
from permissao.contexto import fixar_contexto
from permissao.models import CategoriaDado

migracao = importlib.import_module('catalogo.migrations.0009_regras_e_marca_atributo')


@pytest.fixture
def legado(cenario, fabrica_pessoa):
    """Versão publicada antes da marca existir: camada esperada APR, colunas 'CPF do titular' e 'Area', sem marca."""
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    esperada = CamadaEsperada.objects.create(
        tema=tema, empresa=cenario.x, sigla='APR', nome='APR', geometrias=['poligono'], obrigatoriedade='opcional',
        ordem_cadastro=1, ordem_desenho=1,
    )
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo legado')
    camada = Camada.objects.create(estudo=estudo, empresa=cenario.x, fazenda=cenario.f1, nome='Camada', camada_esperada=esperada)
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='a' * 64, caminho_original='originais/x.bin',
        enviada_por=fabrica_pessoa('Quem envia'),
    )
    for nome in ('CPF do titular', 'Area'):
        AtributoVersao.objects.create(versao=versao, empresa=cenario.x, fazenda=cenario.f1, nome=nome)
    return SimpleNamespace(esperada=esperada, versao=versao)


@pytest.fixture
def vinculo_so_no_item(cenario, fabrica_pessoa):
    """Vínculo só no item da revisão: a camada publicada não tem camada esperada; o item liga APR2 (PR 149, P1)."""
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo do item')
    esperada = CamadaEsperada.objects.create(
        tema=tema, empresa=cenario.x, sigla='APR2', nome='APR2', geometrias=['poligono'], obrigatoriedade='opcional',
        ordem_cadastro=2, ordem_desenho=2,
    )
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo do item')
    camada = Camada.objects.create(estudo=estudo, empresa=cenario.x, fazenda=cenario.f1, nome='Camada sem vínculo')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='b' * 64, caminho_original='originais/y.bin',
        enviada_por=fabrica_pessoa('Quem envia o item'),
    )
    AtributoVersao.objects.create(versao=versao, empresa=cenario.x, fazenda=cenario.f1, nome='CPF do titular')
    revisao = RevisaoEstudo.objects.create(
        empresa=cenario.x, fazenda=cenario.f1, estudo=estudo, numero=1, criada_por=fabrica_pessoa('Quem revisa o item'),
    )
    ItemRevisao.objects.create(
        revisao=revisao, camada=camada, versao=versao, estudo=estudo, empresa=cenario.x, fazenda=cenario.f1,
        camada_esperada=esperada,
    )
    return SimpleNamespace(esperada=esperada)


def _rodar_carga():
    migracao._carregar_padroes_e_marcar(apps_reais, None)


def test_carga_marca_o_vinculo_que_so_existe_no_item_da_revisao(vinculo_so_no_item, cenario):
    _rodar_carga()
    marcas = MarcaAtributo.objects.filter(empresa=cenario.x, camada_esperada=vinculo_so_no_item.esperada, nome='CPF do titular')
    assert [m.categoria_dado.nome for m in marcas] == [NOME_CATEGORIA_PESSOAL]  # uma marca só, com a categoria pessoal
    _rodar_carga()
    assert MarcaAtributo.objects.filter(empresa=cenario.x, camada_esperada=vinculo_so_no_item.esperada).count() == 1


def test_carga_grava_os_nove_padroes_de_fabrica_por_empresa(cenario):
    _rodar_carga()
    codigos = set(Regra.objects.filter(empresa=cenario.x, tipo='classificacao').values_list('codigo', flat=True))
    assert len(codigos) == len(migracao.PADROES_DE_FABRICA) == 9
    assert 'pessoal_cpf' in codigos


def test_carga_do_legado_marca_coluna_que_casa_padrao_com_dado_pessoal(legado, cenario):
    _rodar_carga()
    marca = MarcaAtributo.objects.get(empresa=cenario.x, camada_esperada=legado.esperada, nome='CPF do titular')
    assert marca.categoria_dado.nome == NOME_CATEGORIA_PESSOAL
    assert marca.rotulo_do_mapa is False
    # Coluna que não casa padrão não ganha marca.
    assert not MarcaAtributo.objects.filter(empresa=cenario.x, nome='Area').exists()


def test_carga_e_idempotente_e_nao_sobrescreve_marca_existente(legado, cenario):
    geral = CategoriaDado.objects.create(empresa=cenario.x, nome='Geral')
    # Marca já feita pela pessoa com outra categoria: a carga não troca nem duplica.
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=legado.esperada, nome='CPF do titular', categoria_dado=geral)
    _rodar_carga()
    _rodar_carga()
    marcas = MarcaAtributo.objects.filter(empresa=cenario.x, camada_esperada=legado.esperada, nome='CPF do titular')
    assert [m.categoria_dado.nome for m in marcas] == ['Geral']
    assert Regra.objects.filter(empresa=cenario.x, codigo='pessoal_cpf').count() == 1


def test_padrao_casa_palavra_inteira_e_ignora_acento_e_caixa():
    assert migracao._casa('RG do titular', 'rg')
    assert migracao._casa('E-mail', 'e mail')
    assert migracao._casa('Endereço pessoal', 'endereco pessoal')
    assert migracao._casa('CPF–contato', 'cpf')  # travessão separa, igual à cópia de `padroes_pessoais`
    # Negativos: palavra dentro de outra não casa; nome vazio e padrão vazio não casam.
    assert not migracao._casa('organizacao', 'rg')
    assert not migracao._casa('', 'cpf')
    assert not migracao._casa('CPF', '')


def test_marca_de_rotulo_unica_por_camada(legado, cenario):
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=legado.esperada, nome='Area', rotulo_do_mapa=True)
    with pytest.raises(IntegrityError), transaction.atomic():
        MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=legado.esperada, nome='Outra', rotulo_do_mapa=True)


def test_regra_com_tipo_desconhecido_e_recusada_pelo_banco(cenario):
    with pytest.raises(IntegrityError), transaction.atomic():
        Regra.objects.create(empresa=cenario.x, codigo='x', tipo='inventado', parametros={})


def test_marca_com_categoria_de_outra_empresa_e_recusada_pela_chave_composta(legado, cenario):
    # Negativo de isolamento: a FK composta prende categoria e marca à mesma empresa.
    categoria_de_y = CategoriaDado.objects.create(empresa=cenario.y, nome='Geral')
    with pytest.raises(IntegrityError), transaction.atomic():
        MarcaAtributo.objects.create(
            empresa=cenario.x, camada_esperada=legado.esperada, nome='Area', categoria_dado=categoria_de_y,
        )


def test_chaves_e_indices_novos_existem_no_banco(db):
    esperadas = {
        'regra_versao_unica_na_empresa', 'marca_atributo_unica_por_camada', 'marca_camada_da_empresa',
        'marca_categoria_da_empresa',
    }
    with connection.cursor() as consulta:
        consulta.execute('SELECT conname FROM pg_constraint WHERE conname = ANY(%s)', [list(esperadas)])
        assert {linha[0] for linha in consulta.fetchall()} == esperadas
        consulta.execute("SELECT count(*) FROM pg_indexes WHERE indexname = 'marca_rotulo_unico_por_camada'")
        assert consulta.fetchone() == (1,)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_papel_app_so_ve_regras_da_empresa_do_escopo(catalogo_da_corrida, cenario):
    # RLS por empresa: com o escopo de X, o papel app não enxerga a regra de Y (negativo de isolamento).
    Regra.objects.create(empresa=cenario.x, codigo='so_x', tipo='classificacao', parametros={'padrao': 'x'})
    Regra.objects.create(empresa=cenario.y, codigo='so_y', tipo='classificacao', parametros={'padrao': 'y'})
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(cenario.x.pk), '', '')
        consulta.execute('SELECT codigo FROM catalogo_regra WHERE codigo IN (%s, %s)', ['so_x', 'so_y'])
        assert [linha[0] for linha in consulta.fetchall()] == ['so_x']


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_papel_app_nao_apaga_regra(catalogo_da_corrida, cenario):
    # C6: sem DELETE em catalogo_regra. A tentativa do papel app é recusada pelo banco.
    regra = Regra.objects.create(empresa=cenario.x, codigo='nao_apaga', tipo='classificacao', parametros={'padrao': 'z'})
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(cenario.x.pk), '', '')
        # Savepoint próprio: a recusa do banco desfaz só o DELETE e a transação externa segue íntegra.
        with pytest.raises(DatabaseError), transaction.atomic(using='app'):
            consulta.execute('DELETE FROM catalogo_regra WHERE id = %s', [regra.pk])
    assert Regra.objects.filter(pk=regra.pk).exists()


def _visiveis_com_so_fazenda(empresas_de_fazendas):
    """Regra, marca e categoria que o papel `app` enxerga com o escopo dado só por fazenda (`app.empresas_de_fazendas`)."""
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', empresas_de_fazendas, '')
        consulta.execute('SELECT codigo FROM catalogo_regra WHERE codigo = %s', ['so_x'])
        regras = [linha[0] for linha in consulta.fetchall()]
        consulta.execute('SELECT nome FROM catalogo_marca_atributo WHERE nome = %s', ['CPF do titular'])
        marcas = [linha[0] for linha in consulta.fetchall()]
        consulta.execute(f'SELECT nome FROM {CategoriaDado._meta.db_table} WHERE nome = %s', [NOME_CATEGORIA_PESSOAL])
        categorias = [linha[0] for linha in consulta.fetchall()]
    return regras, marcas, categorias


@pytest.fixture
def regra_e_marca_em_x(cenario):
    # Regressão (PR 149, achado 1): quem tem concessão só em fazenda de X precisa ler a regra e a marca de X; sem isso
    # o padrão de CPF some e a coluna pessoal aparece para técnico sem categoria.
    carregar_padroes_pessoais(cenario.x)
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo leitura')
    esperada = CamadaEsperada.objects.create(
        tema=tema, empresa=cenario.x, sigla='APR', nome='APR', geometrias=['poligono'], obrigatoriedade='opcional',
        ordem_cadastro=1, ordem_desenho=1,
    )
    Regra.objects.create(empresa=cenario.x, codigo='so_x', tipo='classificacao', parametros={'padrao': 'x'})
    MarcaAtributo.objects.create(
        empresa=cenario.x, camada_esperada=esperada, nome='CPF do titular',
        categoria_dado=CategoriaDado.objects.get(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL),
    )


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_so_fazenda_le_regra_marca_e_categoria_da_empresa_da_fazenda(catalogo_da_corrida, cenario, regra_e_marca_em_x):
    regras, marcas, categorias = _visiveis_com_so_fazenda(str(cenario.x.pk))
    assert regras == ['so_x']
    assert marcas == ['CPF do titular']
    assert categorias == [NOME_CATEGORIA_PESSOAL]


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_so_fazenda_de_outra_empresa_nao_le_regra_nem_marca_de_x(catalogo_da_corrida, cenario, regra_e_marca_em_x):
    # Negativo: escopo de fazenda de Y não abre nada de X.
    assert _visiveis_com_so_fazenda(str(cenario.y.pk)) == ([], [], [])


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_so_fazenda_nao_grava_regra_na_empresa(catalogo_da_corrida, cenario):
    # Negativo de escrita: a leitura por fazenda não alarga INSERT. Só `app.empresas` escreve.
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', str(cenario.x.pk), '')
        # Savepoint próprio: a recusa do banco desfaz só o INSERT e a transação externa segue íntegra.
        with pytest.raises(DatabaseError), transaction.atomic(using='app'):
            consulta.execute(
                'INSERT INTO catalogo_regra (empresa_id, codigo, versao, tipo, parametros, mensagem, criado_em) '
                "VALUES (%s, 'escrita_so_fazenda', 1, 'classificacao', '{}', '', now())", [cenario.x.pk],
            )


# Regressão (PR 163, Codex P1-b): quem tem a ação só no escopo de fazenda grava execução, resultado e exceção da própria
# fazenda, sem liberar a empresa inteira. O papel `app` é o de produção (sujeito à RLS).
SQL_EXECUCAO = (
    'INSERT INTO catalogo_execucao_validacao (empresa_id, fazenda_id, alvo_revisao_id, executada_em, entrada_hash, versao_regras) '
    'VALUES (%s, %s, %s, now(), %s, 1)'
)
SQL_RESULTADO = (  # `alvo_revisao_id` copiado da execução, como o motor faz (R3); o último parâmetro é o id da execução
    'INSERT INTO catalogo_resultado_regra (empresa_id, execucao_id, regra_id, alvo_revisao_id, severidade, estado, motivo, detalhe) '
    "VALUES (%s, %s, %s, (SELECT alvo_revisao_id FROM catalogo_execucao_validacao WHERE id = %s), 'alerta_de_regra', 'atendido', '', '{}')"
)
SQL_EXCECAO = (
    'INSERT INTO catalogo_excecao_regra (empresa_id, fazenda_id, revisao_id, resultado_id, justificativa, registrada_por_id, '
    'registrada_em, mesma_pessoa_que_publicou) VALUES (%s, %s, %s, %s, %s, 1, now(), false)'
)


SQLSTATE_RLS = '42501'  # insufficient_privilege: a RLS recusa a linha ("new row violates row-level security policy")


def _sqlstate(erro):
    """SQLSTATE do erro do driver (psycopg), que o Django embrulha em `DatabaseError` (a causa fica em `__cause__`)."""
    return getattr(erro.__cause__ or erro, 'sqlstate', None)


def _gravou_como_app(sql, params, *, empresas='', empresas_de_fazendas='', fazendas=''):
    """True se o papel `app`, com o escopo dado, gravou; False só quando a RLS recusou (SQLSTATE 42501). Qualquer outro erro de
    banco (constraint, FK, preparação) propaga e falha o teste: recusa de FK não pode passar por recusa de escopo."""
    try:
        with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
            fixar_contexto(consulta, '', empresas, empresas_de_fazendas, fazendas)
            consulta.execute(sql, params)
    except DatabaseError as erro:
        if _sqlstate(erro) == SQLSTATE_RLS:
            return False
        raise
    return True


def _alvo_da_fazenda(fazenda, pessoa):
    """Revisão e execução da fazenda, criadas pelo dono (ORM) para o teste de escrita como `app`."""
    tema = Tema.objects.create(empresa=fazenda.empresa, nome=f'Tema {fazenda.nome}')
    estudo = Estudo.objects.create(empresa=fazenda.empresa, fazenda=fazenda, tema=tema, nome=f'Estudo {fazenda.nome}')
    revisao = RevisaoEstudo.objects.create(empresa=fazenda.empresa, fazenda=fazenda, estudo=estudo, numero=1, criada_por=pessoa)
    execucao = ExecucaoValidacao.objects.create(
        empresa=fazenda.empresa, fazenda=fazenda, alvo_revisao=revisao, entrada_hash='c' * 64, versao_regras=1,
    )
    return revisao, execucao


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_escopo_so_de_fazenda_grava_execucao_resultado_e_excecao_da_propria_fazenda(
        catalogo_da_corrida, cenario, fabrica_pessoa):
    quem = fabrica_pessoa('Quem decide na fazenda')
    # Regras distintas por resultado: o `UNIQUE (execucao, regra)` não pode ser o motivo de uma recusa.
    regra_a = Regra.objects.create(empresa=cenario.x, codigo='escrita_a', tipo='classificacao', parametros={'padrao': 'a'})
    regra_b = Regra.objects.create(empresa=cenario.x, codigo='escrita_b', tipo='classificacao', parametros={'padrao': 'b'})
    rev_f1, exec_f1 = _alvo_da_fazenda(cenario.f1, quem)
    rev_f2, exec_f2 = _alvo_da_fazenda(cenario.f2, quem)
    rev_fy, _exec_fy = _alvo_da_fazenda(cenario.fy, quem)
    # Resultado com a revisão da própria execução (como o motor grava): a recusa da F2 tem de ser de RLS, não de FK.
    res_f2 = ResultadoRegra.objects.create(empresa=cenario.x, execucao=exec_f2, regra=regra_a, alvo_revisao=rev_f2,
                                           severidade='alerta_de_regra', estado='nao_atendido', detalhe={})
    so_f1 = {'empresas_de_fazendas': str(cenario.x.pk), 'fazendas': str(cenario.f1.pk)}

    # Positivo: a fazenda da própria concessão aceita execução, resultado e exceção.
    assert _gravou_como_app(SQL_EXECUCAO, (cenario.x.pk, cenario.f1.pk, rev_f1.pk, 'd' * 64), **so_f1)
    assert _gravou_como_app(SQL_RESULTADO, (cenario.x.pk, exec_f1.pk, regra_a.pk, exec_f1.pk), **so_f1)
    res_f1 = ResultadoRegra.objects.get(execucao=exec_f1, regra=regra_a)
    assert _gravou_como_app(SQL_EXCECAO, (cenario.x.pk, cenario.f1.pk, rev_f1.pk, res_f1.pk, 'Justificativa sintética'), **so_f1)
    assert ExcecaoRegra.objects.filter(resultado=res_f1).count() == 1

    # Negativo: outra fazenda da mesma empresa, e fazenda de outra empresa, recusadas pela RLS.
    assert not _gravou_como_app(SQL_EXECUCAO, (cenario.x.pk, cenario.f2.pk, rev_f2.pk, 'e' * 64), **so_f1)
    assert not _gravou_como_app(SQL_EXECUCAO, (cenario.y.pk, cenario.fy.pk, rev_fy.pk, 'f' * 64), **so_f1)
    assert not _gravou_como_app(SQL_RESULTADO, (cenario.x.pk, exec_f2.pk, regra_b.pk, exec_f2.pk), **so_f1)
    assert not _gravou_como_app(SQL_EXCECAO, (cenario.x.pk, cenario.f2.pk, rev_f2.pk, res_f2.pk, 'Tentativa'), **so_f1)
    assert ExcecaoRegra.objects.filter(resultado=res_f2).count() == 0

    # Erro que não é de escopo (CHECK de estado, no escopo permitido) propaga: não vira "recusado pela RLS".
    sql_aprovado = SQL_RESULTADO.replace("'atendido'", "'aprovado'")
    parametros_aprovado = (cenario.x.pk, exec_f1.pk, regra_b.pk, exec_f1.pk)
    with pytest.raises(DatabaseError) as erro:
        _gravou_como_app(sql_aprovado, parametros_aprovado, **so_f1)
    assert _sqlstate(erro.value) == '23514'  # check_violation

    # Controle: quem tem o escopo da empresa inteira continua gravando na fazenda 2 (a escrita da empresa não mudou).
    assert _gravou_como_app(SQL_EXECUCAO, (cenario.x.pk, cenario.f2.pk, rev_f2.pk, '1' * 64),
                            empresas=str(cenario.x.pk), empresas_de_fazendas=str(cenario.x.pk))


def _ids_visiveis_como_app(tabela, ids, *, empresas='', empresas_de_fazendas='', fazendas=''):
    """ids de `tabela` que o papel `app` enxerga entre `ids`, com o escopo dado (o nome da tabela é constante do teste)."""
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', empresas, empresas_de_fazendas, fazendas)
        consulta.execute(f'SELECT id FROM {tabela} WHERE id = ANY(%s)', [ids])
        return {linha[0] for linha in consulta.fetchall()}


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_leitura_de_execucao_resultado_e_excecao_fica_no_escopo_da_fazenda(catalogo_da_corrida, cenario, fabrica_pessoa):
    # Regressão (PR 163, Codex P1, achado A): com concessão só na F1, o papel app não lê execução, resultado nem exceção da F2
    # da mesma empresa. Controle: com a empresa inteira, lê os da F2.
    quem = fabrica_pessoa('Quem le na fazenda')
    regra = Regra.objects.create(empresa=cenario.x, codigo='leitura_a', tipo='classificacao', parametros={'padrao': 'l'})
    rev_f1, exec_f1 = _alvo_da_fazenda(cenario.f1, quem)
    rev_f2, exec_f2 = _alvo_da_fazenda(cenario.f2, quem)
    res_f1 = ResultadoRegra.objects.create(empresa=cenario.x, execucao=exec_f1, regra=regra, alvo_revisao=rev_f1,
                                           severidade='alerta_de_regra', estado='nao_atendido', detalhe={})
    res_f2 = ResultadoRegra.objects.create(empresa=cenario.x, execucao=exec_f2, regra=regra, alvo_revisao=rev_f2,
                                           severidade='alerta_de_regra', estado='nao_atendido', detalhe={})
    exc_f1 = ExcecaoRegra.objects.create(empresa=cenario.x, fazenda=cenario.f1, revisao=rev_f1, resultado=res_f1,
                                         justificativa='Justificativa sintética', registrada_por_id=quem.pk)
    exc_f2 = ExcecaoRegra.objects.create(empresa=cenario.x, fazenda=cenario.f2, revisao=rev_f2, resultado=res_f2,
                                         justificativa='Justificativa sintética', registrada_por_id=quem.pk)
    so_f1 = {'empresas_de_fazendas': str(cenario.x.pk), 'fazendas': str(cenario.f1.pk)}
    assert _ids_visiveis_como_app('catalogo_execucao_validacao', [exec_f1.pk, exec_f2.pk], **so_f1) == {exec_f1.pk}
    assert _ids_visiveis_como_app('catalogo_resultado_regra', [res_f1.pk, res_f2.pk], **so_f1) == {res_f1.pk}
    assert _ids_visiveis_como_app('catalogo_excecao_regra', [exc_f1.pk, exc_f2.pk], **so_f1) == {exc_f1.pk}
    toda_a_empresa = {'empresas': str(cenario.x.pk), 'empresas_de_fazendas': str(cenario.x.pk)}
    assert _ids_visiveis_como_app('catalogo_execucao_validacao', [exec_f2.pk], **toda_a_empresa) == {exec_f2.pk}


# Fase 3 (spec 017, T3.1): o vínculo de anexo a feição segue o escopo da fazenda do vínculo, como execução e exceção. Os
# valores de cada teste são de um vínculo válido da própria fazenda; a recusa tem de ser da RLS (42501), não de FK.
SQL_VINCULO = (
    'INSERT INTO catalogo_vinculo_documento_feicao (empresa_id, fazenda_id, documento_id, feicao_id) VALUES (%s, %s, %s, %s)'
)


def _anexo_e_feicao_da_fazenda(mundo_, fazenda, pessoa):
    """Anexo ativo e feição da fazenda, criados pelo dono (ORM), para o vínculo que o papel `app` grava ou lê."""
    from catalogo.models import CategoriaDocumento, Documento, Feicao
    from catalogo.testes.test_regras_acervo import _camada, _poligono  # helpers do motor, mesmo mundo
    categoria = CategoriaDocumento.objects.create(empresa=fazenda.empresa, nome=f'Laudo {fazenda.nome}', validade_usual_dias=30)
    dado = CategoriaDado.objects.create(empresa=fazenda.empresa, nome=f'Dado {fazenda.nome}')
    documento = Documento.objects.create(
        empresa=fazenda.empresa, fazenda=fazenda, categoria_documento=categoria, categoria_dado=dado, origem='link_drive',
        link_url='https://drive.google.com/file/d/ID_SINTETICO/view', nome_exibicao='Laudo sintético', tamanho_bytes=None,
        cloud_tag='', estado='ativo', criado_por=pessoa,
    )
    feicao = Feicao.objects.get(versao=_camada(mundo_, 'AEF', [(_poligono(0, 0, 1, 1), {})], fazenda=fazenda))
    return documento, feicao


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_papel_app_com_escopo_so_f1_le_vinculo_da_f1_e_nao_o_da_f2(catalogo_da_corrida, cenario, mundo, fabrica_pessoa):
    from catalogo.models import VinculoDocumentoFeicao
    quem = fabrica_pessoa('Quem le o vínculo')
    vinculos = []
    for fazenda in (cenario.f1, cenario.f2):
        documento, feicao = _anexo_e_feicao_da_fazenda(mundo, fazenda, quem)
        vinculos.append(VinculoDocumentoFeicao.objects.create(empresa=cenario.x, fazenda=fazenda, documento=documento, feicao=feicao))
    v_f1, v_f2 = vinculos
    so_f1 = {'empresas_de_fazendas': str(cenario.x.pk), 'fazendas': str(cenario.f1.pk)}
    assert _ids_visiveis_como_app('catalogo_vinculo_documento_feicao', [v_f1.pk, v_f2.pk], **so_f1) == {v_f1.pk}
    # Controle: com a empresa inteira, o papel app lê o vínculo das duas fazendas.
    toda_a_empresa = {'empresas': str(cenario.x.pk), 'empresas_de_fazendas': str(cenario.x.pk)}
    assert _ids_visiveis_como_app('catalogo_vinculo_documento_feicao', [v_f1.pk, v_f2.pk], **toda_a_empresa) == {v_f1.pk, v_f2.pk}


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_papel_app_com_escopo_so_f1_grava_vinculo_valido_da_f1(catalogo_da_corrida, cenario, mundo, fabrica_pessoa):
    from catalogo.models import VinculoDocumentoFeicao
    documento, feicao = _anexo_e_feicao_da_fazenda(mundo, cenario.f1, fabrica_pessoa('Quem vincula na F1'))
    so_f1 = {'empresas_de_fazendas': str(cenario.x.pk), 'fazendas': str(cenario.f1.pk)}
    assert _gravou_como_app(SQL_VINCULO, (cenario.x.pk, cenario.f1.pk, documento.pk, feicao.pk), **so_f1)
    assert VinculoDocumentoFeicao.objects.filter(documento=documento, feicao=feicao).count() == 1


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_papel_app_com_escopo_so_f1_recusa_vinculo_valido_da_f2(catalogo_da_corrida, cenario, mundo, fabrica_pessoa):
    from catalogo.models import VinculoDocumentoFeicao
    documento, feicao = _anexo_e_feicao_da_fazenda(mundo, cenario.f2, fabrica_pessoa('Quem vincula na F2'))
    valores = (cenario.x.pk, cenario.f2.pk, documento.pk, feicao.pk)  # coerentes entre si: só o escopo da F1 recusa
    so_f1 = {'empresas_de_fazendas': str(cenario.x.pk), 'fazendas': str(cenario.f1.pk)}
    assert not _gravou_como_app(SQL_VINCULO, valores, **so_f1)
    assert not VinculoDocumentoFeicao.objects.filter(documento=documento).exists()
    # Controle: quem tem a empresa inteira grava o mesmo vínculo da F2.
    assert _gravou_como_app(SQL_VINCULO, valores, empresas=str(cenario.x.pk), empresas_de_fazendas=str(cenario.x.pk))
    assert VinculoDocumentoFeicao.objects.filter(documento=documento, feicao=feicao).count() == 1


# C1 (Codex, PR 163): a função `catalogo_cruzamentos_entre_matriculas` detecta o conflito com outra fazenda sob o papel `app`,
# com escopo só na fazenda própria, e recusa quem não tem escopo na empresa. Saída: ids, fazenda e sub-área, sem geometria.
from catalogo.testes.test_regras_acervo import _duas_matriculas_sobrepostas, mundo  # noqa: E402,F401  (fixture `mundo`)

SQL_CRUZAMENTOS = (
    'SELECT id_propria, id_outra, fazenda_outra, sub_area_outra FROM '
    'catalogo_cruzamentos_entre_matriculas(%s, %s, %s::bigint[], %s::bigint[], %s)'
)


def _ids_e_classes_da_fazenda(mundo_, fazenda):
    from catalogo.models import Feicao
    ids = list(Feicao.objects.filter(fazenda=fazenda).order_by('pk').values_list('pk', flat=True))
    return ids, [mundo_.ces['MAT'].pk] * len(ids)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_cruzamento_sob_papel_app_com_escopo_so_f1_detecta_conflito_com_f2(catalogo_da_corrida, cenario, mundo):
    _duas_matriculas_sobrepostas(mundo)
    ids, classes = _ids_e_classes_da_fazenda(mundo, cenario.f1)
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', str(cenario.x.pk), str(cenario.f1.pk))
        consulta.execute(SQL_CRUZAMENTOS, [cenario.x.pk, cenario.f1.pk, ids, classes, 10])
        linhas = consulta.fetchall()
        colunas = [coluna.name for coluna in consulta.description]
        consulta.execute("SELECT pg_get_function_result(oid) FROM pg_proc WHERE proname = 'catalogo_cruzamentos_entre_matriculas'")
        assinatura = consulta.fetchone()[0]
    assert colunas == ['id_propria', 'id_outra', 'fazenda_outra', 'sub_area_outra']  # sem 5ª coluna de geometria
    # Lista exata de colunas da assinatura (não só "sem geom"): uma 5ª coluna, qualquer que seja o nome, reprova.
    assert assinatura == 'TABLE(id_propria bigint, id_outra bigint, fazenda_outra bigint, sub_area_outra bigint)'
    assert linhas, 'a RLS não pode esconder o conflito com a outra fazenda da empresa'
    assert all(len(linha) == 4 for linha in linhas)
    assert {linha[2] for linha in linhas} == {cenario.f2.pk}  # a fazenda de fora aparece só como id de fazenda, sem geometria


def _cruzamento_como_app(p_empresa, p_fazenda, ids, classes, *, empresas='', empresas_de_fazendas='', fazendas=''):
    """Chama a função de cruzamento como `app` com o escopo dado. A recusa do banco sobe como DatabaseError; o savepoint
    interno desfaz só essa chamada. A preparação do escopo roda antes, fora de qualquer `raises` do chamador."""
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', empresas, empresas_de_fazendas, fazendas)
        with transaction.atomic(using='app'):
            consulta.execute(SQL_CRUZAMENTOS, [p_empresa, p_fazenda, ids, classes, 10])
            return consulta.fetchall()


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_cruzamento_sem_escopo_na_empresa_e_recusado_pelo_banco(catalogo_da_corrida, cenario, mundo):
    # Negativo: escopo só na empresa Y não consulta a empresa X (fail-closed: erro 42501, nunca lista vazia).
    _duas_matriculas_sobrepostas(mundo)
    ids, classes = _ids_e_classes_da_fazenda(mundo, cenario.f1)
    with pytest.raises(DatabaseError) as erro:
        _cruzamento_como_app(cenario.x.pk, cenario.f1.pk, ids, classes, empresas_de_fazendas=str(cenario.y.pk),
                             fazendas=str(cenario.fy.pk))
    assert _sqlstate(erro.value) == SQLSTATE_RLS


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_cruzamento_com_so_f1_nao_consulta_a_f2_da_mesma_empresa(catalogo_da_corrida, cenario, mundo):
    # Regressão (PR 163, Codex P1, achado B): escopo só da F1 (mesma empresa X) não autoriza p_fazenda = F2. Antes da correção
    # a função devolvia as linhas da F2; agora recusa com 42501. Controle: o mesmo escopo consultando a F1 continua lendo.
    _duas_matriculas_sobrepostas(mundo)
    ids_f2, classes_f2 = _ids_e_classes_da_fazenda(mundo, cenario.f2)
    ids_f1, classes_f1 = _ids_e_classes_da_fazenda(mundo, cenario.f1)
    so_f1 = {'empresas_de_fazendas': str(cenario.x.pk), 'fazendas': str(cenario.f1.pk)}
    assert _cruzamento_como_app(cenario.x.pk, cenario.f1.pk, ids_f1, classes_f1, **so_f1)
    with pytest.raises(DatabaseError) as erro:
        _cruzamento_como_app(cenario.x.pk, cenario.f2.pk, ids_f2, classes_f2, **so_f1)
    assert _sqlstate(erro.value) == SQLSTATE_RLS


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_origem_fora_da_concessao_e_recusada_mesmo_com_acesso_a_outra_fazenda_da_empresa(catalogo_da_corrida, cenario, mundo):
    # Item CodeRabbit 1: ter acesso a alguma fazenda da empresa não basta; a fazenda de origem tem de estar autorizada.
    # Concessão só na F2, origem F1 (fora): recusa 42501. Controle: origem F2, autorizada, lê as outras matrículas.
    _duas_matriculas_sobrepostas(mundo)
    ids_f1, classes_f1 = _ids_e_classes_da_fazenda(mundo, cenario.f1)
    ids_f2, classes_f2 = _ids_e_classes_da_fazenda(mundo, cenario.f2)
    so_f2 = {'empresas_de_fazendas': str(cenario.x.pk), 'fazendas': str(cenario.f2.pk)}
    with pytest.raises(DatabaseError) as erro:
        _cruzamento_como_app(cenario.x.pk, cenario.f1.pk, ids_f1, classes_f1, **so_f2)
    assert _sqlstate(erro.value) == SQLSTATE_RLS
    assert _cruzamento_como_app(cenario.x.pk, cenario.f2.pk, ids_f2, classes_f2, **so_f2)


def test_sql_da_funcao_escapa_o_papel_como_literal_e_como_identificador():
    # Item CodeRabbit 2: o nome do papel vai como literal na comparação com `session_user` e como identificador no GRANT.
    sql_app = migracao._sql_funcao_cruzamentos('app')
    assert "session_user = 'app'" in sql_app
    assert 'TO "app"' in sql_app
    sql_hifen = migracao._sql_funcao_cruzamentos('app-leitura')
    assert "session_user = 'app-leitura'" in sql_hifen
    assert 'TO "app-leitura"' in sql_hifen
    sql_aspas = migracao._sql_funcao_cruzamentos("a'b\"c")
    assert "session_user = 'a''b\"c'" in sql_aspas  # aspa simples dobrada no literal
    assert 'TO "a\'b""c"' in sql_aspas  # aspa dupla dobrada no identificador
    assert '__APP_' not in sql_hifen  # nenhum marcador sobra no SQL (hífen)
    assert '__APP_' not in sql_aspas  # nenhum marcador sobra no SQL (aspas)


def test_sql_da_funcao_nao_reprocessa_o_texto_inserido_do_papel():
    # Achado CodeRabbit (migração 0009, substituição em passagem única): um papel com o marcador `__APP_IDENT__` no nome
    # não pode ter o literal trocado pelo identificador. Antes (dois `replace` seguidos) o literal virava `'x"x__APP_IDENT__"'`.
    sql_app = migracao._sql_funcao_cruzamentos('x__APP_IDENT__')
    assert "session_user = 'x__APP_IDENT__'" in sql_app
    assert 'TO "x__APP_IDENT__"' in sql_app
    assert sql_app.count('__APP_') == 2  # só os dois usos literais do papel; nenhum marcador do modelo sobra


def test_sql_da_funcao_com_papel_vazio_mantem_o_modelo_sem_marcador():
    # Caminho infeliz: papel vazio ainda gera literal e identificador vazios, sem marcador restante.
    sql_vazio = migracao._sql_funcao_cruzamentos('')
    assert "session_user = ''" in sql_vazio
    assert 'TO ""' in sql_vazio
    assert '__APP_' not in sql_vazio


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_estudo_arquivado_da_outra_fazenda_nao_gera_cruzamento_e_restaurado_volta(catalogo_da_corrida, cenario, mundo, fabrica_pessoa):
    # Item CodeRabbit 2: a CTE `outras` só lê revisões de estudo ativo. Arquivar o estudo da F2 tira o cruzamento; restaurar
    # devolve. Controle: com o estudo ativo a mesma consulta gera o par (sem isso, o teste passaria com a função vazia).
    _duas_matriculas_sobrepostas(mundo)
    ids, classes = _ids_e_classes_da_fazenda(mundo, cenario.f1)
    so_f1 = {'empresas_de_fazendas': str(cenario.x.pk), 'fazendas': str(cenario.f1.pk)}
    assert _cruzamento_como_app(cenario.x.pk, cenario.f1.pk, ids, classes, **so_f1)
    estudo_f2 = mundo.estudos[cenario.f2.pk]
    Estudo.objects.filter(pk=estudo_f2.pk).update(
        arquivada_em=timezone.now(), arquivada_por=fabrica_pessoa('Quem arquiva o estudo'), arquivamento=uuid.uuid4(),
    )
    assert _cruzamento_como_app(cenario.x.pk, cenario.f1.pk, ids, classes, **so_f1) == []
    Estudo.objects.filter(pk=estudo_f2.pk).update(arquivada_em=None, arquivada_por=None, arquivamento=None)
    assert _cruzamento_como_app(cenario.x.pk, cenario.f1.pk, ids, classes, **so_f1)


@pytest.mark.django_db
def test_funcoes_security_definer_fixam_search_path_com_pg_temp_por_ultimo(db):
    # Item CodeRabbit 1: `pg_temp` por último, para que tabela temporária não sombreie `public` numa função como dono.
    # Mutação: com `SET search_path = pg_catalog, public` (valor antigo) a asserção falha.
    with connection.cursor() as consulta:
        consulta.execute(
            "SELECT proname, proconfig FROM pg_proc "
            "WHERE proname IN ('catalogo_cruzamentos_entre_matriculas', 'catalogo_resultado_confere_revisao')"
        )
        configuracoes = dict(consulta.fetchall())
    assert set(configuracoes) == {'catalogo_cruzamentos_entre_matriculas', 'catalogo_resultado_confere_revisao'}
    for nome, config in configuracoes.items():
        caminho = next(item.split('=', 1)[1] for item in config if item.startswith('search_path='))
        schemas = [parte.strip() for parte in caminho.split(',')]
        assert schemas[-1] == 'pg_temp', nome
        assert 'public' in schemas, nome


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_reversao_remove_a_funcao_e_a_recriacao_a_devolve(catalogo_da_corrida, cenario):
    migracao_ = importlib.import_module('catalogo.migrations.0009_regras_e_marca_atributo')
    existe = "SELECT count(*) FROM pg_proc WHERE proname = 'catalogo_cruzamentos_entre_matriculas'"
    # Item CodeRabbit 9: remoção, ausência, recriação e asserção final na mesma transação externa. Uma falha desfaz tudo;
    # o rollback ao final devolve o esquema ao estado original, também no caminho feliz.
    with transaction.atomic():
        with connection.cursor() as consulta:
            consulta.execute(existe)
            assert consulta.fetchone() == (1,)
        with connection.schema_editor() as editor:
            migracao_._desfazer_funcao_cruzamentos(None, editor)
        with connection.cursor() as consulta:
            consulta.execute(existe)
            assert consulta.fetchone() == (0,)  # ausência medida entre a remoção e a recriação
        with connection.schema_editor() as editor:
            migracao_._funcao_cruzamentos(None, editor)
        with connection.cursor() as consulta:
            consulta.execute(existe)
            assert consulta.fetchone() == (1,)
        transaction.set_rollback(True)
