"""Motor e catálogo de regras do acervo (spec 017, fase 2a; R9, R11, R13, R14, R15, R17, R18, R19, R22, R43; A4, A5, A6, A26).

Dado só sintético (polígonos e nomes de fábrica). Caminho feliz e infeliz: exceção injetada, geometria inválida, tolerância
ausente, usuário sem permissão, tolerância e severidade por cargo sem base administrador, datas divergentes, mesma entrada
em duas ordens, alcance negativo, teto de feições e de tempo.
"""

from contextlib import contextmanager
from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.db import DatabaseError, IntegrityError, connection, transaction

from catalogo import regras
from catalogo.models import (
    Camada, CamadaEsperada, Estudo, ExecucaoValidacao, Feicao, ItemRevisao, ParSobreposicao, Regra, ResultadoRegra,
    RevisaoEstudo, Tema, VersaoCamada,
)
from catalogo.regras import (
    RegraInvalida, RegraNaoPermitida, alterar_regra, criar_regra, executar_regras, regras_vigentes,
)
from catalogo import revisao as modulo_revisao
from catalogo.revisao import RecusaRevisao
from catalogo.testes.suporte_revisao import na_revisao_vigente
from permissao.models import Cargo, CargoPermissao, Permissao


# ---------------------------------------------------------------- suporte

DATA_PADRAO = date(2026, 11, 1)  # data de referência da camada nos casos em que ela é igual para todas
# Medido (2026-12-09, banco de teste): união de dois retângulos 2x2 graus (x 0..1 e 1..2) difere 3770072.41 m² do retângulo
# único (0..2), porque a aresta dividida vira geodésicas diferentes. Tolerância de teste acima disso; o valor de produto é
# do Administrador (R18), não deste teste.
TOLERANCIA_TESTE = 100_000_000  # 100 km²: acima do artefato geodésico medido em união de 2 a 3 graus, abaixo de 1 grau²


def _cargo_com(empresa, base, acoes):
    """Cargo personalizado de `base` com as `acoes` concedidas (sem ser cargo de fábrica)."""
    cargo = Cargo.objects.create(empresa=empresa, nome=f'{base} com {", ".join(acoes)}', base=base, de_base=False)
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in Permissao.objects.filter(codigo__in=acoes).values_list('codigo', flat=True)
    )
    return cargo


def _poligono(x0, y0, x1, y1):
    return GEOSGeometry(f'SRID=4674;POLYGON(({x0} {y0},{x1} {y0},{x1} {y1},{x0} {y1},{x0} {y0}))')


@pytest.fixture
def mundo(cenario, fabrica_pessoa):
    """Tema sintético, a empresa X, a fazenda F1 e um lugar para as camadas e estudos de cada fazenda."""
    tema = Tema.objects.create(empresa=cenario.x, nome='Tema de regras do motor')
    return SimpleNamespace(
        cenario=cenario, tema=tema, pessoa=fabrica_pessoa('Quem envia para o motor'), ces={}, estudos={}, camadas={},
    )


def _camada_esperada(mundo, sigla):
    if sigla not in mundo.ces:
        mundo.ces[sigla] = CamadaEsperada.objects.create(
            tema=mundo.tema, empresa=mundo.cenario.x, sigla=sigla, nome=sigla, geometrias=['poligono'],
            obrigatoriedade='opcional', ordem_cadastro=len(mundo.ces) + 1, ordem_desenho=len(mundo.ces) + 1,
        )
    return mundo.ces[sigla]


def _estudo(mundo, fazenda):
    if fazenda.pk not in mundo.estudos:
        mundo.estudos[fazenda.pk] = Estudo.objects.create(
            empresa=mundo.cenario.x, fazenda=fazenda, tema=mundo.tema, nome=f'Estudo {fazenda.nome}',
        )
    return mundo.estudos[fazenda.pk]


def _camada(mundo, sigla, geometrias_e_valores, *, fazenda=None, data_versao: date | None = DATA_PADRAO):
    """Põe uma camada da classe `sigla` na revisão vigente da fazenda, com feições (geometria, valores) sintéticas."""
    fazenda = fazenda or mundo.cenario.f1
    estudo = _estudo(mundo, fazenda)
    camada = Camada.objects.create(
        estudo=estudo, empresa=mundo.cenario.x, fazenda=fazenda, nome=f'{sigla} {fazenda.nome}',
        camada_esperada=_camada_esperada(mundo, sigla),
    )
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=mundo.cenario.x, fazenda=fazenda, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='b' * 64, caminho_original='originais/regras_motor.bin',
        enviada_por=mundo.pessoa, data_referencia=data_versao,
    )
    na_revisao_vigente(camada, mundo.pessoa)
    for geometria, valores in geometrias_e_valores:
        Feicao.objects.create(versao=versao, empresa=mundo.cenario.x, fazenda=fazenda, geometria=geometria, valores=valores)
    mundo.camadas[(sigla, fazenda.pk)] = versao
    return versao


def _revisao(mundo, fazenda=None, data=None):
    revisao = RevisaoEstudo.objects.get(estudo=_estudo(mundo, fazenda or mundo.cenario.f1), estado='vigente')
    if data is not None:
        RevisaoEstudo.objects.filter(pk=revisao.pk).update(data_referencia=data)
        revisao.refresh_from_db()
    return revisao


def _regra(mundo, codigo, tipo, parametros, severidade: str | None = 'alerta_de_regra', versao=1):
    return Regra.objects.create(
        empresa=mundo.cenario.x, codigo=codigo, versao=versao, tipo=tipo, parametros=parametros, severidade=severidade,
    )


def _estados(execucao):
    return {r.regra.codigo: (r.estado, r.severidade) for r in ResultadoRegra.objects.filter(execucao=execucao)}


def _resultado(execucao, codigo):
    return ResultadoRegra.objects.get(execucao=execucao, regra__codigo=codigo)


# ---------------------------------------------------------------- catálogo (R9, R18, R43)


