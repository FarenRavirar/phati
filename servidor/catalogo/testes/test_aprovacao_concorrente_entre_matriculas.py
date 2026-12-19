"""Aprovações concorrentes de duas fazendas da mesma empresa com matrículas sobrepostas (Codex P2, PR 163).

Sem a trava por empresa de `catalogo/revisao.py` (`_serializar_aprovacoes_da_empresa`), as duas aprovações leem os
cruzamentos antes do commit uma da outra e passam sem a exceção de cruzamento entre matrículas. Dado só sintético.
"""

import threading
import time
from types import SimpleNamespace

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.db import connection

from catalogo import revisao as modulo_revisao
from catalogo.models import (
    Camada, CamadaEsperada, Estudo, ExcecaoRegra, Feicao, ItemRevisao, Regra, RevisaoEstudo, Tema, VersaoCamada,
)
from catalogo.revisao import RecusaRevisao, tornar_vigente
from permissao.models import Cargo, CargoPermissao, Permissao

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])


def _poligono(x0, y0, x1, y1):
    return GEOSGeometry(f'SRID=4674;POLYGON(({x0} {y0},{x1} {y0},{x1} {y1},{x0} {y1},{x0} {y0}))')


def _cargo_com_todas_as_acoes(empresa, base):
    """Cargo personalizado de `base` com todas as permissões do catálogo, `tornar_revisao_vigente` inclusive: decide erro grave
    da fazenda (decisão do mantenedor, 2026-12-10)."""
    cargo = Cargo.objects.create(empresa=empresa, nome=f'{base} com todas as ações', base=base, de_base=False)
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in Permissao.objects.values_list('codigo', flat=True)
    )
    return cargo


@pytest.fixture
def mundo(catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    m = SimpleNamespace(cenario=cenario, x=cenario.x)
    m.admin = fabrica_pessoa('Administradora de aprovação concorrente')
    conceder_direto(m.admin, cenario.cargos_x['administrador'], cenario.x)
    m.curador = fabrica_pessoa('Curador de aprovação concorrente')
    conceder_direto(m.curador, _cargo_com_todas_as_acoes(cenario.x, 'curador'), cenario.x)
    m.tema = Tema.objects.create(empresa=cenario.x, nome='Tema de aprovação concorrente')
    m.mat = CamadaEsperada.objects.create(
        tema=m.tema, empresa=cenario.x, sigla='MAT', nome='Matrícula', geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=1, ordem_desenho=1,
    )
    return m


def _regra_entre_matriculas(m, severidade):
    return Regra.objects.create(
        empresa=m.x, codigo='uni_mat', versao=1, tipo='unicidade', parametros={'entre_matriculas': True, 'camada': 'MAT'},
        severidade=severidade,
    )


def _revisao_em_analise(m, fazenda, geometria):
    """Revisão em análise da fazenda, com a camada MAT e uma feição na geometria dada (sintética)."""
    estudo = Estudo.objects.create(empresa=m.x, fazenda=fazenda, tema=m.tema, nome=f'Estudo {fazenda.nome}')
    camada = Camada.objects.create(estudo=estudo, empresa=m.x, fazenda=fazenda, nome=f'MAT {fazenda.nome}',
                                   camada_esperada=m.mat)
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=m.x, fazenda=fazenda, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='d' * 64, caminho_original='originais/aprovacao_concorrente.bin',
        enviada_por=m.admin,
    )
    revisao = RevisaoEstudo.objects.create(
        empresa=m.x, fazenda=fazenda, estudo=estudo, numero=1, estado='em_analise', criada_por=m.admin, edicao=1,
        resumo_mudanca='Resumo sintético',
    )
    ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=versao, estudo=estudo, empresa=m.x,
                               fazenda=fazenda, camada_esperada=m.mat)
    Feicao.objects.create(versao=versao, empresa=m.x, fazenda=fazenda, geometria=geometria, valores={})
    return revisao


def _aprovar(pessoa, revisao):
    return tornar_vigente(pessoa, revisao, 'Aprovação sintética', revisao.edicao)


def _esperar_trava_da_empresa_em_espera(timeout=30):
    """Verdadeiro quando alguma sessão desta base espera uma trava consultiva (a segunda aprovação parou na trava)."""
    limite = time.monotonic() + timeout
    while time.monotonic() < limite:
        with connection.cursor() as consulta:
            consulta.execute(
                "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted "
                "AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"
            )
            if consulta.fetchone()[0]:
                return True
        time.sleep(0.05)
    return False


