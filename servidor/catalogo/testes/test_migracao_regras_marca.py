"""Migração 0009 (spec 017, T05.2): tabelas `catalogo_regra` e `catalogo_marca_atributo`, chaves, RLS, grants e backfill
do legado (C2, A24). Roda com o papel `app` em transação real porque a RLS só vale em conexão própria."""

import importlib
from types import SimpleNamespace

import pytest
from django.apps import apps as apps_reais
from django.db import DatabaseError, IntegrityError, connection, connections, transaction

from catalogo.models import AtributoVersao, Camada, CamadaEsperada, Estudo, MarcaAtributo, Regra, Tema, VersaoCamada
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


def _rodar_carga():
    migracao._carregar_padroes_e_marcar(apps_reais, None)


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
    with pytest.raises(DatabaseError), transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(cenario.x.pk), '', '')
        consulta.execute('DELETE FROM catalogo_regra WHERE id = %s', [regra.pk])
    assert Regra.objects.filter(pk=regra.pk).exists()