def test_administrador_cria_regra_com_severidade_e_mensagem(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    regra = criar_regra(admin, cenario.x.pk, codigo='fech_aef', tipo='fechamento', parametros={
        'alvo': 'AEF', 'soma': ['AEF_ABERTA', 'ARD'], 'tolerancia': 0.5}, severidade='alerta_de_regra',
        mensagem='Confira a soma das camadas de AEF.')
    assert (regra.versao, regra.severidade, regra.criado_por_id) == (1, 'alerta_de_regra', admin.pk)


def test_curador_com_gerenciar_regras_nao_cria_regra_com_severidade(cenario, fabrica_pessoa, conceder_direto):
    # Negativo (C4, R43): gerenciar_regras_acervo não libera tolerância nem severidade, nem na base curador personalizada.
    curadora = fabrica_pessoa('Curadora')
    conceder_direto(curadora, _cargo_com(cenario.x, 'curador', ['gerenciar_regras_acervo']), cenario.x)
    with pytest.raises(RegraNaoPermitida):
        criar_regra(curadora, cenario.x.pk, codigo='fech_x', tipo='fechamento', parametros={
            'alvo': 'A', 'soma': ['B'], 'tolerancia': 1}, severidade='erro_grave')
    assert not Regra.objects.filter(codigo='fech_x').exists()


def test_tecnico_com_gerenciar_regras_cria_padrao_pessoal_mas_nao_regra_de_erro(cenario, fabrica_pessoa, conceder_direto):
    tecnico = fabrica_pessoa('Técnica')
    conceder_direto(tecnico, _cargo_com(cenario.x, 'tecnico', ['gerenciar_regras_acervo']), cenario.x)
    padrao = criar_regra(tecnico, cenario.x.pk, codigo='padrao_cpf', tipo='classificacao', parametros={'padrao': 'CPF'})
    assert padrao.severidade is None  # positivo: padrão pessoal é do gerenciar_regras_acervo
    with pytest.raises(RegraNaoPermitida):
        criar_regra(tecnico, cenario.x.pk, codigo='atr_x', tipo='atributo', parametros={'atributo': 'x'},
                    severidade='alerta_de_regra')  # negativo: regra de atributo é de base administrador


def test_tecnico_sem_gerenciar_regras_nao_cria_padrao_pessoal(cenario, fabrica_pessoa, conceder_direto):
    # Negativo (R43, T6.2): técnico com `ver` na empresa e sem `gerenciar_regras_acervo` não cria padrão pessoal.
    tecnico = fabrica_pessoa('Técnica sem gerenciar')
    conceder_direto(tecnico, _cargo_com(cenario.x, 'tecnico', ['ver']), cenario.x)
    with pytest.raises(RegraNaoPermitida):
        criar_regra(tecnico, cenario.x.pk, codigo='padrao_sem_acao', tipo='classificacao', parametros={'padrao': 'CPF'})
    assert not Regra.objects.filter(codigo='padrao_sem_acao').exists()


def test_usuario_sem_permissao_nao_cria_nem_padrao(cenario, fabrica_pessoa):
    # Caminho infeliz: sem nenhuma concessão, nem o padrão pessoal entra.
    usuario = fabrica_pessoa('Sem concessão')
    with pytest.raises(RegraNaoPermitida):
        criar_regra(usuario, cenario.x.pk, codigo='padrao_y', tipo='classificacao', parametros={'padrao': 'Y'})
    with pytest.raises(RegraNaoPermitida):
        criar_regra(None, cenario.x.pk, codigo='anonimo', tipo='classificacao', parametros={'padrao': 'Z'})


def test_alterar_tolerancia_so_pelo_administrador_e_grava_versao_nova(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    antiga = criar_regra(admin, cenario.x.pk, codigo='fech_tol', tipo='fechamento', parametros={
        'alvo': 'A', 'soma': ['B'], 'tolerancia': 1}, severidade='alerta_de_regra')
    nova = alterar_regra(admin, antiga.pk, parametros={'alvo': 'A', 'soma': ['B'], 'tolerancia': 2}, severidade='erro_grave')
    antiga.refresh_from_db()
    assert (nova.versao, nova.parametros['tolerancia'], nova.severidade) == (2, 2, 'erro_grave')
    assert antiga.arquivada_em is not None  # a versão anterior fica para os resultados antigos
    assert list(regras_vigentes(cenario.x.pk)) == [nova]


def test_alterar_tolerancia_com_gerenciar_regras_sem_base_administrador_e_recusado(cenario, fabrica_pessoa, conceder_direto):
    # Negativo (A17, A26, C4): cargo personalizado de base curador e de base técnica, com a ação, não altera tolerância.
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    regra = criar_regra(admin, cenario.x.pk, codigo='fech_alt', tipo='fechamento', parametros={
        'alvo': 'A', 'soma': ['B'], 'tolerancia': 1}, severidade='alerta_de_regra')
    for base in ('curador', 'tecnico'):
        pessoa = fabrica_pessoa(f'Sem base administrador {base}')
        conceder_direto(pessoa, _cargo_com(cenario.x, base, ['gerenciar_regras_acervo']), cenario.x)
        with pytest.raises(RegraNaoPermitida):
            alterar_regra(pessoa, regra.pk, parametros={'alvo': 'A', 'soma': ['B'], 'tolerancia': 999}, severidade='erro_grave')
    regra.refresh_from_db()
    assert (regra.versao, regra.parametros['tolerancia'], regra.arquivada_em) == (1, 1, None)  # nada mudou


def test_administrador_de_outra_empresa_e_regra_inexistente_nao_alteram(cenario, fabrica_pessoa, conceder_direto):
    admin_x = fabrica_pessoa('Administradora X')
    conceder_direto(admin_x, cenario.cargos_x['administrador'], cenario.x)
    regra = criar_regra(admin_x, cenario.x.pk, codigo='fech_x_only', tipo='fechamento', parametros={
        'alvo': 'A', 'soma': ['B'], 'tolerancia': 1}, severidade='alerta_de_regra')
    admin_y = fabrica_pessoa('Administradora Y')
    conceder_direto(admin_y, cenario.cargos_y['administrador'], cenario.y)
    with pytest.raises(RegraNaoPermitida):
        alterar_regra(admin_y, regra.pk, parametros={'alvo': 'A', 'soma': ['B'], 'tolerancia': 5}, severidade='erro_grave')
    with pytest.raises(RegraNaoPermitida):  # não revela se a regra existe
        alterar_regra(admin_y, 999_999_999, parametros={'alvo': 'A', 'soma': ['B'], 'tolerancia': 5}, severidade='erro_grave')


def test_aprovacao_na_empresa_inteira_cria_e_altera_tolerancia_e_severidade(cenario, fabrica_pessoa, conceder_direto):
    # Positivo (correção do mantenedor, 2026-12-10): `tornar_revisao_vigente` na empresa inteira cria e altera regra com
    # tolerância e severidade pelo serviço; a alteração grava a versão 2 e arquiva a 1.
    aprovadora = fabrica_pessoa('Aprovadora de regra')
    conceder_direto(aprovadora, _cargo_com(cenario.x, 'curador', ['tornar_revisao_vigente']), cenario.x)
    regra = criar_regra(aprovadora, cenario.x.pk, codigo='fech_aprov', tipo='fechamento', parametros={
        'alvo': 'A', 'soma': ['B'], 'tolerancia': 1}, severidade='alerta_de_regra')
    nova = alterar_regra(aprovadora, regra.pk, parametros={'alvo': 'A', 'soma': ['B'], 'tolerancia': 2}, severidade='erro_grave')
    assert (regra.versao, nova.versao, nova.parametros['tolerancia'], nova.severidade) == (1, 2, 2, 'erro_grave')


def test_escopo_de_fazenda_nao_cria_nem_altera_regra_da_empresa(cenario, fabrica_pessoa, conceder_direto):
    # Negativo (correção do mantenedor, 2026-12-10, por serviço): aprovação só na f1, ou Administrador só da f1, da mesma
    # empresa, não criam nem alteram regra da empresa.
    admin_x = fabrica_pessoa('Administradora X de regra de fazenda')
    conceder_direto(admin_x, cenario.cargos_x['administrador'], cenario.x)
    regra = criar_regra(admin_x, cenario.x.pk, codigo='fech_so_fazenda', tipo='fechamento', parametros={
        'alvo': 'A', 'soma': ['B'], 'tolerancia': 1}, severidade='alerta_de_regra')
    aprovadora_f1 = fabrica_pessoa('Aprovadora só da f1 de regra')
    conceder_direto(aprovadora_f1, _cargo_com(cenario.x, 'curador', ['tornar_revisao_vigente']), cenario.f1)
    admin_f1 = fabrica_pessoa('Administradora só da f1 de regra')
    conceder_direto(admin_f1, cenario.cargos_x['administrador'], cenario.f1)
    for pessoa in (aprovadora_f1, admin_f1):
        with pytest.raises(RegraNaoPermitida):
            criar_regra(pessoa, cenario.x.pk, codigo='fech_intrusa_f1', tipo='fechamento', parametros={
                'alvo': 'A', 'soma': ['B'], 'tolerancia': 1}, severidade='alerta_de_regra')
        with pytest.raises(RegraNaoPermitida):
            alterar_regra(pessoa, regra.pk, parametros={'alvo': 'A', 'soma': ['B'], 'tolerancia': 9}, severidade='erro_grave')
    regra.refresh_from_db()
    assert (regra.versao, regra.parametros['tolerancia']) == (1, 1)  # nada mudou
    assert not Regra.objects.filter(codigo='fech_intrusa_f1').exists()


def test_aprovacao_de_outra_empresa_nao_cria_nem_altera_regra(cenario, fabrica_pessoa, conceder_direto):
    # Negativo (A26, C4): aprovação só na empresa Y não serve para regra da X, em criar nem em alterar (por serviço).
    admin_x = fabrica_pessoa('Administradora X de regra')
    conceder_direto(admin_x, cenario.cargos_x['administrador'], cenario.x)
    regra = criar_regra(admin_x, cenario.x.pk, codigo='fech_outra', tipo='fechamento', parametros={
        'alvo': 'A', 'soma': ['B'], 'tolerancia': 1}, severidade='alerta_de_regra')
    aprovadora_y = fabrica_pessoa('Aprovadora de outra empresa de regra')
    conceder_direto(aprovadora_y, _cargo_com(cenario.y, 'curador', ['tornar_revisao_vigente']), cenario.fy)
    with pytest.raises(RegraNaoPermitida):
        criar_regra(aprovadora_y, cenario.x.pk, codigo='fech_intrusa', tipo='fechamento', parametros={
            'alvo': 'A', 'soma': ['B'], 'tolerancia': 1}, severidade='alerta_de_regra')
    with pytest.raises(RegraNaoPermitida):
        alterar_regra(aprovadora_y, regra.pk, parametros={'alvo': 'A', 'soma': ['B'], 'tolerancia': 5}, severidade='erro_grave')
    regra.refresh_from_db()
    assert (regra.versao, regra.parametros['tolerancia']) == (1, 1)  # nada mudou


def test_entrada_invalida_e_recusada_com_motivo(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    casos = [
        dict(codigo='Com Espaço', tipo='quadro', parametros={}, severidade='informacao'),
        dict(codigo='ok_tol', tipo='fechamento', parametros={'alvo': 'A', 'soma': ['B'], 'tolerancia': -1}, severidade='informacao'),
        dict(codigo='ok_sev', tipo='quadro', parametros={}, severidade='critica'),
        dict(codigo='ok_tipo', tipo='inventado', parametros={}, severidade='informacao'),
        dict(codigo='ok_attr', tipo='atributo', parametros={}, severidade='informacao'),
        dict(codigo='ok_msg', tipo='quadro', parametros={}, severidade='informacao', mensagem='<script>x</script>'),
        dict(codigo='ok_padrao', tipo='classificacao', parametros={'padrao': 'CPF'}, severidade='informacao'),
        dict(codigo='ok_inf', tipo='fechamento', parametros={'alvo': 'A', 'soma': ['B'], 'tolerancia': float('inf')},
             severidade='informacao'),
    ]
    for caso in casos:  # caminho infeliz: cada entrada inválida é recusada, sem gravar
        with pytest.raises(RegraInvalida) as erro:
            criar_regra(admin, cenario.x.pk, **caso)
        assert erro.value.erros, caso
    assert not Regra.objects.filter(empresa=cenario.x, codigo__startswith='ok_').exists()


def test_codigo_repetido_na_empresa_e_recusado(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    criar_regra(admin, cenario.x.pk, codigo='dup', tipo='quadro', parametros={}, severidade='informacao')
    with pytest.raises(RegraInvalida, match='já usado'):
        criar_regra(admin, cenario.x.pk, codigo='dup', tipo='quadro', parametros={}, severidade='informacao')


# ---------------------------------------------------------------- motor: atributo (R9, R22)


def test_atributo_atendido_quando_todas_as_feicoes_tem_valor_zero_conta(mundo):
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 0}), (_poligono(2, 2, 3, 3), {'matricula': 'M-2'})])
    regra = _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'atr_mat').estado == 'atendido'  # zero é valor, não ausente (R10)


def test_atributo_nao_atendido_quando_falta_valor_e_nao_verificado_sem_feicao(mundo):
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': ''}), (_poligono(2, 2, 3, 3), {})])
    _camada(mundo, 'APR', [])
    regra = _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    regra_apr = _regra(mundo, 'atr_apr', 'atributo', {'atributo': 'matricula', 'camada': 'APR'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra, regra_apr])
    assert _resultado(execucao, 'atr_mat').estado == 'nao_atendido'  # texto só com espaço e chave ausente são ausentes
    assert _resultado(execucao, 'atr_apr').estado == 'nao_verificado'  # camada sem feição não vira atendido
    assert _resultado(execucao, 'atr_apr').motivo == 'sem feições na camada'


def test_excecao_injetada_vira_nao_verificado_e_nunca_atendido(mundo, monkeypatch):
    # A4 (R11): exceção do avaliador vira não verificado. Mutação: tratar não verificado como atendido faz este teste falhar.
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'})])

    def quebrou(regra, ctx):
        raise RuntimeError('falha injetada')

    monkeypatch.setitem(regras._AVALIADORES, 'atributo', quebrou)
    regra = _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    resultado = _resultado(execucao, 'atr_mat')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo == 'erro ao avaliar a regra (RuntimeError)'


