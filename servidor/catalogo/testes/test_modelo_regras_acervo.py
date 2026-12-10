"""Modelos da fase 2a da spec 017 (T2.1 e T2.2; R9, R13, R17, R22, R44; C6): `ParSobreposicao`, `ExecucaoValidacao`,
`ResultadoRegra` e a coluna `data_referencia` de `RevisaoEstudo`. Dado só sintético (fixture `cenario`). Os testes de
papel `app` rodam em transação real, porque a RLS e os grants só valem em conexão própria."""

import importlib
from datetime import date
from types import SimpleNamespace

import pytest
from django.conf import settings
from django.db import DatabaseError, IntegrityError, connection, connections, transaction
from django.db.migrations.executor import MigrationExecutor

from catalogo.models import (
    Camada, CamadaEsperada, Estudo, ExecucaoValidacao, ParSobreposicao, Regra, ResultadoRegra, RevisaoEstudo, Tema,
    VersaoCamada,
)
from permissao.contexto import fixar_contexto

migracao = importlib.import_module('catalogo.migrations.0009_regras_e_marca_atributo')

HASH_VALIDO = 'a' * 64


@pytest.fixture
def base(cenario, fabrica_pessoa):
    """Tema com duas camadas esperadas, uma revisão do estudo e uma regra da empresa X (sintéticos)."""
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo modelo de regras')
    apr = CamadaEsperada.objects.create(
        tema=tema, empresa=cenario.x, sigla='APR', nome='APR', geometrias=['poligono'], obrigatoriedade='opcional',
        ordem_cadastro=1, ordem_desenho=1,
    )
    mat = CamadaEsperada.objects.create(
        tema=tema, empresa=cenario.x, sigla='MAT', nome='MAT', geometrias=['poligono'], obrigatoriedade='opcional',
        ordem_cadastro=2, ordem_desenho=2,
    )
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo modelo de regras')
    revisao = RevisaoEstudo.objects.create(
        empresa=cenario.x, fazenda=cenario.f1, estudo=estudo, numero=1, criada_por=fabrica_pessoa('Quem revisa regras'),
    )
    camada = Camada.objects.create(estudo=estudo, empresa=cenario.x, fazenda=cenario.f1, nome='Camada modelo de regras')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='a' * 64, caminho_original='originais/regras.bin',
        enviada_por=fabrica_pessoa('Quem envia para regras'),
    )
    regra = Regra.objects.create(empresa=cenario.x, codigo='modelo_r1', tipo='classificacao', parametros={'padrao': 'x'})
    return SimpleNamespace(tema=tema, apr=apr, mat=mat, revisao=revisao, versao=versao, regra=regra)


def _execucao(base, cenario, **campos):
    dados = {'empresa': cenario.x, 'fazenda': cenario.f1, 'alvo_revisao': base.revisao, 'entrada_hash': HASH_VALIDO,
             'versao_regras': 1}
    dados.update(campos)
    return ExecucaoValidacao.objects.create(**dados)


def _resultado(execucao, regra, **campos):
    # A revisão do resultado é a da execução, como o motor grava (o gatilho e a FK conferem; os testes que querem outra dizem).
    dados = {'empresa': execucao.empresa, 'execucao': execucao, 'regra': regra, 'severidade': 'alerta_de_regra',
             'estado': 'atendido', 'alvo_revisao': execucao.alvo_revisao}
    dados.update(campos)
    return ResultadoRegra.objects.create(**dados)


def _tabela_existe(tabela):
    with connection.cursor() as consulta:
        consulta.execute('SELECT to_regclass(%s) IS NOT NULL', [tabela])
        return consulta.fetchone()[0]


def _privilegios_da_tabela(tabela):
    with connection.cursor() as consulta:
        consulta.execute(
            'SELECT privilege_type FROM information_schema.role_table_grants WHERE table_name = %s AND grantee = %s',
            [tabela, settings.DATABASES['app']['USER']],
        )
        return {linha[0] for linha in consulta.fetchall()}


