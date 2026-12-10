"""Transições da revisão de estudo (spec 015, R3 a R8, R15, R22, R25; A1 a A6, A14, A15, A21, A24, A26, A27, A43, A45).

Caminho feliz e infeliz em cada regra: permissão negada, estudo arquivado, edição relida, conflito de vigência e
concorrência com duas transações reais. Dado sintético.
"""

import threading
import uuid
from types import SimpleNamespace

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.core.exceptions import PermissionDenied
from django.db import connections, transaction
from django.db.models import F
from django.utils import timezone

from catalogo import estudos, revisao
from catalogo import regras as motor
from catalogo.models import (AtributoVersao, Camada, CamadaEsperada, Estudo, ExcecaoRegra, Feicao, ItemRevisao, MarcaAtributo,
                             Regra, ResultadoRegra, RevisaoEstudo, Tema, VersaoCamada)
from catalogo.padroes_pessoais import carregar_padroes_pessoais
from catalogo.revisao import RecusaRevisao
from comum.models import EventoAuditoria
from permissao.models import Cargo, CargoPermissao, CategoriaDado, Concessao
from territorio import cadastro

# Transação real: `catalogo_da_corrida` e os testes de concorrência precisam de commit e flush entre testes.
pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

QUADRADO = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)


@pytest.fixture
def mundo(catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    m = SimpleNamespace(x=cenario.x, y=cenario.y, f1=cenario.f1, f2=cenario.f2, fy=cenario.fy, g1=cenario.g1,
                        t1=cenario.t1, g2=cenario.g2)
    m.admin = fabrica_pessoa('Administradora')
    conceder_direto(m.admin, cenario.cargos_x['administrador'], cenario.x)
    m.curador = fabrica_pessoa('Curadora')
    conceder_direto(m.curador, cenario.cargos_x['curador'], cenario.x)
    m.tecnico = fabrica_pessoa('Tecnica')
    conceder_direto(m.tecnico, cenario.cargos_x['tecnico'], cenario.x)
    m.usuario = fabrica_pessoa('Usuaria')
    conceder_direto(m.usuario, cenario.cargos_x['usuario'], cenario.x)
    m.admin_y = fabrica_pessoa('Administrador de Y')
    conceder_direto(m.admin_y, cenario.cargos_y['administrador'], cenario.y)
    # Perfil de aprovação cartográfica: ação própria, sem passar pelo nome do cargo (R5, E13).
    m.cargo_cartografico = Cargo.objects.create(empresa=cenario.x, nome='Aprovação cartográfica', base='curador', de_base=False)
    CargoPermissao.objects.create(cargo=m.cargo_cartografico, permissao_id='tornar_revisao_vigente')
    CargoPermissao.objects.create(cargo=m.cargo_cartografico, permissao_id='ver_revisao_em_analise')
    m.cartografico = fabrica_pessoa('Cartografica')
    conceder_direto(m.cartografico, m.cargo_cartografico, cenario.x)
    m.tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    m.estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=m.tema, nome='Estudo F1')
    m.estudo_b = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=m.tema, nome='Estudo F1 B')
    return m


def _camada(estudo, nome='Camada A', esperada=None):
    return Camada.objects.create(estudo=estudo, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                                 nome=nome, camada_esperada=esperada)


def _versao(camada, pessoa, numero=1):
    return VersaoCamada.objects.create(camada=camada, empresa_id=camada.empresa_id, fazenda_id=camada.fazenda_id,
                                       numero=numero, sistema_original='EPSG:4674', origem='Levantamento sintetico',
                                       hash_original='a' * 64, caminho_original='x.bin', enviada_por=pessoa,
                                       estudo_id=camada.estudo_id)


def _revisao(estudo, pessoa, numero=1, estado='em_analise', **campos):
    return RevisaoEstudo.objects.create(empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, estudo=estudo,
                                        numero=numero, estado=estado, criada_por=pessoa, edicao=1, **campos)


def _item(revisao, camada, versao, **marcas):
    return ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=versao, estudo_id=revisao.estudo_id,
                                      empresa_id=revisao.empresa_id, fazenda_id=revisao.fazenda_id, **marcas)


def _vigente(estudo, pessoa, camada, versao, numero=1, **marcas):
    revisao_vigente = _revisao(estudo, pessoa, numero=numero, estado='vigente', resumo_mudanca='Resumo sintético',
                               decidida_por=pessoa, decidida_em=timezone.now(), justificativa='Aprovação sintética')
    _item(revisao_vigente, camada, versao, **marcas)
    return revisao_vigente


def _analise(estudo, pessoa, camada, versao, numero=1, resumo='Resumo sintético', **marcas):
    revisao_analise = _revisao(estudo, pessoa, numero=numero, resumo_mudanca=resumo)
    _item(revisao_analise, camada, versao, **marcas)
    return revisao_analise


def _edicao(revisao_estudo):
    return RevisaoEstudo.objects.get(pk=revisao_estudo.pk).edicao


def _espelho(estudo, pessoa, nome='Esperada'):
    return CamadaEsperada.objects.create(tema=estudo.tema, empresa_id=estudo.empresa_id, sigla=nome[:10],
                                         nome=nome, geometrias=['poligono'], obrigatoriedade='opcional',
                                         ordem_cadastro=1, ordem_desenho=1)


# --- família da geometria da versão (R3/R8) --------------------------------------------------------------------------