def test_tipo_sem_avaliador_nesta_fase_e_nao_verificado(mundo):
    _camada(mundo, 'APR', [(_poligono(0, 0, 1, 1), {})])
    regra = _regra(mundo, 'fund_x', 'fundiaria', {'camada': 'APR'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'fund_x').estado == 'nao_verificado'
    assert 'ainda não avaliado' in _resultado(execucao, 'fund_x').motivo


def test_validade_vencida_ausente_invalida_e_sem_referencia(mundo):
    referencia = date(2026, 12, 1)
    _camada(mundo, 'AEF', [(_poligono(0, 0, 1, 1), {'validade': '2026-11-30'})])
    _revisao(mundo, data=referencia)
    regra = _regra(mundo, 'val_aef', 'validade', {'atributo': 'validade', 'camada': 'AEF'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'val_aef').estado == 'nao_atendido'
    assert _resultado(execucao, 'val_aef').motivo == 'AEF vencida: não disponível'


def test_validade_ausente_ou_invalida_nao_e_vencida_nem_zero(mundo):
    _camada(mundo, 'AEF', [(_poligono(0, 0, 1, 1), {}), (_poligono(2, 2, 3, 3), {'validade': 'amanhã'})])
    _revisao(mundo, data=date(2026, 12, 1))
    regra = _regra(mundo, 'val_aef', 'validade', {'atributo': 'validade', 'camada': 'AEF'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'val_aef').estado == 'nao_verificado'


def test_validade_sem_data_de_referencia_da_revisao_e_nao_verificado(mundo):
    _camada(mundo, 'AEF', [(_poligono(0, 0, 1, 1), {'validade': '2030-01-01'})])
    regra = _regra(mundo, 'val_aef', 'validade', {'atributo': 'validade', 'camada': 'AEF'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'val_aef').estado == 'nao_verificado'
    assert _resultado(execucao, 'val_aef').motivo == 'data de referência da revisão ausente'


# ---------------------------------------------------------------- motor: geometria e fechamento (R7, R14, R15, R18)


def test_geometria_invalida_e_erro_grave_e_nao_nao_verificado(mundo):
    _camada(mundo, 'AEF', [(GEOSGeometry('SRID=4674;POLYGON((0 0,10 10,10 0,0 10,0 0))'), {})])
    _camada(mundo, 'AEF_ABERTA', [(_poligono(0, 0, 1, 1), {})])
    regra = _regra(mundo, 'fech_aef', 'fechamento', {'alvo': 'AEF', 'soma': ['AEF_ABERTA'], 'tolerancia': 1})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    resultado = _resultado(execucao, 'fech_aef')
    assert (resultado.estado, resultado.severidade) == ('nao_atendido', 'erro_grave')  # R7: erro grave, não não verificado
    assert 'geometria inválida' in resultado.motivo


def test_fechamento_sem_tolerancia_e_nao_verificado_nunca_valor_inventado(mundo):
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2, 2), {})])
    _camada(mundo, 'AEF_ABERTA', [(_poligono(0, 0, 1, 2), {})])
    _camada(mundo, 'ARD', [(_poligono(1, 0, 2, 2), {})])
    regra = _regra(mundo, 'fech_sem_tol', 'fechamento', {'alvo': 'AEF', 'soma': ['AEF_ABERTA', 'ARD']})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'fech_sem_tol').estado == 'nao_verificado'
    assert _resultado(execucao, 'fech_sem_tol').motivo == 'tolerância não definida pela empresa'


def test_fechamento_aef_atendido_com_tolerancia_definida(mundo):
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2, 2), {})])
    _camada(mundo, 'AEF_ABERTA', [(_poligono(0, 0, 1, 2), {})])
    _camada(mundo, 'ARD', [(_poligono(1, 0, 2, 2), {})])
    regra = _regra(mundo, 'fech_aef', 'fechamento', {'alvo': 'AEF', 'soma': ['AEF_ABERTA', 'ARD'], 'tolerancia': TOLERANCIA_TESTE})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'fech_aef').estado == 'atendido', _resultado(execucao, 'fech_aef').detalhe


def test_fechamento_com_area_fora_da_tolerancia_e_nao_atendido(mundo):
    _camada(mundo, 'AEF', [(_poligono(0, 0, 3, 2), {})])
    _camada(mundo, 'AEF_ABERTA', [(_poligono(0, 0, 1, 2), {})])
    _camada(mundo, 'ARD', [(_poligono(1, 0, 2, 2), {})])
    regra = _regra(mundo, 'fech_aef', 'fechamento', {'alvo': 'AEF', 'soma': ['AEF_ABERTA', 'ARD'], 'tolerancia': TOLERANCIA_TESTE})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'fech_aef').estado == 'nao_atendido'


def test_datas_de_referencia_divergentes_entre_camadas_sao_nao_verificado(mundo):
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2, 2), {})], data_versao=date(2026, 6, 1))
    _camada(mundo, 'AEF_ABERTA', [(_poligono(0, 0, 1, 2), {})], data_versao=date(2026, 7, 1))
    _camada(mundo, 'ARD', [(_poligono(1, 0, 2, 2), {})], data_versao=date(2026, 6, 1))
    regra = _regra(mundo, 'fech_aef', 'fechamento', {'alvo': 'AEF', 'soma': ['AEF_ABERTA', 'ARD'], 'tolerancia': TOLERANCIA_TESTE})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'fech_aef').estado == 'nao_verificado'
    assert _resultado(execucao, 'fech_aef').motivo == 'datas de referência divergentes entre camadas'


def test_data_ausente_em_camada_do_fechamento_e_nao_verificado(mundo):
    # Caminho infeliz (R14, R22): data de referência ausente numa camada não vira igual nem zero.
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2, 2), {})], data_versao=None)
    _camada(mundo, 'AEF_ABERTA', [(_poligono(0, 0, 1, 2), {})])
    _camada(mundo, 'ARD', [(_poligono(1, 0, 2, 2), {})])
    regra = _regra(mundo, 'fech_aef', 'fechamento', {'alvo': 'AEF', 'soma': ['AEF_ABERTA', 'ARD'], 'tolerancia': TOLERANCIA_TESTE})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'fech_aef').motivo == 'data de referência ausente em camada do fechamento'
    assert _resultado(execucao, 'fech_aef').estado == 'nao_verificado'


def test_sobreposicao_indevida_entre_classes_e_permitida_se_declarada(mundo):
    _camada(mundo, 'AEF', [(_poligono(0, 0, 3, 2), {})])
    _camada(mundo, 'AEF_ABERTA', [(_poligono(0, 0, 2, 2), {})])
    _camada(mundo, 'ARD', [(_poligono(1, 0, 3, 2), {})])
    regra = _regra(mundo, 'fech_sobr', 'fechamento', {
        'alvo': 'AEF', 'soma': ['AEF_ABERTA', 'ARD'], 'tolerancia': TOLERANCIA_TESTE, 'classes': ['AEF_ABERTA', 'ARD']})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'fech_sobr').estado == 'nao_atendido'  # par não declarado: alerta
    assert any(modo.get('pares') for modo in _resultado(execucao, 'fech_sobr').detalhe['modos'])  # o modo de sobreposição
    ParSobreposicao.objects.create(
        empresa=mundo.cenario.x, tema=mundo.tema, camada_a=mundo.ces['AEF_ABERTA'], camada_b=mundo.ces['ARD'],
    )
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'fech_sobr').estado == 'atendido', _resultado(execucao, 'fech_sobr').detalhe  # par declarado (R17)


def _soma_contra_soma(mundo, codigo, tolerancia, *, declara=True):
    """R15 em miniatura: alvo = AUA Consolidada + AUA Antropizada; soma = TALH. As duas AUA se cruzam em [1, 2]."""
    _camada(mundo, 'AUA Consolidada', [(_poligono(0, 0, 2, 1), {})])
    _camada(mundo, 'AUA Antropizada', [(_poligono(1, 0, 3, 1), {})])
    _camada(mundo, 'TALH', [(_poligono(0, 0, 3, 1), {})])
    if declara:
        a, b = sorted((mundo.ces['AUA Consolidada'], mundo.ces['AUA Antropizada']), key=lambda c: c.pk)
        ParSobreposicao.objects.create(empresa=mundo.cenario.x, tema=mundo.tema, camada_a=a, camada_b=b)
    parametros = {'alvo': ['AUA Consolidada', 'AUA Antropizada'], 'soma': ['TALH'],
                  'classes': ['AUA Consolidada', 'AUA Antropizada', 'TALH']}
    if tolerancia is not None:
        parametros['tolerancia'] = tolerancia
    regra = _regra(mundo, codigo, 'fechamento', parametros)
    return executar_regras(mundo.pessoa, _revisao(mundo), [regra])


def test_soma_contra_soma_atendida_com_classe_sobreposta_contada_uma_vez(mundo):
    # Caminho feliz (R15, decisão 24): a área do lado do alvo é a união; 2 + 2 somados daria 4, a união dá 3.
    execucao = _soma_contra_soma(mundo, 'area_util', TOLERANCIA_TESTE)
    assert _resultado(execucao, 'area_util').estado == 'atendido', _resultado(execucao, 'area_util').detalhe


def test_soma_contra_soma_sobreposicao_nao_declarada_e_alerta(mundo):
    # Caminho infeliz (R17): sem par declarado, a mesma sobreposição do lado do alvo é alerta de regra.
    execucao = _soma_contra_soma(mundo, 'area_util', TOLERANCIA_TESTE, declara=False)
    assert _resultado(execucao, 'area_util').estado == 'nao_atendido'
    assert any(modo.get('pares') for modo in _resultado(execucao, 'area_util').detalhe['modos'])


def test_soma_contra_soma_fora_da_tolerancia_e_nao_atendido(mundo):
    _camada(mundo, 'AUA Consolidada', [(_poligono(0, 0, 2, 1), {})])
    _camada(mundo, 'AUA Antropizada', [(_poligono(2, 0, 3, 1), {})])
    _camada(mundo, 'TALH', [(_poligono(0, 0, 4, 1), {})])
    regra = _regra(mundo, 'area_util', 'fechamento', {
        'alvo': ['AUA Consolidada', 'AUA Antropizada'], 'soma': ['TALH'], 'tolerancia': TOLERANCIA_TESTE})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'area_util').estado == 'nao_atendido'
    assert 'diverge da soma' in _resultado(execucao, 'area_util').motivo


def test_soma_contra_soma_sem_tolerancia_e_nao_verificado(mundo):
    # Caminho infeliz (R18): sem tolerância definida pela empresa, nunca atendido.
    execucao = _soma_contra_soma(mundo, 'area_util', None)
    assert _resultado(execucao, 'area_util').estado == 'nao_verificado'
    assert _resultado(execucao, 'area_util').motivo == 'tolerância não definida pela empresa'


def test_alvo_vazio_em_lista_e_recusado_na_criacao(cenario, fabrica_pessoa, conceder_direto):
    # Caminho infeliz: lista de alvo vazia ou com item vazio não passa na validação do catálogo.
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    for alvo in ([], ['AUA', '']):
        with pytest.raises(RegraInvalida):
            criar_regra(admin, cenario.x.pk, codigo='alvo_ruim', tipo='fechamento', parametros={
                'alvo': alvo, 'soma': ['TALH'], 'tolerancia': 1}, severidade='alerta_de_regra')


# ---------------------------------------------------------------- motor: quadro (R28 a R30, decisão 25)