def _aprovar_concorrentes(monkeypatch, primeira, segunda):
    """Primeira aprovação pausada depois da trava e antes do commit (em `_substituir_vigente`); a segunda começa com ela
    segurada. Devolve (resultados por nome, se a segunda ficou esperando a trava antes de liberar a primeira)."""
    gate_original = modulo_revisao._substituir_vigente
    dentro = threading.Event()
    liberar = threading.Event()

    def pausar(estudo, agora):
        if not dentro.is_set():  # só a primeira pausa; a segunda, se passar, segue direto
            dentro.set()
            liberar.wait(timeout=30)
        return gate_original(estudo, agora)

    monkeypatch.setattr(modulo_revisao, '_substituir_vigente', pausar)
    resultado = {}

    def aprovar(nome, pessoa, revisao):
        try:
            resultado[nome] = _aprovar(pessoa, revisao)
        except Exception as erro:  # o erro aparece na asserção, não some na thread
            resultado[nome] = erro
        finally:
            connection.close()

    primeiro_thread = threading.Thread(target=aprovar, args=('primeira', *primeira))
    primeiro_thread.start()
    segundo_thread = None
    bloqueou = False
    try:
        assert dentro.wait(timeout=30)
        segundo_thread = threading.Thread(target=aprovar, args=('segunda', *segunda))
        segundo_thread.start()
        bloqueou = _esperar_trava_da_empresa_em_espera()
    finally:
        liberar.set()
        primeiro_thread.join(timeout=60)
        if segundo_thread is not None:
            segundo_thread.join(timeout=60)
    return resultado, bloqueou


def test_aprovacao_concorrente_de_outra_fazenda_espera_e_grava_excecao_do_erro_grave_cruzado(mundo, monkeypatch):
    # Caminho feliz com erro grave: a segunda aprovação, de quem tem `tornar_revisao_vigente` (decide erro grave da fazenda),
    # vê a vigente da primeira e grava a exceção do cruzamento. Sem a trava, não veria a vigente e não gravaria a exceção.
    _regra_entre_matriculas(mundo, 'erro_grave')
    rev_f1 = _revisao_em_analise(mundo, mundo.cenario.f1, _poligono(0, 0, 2, 2))
    rev_f2 = _revisao_em_analise(mundo, mundo.cenario.f2, _poligono(1, 1, 3, 3))
    resultado, bloqueou = _aprovar_concorrentes(monkeypatch, (mundo.admin, rev_f1), (mundo.curador, rev_f2))
    assert bloqueou, 'a segunda aprovação não ficou esperando a trava da empresa'
    assert not isinstance(resultado['primeira'], Exception), resultado
    assert not isinstance(resultado['segunda'], Exception), resultado
    rev_f2.refresh_from_db()
    assert rev_f2.estado == 'vigente'
    assert ExcecaoRegra.objects.filter(revisao=rev_f2, resultado__severidade='erro_grave').count() == 1


def test_aprovacao_concorrente_de_outra_fazenda_grava_a_excecao_do_cruzamento(mundo, monkeypatch):
    # Caminho feliz com alerta: a segunda aprovação, do administrador, vê a vigente da primeira e grava a exceção do alerta.
    _regra_entre_matriculas(mundo, 'alerta_de_regra')
    rev_f1 = _revisao_em_analise(mundo, mundo.cenario.f1, _poligono(0, 0, 2, 2))
    rev_f2 = _revisao_em_analise(mundo, mundo.cenario.f2, _poligono(1, 1, 3, 3))
    resultado, bloqueou = _aprovar_concorrentes(monkeypatch, (mundo.admin, rev_f1), (mundo.admin, rev_f2))
    assert bloqueou, 'a segunda aprovação não ficou esperando a trava da empresa'
    assert not isinstance(resultado['primeira'], Exception), resultado
    assert not isinstance(resultado['segunda'], Exception), resultado
    assert ExcecaoRegra.objects.filter(revisao=rev_f2).count() == 1
    assert ExcecaoRegra.objects.filter(revisao=rev_f1).count() == 0


def test_aprovacao_isolada_com_cruzamento_grava_a_excecao_sem_concorrente(mundo):
    # Controle negativo: sem concorrente, a segunda aprovação segue como antes e grava a exceção do alerta.
    _regra_entre_matriculas(mundo, 'alerta_de_regra')
    rev_f1 = _revisao_em_analise(mundo, mundo.cenario.f1, _poligono(0, 0, 2, 2))
    rev_f2 = _revisao_em_analise(mundo, mundo.cenario.f2, _poligono(1, 1, 3, 3))
    _aprovar(mundo.admin, rev_f1)
    vigente_f2 = _aprovar(mundo.admin, rev_f2)
    assert vigente_f2.estado == 'vigente'
    assert ExcecaoRegra.objects.filter(revisao=rev_f2).count() == 1