@pytest.mark.parametrize(('wkt', 'familia'), [
    ('POINT(-48.3 -10.7)', 'ponto'),
    ('MULTIPOINT((-48.3 -10.7),(-48.29 -10.69))', 'ponto'),
    ('LINESTRING(-48.3 -10.7,-48.29 -10.69)', 'linha'),
    ('MULTILINESTRING((-48.3 -10.7,-48.29 -10.69),(-48.28 -10.68,-48.27 -10.67))', 'linha'),
    ('POLYGON((-48.4 -10.8,-48.3 -10.8,-48.3 -10.6,-48.4 -10.6,-48.4 -10.8))', 'poligono'),
    ('MULTIPOLYGON(((-48.4 -10.8,-48.3 -10.8,-48.3 -10.6,-48.4 -10.6,-48.4 -10.8)))', 'poligono'),
])
def test_tipo_da_versao_normaliza_as_geometrias_multi(mundo, wkt, familia):
    camada = _camada(mundo.estudo)
    versao = _versao(camada, mundo.admin)
    Feicao.objects.create(versao=versao, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk,
                          geometria=GEOSGeometry(wkt, srid=4674), valores={})
    assert revisao.tipo_da_versao(versao) == familia


# --- transições básicas (R5, R6, R8) ---------------------------------------------------------------------------------


def test_administrador_torna_vigente_e_a_anterior_fica_substituida(mundo):
    camada = _camada(mundo.estudo)
    primeira = _versao(camada, mundo.admin, 1)
    antiga = _vigente(mundo.estudo, mundo.admin, camada, primeira)
    segunda = _versao(camada, mundo.admin, 2)
    nova = _analise(mundo.estudo, mundo.admin, camada, segunda, numero=2)
    revisao.tornar_vigente(mundo.admin, nova, 'Aprovação sintética', _edicao(nova))
    antiga.refresh_from_db()
    nova.refresh_from_db()
    assert (antiga.estado, antiga.substituida_em is not None) == ('substituida', True)
    assert (nova.estado, nova.decidida_por_id, nova.decidida_em is not None, nova.justificativa) == (
        'vigente', mundo.admin.pk, True, 'Aprovação sintética')
    assert EventoAuditoria.objects.filter(acao='revisao_tornada_vigente', alvo_id=nova.pk).count() == 1


def test_vigencia_com_ressalva_aceita_torna_vigente_e_guarda_a_justificativa(mundo):
    # 017 T2.10 (R10, R12): alerta não atendido recusa a vigência sem ressalva; com a exceção registrada, a revisão vira
    # vigente e a justificativa fica gravada. Dado sintético: sem feição, a validade dá "não verificado" de alerta.
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    Regra.objects.create(empresa=mundo.x, codigo='aef_sem_dado', versao=1, tipo='validade', parametros={'atributo': 'aef'},
                         severidade='alerta_de_regra')
    motor.execucao_vigente(mundo.admin, nova)
    with pytest.raises(RecusaRevisao, match='aef_sem_dado'):
        revisao.tornar_vigente(mundo.admin, nova, 'Aprovação sem ressalva', _edicao(nova))
    resultado = ResultadoRegra.objects.get(execucao__alvo_revisao=nova, regra__codigo='aef_sem_dado')
    assert resultado.estado == 'nao_verificado'
    revisao.registrar_excecao(mundo.admin, nova, resultado.pk, 'Ressalva: AEF sem data informada pelo levantamento')
    revisao.tornar_vigente(mundo.admin, nova, 'Aprovação com ressalva', _edicao(nova))
    nova.refresh_from_db()
    assert nova.estado == 'vigente'
    assert ExcecaoRegra.objects.get(resultado=resultado).justificativa == 'Ressalva: AEF sem data informada pelo levantamento'


def test_perfil_cartografico_torna_vigente_sem_publicar_camada(mundo):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    revisao.tornar_vigente(mundo.cartografico, nova, 'Decisão cartográfica', _edicao(nova))
    assert RevisaoEstudo.objects.get(pk=nova.pk).estado == 'vigente'


@pytest.mark.parametrize('pessoa', ['curador', 'tecnico', 'usuario'])
def test_curador_tecnico_usuario_nao_tornam_nem_recusam(mundo, pessoa):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    pessoa_do_caso = getattr(mundo, pessoa)
    edicao = _edicao(nova)
    with pytest.raises(PermissionDenied):
        revisao.tornar_vigente(pessoa_do_caso, nova, 'Tentativa', edicao)
    with pytest.raises(PermissionDenied):
        revisao.recusar(pessoa_do_caso, nova, 'Tentativa', edicao)
    assert RevisaoEstudo.objects.get(pk=nova.pk).estado == 'em_analise'


def test_recusar_arquiva_com_decisao_e_proximo_envio_abre_outra(mundo):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    revisao.recusar(mundo.admin, nova, 'Não atende', _edicao(nova))
    nova.refresh_from_db()
    assert (nova.estado, nova.decidida_por_id, nova.justificativa) == ('arquivada', mundo.admin.pk, 'Não atende')
    outra = revisao.abrir_em_analise(mundo.estudo, mundo.admin)
    assert outra.numero == 2