def test_quadro_soma_das_classes_contra_a_referencia(mundo):
    _camada(mundo, 'APR', [(_poligono(0, 0, 1, 1), {})])
    casos = {
        'quadro_ok': ({'referencia': Decimal('800.00'), 'classes': [Decimal('720.13'), Decimal('79.87')]}, 'atendido'),
        'quadro_maior': ({'referencia': Decimal('800.00'), 'classes': [Decimal('720.13'), Decimal('90.00')]}, 'nao_atendido'),
    }
    for codigo, (dados, esperado) in casos.items():
        regra_do_caso = _regra(mundo, codigo, 'quadro', {})
        execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra_do_caso], quadros={codigo: dados})
        assert _resultado(execucao, codigo).estado == esperado, codigo


def test_quadro_sem_dado_e_nao_verificado_nunca_zero(mundo):
    _camada(mundo, 'APR', [(_poligono(0, 0, 1, 1), {})])
    entradas = {
        'quadro_sem_quadro': None,
        'quadro_sem_ref': {'referencia': None, 'classes': [Decimal('1.00')]},
        'quadro_classe_vazia': {'referencia': Decimal('5.00'), 'classes': [None]},
        'quadro_float': {'referencia': 5.0, 'classes': [Decimal('1.00')]},  # float não entra no quadro (dado de área)
    }
    regras_do_caso = [_regra(mundo, codigo, 'quadro', {}) for codigo in entradas]
    dados = {codigo: valor for codigo, valor in entradas.items() if valor is not None}
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), regras_do_caso, quadros=dados)
    for codigo in entradas:
        assert _resultado(execucao, codigo).estado == 'nao_verificado', codigo


# ---------------------------------------------------------------- motor: unicidade (MERCADO-13, R17, decisão 22)


def test_matricula_repetida_na_camada_e_nao_atendido_e_unica_atendido(mundo):
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'}), (_poligono(2, 2, 3, 3), {'matricula': 'M-1'})])
    _camada(mundo, 'APR', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'}), (_poligono(2, 2, 3, 3), {'matricula': 'M-2'})],
            fazenda=mundo.cenario.f2)
    regra = _regra(mundo, 'uni_mat', 'unicidade', {'atributo': 'matricula', 'camada': 'MAT'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'uni_mat').estado == 'nao_atendido'
    regra_unica = _regra(mundo, 'uni_mat_ok', 'unicidade', {'atributo': 'matricula', 'camada': 'APR'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo, fazenda=mundo.cenario.f2), [regra_unica])
    assert _resultado(execucao, 'uni_mat_ok').estado == 'atendido'


def test_matricula_ausente_em_todas_e_nao_verificado(mundo):
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {}), (_poligono(2, 2, 3, 3), {'matricula': ' '})])
    regra = _regra(mundo, 'uni_mat', 'unicidade', {'atributo': 'matricula', 'camada': 'MAT'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'uni_mat').estado == 'nao_verificado'


def test_geometria_duplicada_na_camada_e_nao_atendido(mundo):
    _camada(mundo, 'APR', [(_poligono(0, 0, 1, 1), {}), (_poligono(0, 0, 1, 1), {})])
    regra = _regra(mundo, 'uni_geo', 'unicidade', {'geometria': True, 'camada': 'APR'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'uni_geo').estado == 'nao_atendido'


def test_geometria_sem_repeticao_e_atendida(mundo):
    _camada(mundo, 'APR', [(_poligono(0, 0, 1, 1), {}), (_poligono(2, 2, 3, 3), {})])
    regra = _regra(mundo, 'uni_geo', 'unicidade', {'geometria': True, 'camada': 'APR'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'uni_geo').estado == 'atendido'


def _duas_matriculas_sobrepostas(mundo):
    """MAT na F1 e na F2 (mesma empresa), com feições que se cruzam: sobreposição entre matrículas (decisão 22)."""
    _camada(mundo, 'MAT', [(_poligono(0, 0, 2, 2), {})])
    _camada(mundo, 'MAT', [(_poligono(1, 1, 3, 3), {})], fazenda=mundo.cenario.f2)
    return _revisao(mundo), _regra(mundo, 'uni_entre', 'unicidade', {'entre_matriculas': True, 'camada': 'MAT'})


def test_sobreposicao_entre_matriculas_com_alcance_mostra_o_par(mundo, fabrica_pessoa, conceder_direto):
    # Positivo: administrador da empresa lê a F2 inteira, então o par aparece com ids.
    revisao, regra = _duas_matriculas_sobrepostas(mundo)
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    execucao = executar_regras(admin, revisao, [regra])
    resultado = _resultado(execucao, 'uni_entre')
    assert resultado.estado == 'nao_atendido'
    assert resultado.detalhe['modos'][0]['pares']


def _item_consultado(pessoa, fazenda, codigo):
    """Item da leitura `resultados_da_fazenda` para a regra `codigo`, como a pessoa o vê."""
    return next(item for item in regras.resultados_da_fazenda(pessoa, fazenda) if item['regra'] == codigo)


def test_sobreposicao_entre_matriculas_sem_alcance_nao_vaza_dado_da_outra(mundo, fabrica_pessoa, conceder_direto):
    # Negativo (decisão 22, R17): quem só tem a F1 lê o par com a F2 como "fora do seu alcance", sem id, nome, código nem
    # área. A execução é de outra pessoa (administrador): ela guarda o par, e a leitura de quem não vê a F2 o retira.
    revisao, regra = _duas_matriculas_sobrepostas(mundo)
    admin = fabrica_pessoa('Administradora que executa')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    executar_regras(admin, revisao, [regra])
    so_f1 = fabrica_pessoa('Só na F1 para leitura')
    conceder_direto(so_f1, mundo.cenario.cargos_x['usuario'], mundo.cenario.f1)
    item = _item_consultado(so_f1, mundo.cenario.f1, 'uni_entre')
    assert item['estado'] == 'nao_atendido'
    assert item['motivo'] == 'sobreposição entre matrículas'
    assert item['fora_do_seu_alcance'] == 1
    assert item['detalhe'] == {'modos': [{'pares': []}]}
    assert 'F2' not in str(item)
    assert 'Estudo' not in str(item)


def test_administrador_e_publicador_veem_a_mesma_execucao_conforme_o_proprio_alcance(mundo, fabrica_pessoa, conceder_direto):
    # Regressão (CodeRabbit R5): a execução guarda o par inteiro; cada leitor recebe o que o próprio alcance mostra, e a
    # contagem bate com o que ele vê. O administrador vê o par com ids; quem só tem a F1 vê a contagem e nenhum id.
    revisao, regra = _duas_matriculas_sobrepostas(mundo)
    admin = fabrica_pessoa('Administradora que lê')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    executar_regras(admin, revisao, [regra])
    publicador = fabrica_pessoa('Publicador só na F1')
    conceder_direto(publicador, mundo.cenario.cargos_x['usuario'], mundo.cenario.f1)
    visto_pelo_admin = _item_consultado(admin, mundo.cenario.f1, 'uni_entre')
    visto_pelo_publicador = _item_consultado(publicador, mundo.cenario.f1, 'uni_entre')
    assert visto_pelo_admin['detalhe']['modos'][0]['pares']
    assert visto_pelo_admin['fora_do_seu_alcance'] == 0
    assert visto_pelo_publicador['detalhe']['modos'][0]['pares'] == []
    assert visto_pelo_publicador['fora_do_seu_alcance'] == 1
    assert visto_pelo_admin['estado'] == visto_pelo_publicador['estado'] == 'nao_atendido'
    assert visto_pelo_admin['motivo'] == visto_pelo_publicador['motivo']


def test_regra_de_uma_classe_ignora_cruzamento_de_outra_classe(mundo, fabrica_pessoa):
    # Regressão (PR 163, Codex P2): a AEF cruza a AEF da F2, mas a regra de MAT não pode contar esse cruzamento. A regra de AEF
    # no mesmo motor (controle) acusa o cruzamento, então ele existe de fato.
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {})])
    _camada(mundo, 'MAT', [(_poligono(5, 5, 6, 6), {})], fazenda=mundo.cenario.f2)
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2, 2), {})])
    _camada(mundo, 'AEF', [(_poligono(1, 1, 3, 3), {})], fazenda=mundo.cenario.f2)
    regra_mat = _regra(mundo, 'uni_mat', 'unicidade', {'entre_matriculas': True, 'camada': 'MAT'})
    regra_aef = _regra(mundo, 'uni_aef', 'unicidade', {'entre_matriculas': True, 'camada': 'AEF'})
    execucao = executar_regras(fabrica_pessoa('Sem alcance na outra matrícula'), _revisao(mundo), [regra_mat, regra_aef])
    assert _resultado(execucao, 'uni_mat').estado == 'atendido'
    assert _resultado(execucao, 'uni_aef').estado == 'nao_atendido'


def test_limite_de_tempo_restaura_o_valor_anterior_da_conexao(mundo):
    # Regressão (CI, set_config local): o timeout do motor vale só dentro do bloco e volta ao valor anterior (não ao DEFAULT).
    # O valor de teste (30s) é local à transação: não altera a conexão.
    _duas_matriculas_sobrepostas(mundo)
    ctx = regras._contexto(mundo.pessoa, _revisao(mundo), {})
    with transaction.atomic(), connection.cursor() as consulta:
        consulta.execute("SELECT set_config('statement_timeout', '30s', true)")
        with regras._limite_de_tempo(ctx):
            consulta.execute("SELECT current_setting('statement_timeout')")
            dentro = consulta.fetchone()[0]
        consulta.execute("SELECT current_setting('statement_timeout')")
        depois = consulta.fetchone()[0]
    assert dentro != '30s'  # o prazo restante, em milissegundos
    assert depois == '30s'


def test_limite_de_tempo_com_falha_no_corpo_propaga_a_falha_e_desfaz_o_ajuste(mundo):
    # A falha do corpo sai como ela é (não é trocada pela limpeza), e o savepoint desfaz o ajuste do prazo.
    _duas_matriculas_sobrepostas(mundo)
    ctx = regras._contexto(mundo.pessoa, _revisao(mundo), {})
    with connection.cursor() as consulta:
        consulta.execute("SELECT current_setting('statement_timeout')")
        antes = consulta.fetchone()[0]
    atomico = transaction.atomic()  # criados antes do `raises`: dentro dele, só a chamada que lança
    limite = regras._limite_de_tempo(ctx)
    with pytest.raises(ValueError, match='falha do corpo'):
        with atomico, limite:
            raise ValueError('falha do corpo')
    with connection.cursor() as consulta:
        consulta.execute("SELECT current_setting('statement_timeout')")
        assert consulta.fetchone()[0] == antes