def test_coluna_data_referencia_da_revisao_nasce_nula_e_aceita_data(base):
    assert RevisaoEstudo.objects.get(pk=base.revisao.pk).data_referencia is None
    RevisaoEstudo.objects.filter(pk=base.revisao.pk).update(data_referencia=date(2026, 12, 1))
    assert RevisaoEstudo.objects.get(pk=base.revisao.pk).data_referencia == date(2026, 12, 1)


@pytest.mark.django_db
def test_migracao_0009_aplica_e_reverte_as_tabelas_da_fase_2a():
    # Reversão e reaplicação no banco de teste, no molde de test_esquema.py (T1.2): a coluna e as três tabelas voltam.
    with transaction.atomic():
        MigrationExecutor(connection).migrate([('catalogo', '0007_revisao_estudo')])
        assert not _tabela_existe('catalogo_execucao_validacao')
        assert not _tabela_existe('catalogo_resultado_regra')
        assert not _tabela_existe('catalogo_par_sobreposicao')
        executor = MigrationExecutor(connection)
        executor.migrate(executor.loader.graph.leaf_nodes())
        assert _tabela_existe('catalogo_execucao_validacao')
        assert _tabela_existe('catalogo_resultado_regra')
        assert _tabela_existe('catalogo_par_sobreposicao')
        with connection.cursor() as consulta:
            consulta.execute(
                "SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('catalogo_resultado_regra')"
            )
            assert consulta.fetchone() == (True,)


@pytest.mark.django_db
def test_grants_das_tabelas_da_fase_2a_sao_os_da_lista_sem_delete():
    for tabela in (migracao.TABELA_PAR, migracao.TABELA_EXECUCAO, migracao.TABELA_RESULTADO):
        assert _privilegios_da_tabela(tabela) == set(migracao.GRANTS[tabela]), tabela
        assert 'DELETE' not in _privilegios_da_tabela(tabela), tabela
    # Append-only (C6): execução e resultado não ganham UPDATE nem DELETE.
    assert _privilegios_da_tabela(migracao.TABELA_EXECUCAO) == {'SELECT', 'INSERT'}
    assert _privilegios_da_tabela(migracao.TABELA_RESULTADO) == {'SELECT', 'INSERT'}


def test_check_recusa_estado_e_severidade_desconhecidos(base, cenario):
    execucao = _execucao(base, cenario)
    with pytest.raises(IntegrityError), transaction.atomic():
        _resultado(execucao, base.regra, estado='aprovado')
    with pytest.raises(IntegrityError), transaction.atomic():
        _resultado(execucao, base.regra, severidade='critica')
    # Caminho feliz: os três estados e as três severidades aceitos.
    _resultado(execucao, base.regra, estado='nao_atendido', severidade='erro_grave', motivo='')
    assert ResultadoRegra.objects.filter(execucao=execucao).count() == 1


def test_nao_verificado_exige_motivo_de_verdade(base, cenario):
    execucao = _execucao(base, cenario)
    for motivo in ('', '   '):
        with pytest.raises(IntegrityError), transaction.atomic():
            _resultado(execucao, base.regra, estado='nao_verificado', motivo=motivo)
    resultado = _resultado(execucao, base.regra, estado='nao_verificado', motivo='AEF vencida: não disponível')
    assert resultado.motivo == 'AEF vencida: não disponível'


def test_resultado_repetido_na_mesma_execucao_e_recusado(base, cenario):
    execucao = _execucao(base, cenario)
    _resultado(execucao, base.regra)
    with pytest.raises(IntegrityError), transaction.atomic():
        _resultado(execucao, base.regra)


def test_execucao_exige_exatamente_um_alvo_e_hash_sha256(base, cenario):
    with pytest.raises(IntegrityError), transaction.atomic():
        _execucao(base, cenario, alvo_revisao=None)  # nenhum alvo
    with pytest.raises(IntegrityError), transaction.atomic():
        _execucao(base, cenario, alvo_versao=base.versao)  # dois alvos: versão e revisão
    assert _execucao(base, cenario, alvo_revisao=None, alvo_versao=base.versao).alvo_versao_id == base.versao.pk
    with pytest.raises(IntegrityError), transaction.atomic():
        _execucao(base, cenario, entrada_hash='XYZ')  # não é SHA-256 em hexadecimal minúsculo
    with pytest.raises(IntegrityError), transaction.atomic():
        _execucao(base, cenario, versao_regras=0)
    execucao = _execucao(base, cenario, data_referencia=None)
    assert execucao.data_referencia is None  # ausente fica nulo, nunca zero (R22)