def test_aprovacao_sem_resumo_justificativa_ou_item_e_recusada_sem_gravar(mundo):
    camada = _camada(mundo.estudo)
    vazia = _revisao(mundo.estudo, mundo.admin)
    edicao_vazia = _edicao(vazia)
    with pytest.raises(RecusaRevisao, match='resumo'):
        revisao.tornar_vigente(mundo.admin, vazia, 'Justificativa', edicao_vazia)
    # Outro estudo: um estudo tem no máximo uma revisão em análise (índice).
    camada_b = _camada(mundo.estudo_b)
    com_item = _analise(mundo.estudo_b, mundo.admin, camada_b, _versao(camada_b, mundo.admin))
    edicao_com_item = _edicao(com_item)
    with pytest.raises(RecusaRevisao, match='justificativa'):
        revisao.tornar_vigente(mundo.admin, com_item, '   ', edicao_com_item)
    assert RevisaoEstudo.objects.get(pk=vazia.pk).estado == 'em_analise'
    assert RevisaoEstudo.objects.get(pk=com_item.pk).estado == 'em_analise'


def test_aprovacao_com_resumo_e_justificativa_sem_item_e_recusada(mundo):
    # Resumo e justificativa preenchidos não bastam: sem item, a aprovação recusa e a revisão continua em análise (R5).
    sem_item = _revisao(mundo.estudo, mundo.admin, resumo_mudanca='Resumo sintético')
    edicao = _edicao(sem_item)
    with pytest.raises(RecusaRevisao, match='ao menos um item'):
        revisao.tornar_vigente(mundo.admin, sem_item, 'Justificativa', edicao)
    assert RevisaoEstudo.objects.get(pk=sem_item.pk).estado == 'em_analise'


def test_edicao_vista_desatualizada_recusa_sem_gravar(mundo):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    vista = _edicao(nova)
    revisao.editar(mundo.admin, nova, 'Resumo novo', '', '', vista)
    with pytest.raises(RecusaRevisao, match='recarregue'):
        revisao.tornar_vigente(mundo.admin, nova, 'Aprovação', vista)
    assert RevisaoEstudo.objects.get(pk=nova.pk).estado == 'em_analise'


def test_falha_entre_as_marcas_desfaz_a_aprovacao(mundo, monkeypatch):
    camada = _camada(mundo.estudo)
    antiga = _vigente(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin, 1))
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin, 2), numero=2)

    def falha(*_a, **_k):
        raise RuntimeError('falha simulada depois de substituir a vigente')

    monkeypatch.setattr(revisao, '_marcar_vigente', falha)
    edicao = _edicao(nova)
    with pytest.raises(RuntimeError):
        revisao.tornar_vigente(mundo.admin, nova, 'Aprovação', edicao)
    antiga.refresh_from_db()
    nova.refresh_from_db()
    assert (antiga.estado, nova.estado) == ('vigente', 'em_analise')


def test_estudo_arquivado_recusa_transicoes(mundo):
    camada = _camada(mundo.estudo)
    vigente = _vigente(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin, 1))
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin, 2), numero=2)
    Estudo.objects.filter(pk=mundo.estudo.pk).update(
        arquivada_em=timezone.now(), arquivada_por=mundo.admin, arquivamento=uuid.uuid4())
    edicao = _edicao(nova)
    for chamada in (
        lambda: revisao.abrir_em_analise(mundo.estudo, mundo.admin),
        lambda: revisao.tornar_vigente(mundo.admin, nova, 'Aprovação', edicao),
        lambda: revisao.recusar(mundo.admin, nova, 'Recusa', edicao),
        lambda: revisao.editar(mundo.admin, nova, 'Resumo', '', '', edicao),
        lambda: revisao.nova_a_partir_de(mundo.admin, vigente),
        lambda: revisao.conferir(mundo.curador, nova, 'Ok', edicao),
    ):
        with pytest.raises(RecusaRevisao, match='estudo arquivado'):
            chamada()
    assert RevisaoEstudo.objects.get(pk=nova.pk).estado == 'em_analise'


# --- nova revisão a partir de decidida (R7, A14) ----------------------------------------------------------------------


def test_nova_a_partir_de_substituida_usa_base_e_precedente(mundo):
    camada = _camada(mundo.estudo)
    rev2 = _revisao(mundo.estudo, mundo.admin, numero=2, estado='substituida', resumo_mudanca='R2',
                    decidida_por=mundo.admin, decidida_em=timezone.now(), justificativa='Aprovada',
                    substituida_em=timezone.now())
    rev3 = _vigente(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin, 3), numero=3)
    nova = revisao.nova_a_partir_de(mundo.admin, rev2)
    assert (nova.base_id, nova.precedente_id) == (rev2.pk, rev3.pk)
    assert (nova.resumo_mudanca, nova.motivacao, nova.referencia_autorizacao) == ('', '', '')
    with pytest.raises(RecusaRevisao, match='já existe revisão em análise'):
        revisao.nova_a_partir_de(mundo.admin, rev2)