def test_cruzamentos_dentro_do_prazo_devolve_os_pares_e_depois_do_prazo_nao_devolve_lista(mundo, monkeypatch):
    # CodeRabbit R6 e R18: dentro do prazo, os pares; a consulta que termina depois do prazo não devolve lista (motivo de
    # teto de tempo). A segunda parte remove a guarda pós-SQL: o teste acusa.
    revisao, _regra = _duas_matriculas_sobrepostas(mundo)
    ctx = regras._contexto(mundo.pessoa, revisao, {})
    proprias = [f for f in ctx.feicoes if f.camada_esperada_id is not None]
    linhas, motivo = regras._cruzamentos(revisao, ctx, proprias)
    assert linhas
    assert motivo == ''
    real = regras._limite_de_tempo

    @contextmanager
    def expira_na_consulta(ctx_):
        with real(ctx_):
            ctx_.prazo = 0.0  # o prazo passa enquanto a consulta roda
            yield

    monkeypatch.setattr(regras, '_limite_de_tempo', expira_na_consulta)
    assert regras._cruzamentos(revisao, ctx, proprias) == (None, regras.MOTIVO_TETO_TEMPO)


def _avaliar_com_sono(segundos):
    """Substitui `_avaliar` por uma consulta que dorme depois de fixar 50 ms de timeout local: com `segundos` acima de 0.05,
    o PostgreSQL cancela a instrução (SQLSTATE 57014). Com 0, termina dentro do prazo (controle)."""
    def avaliar(_regra, _ctx):
        with connection.cursor() as consulta:
            consulta.execute("SELECT set_config('statement_timeout', '50', true)")
            consulta.execute('SELECT pg_sleep(%s)', [segundos])
        return regras._atendido()
    return avaliar


def test_pg_sleep_passa_do_timeout_local_e_o_banco_cancela_com_57014(mundo):
    _duas_matriculas_sobrepostas(mundo)
    with transaction.atomic():
        with connection.cursor() as consulta:  # set_config local: vale para a transação, inclusive o savepoint abaixo
            consulta.execute("SELECT set_config('statement_timeout', '50', true)")
        with pytest.raises(DatabaseError) as erro:
            with transaction.atomic(), connection.cursor() as consulta:
                consulta.execute('SELECT pg_sleep(2)')
        assert getattr(erro.value.__cause__, 'sqlstate', None) == '57014'
        with connection.cursor() as consulta:  # a transação externa segue usável depois do cancelamento
            consulta.execute('SELECT 1')
            assert consulta.fetchone() == (1,)


def test_consulta_cancelada_pelo_banco_vira_nao_verificado_e_a_consulta_seguinte_funciona(mundo, monkeypatch):
    revisao, _regra = _duas_matriculas_sobrepostas(mundo)
    ctx = regras._contexto(mundo.pessoa, revisao, {})
    with transaction.atomic():
        monkeypatch.setattr(regras, '_avaliar', _avaliar_com_sono(2))
        resultado = regras._resultado_da_regra(None, ctx)
        assert (resultado.estado, resultado.transitorio) == (regras.NAO_VERIFICADO, True)
        assert resultado.motivo == 'erro ao avaliar a regra (OperationalError)'
        assert ItemRevisao.objects.filter(revisao=revisao).exists()  # o savepoint desfez só a regra
        monkeypatch.setattr(regras, '_avaliar', _avaliar_com_sono(0))  # controle: a instrução termina dentro do prazo
        assert regras._resultado_da_regra(None, ctx).estado == regras.ATENDIDO


@pytest.mark.django_db
def test_prazo_que_passa_na_limpeza_do_savepoint_vira_teto_de_tempo(monkeypatch):
    relogio = {'agora': 0.0}
    monkeypatch.setattr(regras, '_agora', lambda: relogio['agora'])

    @contextmanager
    def limpeza_passa_do_prazo(_ctx):
        yield
        relogio['agora'] = 11.0  # a saída do savepoint e a restauração do timeout passam do prazo (10.0)

    monkeypatch.setattr(regras, '_limite_de_tempo', limpeza_passa_do_prazo)
    monkeypatch.setattr(regras, '_avaliar', lambda _regra, _ctx: regras._atendido())
    resultado = regras._resultado_da_regra(None, SimpleNamespace(prazo=10.0))
    assert (resultado.estado, resultado.transitorio, resultado.motivo) == (
        regras.NAO_VERIFICADO, True, regras.MOTIVO_TETO_TEMPO)


@pytest.mark.django_db
def test_prazo_que_termina_dentro_da_limpeza_preserva_o_resultado(monkeypatch):
    monkeypatch.setattr(regras, '_agora', lambda: 0.0)

    @contextmanager
    def limpeza_dentro_do_prazo(_ctx):
        yield

    monkeypatch.setattr(regras, '_limite_de_tempo', limpeza_dentro_do_prazo)
    monkeypatch.setattr(regras, '_avaliar', lambda _regra, _ctx: regras._atendido())
    assert regras._resultado_da_regra(None, SimpleNamespace(prazo=10.0)).estado == regras.ATENDIDO


@pytest.mark.django_db
def test_teto_levantado_no_meio_da_regra_vira_teto_de_tempo(monkeypatch):
    relogio = {'agora': 0.0}
    monkeypatch.setattr(regras, '_agora', lambda: relogio['agora'])

    @contextmanager
    def limite_vazio(_ctx):
        yield

    def avalia_e_passa_do_prazo(_regra, _ctx):
        relogio['agora'] = 11.0
        raise regras._TetoDeTempo()

    monkeypatch.setattr(regras, '_limite_de_tempo', limite_vazio)
    monkeypatch.setattr(regras, '_avaliar', avalia_e_passa_do_prazo)
    resultado = regras._resultado_da_regra(None, SimpleNamespace(prazo=10.0))
    assert (resultado.estado, resultado.motivo) == (regras.NAO_VERIFICADO, regras.MOTIVO_TETO_TEMPO)


@pytest.mark.django_db
def test_cada_consulta_de_area_reaplica_o_prazo_restante(mundo, monkeypatch):
    revisao, _regra = _duas_matriculas_sobrepostas(mundo)
    ctx = regras._contexto(mundo.pessoa, revisao, {})
    chamadas = []
    real = regras._aplicar_prazo

    def conta(prazo_ctx):
        chamadas.append(prazo_ctx)
        real(prazo_ctx)

    monkeypatch.setattr(regras, '_aplicar_prazo', conta)
    ids = [f.id for f in ctx.feicoes]
    assert regras._comparar_areas(ids, ids, 1, ctx).estado == regras.ATENDIDO
    assert len(chamadas) == 2  # uma por lado da comparação: cada consulta de área recebe o prazo do momento


def test_prazo_esgotado_antes_da_area_levanta_teto_sem_consultar(monkeypatch):
    monkeypatch.setattr(regras, '_agora', lambda: 5.0)
    with pytest.raises(regras._TetoDeTempo):
        regras._area_uniao([1], SimpleNamespace(prazo=5.0))


def test_teto_de_pares_so_vale_para_as_feicoes_da_regra(mundo, fabrica_pessoa, conceder_direto, settings):
    # CodeRabbit R8: o teto conta só os pares da camada da regra. AEF estoura o teto; MAT, sem nenhum par, segue atendido.
    settings.REGRAS_TETO_PARES = 1
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {})])
    _camada(mundo, 'MAT', [(_poligono(5, 5, 6, 6), {})], fazenda=mundo.cenario.f2)
    _camada(mundo, 'AEF', [(_poligono(0, 0, 1, 1), {}), (_poligono(2, 2, 3, 3), {})])
    _camada(mundo, 'AEF', [(_poligono(0, 0, 1, 1), {}), (_poligono(2, 2, 3, 3), {})], fazenda=mundo.cenario.f2)
    regra_mat = _regra(mundo, 'uni_mat', 'unicidade', {'entre_matriculas': True, 'camada': 'MAT'})
    regra_aef = _regra(mundo, 'uni_aef', 'unicidade', {'entre_matriculas': True, 'camada': 'AEF'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra_mat, regra_aef])
    assert _resultado(execucao, 'uni_mat').estado == 'atendido'
    assert _resultado(execucao, 'uni_aef').estado == 'nao_verificado'
    assert _resultado(execucao, 'uni_aef').motivo == 'pares entre matrículas acima de 1'


def test_reaproveitamento_reavalia_quando_outra_matricula_passa_a_sobrepor(mundo, fabrica_pessoa, conceder_direto):
    # Regressão (PR 163, Codex P2): a execução da F1 é reaproveitada enquanto nada muda; quando a F2 (vigente) passa a sobrepor,
    # a mesma pergunta tem de dar não atendido, sem reaproveitar a execução antiga.
    admin = fabrica_pessoa('Administradora')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {})])
    versao_f2 = _camada(mundo, 'MAT', [(_poligono(10, 10, 11, 11), {})], fazenda=mundo.cenario.f2)
    _regra(mundo, 'uni_entre', 'unicidade', {'entre_matriculas': True, 'camada': 'MAT'})
    revisao = _revisao(mundo)

    antes = regras.execucao_vigente(admin, revisao)
    assert antes is not None  # há regra avaliável: `execucao_vigente` devolve a execução
    assert _resultado(antes, 'uni_entre').estado == 'atendido'
    reaproveitada = regras.execucao_vigente(admin, revisao)
    assert reaproveitada is not None
    assert reaproveitada.pk == antes.pk  # sem mudança, a execução é reaproveitada

    Feicao.objects.filter(versao=versao_f2).update(geometria=_poligono(0.5, 0.5, 2, 2))  # F2 passa a cruzar a F1
    depois = regras.execucao_vigente(admin, revisao)
    assert depois is not None
    assert depois.pk != antes.pk
    assert _resultado(depois, 'uni_entre').estado == 'nao_atendido'


@pytest.fixture
def admin_x(fabrica_pessoa, conceder_direto, cenario):
    pessoa = fabrica_pessoa('Administradora de regras')
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    return pessoa


def _criar(admin, cenario, codigo, tipo, parametros):
    return criar_regra(admin, cenario.x.pk, codigo=codigo, tipo=tipo, parametros=parametros,
                       severidade='alerta_de_regra', mensagem='Confira a regra sintética.')


@pytest.mark.parametrize('atributo', [None, '', 5, '  '])
def test_unicidade_com_atributo_invalido_recusa_e_nao_grava(cenario, admin_x, atributo):
    # Caminho infeliz (CodeRabbit): atributo presente precisa ser texto não vazio, mesmo com o modo de geometria.
    with pytest.raises(RegraInvalida):
        _criar(admin_x, cenario, 'uni_inv', 'unicidade', {'atributo': atributo, 'geometria': True})
    assert not Regra.objects.filter(codigo='uni_inv').exists()