def test_par_de_sobreposicao_e_ordenado_e_unico(base, cenario):
    with pytest.raises(IntegrityError), transaction.atomic():
        ParSobreposicao.objects.create(empresa=cenario.x, tema=base.tema, camada_a=base.mat, camada_b=base.apr)  # fora de ordem
    with pytest.raises(IntegrityError), transaction.atomic():
        ParSobreposicao.objects.create(empresa=cenario.x, tema=base.tema, camada_a=base.apr, camada_b=base.apr)  # o mesmo
    ParSobreposicao.objects.create(empresa=cenario.x, tema=base.tema, camada_a=base.apr, camada_b=base.mat)
    with pytest.raises(IntegrityError), transaction.atomic():
        ParSobreposicao.objects.create(empresa=cenario.x, tema=base.tema, camada_a=base.apr, camada_b=base.mat)  # repetido


def test_empresa_divergente_e_recusada_pela_chave_composta(base, cenario):
    # Regra de Y num resultado de X, e execução de X com resultado de Y: ambos recusados pela FK composta (C6, R44).
    regra_y = Regra.objects.create(empresa=cenario.y, codigo='modelo_y', tipo='classificacao', parametros={'padrao': 'y'})
    execucao_x = _execucao(base, cenario)
    with pytest.raises(IntegrityError), transaction.atomic():
        _resultado(execucao_x, regra_y)
    with pytest.raises(IntegrityError), transaction.atomic():
        _resultado(execucao_x, base.regra, empresa=cenario.y)
    with pytest.raises(IntegrityError), transaction.atomic():
        ParSobreposicao.objects.create(empresa=cenario.y, tema=base.tema, camada_a=base.apr, camada_b=base.mat)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_papel_app_nao_altera_nem_apaga_execucao_nem_resultado(catalogo_da_corrida, cenario, base):
    # C6: o papel app só insere e lê. UPDATE e DELETE são recusados pelo banco, e a linha fica como foi gravada.
    execucao = _execucao(base, cenario)
    resultado = _resultado(execucao, base.regra, estado='atendido', severidade='informacao')
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(cenario.x.pk), '', '')
        with pytest.raises(DatabaseError), transaction.atomic(using='app'):
            consulta.execute('UPDATE catalogo_resultado_regra SET estado = %s WHERE id = %s', ['nao_atendido', resultado.pk])
        with pytest.raises(DatabaseError), transaction.atomic(using='app'):
            consulta.execute('DELETE FROM catalogo_resultado_regra WHERE id = %s', [resultado.pk])
        with pytest.raises(DatabaseError), transaction.atomic(using='app'):
            consulta.execute('DELETE FROM catalogo_execucao_validacao WHERE id = %s', [execucao.pk])
    assert ResultadoRegra.objects.get(pk=resultado.pk).estado == 'atendido'
    assert ExecucaoValidacao.objects.filter(pk=execucao.pk).exists()


def test_par_de_sobreposicao_com_camada_de_outro_tema_e_recusado_pelo_banco(cenario):
    # CodeRabbit R13: as duas camadas do par pertencem ao tema do par. Camada de outro tema: IntegrityError; o par válido passa.
    from django.db import IntegrityError, transaction

    from catalogo.models import CamadaEsperada, ParSobreposicao, Tema

    tema1 = Tema.objects.create(empresa=cenario.x, nome='Tema do par')
    tema2 = Tema.objects.create(empresa=cenario.x, nome='Outro tema')

    def camada(tema, sigla):
        return CamadaEsperada.objects.create(
            tema=tema, empresa=cenario.x, sigla=sigla, nome=sigla, geometrias=['poligono'], obrigatoriedade='opcional',
            ordem_cadastro=1, ordem_desenho=1,
        )

    a, b, c = camada(tema1, 'A'), camada(tema1, 'B'), camada(tema2, 'C')
    ParSobreposicao.objects.create(empresa=cenario.x, tema=tema1, camada_a=a, camada_b=b)
    with pytest.raises(IntegrityError), transaction.atomic():
        ParSobreposicao.objects.create(empresa=cenario.x, tema=tema1, camada_a=a, camada_b=c)