def test_nova_a_partir_da_propria_vigente_usa_base_igual_precedente(mundo):
    camada = _camada(mundo.estudo)
    vigente = _vigente(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    nova = revisao.nova_a_partir_de(mundo.admin, vigente)
    assert (nova.base_id, nova.precedente_id) == (vigente.pk, vigente.pk)


@pytest.mark.parametrize('pessoa', ['curador', 'tecnico', 'usuario'])
def test_nova_revisao_sem_publicar_camada_e_negada(mundo, pessoa):
    camada = _camada(mundo.estudo)
    vigente = _vigente(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    pessoa_do_caso = getattr(mundo, pessoa)
    with pytest.raises(PermissionDenied):
        revisao.nova_a_partir_de(pessoa_do_caso, vigente)


# --- conferência (R25, A24) -------------------------------------------------------------------------------------------


def test_curador_confere_e_conferir_de_novo_sobrescreve_sem_mudar_edicao(mundo):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    edicao = _edicao(nova)
    revisao.conferir(mundo.curador, nova, 'Primeira conferência', edicao)
    revisao.conferir(mundo.curador, nova, 'Segunda conferência', edicao)
    nova.refresh_from_db()
    assert nova.edicao == edicao
    assert (nova.conferida_por_id, nova.edicao_conferida, nova.observacao_conferencia) == (
        mundo.curador.pk, edicao, 'Segunda conferência')
    assert EventoAuditoria.objects.filter(acao='revisao_conferida', alvo_id=nova.pk).count() == 2


@pytest.mark.parametrize('pessoa', ['tecnico', 'usuario'])
def test_tecnico_e_usuario_nao_conferem(mundo, pessoa):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    pessoa_do_caso = getattr(mundo, pessoa)
    edicao = _edicao(nova)
    with pytest.raises(PermissionDenied):
        revisao.conferir(pessoa_do_caso, nova, 'Tentativa', edicao)


# --- item: vínculo, divisão e cultura (R7, R15, A43, A45) -------------------------------------------------------------


def test_editar_item_troca_camada_esperada_em_tres_passos(mundo):
    esperada_x = _espelho(mundo.estudo, mundo.admin, 'X')
    esperada_y = _espelho(mundo.estudo, mundo.admin, 'Y')
    camada_a = _camada(mundo.estudo, 'A', esperada_x)
    camada_b = _camada(mundo.estudo, 'B', esperada_y)
    revisao_analise = _revisao(mundo.estudo, mundo.admin)
    item_a = _item(revisao_analise, camada_a, _versao(camada_a, mundo.admin), camada_esperada=esperada_x)
    item_b = _item(revisao_analise, camada_b, _versao(camada_b, mundo.admin), camada_esperada=esperada_y)

    # B ainda tem Y: A não pode assumir Y antes de B liberar (índice `item_uma_camada_esperada`).
    edicao = _edicao(revisao_analise)
    with pytest.raises(RecusaRevisao, match='já ligada'):
        revisao.editar_item(mundo.admin, revisao_analise, item_a, edicao, vinculo=esperada_y)
    revisao.editar_item(mundo.admin, revisao_analise, item_b, _edicao(revisao_analise), vinculo=None)
    item_b = ItemRevisao.objects.get(revisao=revisao_analise, camada=camada_b)
    revisao.editar_item(mundo.admin, revisao_analise, item_a, _edicao(revisao_analise), vinculo=esperada_y)
    revisao.editar_item(mundo.admin, revisao_analise, item_b, _edicao(revisao_analise), vinculo=esperada_x)
    assert ItemRevisao.objects.get(revisao=revisao_analise, camada=camada_a).camada_esperada_id == esperada_y.pk
    assert ItemRevisao.objects.get(revisao=revisao_analise, camada=camada_b).camada_esperada_id == esperada_x.pk


def test_editar_item_retira_divisao_e_mantem_sub_area_das_feicoes(mundo):
    camada = _camada(mundo.estudo)
    versao = _versao(camada, mundo.admin)
    feicao = Feicao.objects.create(versao=versao, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk,
                                   geometria=QUADRADO, sub_area=mundo.g1, valores={'no': 'G1', 'cult': 'Soja'})
    for nome in ('no', 'cult'):
        AtributoVersao.objects.create(versao=versao, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk, nome=nome)
    nova = _analise(mundo.estudo, mundo.admin, camada, versao, coluna_no='no', coluna_cultura='cult')
    item = ItemRevisao.objects.get(revisao=nova)
    revisao.editar_item(mundo.admin, nova, item, _edicao(nova), retirar_divisao=True)
    novo_item = ItemRevisao.objects.get(revisao=nova, camada=camada)
    feicao.refresh_from_db()
    assert (novo_item.coluna_no, novo_item.coluna_cultura) == ('', '')
    assert feicao.sub_area_id == mundo.g1.pk
    assert EventoAuditoria.objects.filter(acao='revisao_alterada', alvo_id=nova.pk).count() == 1


def test_editar_item_nunca_marca_divisao(mundo):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    item = ItemRevisao.objects.get(revisao=nova)
    edicao = _edicao(nova)
    with pytest.raises(RecusaRevisao, match='não marca divisão'):
        revisao.editar_item(mundo.admin, nova, item, edicao, coluna_no='no')
    assert ItemRevisao.objects.get(pk=item.pk).coluna_no == ''


def test_editar_item_limite_em_camada_nao_poligono_e_recusado(mundo):
    camada = _camada(mundo.estudo)
    versao = _versao(camada, mundo.admin)
    Feicao.objects.create(versao=versao, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk,
                          geometria=GEOSGeometry('POINT(-48.3 -10.7)', srid=4674), sub_area=mundo.g1, valores={})
    nova = _analise(mundo.estudo, mundo.admin, camada, versao)
    item = ItemRevisao.objects.get(revisao=nova)
    edicao = _edicao(nova)
    with pytest.raises(RecusaRevisao, match='polígono'):
        revisao.editar_item(mundo.admin, nova, item, edicao, limite=True)
    assert ItemRevisao.objects.get(pk=item.pk).limite is False


def test_retirar_item_remove_incrementa_edicao_e_audita(mundo):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    item = ItemRevisao.objects.get(revisao=nova)
    antes = _edicao(nova)
    revisao.retirar_item(mundo.admin, nova, item, antes)
    assert not ItemRevisao.objects.filter(pk=item.pk).exists()
    assert _edicao(nova) == antes + 1
    evento = EventoAuditoria.objects.get(acao='revisao_item_retirado', alvo_id=nova.pk)
    assert evento.detalhes['camada'] == camada.pk
    assert evento.detalhes['nome'] == camada.nome


def test_retirar_item_com_edicao_vista_desatualizada_recusa_sem_gravar(mundo):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    item = ItemRevisao.objects.get(revisao=nova)
    vista = _edicao(nova)
    revisao.editar(mundo.admin, nova, 'Resumo novo', '', '', vista)
    atual = _edicao(nova)
    with pytest.raises(RecusaRevisao, match='recarregue'):
        revisao.retirar_item(mundo.admin, nova, item, vista)
    assert ItemRevisao.objects.filter(pk=item.pk).exists()
    assert _edicao(nova) == atual


# --- estudo arquivado e restauração (R22, A27, A27b) ------------------------------------------------------------------


def test_restaurar_estudo_com_divisao_ou_limite_vigente_em_outro_estudo_e_recusado(mundo):
    camada_a = _camada(mundo.estudo, 'Divisão A')
    _vigente(mundo.estudo, mundo.admin, camada_a, _versao(camada_a, mundo.admin), coluna_no='no')
    Estudo.objects.filter(pk=mundo.estudo.pk).update(
        arquivada_em=timezone.now(), arquivada_por=mundo.admin, arquivamento=uuid.uuid4())
    camada_b = _camada(mundo.estudo_b, 'Divisão B')
    _vigente(mundo.estudo_b, mundo.admin, camada_b, _versao(camada_b, mundo.admin), coluna_no='no')
    estudo_a = Estudo.objects.get(pk=mundo.estudo.pk)
    with pytest.raises(Exception) as recusa:
        estudos.desarquivar_estudo(mundo.admin, estudo_a)
    assert 'já vigente em outro estudo desta fazenda' in str(recusa.value)
    assert Estudo.objects.get(pk=mundo.estudo.pk).arquivada_em is not None


def test_divisao_liberada_por_a_permite_b_aprovar_a_dele(mundo):
    # A26: A abre revisão a partir da vigente, retira a divisão e aprova; B publica e aprova a dele depois.
    camada_a = _camada(mundo.estudo, 'Divisão A')
    vigente_a = _vigente(mundo.estudo, mundo.admin, camada_a, _versao(camada_a, mundo.admin), coluna_no='no')
    nova_a = revisao.nova_a_partir_de(mundo.admin, vigente_a)
    revisao.editar(mundo.admin, nova_a, 'Retira a divisão', '', '', _edicao(nova_a))
    item_a = ItemRevisao.objects.get(revisao=nova_a)
    revisao.editar_item(mundo.admin, nova_a, item_a, _edicao(nova_a), retirar_divisao=True)
    revisao.tornar_vigente(mundo.admin, nova_a, 'Divisão liberada', _edicao(nova_a))
    camada_b = _camada(mundo.estudo_b, 'Divisão B')
    nova_b = _analise(mundo.estudo_b, mundo.admin, camada_b, _versao(camada_b, mundo.admin), coluna_no='no')
    revisao.tornar_vigente(mundo.admin, nova_b, 'Divisão nova', _edicao(nova_b))
    assert RevisaoEstudo.objects.get(pk=nova_b.pk).estado == 'vigente'


def test_estudo_arquivado_com_divisao_nao_conflita_quando_outro_e_aprovado(mundo):
    camada_a = _camada(mundo.estudo, 'Divisão A')
    _vigente(mundo.estudo, mundo.admin, camada_a, _versao(camada_a, mundo.admin), coluna_no='no')
    Estudo.objects.filter(pk=mundo.estudo.pk).update(
        arquivada_em=timezone.now(), arquivada_por=mundo.admin, arquivamento=uuid.uuid4())
    camada_b = _camada(mundo.estudo_b, 'Divisão B')
    nova = _analise(mundo.estudo_b, mundo.admin, camada_b, _versao(camada_b, mundo.admin), coluna_no='no')
    revisao.tornar_vigente(mundo.admin, nova, 'Aprovação', _edicao(nova))
    assert RevisaoEstudo.objects.get(pk=nova.pk).estado == 'vigente'


# --- concorrência com transações reais (A4, A21, A29 e o achado de inserção x promoção; o A6 é monkeypatch, em `test_falha_entre_as_marcas_desfaz_a_aprovacao`, fora desta seção) --------------------------------------

ESPERA_DE_TRAVA = '10s'


def _rodar_em_threads(alvos):
    barreira = threading.Barrier(len(alvos))
    resultados: list[object] = [None] * len(alvos)

    def corre(indice, alvo):
        try:
            for alias in connections:
                with connections[alias].cursor() as cursor:
                    cursor.execute(f"SET lock_timeout = '{ESPERA_DE_TRAVA}'")
            barreira.wait(timeout=30)
            resultados[indice] = alvo()
        except BaseException as erro:  # noqa: BLE001 — o teste confere o que cada thread recebeu
            resultados[indice] = erro
        finally:
            connections.close_all()

    fios = [threading.Thread(target=corre, args=(i, alvo)) for i, alvo in enumerate(alvos)]
    for fio in fios:
        fio.start()
    for fio in fios:
        fio.join(timeout=60)
    assert not [fio.name for fio in fios if fio.is_alive()]
    return resultados


def test_duas_aprovacoes_simultaneas_da_mesma_revisao_deixam_uma_vigente(mundo):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))

    def aprovar():
        from identidade.models import Pessoa
        return revisao.tornar_vigente(Pessoa.objects.get(pk=mundo.admin.pk), nova, 'Aprovação', _edicao(nova))

    resultados = _rodar_em_threads([aprovar, aprovar])
    assert sum(isinstance(r, RevisaoEstudo) for r in resultados) == 1, resultados
    assert sum(isinstance(r, RecusaRevisao) for r in resultados) == 1, resultados
    assert RevisaoEstudo.objects.filter(estudo=mundo.estudo, estado='vigente').count() == 1