def test_unicidade_sem_atributo_aceita_os_modos_de_geometria_e_entre_matriculas(cenario, admin_x):
    _criar(admin_x, cenario, 'uni_geo', 'unicidade', {'geometria': True})
    _criar(admin_x, cenario, 'uni_entre', 'unicidade', {'entre_matriculas': True})
    assert Regra.objects.filter(codigo__in=['uni_geo', 'uni_entre'], arquivada_em__isnull=True).count() == 2


@pytest.mark.parametrize('parametros', [{}, {'atributo': ''}, {'atributo': None}, {'atributo': 7}])
def test_validade_sem_atributo_texto_recusa_e_nao_grava(cenario, admin_x, parametros):
    with pytest.raises(RegraInvalida):
        _criar(admin_x, cenario, 'val_inv', 'validade', parametros)
    assert not Regra.objects.filter(codigo='val_inv').exists()


def test_validade_com_atributo_texto_aceita_e_alterar_grava_versao_nova(cenario, admin_x):
    regra = _criar(admin_x, cenario, 'val_ok', 'validade', {'atributo': 'aef'})
    assert regra.versao == 1
    nova = alterar_regra(admin_x, regra.pk, parametros={'atributo': 'aef_data'}, severidade='alerta_de_regra',
                         mensagem='Confira a regra sintética.')
    assert nova.versao == 2
    with pytest.raises(RegraInvalida):
        alterar_regra(admin_x, nova.pk, parametros={'atributo': ''}, severidade='alerta_de_regra',
                      mensagem='Confira a regra sintética.')
    assert Regra.objects.filter(codigo='val_ok', arquivada_em__isnull=True).count() == 1  # a recusada não grava nada


def test_presenca_so_aceita_severidade_de_alerta_na_criacao_e_na_alteracao(cenario, admin_x):
    # Negativo (CodeRabbit R10): presença é só alerta; erro grave e informação recusam, na criação e na alteração.
    for severidade in ('erro_grave', 'informacao'):
        with pytest.raises(RegraInvalida):
            criar_regra(admin_x, cenario.x.pk, codigo='pres_sev', tipo='presenca', parametros={}, severidade=severidade,
                        mensagem='Confira a presença.')
    assert not Regra.objects.filter(codigo='pres_sev').exists()
    regra = criar_regra(admin_x, cenario.x.pk, codigo='pres_ok', tipo='presenca', parametros={},
                        severidade='alerta_de_regra', mensagem='Confira a presença.')
    for severidade in ('erro_grave', 'informacao'):
        with pytest.raises(RegraInvalida):
            alterar_regra(admin_x, regra.pk, parametros={}, severidade=severidade, mensagem='Confira a presença.')
    assert Regra.objects.filter(codigo='pres_ok', arquivada_em__isnull=True).count() == 1


def test_corrida_na_criacao_vira_codigo_repetido_e_outro_erro_de_banco_propaga(cenario, admin_x, monkeypatch):
    # CodeRabbit R11: a checagem de existência passa (outra criação ainda não viu), a versão única do banco recusa:
    # RegraInvalida. Simulado (checagem forçada a passar), não com duas conexões de verdade.
    _criar(admin_x, cenario, 'corrida_x', 'validade', {'atributo': 'aef'})
    monkeypatch.setattr(regras.Regra.objects, 'filter', lambda *a, **k: _FiltroVazio())
    with pytest.raises(RegraInvalida, match='código já usado'):
        _criar(admin_x, cenario, 'corrida_x', 'validade', {'atributo': 'aef'})


class _FiltroVazio:
    def exists(self):
        return False


@pytest.mark.django_db(transaction=True)
def test_duas_criacoes_simultaneas_do_mesmo_codigo_recusam_a_segunda_com_regra_invalida(catalogo_da_corrida, cenario, fabrica_pessoa,
                                                                                         conceder_direto, monkeypatch):
    # CodeRabbit R11, com duas conexões reais: as duas passam da checagem de existência (barreira logo antes do INSERT);
    # a versão única do banco recusa a segunda como RegraInvalida.
    import threading

    from django.db import connection as conexao

    admin = fabrica_pessoa('Administradora da criação simultânea')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    barreira = threading.Barrier(2, timeout=30)
    original = regras._id_de

    def esperar_a_checagem(pessoa):
        barreira.wait()  # as duas já passaram de `exists()`
        return original(pessoa)

    monkeypatch.setattr(regras, '_id_de', esperar_a_checagem)
    resultado = {}

    def criar(nome):
        try:
            resultado[nome] = criar_regra(admin, cenario.x.pk, codigo='criacao_simultanea', tipo='validade',
                                          parametros={'atributo': 'aef'}, severidade='alerta_de_regra',
                                          mensagem='Confira a regra sintética.')
        except Exception as erro:  # o erro aparece na asserção, não some na thread
            resultado[nome] = erro
        finally:
            conexao.close()

    threads = [threading.Thread(target=criar, args=('a',)), threading.Thread(target=criar, args=('b',))]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    criadas = [v for v in resultado.values() if isinstance(v, Regra)]
    recusadas = [v for v in resultado.values() if isinstance(v, RegraInvalida)]
    assert len(criadas) == 1, resultado
    assert len(recusadas) == 1, resultado
    assert 'código já usado' in str(recusadas[0]), resultado
    assert Regra.objects.filter(codigo='criacao_simultanea').count() == 1


def test_erro_de_banco_que_nao_e_versao_unica_propaga_na_criacao(cenario, admin_x, monkeypatch):
    def quebra(*a, **k):
        raise IntegrityError('violação de outra restrição')
    monkeypatch.setattr(regras.Regra.objects, 'create', quebra)
    with pytest.raises(IntegrityError):
        _criar(admin_x, cenario, 'outra_restricao', 'validade', {'atributo': 'aef'})


@pytest.mark.django_db(transaction=True)
def test_duas_alteracoes_simultaneas_geram_uma_sucessora_ativa_e_recusam_a_outra(catalogo_da_corrida, cenario, fabrica_pessoa,
                                                                                    conceder_direto, monkeypatch):
    # CodeRabbit R16: duas alterações da mesma versão ativa, sincronizadas depois de ambas lerem a versão ativa. Uma vence;
    # a outra, depois da trava, vê a versão arquivada e recusa. Uma sucessora ativa.
    import threading

    from django.db import connection as conexao

    admin = fabrica_pessoa('Administradora da corrida')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    regra = criar_regra(admin, cenario.x.pk, codigo='corrida_alterar', tipo='validade', parametros={'atributo': 'aef'},
                        severidade='alerta_de_regra', mensagem='Confira a regra sintética.')
    barreira = threading.Barrier(2, timeout=30)
    original = regras._validar

    def esperar_as_duas_leituras(*args, **kwargs):
        barreira.wait()  # as duas já leram a versão ativa; agora cada uma segue para a trava
        return original(*args, **kwargs)

    monkeypatch.setattr(regras, '_validar', esperar_as_duas_leituras)
    resultado = {}

    def alterar(nome, valor):
        try:
            resultado[nome] = alterar_regra(admin, regra.pk, parametros={'atributo': valor}, severidade='alerta_de_regra',
                                            mensagem='Confira a regra sintética.')
        except Exception as erro:  # o erro aparece na asserção, não some na thread
            resultado[nome] = erro
        finally:
            conexao.close()

    threads = [threading.Thread(target=alterar, args=('a', 'aef_a')), threading.Thread(target=alterar, args=('b', 'aef_b'))]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    sucessoras = [v for v in resultado.values() if isinstance(v, Regra)]
    recusadas = [v for v in resultado.values() if isinstance(v, RegraInvalida)]
    assert len(sucessoras) == 1, resultado
    assert len(recusadas) == 1, resultado
    assert Regra.objects.filter(codigo='corrida_alterar', arquivada_em__isnull=True).count() == 1


def test_alterar_regra_ja_substituida_recusa_e_mantem_uma_versao_ativa(cenario, admin_x):
    # Caminho da versão substituída (CodeRabbit): a versão antiga não gera segunda sucessora ativa.
    regra = _criar(admin_x, cenario, 'val_sub', 'validade', {'atributo': 'aef'})
    alterar_regra(admin_x, regra.pk, parametros={'atributo': 'aef_data'}, severidade='alerta_de_regra',
                  mensagem='Confira a regra sintética.')
    with pytest.raises(RegraNaoPermitida):
        alterar_regra(admin_x, regra.pk, parametros={'atributo': 'outro'}, severidade='alerta_de_regra',
                      mensagem='Confira a regra sintética.')
    assert Regra.objects.filter(codigo='val_sub', arquivada_em__isnull=True).count() == 1


def test_pares_entre_matriculas_no_limite_exato_ainda_avalia(mundo, fabrica_pessoa, conceder_direto, settings):
    settings.REGRAS_TETO_PARES = 1
    revisao, regra = _duas_matriculas_sobrepostas(mundo)
    admin = fabrica_pessoa('Administradora do limite')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    assert _resultado(executar_regras(admin, revisao, [regra]), 'uni_entre').estado == 'nao_atendido'


def test_pares_entre_matriculas_acima_do_limite_viram_nao_verificado(mundo, fabrica_pessoa, conceder_direto, settings):
    settings.REGRAS_TETO_PARES = 0
    revisao, regra = _duas_matriculas_sobrepostas(mundo)
    admin = fabrica_pessoa('Administradora do limite')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    resultado = _resultado(executar_regras(admin, revisao, [regra]), 'uni_entre')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo == 'pares entre matrículas acima de 0'


def test_prazo_que_vence_depois_da_consulta_nao_vira_resultado_com_lista(mundo, fabrica_pessoa, conceder_direto, monkeypatch):
    # CodeRabbit R6: a consulta termina e o prazo vence depois dela. O cruzamento lido não vira lista: não verificado, nunca
    # atendido nem lista de quem terminou fora. A leitura de cruzamento acontece na preparação, então a regra vira transitória.
    revisao, regra = _duas_matriculas_sobrepostas(mundo)
    admin = fabrica_pessoa('Administradora do prazo depois')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    real = regras._limite_de_tempo

    @contextmanager
    def expira_apos_consulta(ctx_):
        with real(ctx_):
            yield
        ctx_.prazo = 0.0  # o prazo vence depois de a consulta terminar

    monkeypatch.setattr(regras, '_limite_de_tempo', expira_apos_consulta)
    resultado = _resultado(executar_regras(admin, revisao, [regra]), 'uni_entre')
    assert resultado.estado == 'nao_verificado', resultado.motivo
    assert resultado.motivo == regras.MOTIVO_TETO_TEMPO
    assert resultado.detalhe.get('transitorio') is True