def test_excecao_com_resultado_de_outra_revisao_e_recusada_pelo_banco(cenario, fabrica_pessoa):
    # CodeRabbit R3: o resultado da exceção pertence à mesma revisão da exceção. Resultado de F2 com revisão de F1: recusado.
    from django.db import IntegrityError, transaction

    from catalogo.models import Estudo, ExcecaoRegra, ExecucaoValidacao, Regra, ResultadoRegra, RevisaoEstudo, Tema

    quem = fabrica_pessoa('Quem registra a exceção')
    regra = Regra.objects.create(empresa=cenario.x, codigo='coerencia_revisao', tipo='classificacao', parametros={'padrao': 'x'})

    def alvo(fazenda):
        tema = Tema.objects.create(empresa=cenario.x, nome=f'Tema de {fazenda.nome}')
        estudo = Estudo.objects.create(empresa=cenario.x, fazenda=fazenda, tema=tema, nome=f'Estudo de {fazenda.nome}')
        revisao = RevisaoEstudo.objects.create(empresa=cenario.x, fazenda=fazenda, estudo=estudo, numero=1, criada_por=quem)
        execucao = ExecucaoValidacao.objects.create(
            empresa=cenario.x, fazenda=fazenda, alvo_revisao=revisao, entrada_hash='b' * 64, versao_regras=1,
        )
        resultado = ResultadoRegra.objects.create(
            empresa=cenario.x, execucao=execucao, regra=regra, alvo_revisao=revisao, severidade='alerta_de_regra',
            estado='nao_atendido', detalhe={},
        )
        return revisao, resultado

    revisao_f1, resultado_f1 = alvo(cenario.f1)
    revisao_f2, resultado_f2 = alvo(cenario.f2)
    # Regra distinta da do `alvo()`: o `UNIQUE (execucao, regra)` não pode ser o motivo da recusa (CodeRabbit R16).
    regra_outra = Regra.objects.create(empresa=cenario.x, codigo='coerencia_outra', tipo='classificacao', parametros={'padrao': 'o'})
    with pytest.raises(IntegrityError, match='resultado_execucao_da_revisao'), transaction.atomic():
        ResultadoRegra.objects.create(empresa=cenario.x, execucao=ExecucaoValidacao.objects.get(alvo_revisao=revisao_f1),
                                      regra=regra_outra, alvo_revisao=revisao_f2, severidade='alerta_de_regra',
                                      estado='nao_atendido', detalhe={})
    ExcecaoRegra.objects.create(empresa=cenario.x, fazenda=cenario.f1, revisao=revisao_f1, resultado=resultado_f1,
                                justificativa='Caso válido', registrada_por_id=quem.pk)
    with pytest.raises(IntegrityError), transaction.atomic():
        ExcecaoRegra.objects.create(empresa=cenario.x, fazenda=cenario.f1, revisao=revisao_f1, resultado=resultado_f2,
                                    justificativa='Cruzada', registrada_por_id=quem.pk)


def test_resultado_sem_revisao_de_execucao_de_revisao_e_recusado_pelo_gatilho(base, cenario):
    # CodeRabbit R15: com `alvo_revisao` nulo a FK composta não confere (MATCH SIMPLE). O gatilho recusa o resultado de execução
    # de revisão sem revisão; o de execução de versão (ambos nulos) passa.
    execucao = _execucao(base, cenario)
    with pytest.raises(IntegrityError, match='revisão do resultado difere'), transaction.atomic():
        _resultado(execucao, base.regra, alvo_revisao=None)
    assert not ResultadoRegra.objects.filter(execucao=execucao).exists()
    execucao_de_versao = _execucao(base, cenario, alvo_revisao=None, alvo_versao=base.versao)
    resultado_de_versao = _resultado(execucao_de_versao, base.regra, alvo_revisao=None)
    assert resultado_de_versao.alvo_revisao is None