def test_duas_aprovacoes_de_estudos_diferentes_com_divisao_serializam_na_fazenda(mundo):
    camada_a = _camada(mundo.estudo, 'Divisão A')
    camada_b = _camada(mundo.estudo_b, 'Divisão B')
    nova_a = _analise(mundo.estudo, mundo.admin, camada_a, _versao(camada_a, mundo.admin), coluna_no='no')
    nova_b = _analise(mundo.estudo_b, mundo.admin, camada_b, _versao(camada_b, mundo.admin), coluna_no='no')

    def aprovar(revisao_alvo):
        from identidade.models import Pessoa
        return revisao.tornar_vigente(Pessoa.objects.get(pk=mundo.admin.pk), revisao_alvo, 'Aprovação',
                                      _edicao(revisao_alvo))

    resultados = _rodar_em_threads([lambda: aprovar(nova_a), lambda: aprovar(nova_b)])
    assert sum(isinstance(r, RevisaoEstudo) for r in resultados) == 1, resultados
    assert any(isinstance(r, RecusaRevisao) and 'já vigente' in str(r) for r in resultados), resultados
    assert ItemRevisao.objects.filter(revisao__estado='vigente', revisao__estudo__fazenda=mundo.f1).exclude(
        coluna_no='').count() == 1


def test_item_trava_a_revisao_contra_a_promocao(mundo, monkeypatch):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    versao_nova = _versao(camada, mundo.admin, 2)
    travou = threading.Event()
    liberar = threading.Event()
    original = revisao._item_substituido

    def segura(*args, **kwargs):
        travou.set()
        assert liberar.wait(timeout=10), 'o teste não liberou a trava da revisão'
        return original(*args, **kwargs)

    monkeypatch.setattr(revisao, '_item_substituido', segura)

    resultados: list[object] = []

    def inserir():
        try:
            from identidade.models import Pessoa
            resultado = revisao.acrescentar_item(Pessoa.objects.get(pk=mundo.admin.pk), nova, versao_nova,
                                                 camada_esperada=None, marcas=revisao.Marcas('', '', False))
            resultados.append(resultado)
            return resultado
        except BaseException as erro:  # noqa: BLE001 — o teste confere o que a inserção recebeu
            resultados.append(erro)
            raise
        finally:
            connections.close_all()

    fio = threading.Thread(target=inserir)
    fio.start()
    assert travou.wait(timeout=10)

    tentou = threading.Event()
    promoveu = threading.Event()
    ordem = []
    falhas = []

    def promover():
        try:
            tentou.set()
            with transaction.atomic():
                RevisaoEstudo.objects.filter(pk=nova.pk).update(edicao=F('edicao'))
            ordem.append('promocao')
        except BaseException as erro:  # noqa: BLE001 — o teste confere o que a promoção recebeu
            falhas.append(erro)
        finally:
            promoveu.set()
            connections.close_all()

    fio_promocao = threading.Thread(target=promover)
    fio_promocao.start()
    assert tentou.wait(timeout=10)
    # Enquanto a inserção segura a linha, a promoção fica bloqueada: só termina depois da liberação.
    assert not promoveu.wait(timeout=2), 'a promoção não esperou a trava da revisão'
    ordem.append('liberacao')
    liberar.set()
    assert promoveu.wait(timeout=10)
    fio.join(timeout=10)
    fio_promocao.join(timeout=10)
    assert not fio.is_alive()
    assert not fio_promocao.is_alive()
    assert falhas == []
    assert resultados and not isinstance(resultados[0], BaseException), resultados
    assert isinstance(resultados[0], ItemRevisao)
    assert resultados[0].versao_id == versao_nova.pk
    assert ordem == ['liberacao', 'promocao']