def test_prazo_vencido_numa_regra_nao_derruba_a_outra_nem_a_transacao(mundo, fabrica_pessoa, monkeypatch):
    # CodeRabbit R7: o prazo de cada regra vale para as consultas dela. Vencido na segunda, a primeira (já concluída no prazo)
    # segue atendida, a segunda vira não verificado, e a transação do chamador continua utilizável.
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'})])
    _regra(mundo, 'atr_a', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    _regra(mundo, 'atr_b', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    real = regras._limite_de_tempo
    chamadas = {'n': 0}

    @contextmanager
    def expira_na_segunda(ctx_):
        chamadas['n'] += 1
        with real(ctx_):
            if chamadas['n'] == 2:
                ctx_.prazo = 0.0
            yield

    monkeypatch.setattr(regras, '_limite_de_tempo', expira_na_segunda)
    execucao = executar_regras(fabrica_pessoa('Quem executa com prazo'), _revisao(mundo), None)
    assert _resultado(execucao, 'atr_a').estado == 'atendido'
    assert _resultado(execucao, 'atr_b').estado == 'nao_verificado'
    assert _resultado(execucao, 'atr_b').motivo == regras.MOTIVO_TETO_TEMPO
    assert ExecucaoValidacao.objects.filter(pk=execucao.pk).exists()  # a transação segue utilizável


def test_cancelamento_do_cruzamento_no_resultado_da_regra_vira_nao_verificado(mundo, fabrica_pessoa, monkeypatch):
    # Falha do SELECT de cruzamento durante a avaliação: a regra fica não verificado e transitório; nada vaza.
    revisao, regra = _duas_matriculas_sobrepostas(mundo)

    def cruzamento_falha(*_args):
        return None, 'cruzamento com outras matrículas não concluiu: prazo, teto ou escopo'

    monkeypatch.setattr(regras, '_cruzamentos', cruzamento_falha)
    resultado = _resultado(executar_regras(mundo.pessoa, revisao, [regra]), 'uni_entre')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo.startswith('cruzamento com outras matrículas não concluiu')
    assert resultado.detalhe.get('transitorio') is True


def test_erro_do_banco_na_consulta_de_cruzamento_nao_derruba_a_transacao_do_chamador(mundo, monkeypatch):
    # Savepoint próprio de `_cruzamentos` (não o da regra): um erro de SQL na consulta dela vira motivo de falha, e a consulta
    # seguinte na mesma transação segue funcionando. O erro é de SQL (limite fora do tipo da função), não de Python.
    revisao, _regra = _duas_matriculas_sobrepostas(mundo)
    ctx = regras._contexto(mundo.pessoa, revisao, None)
    proprias = [f for f in ctx.feicoes if f.camada_esperada_id is not None]
    monkeypatch.setattr(regras, '_teto_pares', lambda: 2 ** 40)
    assert regras._cruzamentos(revisao, ctx, proprias) == (
        None, 'cruzamento com outras matrículas não concluiu: prazo, teto ou escopo')
    assert ExecucaoValidacao.objects.count() == 0  # sem o savepoint, a transação do teste estaria abortada aqui


def test_falha_transitoria_nao_e_reaproveitada_na_mesma_entrada(mundo, fabrica_pessoa, conceder_direto, monkeypatch):
    # CodeRabbit R5: execução com falha transitória não é reaproveitada para a mesma entrada. A falha acontece na avaliação,
    # depois de preparar a mesma entrada: o hash da falha é o da execução boa, e só o indicador transitório separa as duas.
    admin = fabrica_pessoa('Administradora do reuso')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'})])
    _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    revisao = _revisao(mundo)
    real_avaliar = regras._avaliar
    falhas = {'restantes': 1}

    def avalia_com_uma_falha(regra, ctx_):
        if falhas['restantes']:
            falhas['restantes'] -= 1
            raise RuntimeError('falha transitória simulada')
        return real_avaliar(regra, ctx_)

    monkeypatch.setattr(regras, '_avaliar', avalia_com_uma_falha)
    falha = regras.execucao_vigente(admin, revisao)
    assert falha is not None
    assert _resultado(falha, 'atr_mat').motivo == 'erro ao avaliar a regra (RuntimeError)'
    assert _resultado(falha, 'atr_mat').detalhe.get('transitorio') is True
    boa = regras.execucao_vigente(admin, revisao)
    assert boa is not None
    assert falha.entrada_hash == boa.entrada_hash  # mesma entrada: o teste só passa se a falha for o que separa as duas
    assert boa.pk != falha.pk
    assert _resultado(boa, 'atr_mat').estado == 'atendido'
    reaproveitada = regras.execucao_vigente(admin, revisao)
    assert reaproveitada is not None
    assert reaproveitada.pk == boa.pk  # determinística: reaproveitada


def test_preparacao_que_passa_do_prazo_nao_reaproveita_execucao_com_o_mesmo_hash(mundo, fabrica_pessoa, conceder_direto, monkeypatch):
    # Achado CodeRabbit (regras, prazo da preparação): `_declaradas` lento deixa a preparação depois do prazo, mas devolve o
    # mesmo hash. A execução anterior não vale: a nova marca cada regra como teto de tempo, como sem execução anterior.
    admin = fabrica_pessoa('Administradora do prazo da preparação')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'})])
    _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    revisao = _revisao(mundo)
    boa = regras.execucao_vigente(admin, revisao)
    assert boa is not None
    assert _resultado(boa, 'atr_mat').estado == 'atendido'
    real_declaradas = regras._declaradas

    def declaradas_demora(*args):
        monkeypatch.setattr(regras, '_agora', lambda: 1e18)  # a preparação termina depois do prazo já fixado em `_contexto`
        return real_declaradas(*args)

    monkeypatch.setattr(regras, '_declaradas', declaradas_demora)
    nova = regras.execucao_vigente(admin, revisao)
    assert nova is not None
    assert nova.entrada_hash == boa.entrada_hash  # mesmo hash: sem o prazo, a execução boa seria reaproveitada
    assert nova.pk != boa.pk
    assert _resultado(nova, 'atr_mat').motivo == regras.MOTIVO_TETO_TEMPO
    assert _resultado(nova, 'atr_mat').detalhe.get('transitorio') is True


def test_leitura_por_alcance_mostra_so_a_fazenda_concedida_e_nao_a_outra(mundo, fabrica_pessoa, conceder_direto):
    # CodeRabbit R8: com concessão só na F1, as feições da F1 são lidas e as da F2 saem (negação explícita, sem KeyError).
    # O papel `app` com contexto fixado não é exercido aqui (fica pulado, ver plan.md).
    _duas_matriculas_sobrepostas(mundo)
    pessoa = fabrica_pessoa('Pessoa só na F1')
    conceder_direto(pessoa, mundo.cenario.cargos_x['usuario'], mundo.cenario.f1)
    ids_f1 = set(Feicao.objects.filter(fazenda=mundo.cenario.f1).values_list('pk', flat=True))
    ids_f2 = set(Feicao.objects.filter(fazenda=mundo.cenario.f2).values_list('pk', flat=True))
    assert ids_f1
    assert ids_f2
    assert regras._feicoes_que_a_pessoa_le(pessoa, ids_f1 | ids_f2) == ids_f1


# ---------------------------------------------------------------- motor: ordem, teto, persistência (R13, R19)


def test_ordem_de_cadastro_nao_muda_resultado_nem_hash(mundo):
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'}), (_poligono(0, 0, 1, 1), {'matricula': 'M-1'})])
    atributo = _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    unica = _regra(mundo, 'uni_geo', 'unicidade', {'geometria': True, 'camada': 'MAT'})
    ordem_1 = executar_regras(mundo.pessoa, _revisao(mundo), [atributo, unica])
    ordem_2 = executar_regras(mundo.pessoa, _revisao(mundo), [unica, atributo])
    assert _estados(ordem_1) == _estados(ordem_2)
    assert ordem_1.entrada_hash == ordem_2.entrada_hash


def test_teto_de_feicoes_grava_nao_verificado_para_todas(mundo, settings):
    settings.REGRAS_TETO_FEICOES = 1
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'}), (_poligono(2, 2, 3, 3), {'matricula': 'M-2'})])
    regra = _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'atr_mat').estado == 'nao_verificado'
    assert _resultado(execucao, 'atr_mat').motivo == 'teto de feições excedido'


def test_teto_de_tempo_grava_nao_verificado(mundo, settings):
    settings.REGRAS_TETO_SEGUNDOS = 0
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'})])
    regra = _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'atr_mat').estado == 'nao_verificado'
    assert _resultado(execucao, 'atr_mat').motivo == regras.MOTIVO_TETO_TEMPO


def test_execucao_grava_hash_versao_data_e_nao_sobrescreve(mundo):
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'})])
    revisao = _revisao(mundo, data=date(2026, 12, 1))
    regra = _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'}, versao=3)
    primeira = executar_regras(mundo.pessoa, revisao, [regra])
    assert len(primeira.entrada_hash) == 64
    assert primeira.entrada_hash == primeira.entrada_hash.lower()
    assert (primeira.versao_regras, primeira.data_referencia) == (3, date(2026, 12, 1))
    _revisao(mundo, data=date(2026, 12, 2))
    segunda = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert segunda.entrada_hash != primeira.entrada_hash  # data de referência entra no hash (decisão 23)
    assert ExecucaoValidacao.objects.filter(pk=primeira.pk).exists()  # a anterior fica (R13)


def test_sem_regras_para_executar_e_recusado(mundo):
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {})])
    revisao = _revisao(mundo)
    with pytest.raises(RegraInvalida, match='nenhuma regra'):
        executar_regras(mundo.pessoa, revisao, [])


def test_padrao_pessoal_nao_entra_no_motor(mundo):
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'titular': 'Sintético'})])
    padrao = _regra(mundo, 'padrao_titular', 'classificacao', {'padrao': 'titular'}, severidade=None)
    atributo = _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'titular', 'camada': 'MAT'})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [padrao, atributo])
    assert set(_estados(execucao)) == {'atr_mat'}  # classificação não é avaliada pelo motor


@pytest.mark.parametrize('tolerancia', [10 ** 400, -1, float('inf'), float('nan'), True, '5'])
def test_tolerancia_invalida_inclusive_inteiro_gigante_e_recusada(cenario, admin_x, tolerancia):
    # CodeRabbit R10: inteiro fora da faixa do float (10**400) é entrada inválida, não OverflowError no motor.
    with pytest.raises(RegraInvalida, match='tolerância'):
        criar_regra(admin_x, cenario.x.pk, codigo='tol_inv', tipo='fechamento', parametros={
            'alvo': 'AEF', 'soma': ['ARD'], 'tolerancia': tolerancia}, severidade='alerta_de_regra', mensagem='Confira.')
    assert not Regra.objects.filter(codigo='tol_inv').exists()


