"""Motor e catálogo de regras do acervo (spec 017, fase 2a; R9, R11, R13, R14, R15, R17, R18, R19, R22, R43; A4, A5, A6, A26).

Dado só sintético (polígonos e nomes de fábrica). Caminho feliz e infeliz: exceção injetada, geometria inválida, tolerância
ausente, usuário sem permissão, tolerância e severidade por cargo sem base administrador, datas divergentes, mesma entrada
em duas ordens, alcance negativo, teto de feições e de tempo.
"""

from datetime import date
from decimal import Decimal
from types import SimpleNamespace

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.db import IntegrityError

from catalogo import regras
from catalogo.models import (
    Camada, CamadaEsperada, Estudo, ExecucaoValidacao, Feicao, ParSobreposicao, Regra, ResultadoRegra, RevisaoEstudo,
    Tema, VersaoCamada,
)
from catalogo.regras import (
    RegraInvalida, RegraNaoPermitida, alterar_regra, criar_regra, executar_regras, regras_vigentes,
)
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
    assert resultado.detalhe['modos'][0]['fora_do_alcance'] == 0


def test_sobreposicao_entre_matriculas_sem_alcance_nao_vaza_dado_da_outra(mundo, fabrica_pessoa):
    # Negativo (decisão 22, R17): pessoa sem alcance na F2 vê só "fora do seu alcance", sem id, nome, código nem área.
    revisao, regra = _duas_matriculas_sobrepostas(mundo)
    sem_alcance = fabrica_pessoa('Sem alcance na outra matrícula')
    execucao = executar_regras(sem_alcance, revisao, [regra])
    resultado = _resultado(execucao, 'uni_entre')
    assert resultado.estado == 'nao_atendido'
    assert resultado.motivo == 'sobreposição entre matrículas; 1 com matrícula fora do seu alcance'
    assert resultado.detalhe == {'modos': [{'pares': [], 'fora_do_alcance': 1}]}
    assert 'F2' not in resultado.motivo
    assert 'Estudo' not in resultado.motivo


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
    assert len(recusadas) == 1 and 'código já usado' in str(recusadas[0]), resultado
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
    # CodeRabbit R6: a consulta começa no prazo e o relógio passa dele só depois de terminar. Mesmo com cruzamento
    # encontrado (que sem a checagem seria não atendido), o resultado é não verificado, nunca lista de quem terminou fora.
    revisao, regra = _duas_matriculas_sobrepostas(mundo)
    admin = fabrica_pessoa('Administradora do prazo depois')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    leituras = {'n': 0}

    def relogio():
        # Leituras 1 a 3 (contexto, início da consulta, ajuste do timeout) no prazo; a partir da 4 (checagem depois da consulta)
        # o prazo já passou.
        leituras['n'] += 1
        return 0.0 if leituras['n'] <= 3 else 10 ** 9

    monkeypatch.setattr(regras, '_agora', relogio)
    resultado = _resultado(executar_regras(admin, revisao, [regra]), 'uni_entre')
    assert resultado.estado == 'nao_verificado', resultado.motivo
    assert resultado.motivo == 'teto de tempo excedido'
    assert leituras['n'] >= 4  # o relógio foi lido depois da consulta


def test_prazo_estourado_durante_o_cruzamento_vira_nao_verificado(mundo, fabrica_pessoa, conceder_direto, monkeypatch):
    # O relógio passa do prazo só depois da abertura: o cruzamento para no meio, sem consulta completa.
    revisao, regra = _duas_matriculas_sobrepostas(mundo)
    admin = fabrica_pessoa('Administradora do prazo')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    leituras = {'n': 0}

    def relogio():
        leituras['n'] += 1
        return 0.0 if leituras['n'] <= 2 else 10 ** 9

    monkeypatch.setattr(regras, '_agora', relogio)
    resultado = _resultado(executar_regras(admin, revisao, [regra]), 'uni_entre')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo == 'teto de tempo excedido'


def test_falha_transitoria_nao_e_reaproveitada_na_mesma_entrada(mundo, fabrica_pessoa, conceder_direto, settings):
    # CodeRabbit R5: execução que deu "teto de tempo excedido" não é reaproveitada para a mesma entrada; a chamada seguinte
    # reexecuta, e a execução boa passa a ser a reaproveitada.
    admin = fabrica_pessoa('Administradora do reuso')
    conceder_direto(admin, mundo.cenario.cargos_x['administrador'], mundo.cenario.x)
    _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'matricula': 'M-1'})])
    _regra(mundo, 'atr_mat', 'atributo', {'atributo': 'matricula', 'camada': 'MAT'})
    revisao = _revisao(mundo)
    settings.REGRAS_TETO_SEGUNDOS = 0
    falha = regras.execucao_vigente(admin, revisao)
    assert falha is not None
    assert _resultado(falha, 'atr_mat').motivo == 'teto de tempo excedido'
    settings.REGRAS_TETO_SEGUNDOS = 60
    boa = regras.execucao_vigente(admin, revisao)
    assert boa is not None
    assert boa.pk != falha.pk
    assert _resultado(boa, 'atr_mat').estado == 'atendido'
    reaproveitada = regras.execucao_vigente(admin, revisao)
    assert reaproveitada is not None
    assert reaproveitada.pk == boa.pk  # determinística: reaproveitada


def test_leitura_por_alcance_mostra_so_a_fazenda_concedida_e_nao_a_outra(mundo, fabrica_pessoa, conceder_direto):
    # CodeRabbit R8: com concessão só na F1, as feições da F1 são lidas e as da F2 saem (negação explícita, sem KeyError).
    # O papel `app` com contexto fixado não é exercido aqui (fica pulado, ver plan.md).
    _duas_matriculas_sobrepostas(mundo)
    pessoa = fabrica_pessoa('Pessoa só na F1')
    conceder_direto(pessoa, mundo.cenario.cargos_x['usuario'], mundo.cenario.f1)
    ids_f1 = set(Feicao.objects.filter(fazenda=mundo.cenario.f1).values_list('pk', flat=True))
    ids_f2 = set(Feicao.objects.filter(fazenda=mundo.cenario.f2).values_list('pk', flat=True))
    assert ids_f1 and ids_f2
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
    assert _resultado(execucao, 'atr_mat').motivo == 'teto de tempo excedido'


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
