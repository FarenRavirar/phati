"""Restaurar estudo arquivado grava a execução das regras (017, decisão do mantenedor): o cruzamento entre matrículas que
voltou a sobrepor outra fazenda aparece como não atendido na leitura, sem bloquear a restauração. Caminho feliz, sem
conflito, sem regra, falha da execução (inclusive erro de banco) e acesso negado à outra fazenda. Dado só sintético.
"""

from datetime import date
from types import SimpleNamespace

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.db import connection

from catalogo import estudos
from catalogo import regras as motor
from catalogo.models import Camada, CamadaEsperada, Estudo, ExecucaoValidacao, Feicao, Regra, Tema, VersaoCamada
from catalogo.testes.suporte_revisao import na_revisao_vigente
from permissao.models import Cargo, CargoPermissao

pytestmark = pytest.mark.django_db

DATA = date(2026, 11, 1)


def _poligono(x0, y0, x1, y1):
    return GEOSGeometry(f'SRID=4674;POLYGON(({x0} {y0},{x1} {y0},{x1} {y1},{x0} {y1},{x0} {y0}))')


@pytest.fixture
def mundo(cenario, fabrica_pessoa, conceder_direto):
    m = SimpleNamespace(cenario=cenario)
    m.admin = fabrica_pessoa('Administradora de restauração')
    conceder_direto(m.admin, cenario.cargos_x['administrador'], cenario.x)
    m.tema = Tema.objects.create(empresa=cenario.x, nome='Tema de restauração')
    m.mat = CamadaEsperada.objects.create(
        tema=m.tema, empresa=cenario.x, sigla='MAT', nome='Matrícula', geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=1, ordem_desenho=1,
    )
    return m


def _estudo_com_matricula(m, fazenda, nome, geometria):
    estudo = Estudo.objects.create(empresa=m.cenario.x, fazenda=fazenda, tema=m.tema, nome=nome)
    camada = Camada.objects.create(estudo=estudo, empresa=m.cenario.x, fazenda=fazenda, nome=f'MAT {nome}',
                                   camada_esperada=m.mat)
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=m.cenario.x, fazenda=fazenda, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='b' * 64, caminho_original='originais/restauracao.bin',
        enviada_por=m.admin, data_referencia=DATA,
    )
    na_revisao_vigente(camada, m.admin)
    Feicao.objects.create(versao=versao, empresa=m.cenario.x, fazenda=fazenda, geometria=geometria, valores={})
    return estudo


def _regra_entre_matriculas(m):
    Regra.objects.create(
        empresa=m.cenario.x, codigo='uni_entre', versao=1, tipo='unicidade',
        parametros={'entre_matriculas': True, 'camada': 'MAT'}, severidade='alerta_de_regra',
    )


def _arquivada_com_cruzamento(m, geometria_f2=None):
    """F1 arquivada e a matrícula da F2 (ativa) sobreposta à dela por padrão; a restauração reabre o cruzamento."""
    f1 = _estudo_com_matricula(m, m.cenario.f1, 'Estudo F1', _poligono(0, 0, 2, 2))
    _estudo_com_matricula(m, m.cenario.f2, 'Estudo F2', geometria_f2 or _poligono(1, 1, 3, 3))
    _regra_entre_matriculas(m)
    estudos.arquivar_estudo(m.admin, f1)
    return f1


def _item(pessoa, fazenda, codigo='uni_entre'):
    return next((i for i in motor.resultados_da_fazenda(pessoa, fazenda) if i['regra'] == codigo), None)


def test_restaurar_com_cruzamento_nao_bloqueia_e_mostra_nao_atendido(mundo):
    f1 = _arquivada_com_cruzamento(mundo)
    restaurado = estudos.desarquivar_estudo(mundo.admin, f1)
    assert restaurado.arquivada_em is None
    item = _item(mundo.admin, mundo.cenario.f1)
    assert item is not None, 'a restauração não gravou execução: a leitura não tem a regra'
    assert item['estado'] == 'nao_atendido'
    assert item['motivo'] == 'sobreposição entre matrículas'


def test_restaurar_sem_sobreposicao_grava_atendido(mundo):
    f1 = _arquivada_com_cruzamento(mundo, geometria_f2=_poligono(5, 5, 6, 6))
    estudos.desarquivar_estudo(mundo.admin, f1)
    item = _item(mundo.admin, mundo.cenario.f1)
    assert item is not None and item['estado'] == 'atendido'


def test_restaurar_estudo_sem_regra_avaliavel_segue_sem_execucao(mundo):
    f1 = _estudo_com_matricula(mundo, mundo.cenario.f1, 'Estudo F1', _poligono(0, 0, 2, 2))
    estudos.arquivar_estudo(mundo.admin, f1)
    restaurado = estudos.desarquivar_estudo(mundo.admin, f1)
    assert restaurado.arquivada_em is None
    assert not ExecucaoValidacao.objects.exists()


def test_falha_da_execucao_nao_impede_restaurar(mundo, monkeypatch):
    f1 = _arquivada_com_cruzamento(mundo)

    def falhar(*_args, **_kwargs):
        raise RuntimeError('falha injetada na execução')

    monkeypatch.setattr(motor, 'execucao_vigente', falhar)
    restaurado = estudos.desarquivar_estudo(mundo.admin, f1)
    assert restaurado.arquivada_em is None


def test_erro_de_banco_na_execucao_nao_derruba_a_restauracao(mundo, monkeypatch):
    # Savepoint: um erro SQL dentro da execução não aborta a transação da restauração.
    f1 = _arquivada_com_cruzamento(mundo)

    def falhar_no_banco(*_args, **_kwargs):
        with connection.cursor() as consulta:
            consulta.execute('SELECT 1/0')

    monkeypatch.setattr(motor, 'execucao_vigente', falhar_no_banco)
    restaurado = estudos.desarquivar_estudo(mundo.admin, f1)
    f1.refresh_from_db()
    assert restaurado.arquivada_em is None and f1.arquivada_em is None


def test_restaurar_sem_ver_a_outra_fazenda_nao_mostra_dado_dela(mundo, fabrica_pessoa, conceder_direto):
    f1 = _arquivada_com_cruzamento(mundo)
    so_f1 = fabrica_pessoa('Restaura só na F1')
    cargo = Cargo.objects.create(empresa=mundo.cenario.x, nome='Restaurador sintético', base='tecnico')
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'criar_estudo'))
    conceder_direto(so_f1, cargo, mundo.cenario.f1)
    restaurado = estudos.desarquivar_estudo(so_f1, f1)
    assert restaurado.fazenda_id == mundo.cenario.f1.pk
    item = _item(so_f1, mundo.cenario.f1)
    assert item is not None, 'a leitura da F1 perdeu a regra de unicidade'
    assert item['estado'] == 'nao_atendido'
    assert item['motivo'] == 'sobreposição entre matrículas'
    assert item['fora_do_seu_alcance'] == 1
    assert 'Estudo F2' not in str(item)