@pytest.mark.parametrize(('codigo', 'tolerancia'), [('tol_zero', 0), ('tol_zero_float', 0.0), ('tol_inteira', 5), ('tol_grande', 10 ** 30)])
def test_tolerancia_zero_e_finita_nao_negativa_e_aceita(cenario, admin_x, codigo, tolerancia):
    regra = criar_regra(admin_x, cenario.x.pk, codigo=codigo, tipo='fechamento', parametros={
        'alvo': 'AEF', 'soma': ['ARD'], 'tolerancia': tolerancia}, severidade='alerta_de_regra', mensagem='Confira.')
    assert regra.parametros['tolerancia'] == tolerancia


def test_divergencia_com_teto_de_pares_e_transitoria_e_nao_reaproveitada(mundo, settings):
    # CodeRabbit R5: a divergência de área vem antes do estouro do teto de pares, e a regra fica transitória (não some). A
    # execução incompleta não é reaproveitada: com o teto suficiente, a mesma entrada gera execução nova e completa.
    settings.REGRAS_TETO_PARES = 0
    _camada(mundo, 'AUA Consolidada', [(_poligono(0, 0, 2, 1), {})])
    _camada(mundo, 'AUA Antropizada', [(_poligono(1, 0, 3, 1), {})])
    _camada(mundo, 'TALH', [(_poligono(0, 0, 10, 1), {})])
    _regra(mundo, 'area', 'fechamento', {
        'alvo': ['AUA Consolidada', 'AUA Antropizada'], 'soma': ['TALH'], 'classes': ['AUA Consolidada', 'AUA Antropizada'],
        'tolerancia': TOLERANCIA_TESTE})
    admin = mundo.pessoa
    incompleta = regras.execucao_vigente(admin, _revisao(mundo))
    motivo = _resultado(incompleta, 'area').motivo
    assert _resultado(incompleta, 'area').estado == 'nao_atendido'
    assert 'diverge da soma' in motivo
    assert regras.MOTIVO_TETO_SOBREPOSICAO in motivo
    assert _resultado(incompleta, 'area').detalhe.get('transitorio') is True

    settings.REGRAS_TETO_PARES = 1000
    completa = regras.execucao_vigente(admin, _revisao(mundo))
    assert incompleta is not None
    assert completa is not None
    assert completa.pk != incompleta.pk  # a incompleta não é reaproveitada
    assert regras.MOTIVO_TETO_SOBREPOSICAO not in _resultado(completa, 'area').motivo
    assert 'transitorio' not in _resultado(completa, 'area').detalhe
    reaproveitada = regras.execucao_vigente(admin, _revisao(mundo))
    assert reaproveitada is not None
    assert reaproveitada.pk == completa.pk  # a completa é reaproveitada


def test_troca_de_vinculo_para_outra_camada_da_mesma_sigla_muda_a_entrada(mundo):
    # CodeRabbit R6: o hash traz os vínculos (item e camada esperada). Sem mudança, a entrada é a mesma; trocar o vínculo para
    # outra camada de mesma sigla (outro tema, outro id) muda a entrada.
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'})])
    _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    revisao = _revisao(mundo)
    antes = regras.hash_da_entrada_atual(mundo.pessoa, revisao)
    assert regras.hash_da_entrada_atual(mundo.pessoa, revisao) == antes
    outro_tema = Tema.objects.create(empresa=mundo.cenario.x, nome='Outro tema da mesma sigla')
    outra = CamadaEsperada.objects.create(
        tema=outro_tema, empresa=mundo.cenario.x, sigla='MAT', nome='MAT de outro tema', geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=1, ordem_desenho=1,
    )
    ItemRevisao.objects.filter(revisao=revisao).update(camada_esperada=outra)
    assert regras.hash_da_entrada_atual(mundo.pessoa, revisao) != antes


# ---------------------------------------------------------------- leitura transitória dos cruzamentos (CI navegador)


def _cruzamento_transitorio_nas_chamadas(monkeypatch, numeros, motivo=regras.MOTIVO_TETO_TEMPO):
    """Troca `_cruzamentos` por uma leitura que não termina (teto ou falha) só nas chamadas de número em `numeros` (1 = a
    primeira). As demais chamam a leitura real."""
    real = regras._cruzamentos
    contador = {'n': 0}

    def leitura(revisao, ctx, proprias):
        contador['n'] += 1
        if contador['n'] in numeros:
            return None, motivo
        return real(revisao, ctx, proprias)

    monkeypatch.setattr(regras, '_cruzamentos', leitura)


def _admin_que_aprova(mundo, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Administradora que aprova')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    return admin


def test_leitura_transitoria_na_aprovacao_recusa_pela_leitura_e_nao_por_hash(mundo, fabrica_pessoa, conceder_direto,
                                                                          monkeypatch):
    # Regressão (CI navegador, historico/revisao.spec.js): o GET leu os pares e a aprovação teve teto de tempo. Recusa pela
    # leitura incompleta (codigo 'leitura'), nunca por divergência de hash nem com alerta aceito sobre cruzamento não lido.
    revisao, _regra = _duas_matriculas_sobrepostas(mundo)
    admin = _admin_que_aprova(mundo, fabrica_pessoa, conceder_direto)
    h_get = regras.hash_da_entrada_atual(admin, revisao)
    _cruzamento_transitorio_nas_chamadas(monkeypatch, {1})  # a primeira leitura depois de instalar é a da aprovação
    with pytest.raises(RecusaRevisao) as erro:
        modulo_revisao._conferir_regras_da_vigencia(admin, revisao, h_get, 'Aceito o alerta sintético')
    assert erro.value.codigo == 'leitura'


def test_leitura_transitoria_nos_dois_momentos_recusa_pela_leitura(mundo, fabrica_pessoa, conceder_direto, monkeypatch):
    # Regressão: GET e aprovação com teto. Os hashes batem, mas a aprovação não pode passar com cruzamento não lido.
    revisao, _regra = _duas_matriculas_sobrepostas(mundo)
    admin = _admin_que_aprova(mundo, fabrica_pessoa, conceder_direto)
    _cruzamento_transitorio_nas_chamadas(monkeypatch, {1, 2})
    h_get = regras.hash_da_entrada_atual(admin, revisao)
    with pytest.raises(RecusaRevisao) as erro:
        modulo_revisao._conferir_regras_da_vigencia(admin, revisao, h_get, 'Aceito o alerta sintético')
    assert erro.value.codigo == 'leitura'


def test_hash_nao_muda_com_o_motivo_da_leitura_transitoria(mundo, fabrica_pessoa, conceder_direto, monkeypatch):
    # Regressão: teto de tempo e falha de banco são o mesmo estado (leitura não terminou); o hash não guarda o texto.
    revisao, _regra = _duas_matriculas_sobrepostas(mundo)
    admin = _admin_que_aprova(mundo, fabrica_pessoa, conceder_direto)
    _cruzamento_transitorio_nas_chamadas(monkeypatch, {1, 2}, motivo=regras.MOTIVO_TETO_TEMPO)
    h_teto = regras.hash_da_entrada_atual(admin, revisao)
    _cruzamento_transitorio_nas_chamadas(monkeypatch, {1, 2},
                                         motivo='cruzamento com outras matrículas não concluiu: prazo, teto ou escopo')
    h_falha = regras.hash_da_entrada_atual(admin, revisao)
    assert h_teto is not None
    assert len(h_teto) == 64
    assert h_teto == h_falha


def test_aprovacao_com_leitura_completa_nos_dois_momentos_segue(mundo, fabrica_pessoa, conceder_direto):
    # Caminho feliz: sem teto, o hash visto bate e a conferência não recusa (o alerta aceito vira exceção, em outro teste).
    revisao, _regra = _duas_matriculas_sobrepostas(mundo)
    admin = _admin_que_aprova(mundo, fabrica_pessoa, conceder_direto)
    h_get = regras.hash_da_entrada_atual(admin, revisao)
    assert modulo_revisao._conferir_regras_da_vigencia(admin, revisao, h_get, 'Aceito o alerta sintético') is None


def test_leitura_transitoria_so_no_get_recusa_por_hash_diferente(mundo, fabrica_pessoa, conceder_direto, monkeypatch):
    # Negativo: o GET teve teto e a aprovação leu tudo. A entrada vista não é a atual: recusa com codigo 'execucao'.
    revisao, _regra = _duas_matriculas_sobrepostas(mundo)
    admin = _admin_que_aprova(mundo, fabrica_pessoa, conceder_direto)
    _cruzamento_transitorio_nas_chamadas(monkeypatch, {1})
    h_get = regras.hash_da_entrada_atual(admin, revisao)
    monkeypatch.undo()
    with pytest.raises(RecusaRevisao) as erro:
        modulo_revisao._conferir_regras_da_vigencia(admin, revisao, h_get, 'Aceito o alerta sintético')
    assert erro.value.codigo == 'execucao'


# ---------------------------------------------------------------- prazo da preparação (achado CodeRabbit 5)

class _Relogio:
    """Relógio injetável para `regras._agora`: cada leitura avança um segundo (ou o que o teste manda)."""

    def __init__(self):
        self.t = 0

    def __call__(self):
        self.t += 1
        return self.t


def test_prazo_comeca_antes_da_preparacao_e_confere_durante_a_carga_de_feicoes(mundo, monkeypatch, settings):
    # Caminho feliz e infeliz no mesmo teste. O prazo é tomado antes da primeira leitura (a `_declaradas`, que aqui gasta 10
    # segundos, não entra no prazo). A carga confere o prazo a cada feição: com teto de 3 segundos, para na terceira.
    relogio = _Relogio()
    monkeypatch.setattr(regras, '_agora', relogio)

    def declaradas_lentas(empresa_id, tema_id):
        relogio.t += 10
        return set()

    monkeypatch.setattr(regras, '_declaradas', declaradas_lentas)
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {}), (_poligono(2, 2, 3, 3), {}), (_poligono(4, 4, 5, 5), {})])
    revisao = _revisao(mundo)
    settings.REGRAS_TETO_SEGUNDOS = 3
    ctx = regras._contexto(mundo.pessoa, revisao, {})
    assert ctx.prazo == 4  # relógio em 1 na preparação + 3 de teto; o tempo de `_declaradas` não entra
    assert ctx.excedeu == regras.MOTIVO_TETO_TEMPO
    assert len(ctx.feicoes) == 2  # a terceira feição não é validada depois do prazo
    settings.REGRAS_TETO_SEGUNDOS = 1000
    completo = regras._contexto(mundo.pessoa, revisao, {})
    assert completo.excedeu is None
    assert len(completo.feicoes) == 3