def test_arquivar_fazenda_espera_a_trava_da_aprovacao(mundo, monkeypatch):
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    travou = threading.Event()
    liberar = threading.Event()
    original = revisao._travar_fazenda

    def segura(estudo):
        fazenda = original(estudo)
        travou.set()
        assert liberar.wait(timeout=10), 'o teste não liberou a trava da fazenda'
        return fazenda

    monkeypatch.setattr(revisao, '_travar_fazenda', segura)

    def aprovar():
        try:
            from identidade.models import Pessoa
            return revisao.tornar_vigente(Pessoa.objects.get(pk=mundo.admin.pk), nova, 'Aprovação', _edicao(nova))
        finally:
            connections.close_all()

    fio = threading.Thread(target=aprovar)
    fio.start()
    assert travou.wait(timeout=10)

    tentou = threading.Event()
    arquivou = threading.Event()
    ordem = []
    resultados = []

    def arquivar_fazenda():
        try:
            from territorio.models import Fazenda
            tentou.set()
            resultados.append(cadastro.arquivar(mundo.admin, Fazenda.objects.get(pk=mundo.f1.pk)))
            ordem.append('arquivamento')
        except BaseException as erro:  # noqa: BLE001 — o teste confere o que o arquivamento recebeu
            resultados.append(erro)
        finally:
            arquivou.set()
            connections.close_all()

    fio_arquivar = threading.Thread(target=arquivar_fazenda)
    fio_arquivar.start()
    assert tentou.wait(timeout=10)
    # Enquanto a aprovação segura a fazenda, o arquivamento fica bloqueado: só termina depois da liberação.
    assert not arquivou.wait(timeout=2), 'o arquivamento não esperou a trava da fazenda'
    ordem.append('liberacao')
    liberar.set()
    assert arquivou.wait(timeout=10)
    fio.join(timeout=10)
    fio_arquivar.join(timeout=10)
    assert not fio.is_alive()
    assert not fio_arquivar.is_alive()
    assert ordem == ['liberacao', 'arquivamento']
    assert resultados and not isinstance(resultados[0], BaseException)
    assert RevisaoEstudo.objects.get(pk=nova.pk).estado == 'vigente'


def test_transicao_trava_estudo_e_fazenda_e_so_depois_relê_a_permissao(mundo, monkeypatch):
    # Ordem de `_transicao`: estudo, Fazenda (quando muda vigência), depois a permissão. Quem perde o acesso enquanto
    # espera a trava não aprova: a permissão é relida depois da trava, não antes.
    camada = _camada(mundo.estudo)
    nova = _analise(mundo.estudo, mundo.admin, camada, _versao(camada, mundo.admin))
    ordem = []
    original_estudo, original_fazenda = revisao._travar_estudo, revisao._travar_fazenda
    original_permissao = revisao._conferir_permissao

    def registra_estudo(estudo):
        ordem.append('estudo')
        return original_estudo(estudo)

    def registra_fazenda(estudo):
        ordem.append('fazenda')
        fazenda = original_fazenda(estudo)
        # Revoga a concessão do administrador depois de ele travar a fazenda, na mesma transação.
        for concessao in Concessao.objects.filter(pessoa=mundo.admin, empresa=mundo.x, revogada_em__isnull=True):
            concessao.revogada_em, concessao.revogada_por = timezone.now(), mundo.admin
            concessao.save(update_fields=['revogada_em', 'revogada_por'])
        return fazenda

    def registra_permissao(pessoa, acao, estudo):
        ordem.append('permissao')
        return original_permissao(pessoa, acao, estudo)

    monkeypatch.setattr(revisao, '_travar_estudo', registra_estudo)
    monkeypatch.setattr(revisao, '_travar_fazenda', registra_fazenda)
    monkeypatch.setattr(revisao, '_conferir_permissao', registra_permissao)

    edicao = _edicao(nova)  # lida antes do bloco: só a chamada de `tornar_vigente` pode lançar dentro do `raises` (PR #131, Sonar S5778)
    with pytest.raises(PermissionDenied):
        revisao.tornar_vigente(mundo.admin, nova, 'Aprovação', edicao)

    assert ordem == ['estudo', 'fazenda', 'permissao']
    assert RevisaoEstudo.objects.get(pk=nova.pk).estado == 'em_analise'


# 017 R34 / MÉDIO-6 / C5: a restrição de atributo vale no vínculo da cultura, sem copiar nada para a versão. Dado sintético.

def _publicadora_sem_categoria(cenario, fabrica_pessoa, conceder_direto):
    """Publica a revisão (`publicar_camada`) mas é técnica sem a categoria "Dado pessoal": não lê a coluna restrita."""
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Publicadora sem categoria', base='tecnico', de_base=False)
    CargoPermissao.objects.create(cargo=cargo, permissao_id='publicar_camada')
    pessoa = fabrica_pessoa('Publicadora sem categoria')
    conceder_direto(pessoa, cargo, cenario.x)
    return pessoa


def _revisao_com_colunas(mundo, cenario):
    from catalogo.padroes_pessoais import carregar_padroes_pessoais
    carregar_padroes_pessoais(cenario.x)
    camada = _camada(mundo.estudo)
    versao = _versao(camada, mundo.admin)
    for nome in ('no', 'cult', 'CPF do titular'):
        AtributoVersao.objects.create(versao=versao, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk, nome=nome)
    # Divisão exige polígono (`tipo_da_versao`): uma feição poligonal sintética na versão.
    Feicao.objects.create(versao=versao, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk, geometria=QUADRADO, valores={})
    nova = _analise(mundo.estudo, mundo.admin, camada, versao, coluna_no='no')
    return nova, ItemRevisao.objects.get(revisao=nova)


def test_quem_nao_le_a_coluna_restrita_recebe_a_recusa_de_coluna_inexistente(mundo, cenario, fabrica_pessoa, conceder_direto):
    nova, item = _revisao_com_colunas(mundo, cenario)
    publicadora = _publicadora_sem_categoria(cenario, fabrica_pessoa, conceder_direto)
    edicao = _edicao(nova)
    with pytest.raises(RecusaRevisao) as restrita:
        revisao.editar_item(publicadora, nova, item, edicao, coluna_cultura='CPF do titular')
    with pytest.raises(RecusaRevisao) as inexistente:
        revisao.editar_item(publicadora, nova, item, edicao, coluna_cultura='nao existe')
    # C5: a resposta para restrita e para inexistente é a mesma (sem revelar que a coluna existe).
    assert restrita.value.erros == inexistente.value.erros == ['coluna de cultura não existe no arquivo']


def test_quem_le_a_coluna_restrita_escolhe_como_cultura_e_a_versao_nao_muda(mundo, cenario):
    nova, item = _revisao_com_colunas(mundo, cenario)
    novo = revisao.editar_item(mundo.admin, nova, item, _edicao(nova), coluna_cultura='CPF do titular')
    assert novo.coluna_cultura == 'CPF do titular'  # editar_item troca o item (R7): o novo é o que vale
    # Sem cópia de restrição: a marca `visivel` da versão continua a mesma (C3, R2).
    assert AtributoVersao.objects.get(versao=item.versao, nome='CPF do titular').visivel is True


def test_coluna_oculta_por_marca_global_continua_recusada_como_oculta(mundo, cenario):
    nova, item = _revisao_com_colunas(mundo, cenario)
    AtributoVersao.objects.filter(versao=item.versao, nome='cult').update(visivel=False)
    edicao = _edicao(nova)
    with pytest.raises(RecusaRevisao, match='coluna de cultura oculta'):
        revisao.editar_item(mundo.admin, nova, item, edicao, coluna_cultura='cult')


def _marca_pessoal(cenario, esperada, nome):
    """Marca de (camada esperada, nome) com a categoria pessoal da empresa: a coluna fica restrita neste vínculo."""
    carregar_padroes_pessoais(cenario.x)
    categoria = CategoriaDado.objects.get(empresa=cenario.x, chave='pessoal')
    return MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=esperada, nome=nome, categoria_dado=categoria)


def _colunas_e_item(mundo, cenario, vinculo_inicial=None, visivel_cult=True):
    """Versão com 'no' e 'cult' (divisão de polígono), e item que nasce com `vinculo_inicial`. Dado sintético."""
    camada = _camada(mundo.estudo)
    versao = _versao(camada, mundo.admin)
    for nome in ('no', 'cult'):
        AtributoVersao.objects.create(versao=versao, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk, nome=nome,
                                      visivel=visivel_cult or nome != 'cult')
    Feicao.objects.create(versao=versao, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk, geometria=QUADRADO, valores={})
    nova = _analise(mundo.estudo, mundo.admin, camada, versao, coluna_no='no', camada_esperada=vinculo_inicial)
    return nova, ItemRevisao.objects.get(revisao=nova)


def test_cultura_e_lida_pelo_vinculo_proposto_e_nao_pelo_do_item_trocado(mundo, cenario, fabrica_pessoa, conceder_direto):
    # 'cult' é restrita pela marca do vínculo ANTIGO. O vínculo proposto não a restringe: a técnica sem categoria escolhe.
    antiga = _espelho(mundo.estudo, mundo.admin, nome='Antiga')
    nova_esperada = _espelho(mundo.estudo, mundo.admin, nome='Nova')
    _marca_pessoal(cenario, antiga, 'cult')
    nova, item = _colunas_e_item(mundo, cenario, vinculo_inicial=antiga)
    publicadora = _publicadora_sem_categoria(cenario, fabrica_pessoa, conceder_direto)
    novo = revisao.editar_item(publicadora, nova, item, _edicao(nova), vinculo=nova_esperada, coluna_cultura='cult')
    assert novo.coluna_cultura == 'cult'


def test_cultura_restrita_pelo_vinculo_proposto_e_recusada_mesmo_sem_vinculo_antes(mundo, cenario, fabrica_pessoa, conceder_direto):
    # Negativo: o item não tinha vínculo; a restrição vem do vínculo PROPOSTO, então a técnica sem categoria é recusada.
    proposta = _espelho(mundo.estudo, mundo.admin, nome='Proposta')
    _marca_pessoal(cenario, proposta, 'cult')
    nova, item = _colunas_e_item(mundo, cenario)
    publicadora = _publicadora_sem_categoria(cenario, fabrica_pessoa, conceder_direto)
    with pytest.raises(RecusaRevisao) as erro:
        revisao.editar_item(publicadora, nova, item, _edicao(nova), vinculo=proposta, coluna_cultura='cult')
    assert erro.value.erros == ['coluna de cultura não existe no arquivo']


def test_coluna_oculta_e_restrita_some_como_inexistente_para_quem_nao_le(mundo, cenario, fabrica_pessoa, conceder_direto):
    # 'cult' é oculta E restrita: quem não tem a categoria não pode saber que ela existe (recusa de inexistente).
    esperada = _espelho(mundo.estudo, mundo.admin, nome='Oculta')
    _marca_pessoal(cenario, esperada, 'cult')
    nova, item = _colunas_e_item(mundo, cenario, vinculo_inicial=esperada, visivel_cult=False)
    publicadora = _publicadora_sem_categoria(cenario, fabrica_pessoa, conceder_direto)
    with pytest.raises(RecusaRevisao) as erro:
        revisao.editar_item(publicadora, nova, item, _edicao(nova), coluna_cultura='cult')
    assert erro.value.erros == ['coluna de cultura não existe no arquivo']


def test_coluna_oculta_e_restrita_continua_oculta_para_quem_le_a_categoria(mundo, cenario):
    # Quem lê a categoria (administrador) recebe a mensagem de oculta: a restrição não muda a recusa de quem pode ver.
    esperada = _espelho(mundo.estudo, mundo.admin, nome='Oculta admin')
    _marca_pessoal(cenario, esperada, 'cult')
    nova, item = _colunas_e_item(mundo, cenario, vinculo_inicial=esperada, visivel_cult=False)
    with pytest.raises(RecusaRevisao, match='coluna de cultura oculta'):
        revisao.editar_item(mundo.admin, nova, item, _edicao(nova), coluna_cultura='cult')
