"""Exceções de regra e bloqueio de vigência e de publicação (spec 017, fase 2b; R10, R12, R13; T2.8, T2.9; decisões 1 e 21).

Caminho feliz e infeliz: erro grave bloqueia publicar, alerta e "não verificado" de alerta pedem exceção para tornar vigente,
informação passa, justificativa vazia, com HTML e acima do limite, hash desatualizado, cargo personalizado sem base
administrador, base administrador, usuário sem ação, reenvio com a mesma chave e duas decisões simultâneas. Dado sintético.

Banco transacional: as threads usam conexões próprias, como `test_documentos_concorrencia.py`.
"""

import importlib
import threading
import uuid
from types import SimpleNamespace

import pytest
from django.conf import settings
from django.contrib.gis.geos import GEOSGeometry
from django.core.exceptions import PermissionDenied
from django.db import connection
from django.utils import timezone

from catalogo import envios, publicacao
from catalogo import regras as motor
from catalogo import revisao as modulo_revisao
from catalogo.models import (
    CamadaEsperada, Camada, Estudo, ExcecaoRegra, ExecucaoValidacao, Feicao, ItemRevisao, Regra, ResultadoRegra, RevisaoEstudo,
    Tema, VersaoCamada,
)
from catalogo.publicacao import RecusaPublicacao
from catalogo.revisao import RecusaRevisao, abrir_em_analise, aceitar_erros_graves_da_publicacao, revisao_em_analise
from catalogo.publicacao import EnvioNaoEncontrado
from catalogo.models import EnvioCamada
from catalogo.testes.test_ingestao import geojson
from comum.models import EventoAuditoria
from permissao.models import Cargo, CargoPermissao, Permissao

migracao = importlib.import_module('catalogo.migrations.0009_regras_e_marca_atributo')

# Transação real: as threads dos testes de concorrência precisam de commit e flush entre testes.
pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

QUADRADO = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)
HASH_QUALQUER = 'f' * 64


APROVACAO = 'tornar_revisao_vigente'  # perfil de aprovação cartográfica: decide erro grave na fazenda (decisão 2026-12-10)

# Escopo da concessão de aprovação: empresa inteira (controle) e só a fazenda F1 (caso que falha se `fazenda_id` deixar de
# ser passado às checagens de revisao.py).
ESCOPOS_DA_APROVACAO = ('empresa', 'fazenda')


def _alvo_da_aprovacao(cenario, escopo):
    return cenario.x if escopo == 'empresa' else cenario.f1


def _cargo_com_todas_as_acoes(empresa, base, excluir=()):
    """Cargo personalizado de `base` com as permissões do catálogo, menos `excluir` (R9, R18, R43). Sem `tornar_revisao_vigente`
    o cargo não aprova nem decide erro grave (decisão 2026-12-10); com ela, decide na fazenda (T05.4)."""
    nome = f'{base} com todas as ações' + (' menos a aprovação' if excluir else '')  # nome único por empresa
    cargo = Cargo.objects.create(empresa=empresa, nome=nome, base=base, de_base=False)
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=cargo, permissao_id=codigo)
        for codigo in Permissao.objects.values_list('codigo', flat=True) if codigo not in excluir
    )
    return cargo


@pytest.fixture
def mundo(request, catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    m = SimpleNamespace(cenario=cenario, x=cenario.x)
    m.admin = fabrica_pessoa('Administradora de exceções')
    conceder_direto(m.admin, cenario.cargos_x['administrador'], cenario.x)
    m.usuario = fabrica_pessoa('Usuária sem ação de vigência')
    conceder_direto(m.usuario, cenario.cargos_x['usuario'], cenario.x)
    m.curador = fabrica_pessoa('Curador com todas as ações menos a aprovação')
    conceder_direto(m.curador, _cargo_com_todas_as_acoes(cenario.x, 'curador', excluir=(APROVACAO,)), cenario.x)
    m.aprovador = fabrica_pessoa('Curador com aprovação cartográfica')
    escopo = getattr(request, 'param', 'empresa')
    conceder_direto(m.aprovador, _cargo_com_todas_as_acoes(cenario.x, 'curador'), _alvo_da_aprovacao(cenario, escopo))
    tema = Tema.objects.create(empresa=cenario.x, nome='Tema de exceções')
    m.estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo de exceções')
    m.camada = Camada.objects.create(estudo=m.estudo, empresa=cenario.x, fazenda=cenario.f1, nome='Camada de exceções')
    m.versao = VersaoCamada.objects.create(
        camada=m.camada, empresa=cenario.x, fazenda=cenario.f1, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='c' * 64, caminho_original='originais/excecoes.bin',
        enviada_por=m.admin,
    )
    m.revisao = RevisaoEstudo.objects.create(
        empresa=cenario.x, fazenda=cenario.f1, estudo=m.estudo, numero=1, estado='em_analise', criada_por=m.admin,
        edicao=1, resumo_mudanca='Resumo sintético',
    )
    ItemRevisao.objects.create(revisao=m.revisao, camada=m.camada, versao=m.versao, estudo=m.estudo,
                               empresa=cenario.x, fazenda=cenario.f1)
    m.feicao = Feicao.objects.create(versao=m.versao, empresa=cenario.x, fazenda=cenario.f1, geometria=QUADRADO, valores={})
    return m


def _regra(m, codigo, severidade, tipo='atributo', parametros=None):
    """Regra da empresa X. Com a feição sem valor, `atributo` dá não atendido e `validade` sem data dá não verificado."""
    return Regra.objects.create(empresa=m.x, codigo=codigo, versao=1, tipo=tipo,
                                parametros=parametros or {'atributo': 'matricula'}, severidade=severidade)


def _execucao(m):
    """Execução da entrada atual (a mesma que a vigência usa). Devolve a execução."""
    return motor.execucao_vigente(m.admin, m.revisao)


def _resultado(m, codigo):
    return ResultadoRegra.objects.get(execucao__alvo_revisao=m.revisao, regra__codigo=codigo)


def _vigente(m, pessoa=None, **campos):
    return modulo_revisao.tornar_vigente(pessoa or m.admin, m.revisao, 'Aprovação sintética', m.revisao.edicao, **campos)


# ---------------------------------------------------------------- severidade e bloqueio (R10, R12)


def test_erro_grave_nao_atendido_bloqueia_publicar(mundo):
    _regra(mundo, 'erro_matricula', 'erro_grave')
    _execucao(mundo)
    with pytest.raises(RecusaPublicacao, match='erro_matricula: erro grave não atendido'):
        publicacao._conferir_erros_graves(mundo.admin, mundo.revisao)


def test_publicacao_passa_sem_erro_grave_mesmo_com_alerta_nao_atendido(mundo):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    publicacao._conferir_erros_graves(mundo.admin, mundo.revisao)  # alerta não bloqueia publicar: não levanta


def test_alerta_nao_atendido_ganha_excecao_com_a_justificativa_da_aprovacao(mundo):
    # Regressão (PR 163, Codex P1-a): a aprovação registra a exceção do alerta com a própria justificativa (R10, R22).
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _vigente(mundo)
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'vigente'
    excecao = ExcecaoRegra.objects.get(revisao=mundo.revisao)
    assert (excecao.resultado.regra.codigo, excecao.justificativa, excecao.registrada_por_id) == (
        'alerta_matricula', 'Aprovação sintética', mundo.admin.pk)


def test_aprovacao_sem_justificativa_nao_torna_vigente_nem_grava_excecao(mundo):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    with pytest.raises(RecusaRevisao, match='justificativa'):
        modulo_revisao.tornar_vigente(mundo.admin, mundo.revisao, '   ', mundo.revisao.edicao)
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'em_analise'
    assert not ExcecaoRegra.objects.exists()


def test_curador_sem_aprovacao_nao_aprova_sobre_erro_grave(mundo):
    # Negativo (T05.4): curador sem `tornar_revisao_vigente` não aprova (404 pela rota); nada é gravado.
    _regra(mundo, 'erro_matricula', 'erro_grave')
    with pytest.raises(PermissionDenied):
        _vigente(mundo, pessoa=mundo.curador)
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'em_analise'
    assert not ExcecaoRegra.objects.exists()


def test_administrador_aprova_com_erro_grave_e_registra_a_excecao(mundo):
    _regra(mundo, 'erro_matricula', 'erro_grave')
    _vigente(mundo)
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'vigente'
    assert ExcecaoRegra.objects.get(revisao=mundo.revisao).resultado.severidade == 'erro_grave'


@pytest.mark.parametrize('mundo', ESCOPOS_DA_APROVACAO, indirect=True)
def test_perfil_de_aprovacao_aprova_com_erro_grave_e_registra_a_excecao(mundo):
    # Positivo (decisão do mantenedor, 2026-12-10): quem tem `tornar_revisao_vigente` na fazenda decide o erro grave.
    _regra(mundo, 'erro_matricula', 'erro_grave')
    _vigente(mundo, pessoa=mundo.aprovador)
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'vigente'
    assert ExcecaoRegra.objects.get(revisao=mundo.revisao).registrada_por_id == mundo.aprovador.pk


def test_informacao_nao_atendida_passa_sem_justificativa(mundo):
    _regra(mundo, 'info_matricula', 'informacao')
    _vigente(mundo)
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'vigente'


def test_informacao_nao_verificada_passa_sem_justificativa(mundo):
    # Não verificado de informação não exige justificativa (decisão 1): a validade sem data de referência dá não verificado.
    _regra(mundo, 'info_validade', 'informacao', tipo='validade')
    _execucao(mundo)
    assert _resultado(mundo, 'info_validade').estado == 'nao_verificado'
    _vigente(mundo)
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'vigente'


def test_nao_verificado_de_alerta_ganha_excecao_na_aprovacao(mundo):
    # Validade sem data de referência da revisão: não verificado, nunca atendido (R11). A aprovação aceita e registra.
    _regra(mundo, 'validade_aef', 'alerta_de_regra', tipo='validade')
    _execucao(mundo)
    assert _resultado(mundo, 'validade_aef').estado == 'nao_verificado'
    _vigente(mundo)
    assert ExcecaoRegra.objects.get(revisao=mundo.revisao).resultado.regra.codigo == 'validade_aef'


def test_excecao_de_alerta_libera_tornar_vigente_e_marca_quem_publicou(mundo):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    resultado = _resultado(mundo, 'alerta_matricula')
    excecao = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, 'Matrícula em conferência')
    assert excecao.mesma_pessoa_que_publicou is True  # a pessoa que publicou a versão aceita a própria exceção (decisão 21)
    _vigente(mundo)
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'vigente'


@pytest.mark.parametrize('mundo', ESCOPOS_DA_APROVACAO, indirect=True)
def test_excecao_de_outra_pessoa_nao_marca_mesma_pessoa(mundo):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    excecao = modulo_revisao.registrar_excecao(mundo.aprovador, mundo.revisao, _resultado(mundo, 'alerta_matricula').pk,
                                               'Aceito pelo curador')
    assert excecao.mesma_pessoa_que_publicou is False


def _camada_com_publicador(m, sigla, publicador, numero):
    """Item da revisão com camada esperada `sigla`, publicada por `publicador`, com uma feição sem o atributo (não atendido)."""
    camada = Camada.objects.create(estudo=m.estudo, empresa=m.cenario.x, fazenda=m.cenario.f1, nome=f'Camada {sigla}')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=m.cenario.x, fazenda=m.cenario.f1, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original=f'{numero:064x}', caminho_original=f'originais/{sigla}.bin',
        enviada_por=publicador,
    )
    ces = CamadaEsperada.objects.create(
        tema=m.estudo.tema, empresa=m.cenario.x, sigla=sigla, nome=sigla, geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=numero, ordem_desenho=numero,
    )
    ItemRevisao.objects.create(revisao=m.revisao, camada=camada, versao=versao, estudo=m.estudo, empresa=m.cenario.x,
                               fazenda=m.cenario.f1, camada_esperada=ces)
    Feicao.objects.create(versao=versao, empresa=m.cenario.x, fazenda=m.cenario.f1, geometria=QUADRADO, valores={})


def test_excecao_de_camada_publicada_pela_pessoa_marca_mesma_pessoa(mundo):
    # Caminho feliz (decisão 21): a regra cita a camada MAT, que o admin publicou; o admin aceita a própria exceção.
    _camada_com_publicador(mundo, 'MAT', mundo.admin, 2)
    _regra(mundo, 'alerta_mat', 'alerta_de_regra', parametros={'atributo': 'matricula', 'camada': 'MAT'})
    _execucao(mundo)
    excecao = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, _resultado(mundo, 'alerta_mat').pk, 'Em conferência')
    assert excecao.mesma_pessoa_que_publicou is True


def test_excecao_de_camada_de_outra_pessoa_nao_marca_mesma_pessoa(mundo):
    # Caminho infeliz e regressão (R12, decisão 21): o admin publicou MAT, mas a regra cita OUT, publicada pelo aprovador.
    # Antes da correção, a checagem olhava todos os itens da revisão e marcava True.
    _camada_com_publicador(mundo, 'MAT', mundo.admin, 2)
    _camada_com_publicador(mundo, 'OUT', mundo.aprovador, 3)
    _regra(mundo, 'alerta_out', 'alerta_de_regra', parametros={'atributo': 'matricula', 'camada': 'OUT'})
    _execucao(mundo)
    excecao = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, _resultado(mundo, 'alerta_out').pk, 'Outra camada')
    assert excecao.mesma_pessoa_que_publicou is False


def test_regra_sem_camada_com_camadas_de_pessoas_diferentes_nao_marca_mesma_pessoa(mundo):
    # Regra sem `camada` cobre TODAS as camadas da revisão. Admin publicou MAT, aprovador publicou OUT: não é a mesma pessoa
    # em todas, então False. Mutação `all` → `any` em catalogo/revisao.py faz este teste falhar (decisão 21).
    _camada_com_publicador(mundo, 'MAT', mundo.admin, 2)
    _camada_com_publicador(mundo, 'OUT', mundo.aprovador, 3)
    _regra(mundo, 'alerta_sem_camada', 'alerta_de_regra')
    _execucao(mundo)
    excecao = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, _resultado(mundo, 'alerta_sem_camada').pk, 'Todas')
    assert excecao.mesma_pessoa_que_publicou is False


def test_regra_sem_camada_com_todas_as_camadas_do_admin_marca_mesma_pessoa(mundo):
    # Controle do caso acima: as duas camadas publicadas pelo admin, então todas são dele → True.
    _camada_com_publicador(mundo, 'MAT', mundo.admin, 2)
    _camada_com_publicador(mundo, 'OUT', mundo.admin, 3)
    _regra(mundo, 'alerta_sem_camada', 'alerta_de_regra')
    _execucao(mundo)
    excecao = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, _resultado(mundo, 'alerta_sem_camada').pk, 'Todas')
    assert excecao.mesma_pessoa_que_publicou is True


def test_camada_que_a_regra_cita_ausente_na_revisao_nao_marca_mesma_pessoa(mundo):
    # Caminho ausente: a sigla citada não existe na revisão. Não é determinável, então não se afirma True.
    _camada_com_publicador(mundo, 'MAT', mundo.admin, 2)
    _regra(mundo, 'alerta_ausente', 'alerta_de_regra', parametros={'atributo': 'matricula', 'camada': 'NAO_EXISTE'})
    _execucao(mundo)
    resultado = _resultado(mundo, 'alerta_ausente')
    assert modulo_revisao._itens_da_excecao(mundo.revisao, resultado) == []
    excecao = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, 'Sigla ausente')
    assert excecao.mesma_pessoa_que_publicou is False


# ---------------------------------------------------------------- hash da entrada (R13, ALTO-2)


def test_hash_visto_diferente_do_atual_recusa_tornar_vigente(mundo):
    _regra(mundo, 'info_matricula', 'informacao')
    with pytest.raises(RecusaRevisao) as erro:
        _vigente(mundo, entrada_hash_vista=HASH_QUALQUER)
    assert erro.value.codigo == 'execucao'
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'em_analise'


def test_execucao_antiga_recusa_excecao_depois_de_editar_a_entrada(mundo):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    resultado = _resultado(mundo, 'alerta_matricula')
    Feicao.objects.filter(pk=mundo.feicao.pk).update(valores={'matricula': '42'})  # entrada mudou depois da execução
    with pytest.raises(RecusaRevisao, match='execução desatualizada'):
        modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, 'Depois da edição')
    assert not ExcecaoRegra.objects.exists()


# ---------------------------------------------------------------- justificativa (R10, AGENTS §Código)


@pytest.mark.parametrize('bruta', ['', '   ', '<>', '\x00\x01', 'x' * 2001, 42])
def test_justificativa_invalida_e_recusada(mundo, bruta):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    resultado = _resultado(mundo, 'alerta_matricula')
    with pytest.raises(RecusaRevisao):
        modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, bruta)
    assert not ExcecaoRegra.objects.exists()


def test_justificativa_com_html_e_gravada_sem_marcacao(mundo):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    excecao = modulo_revisao.registrar_excecao(
        mundo.admin, mundo.revisao, _resultado(mundo, 'alerta_matricula').pk, '<script>aceito</script>')
    excecao.refresh_from_db()
    assert '<' not in excecao.justificativa
    assert '>' not in excecao.justificativa
    assert 'aceito' in excecao.justificativa


# ---------------------------------------------------------------- severidade por base (T05.4, C4)


def test_curador_sem_aprovacao_nao_aceita_erro_grave(mundo):
    # Negativo: sem `tornar_revisao_vigente` na fazenda a exceção nem chega à checagem de erro grave (PermissionDenied).
    _regra(mundo, 'erro_matricula', 'erro_grave')
    _execucao(mundo)
    resultado = _resultado(mundo, 'erro_matricula')
    with pytest.raises(PermissionDenied):
        modulo_revisao.registrar_excecao(mundo.curador, mundo.revisao, resultado.pk, 'Tentativa')
    assert not ExcecaoRegra.objects.exists()


@pytest.mark.parametrize('mundo', ESCOPOS_DA_APROVACAO, indirect=True)
def test_perfil_de_aprovacao_aceita_erro_grave_na_fazenda(mundo):
    # Positivo (decisão do mantenedor, 2026-12-10): o perfil de aprovação decide o erro grave da fazenda da revisão.
    _regra(mundo, 'erro_matricula', 'erro_grave')
    _execucao(mundo)
    excecao = modulo_revisao.registrar_excecao(
        mundo.aprovador, mundo.revisao, _resultado(mundo, 'erro_matricula').pk, 'Erro aceito pela aprovação')
    assert excecao.resultado.severidade == 'erro_grave'


@pytest.mark.parametrize('mundo', ESCOPOS_DA_APROVACAO, indirect=True)
def test_perfil_de_aprovacao_aceita_alerta(mundo):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    excecao = modulo_revisao.registrar_excecao(
        mundo.aprovador, mundo.revisao, _resultado(mundo, 'alerta_matricula').pk, 'Alerta aceito pela aprovação')
    assert excecao.pk is not None


def test_base_administrador_aceita_erro_grave_e_o_erro_sai_do_bloqueio(mundo):
    _regra(mundo, 'erro_matricula', 'erro_grave')
    _execucao(mundo)
    modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, _resultado(mundo, 'erro_matricula').pk, 'Erro aceito')
    _vigente(mundo)
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'vigente'


def test_usuario_sem_acao_de_vigencia_nao_registra_excecao(mundo):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    resultado = _resultado(mundo, 'alerta_matricula')
    with pytest.raises(PermissionDenied):
        modulo_revisao.registrar_excecao(mundo.usuario, mundo.revisao, resultado.pk, 'Sem ação')
    assert not ExcecaoRegra.objects.exists()


def test_resultado_de_outra_revisao_e_recusado(mundo):
    # Negativo (CodeRabbit R15): resultado real de OUTRA revisão da mesma empresa, tentado na revisão alvo sem chave.
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    outra = RevisaoEstudo.objects.create(
        empresa=mundo.x, fazenda=mundo.cenario.f1, estudo=mundo.revisao.estudo, numero=2, criada_por=mundo.admin,
        estado='arquivada', decidida_por=mundo.admin, decidida_em=timezone.now(), justificativa='Motivo sintético',
    )
    execucao_outra = ExecucaoValidacao.objects.create(
        empresa=mundo.x, fazenda=mundo.cenario.f1, alvo_revisao=outra, entrada_hash='a' * 64, versao_regras=1,
    )
    resultado_outro = ResultadoRegra.objects.create(
        empresa=mundo.x, execucao=execucao_outra, regra=Regra.objects.get(codigo='alerta_matricula'), alvo_revisao=outra,
        severidade='alerta_de_regra', estado='nao_verificado', motivo='sintético',
    )
    with pytest.raises(RecusaRevisao, match='não encontrado nesta revisão'):
        modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado_outro.pk, 'Resultado de outra revisão')
    assert not ExcecaoRegra.objects.exists()


def test_informacao_nao_pede_excecao(mundo):
    _regra(mundo, 'info_matricula', 'informacao')
    _execucao(mundo)
    resultado = _resultado(mundo, 'info_matricula')
    with pytest.raises(RecusaRevisao, match='só alerta ou erro grave'):
        modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, 'Sem efeito')


# ---------------------------------------------------------------- reenvio e desempate (T2.9)


def test_chave_de_outra_revisao_da_mesma_empresa_recusa_sem_devolver_a_excecao(mundo):
    # Regressão (CodeRabbit): a chave é única por empresa, mas o reenvio só devolve a exceção da mesma revisão. Outra revisão
    # recebe recusa, sem que a exceção alheia apareça.
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    chave = uuid.uuid4()
    excecao = modulo_revisao.registrar_excecao(
        mundo.admin, mundo.revisao, _resultado(mundo, 'alerta_matricula').pk, 'Primeira', chave_envio=chave)
    outra = RevisaoEstudo.objects.create(
        empresa=mundo.x, fazenda=mundo.cenario.f1, estudo=mundo.revisao.estudo, numero=2, criada_por=mundo.admin,
        estado='arquivada', decidida_por=mundo.admin, decidida_em=timezone.now(), justificativa='Motivo sintético',
    )
    with pytest.raises(RecusaRevisao, match='outra revisão'):
        modulo_revisao.registrar_excecao(mundo.admin, outra, 999_999_999, 'Outra', chave_envio=chave)
    assert ExcecaoRegra.objects.count() == 1
    reenvio = modulo_revisao.registrar_excecao(
        mundo.admin, mundo.revisao, _resultado(mundo, 'alerta_matricula').pk, 'Reenvio', chave_envio=chave)
    assert reenvio.pk == excecao.pk  # mesma revisão: devolve a gravada


def test_reenvio_da_mesma_chave_devolve_a_mesma_excecao(mundo):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    resultado = _resultado(mundo, 'alerta_matricula')
    chave = '0f5b8b2e-4a6e-4c3e-9a1b-2d3c4e5f6a7b'
    primeira = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, 'Primeiro envio', chave_envio=chave)
    repetida = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, 'Primeiro envio', chave_envio=chave)
    assert repetida.pk == primeira.pk
    assert ExcecaoRegra.objects.count() == 1


def test_outra_chave_para_o_mesmo_resultado_devolve_a_excecao_existente(mundo):
    # Duas chaves distintas no reenvio: a nova não acha exceção, e o resultado já aceito devolve a gravada (uma linha só).
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    resultado = _resultado(mundo, 'alerta_matricula')
    primeira = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, 'Primeira',
                                                chave_envio='11111111-1111-4111-8111-111111111111')
    segunda = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, 'Segunda',
                                               chave_envio='22222222-2222-4222-8222-222222222222')
    assert segunda.pk == primeira.pk
    assert ExcecaoRegra.objects.count() == 1


def test_mesmo_resultado_sem_chave_de_envio_devolve_a_excecao_existente(mundo):
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    resultado = _resultado(mundo, 'alerta_matricula')
    primeira = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, 'Primeira')
    segunda = modulo_revisao.registrar_excecao(mundo.admin, mundo.revisao, resultado.pk, 'Segunda', chave_envio=None)
    assert segunda.pk == primeira.pk
    assert ExcecaoRegra.objects.count() == 1


def test_desempate_da_lista_segue_o_codigo_da_regra_nao_a_ordem_de_cadastro(mundo):
    _regra(mundo, 'b_matricula', 'alerta_de_regra')  # cadastrada primeiro
    _regra(mundo, 'a_matricula', 'alerta_de_regra')
    _execucao(mundo)
    codigos = [r.regra.codigo for r in motor.resultados_bloqueantes(_execucao(mundo))]
    assert codigos == ['a_matricula', 'b_matricula']


# ---------------------------------------------------------------- grants e RLS da tabela nova (C6, R44)


def _privilegios_da_tabela(tabela):
    with connection.cursor() as consulta:
        consulta.execute(
            'SELECT privilege_type FROM information_schema.role_table_grants WHERE table_name = %s AND grantee = %s',
            [tabela, settings.DATABASES['app']['USER']],
        )
        return {linha[0] for linha in consulta.fetchall()}


def test_excecao_tem_so_select_e_insert_para_o_papel_app_e_rls_ligada():
    assert _privilegios_da_tabela(migracao.TABELA_EXCECAO) == {'SELECT', 'INSERT'}
    assert 'DELETE' not in _privilegios_da_tabela(migracao.TABELA_EXCECAO)
    with connection.cursor() as consulta:
        consulta.execute("SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('catalogo_excecao_regra')")
        assert consulta.fetchone() == (True,)


# ---------------------------------------------------------------- concorrência (T2.9): threads com conexões próprias


def test_duas_decisoes_de_vigencia_simultaneas_so_uma_vence(mundo, monkeypatch):
    """A primeira decisão trava a revisão e pausa antes de substituir a vigente. A segunda espera a trava do estudo e,
    quando a primeira commita, recusa porque a revisão já não está em análise. Sem a trava, a segunda gravaria por cima."""
    _regra(mundo, 'info_matricula', 'informacao')
    gate_original = modulo_revisao._substituir_vigente
    dentro = threading.Event()
    liberar = threading.Event()

    def pausar(estudo, agora):
        dentro.set()
        liberar.wait(timeout=30)
        return gate_original(estudo, agora)

    monkeypatch.setattr(modulo_revisao, '_substituir_vigente', pausar)
    resultado = {}

    def decidir(nome, pessoa):
        try:
            resultado[nome] = _vigente(mundo, pessoa)
        except Exception as erro:  # o erro aparece na asserção, não some na thread
            resultado[nome] = erro
        finally:
            connection.close()

    primeira = threading.Thread(target=decidir, args=('primeira', mundo.admin))
    primeira.start()
    segunda = None
    try:
        assert dentro.wait(timeout=30)
        segunda = threading.Thread(target=decidir, args=('segunda', mundo.admin))
        segunda.start()
    finally:
        liberar.set()
        primeira.join(timeout=60)
        if segunda is not None:
            segunda.join(timeout=60)
    venceu = [v for v in resultado.values() if not isinstance(v, Exception)]
    perdeu = [v for v in resultado.values() if isinstance(v, RecusaRevisao)]
    assert len(venceu) == 1, resultado
    assert len(perdeu) == 1, resultado
    assert 'não está em análise' in str(perdeu[0])


def test_reenvio_simultaneo_da_mesma_chave_grava_uma_excecao(mundo, monkeypatch):
    """Duas threads com a mesma chave: a primeira pausa antes da auditoria, com a revisão travada. A segunda espera a trava
    e, depois do commit da primeira, devolve a exceção gravada. Resultado: uma linha, o mesmo id nas duas respostas."""
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    resultado_id = _resultado(mundo, 'alerta_matricula').pk
    auditar_original = modulo_revisao.auditar
    dentro = threading.Event()
    liberar = threading.Event()

    def auditar_com_pausa(*argumentos, **campos):
        dentro.set()
        liberar.wait(timeout=30)
        return auditar_original(*argumentos, **campos)

    monkeypatch.setattr(modulo_revisao, 'auditar', auditar_com_pausa)
    chave = '7d3c2b1a-0000-4000-8000-000000000001'
    respostas = {}

    def registrar(nome):
        try:
            respostas[nome] = modulo_revisao.registrar_excecao(
                mundo.admin, mundo.revisao, resultado_id, 'Envio concorrente', chave_envio=chave)
        except Exception as erro:
            respostas[nome] = erro
        finally:
            connection.close()

    primeira = threading.Thread(target=registrar, args=('primeira',))
    primeira.start()
    segunda = None
    try:
        assert dentro.wait(timeout=30)
        segunda = threading.Thread(target=registrar, args=('segunda',))
        segunda.start()
    finally:
        liberar.set()
        primeira.join(timeout=60)
        if segunda is not None:
            segunda.join(timeout=60)
    assert not any(isinstance(v, Exception) for v in respostas.values()), respostas
    assert respostas['primeira'].pk == respostas['segunda'].pk
    assert ExcecaoRegra.objects.filter(chave_envio=chave).count() == 1


# ---------------------------------------------------------------- publicação com erro grave (R10, T2.8; decisão do mantenedor)

METADADOS = {'nome': 'Camada de exceções', 'tema': 'Solo', 'origem': 'Levantamento sintético'}
PONTOS = geojson([
    {'type': 'Feature', 'properties': {'valor': 0}, 'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]}},
    {'type': 'Feature', 'properties': {'valor': 1}, 'geometry': {'type': 'Point', 'coordinates': [-48.29, -10.69]}},
])


@pytest.fixture
def camadas_da_publicacao(settings, tmp_path):
    settings.CAMADAS_DIR = tmp_path / 'camadas'
    settings.CAMADAS_DIR.mkdir()
    return settings.CAMADAS_DIR


@pytest.fixture
def pub(request, camadas_da_publicacao, catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    """Envio sintético na F1, regra de erro grave que a publicação não atende (sem o atributo `matricula`)."""
    m = SimpleNamespace(x=cenario.x, f1=cenario.f1, g1=cenario.g1)
    m.admin = fabrica_pessoa('Administradora de publicação')
    conceder_direto(m.admin, cenario.cargos_x['administrador'], cenario.x)
    m.curador = fabrica_pessoa('Curador de publicação com todas as ações menos a aprovação')
    conceder_direto(m.curador, _cargo_com_todas_as_acoes(cenario.x, 'curador', excluir=(APROVACAO,)), cenario.x)
    m.aprovador = fabrica_pessoa('Curador de publicação com aprovação cartográfica')
    escopo = getattr(request, 'param', 'empresa')
    conceder_direto(m.aprovador, _cargo_com_todas_as_acoes(cenario.x, 'curador'), _alvo_da_aprovacao(cenario, escopo))
    m.tema = Tema.objects.create(empresa=cenario.x, nome='Solo de exceções')
    m.estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=m.tema, nome='Estudo de publicação')
    Regra.objects.create(empresa=cenario.x, codigo='erro_matricula', versao=1, tipo='atributo',
                         parametros={'atributo': 'matricula'}, severidade='erro_grave')
    return m


def _envio(m, pessoa=None):
    return envios.criar_envio(pessoa or m.admin, m.f1, PONTOS)


def _hash_visto(m):
    """Hash das regras que a tela mostra antes de publicar: o da revisão em análise (ou o da que a publicação abriria)."""
    revisao = revisao_em_analise(m.estudo) or abrir_em_analise(m.estudo, m.admin)
    return motor.hash_da_entrada_atual(m.admin, revisao)


def _publicar(m, envio, pessoa=None, justificativa_excecao=publicacao.AUSENTE, entrada_hash_vista=None,
              chave_excecao=None, erros_vistos=None, **kwargs):
    # Com justificativa, a tela manda o hash visto (achado CodeRabbit 3); `entrada_hash_vista=publicacao.AUSENTE` testa a
    # recusa sem ele. Sem justificativa, o hash não entra. `erros_vistos` (None = não enviado) são as linhas de erro grave
    # que a tela recebeu na recusa anterior; só são passadas ao serviço quando o teste as envia.
    if entrada_hash_vista is None:
        entrada_hash_vista = _hash_visto(m) if justificativa_excecao is not publicacao.AUSENTE else publicacao.AUSENTE
    extra = {} if erros_vistos is None else {'erros_vistos': tuple(erros_vistos)}
    excecao = publicacao.ExcecaoDaPublicacao(justificativa_excecao, entrada_hash_vista, chave_excecao, **extra)
    return publicacao.publicar_envio(
        pessoa or m.admin, envio.pk, estudo_id=m.estudo.pk, metadados=dict(METADADOS), nos=[m.g1.pk, m.g1.pk],
        sistema_confirmado=True, excecao=excecao, **kwargs)


def _erros_da_tela(m, envio, pessoa=None):
    """Linhas de erro grave que a tela recebe ao publicar sem exceção (a recusa, como o navegador a lê). A tela devolve
    essas mesmas linhas em `erros_vistos` ao pedir a exceção (R10)."""
    with pytest.raises(RecusaPublicacao) as recusa:
        _publicar(m, envio, pessoa=pessoa)
    return recusa.value.erros


def test_publicar_com_erro_grave_sem_excecao_recusa_e_mantem_o_envio(pub):
    envio = _envio(pub)
    with pytest.raises(RecusaPublicacao, match='erro_matricula: erro grave não atendido'):
        _publicar(pub, envio)
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()
    assert not ExcecaoRegra.objects.exists()


def test_lista_de_erros_da_recusa_repete_entre_tentativas(pub):
    # Base da lista `erros_vistos`: duas recusas seguidas devolvem a mesma linha, embora as feições do envio ganhem id novo a
    # cada tentativa desfeita. Por isso a lista é de linhas de texto, e não o hash pós-inclusão (que não se repete).
    envio = _envio(pub)
    primeira = _erros_da_tela(pub, envio)
    assert primeira and 'erro_matricula: erro grave não atendido' in primeira[0]
    assert _erros_da_tela(pub, envio) == primeira


def test_excecao_sem_erros_vistos_recusa_erro_grave_que_a_tela_nao_viu(pub):
    # Regressão (CodeRabbit Major, publicacao.py ~L352): o hash visto confere a entrada anterior à inclusão, mas o erro grave
    # é do próprio envio, que a tela nunca mostrou. Sem a lista vista, a exceção não cobre: recusa, sem gravar a exceção.
    envio = _envio(pub)
    with pytest.raises(RecusaPublicacao, match='não visto na tela'):
        _publicar(pub, envio, justificativa_excecao='Erro aceito sem ver')
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()


def test_excecao_com_lista_vista_diferente_recusa(pub):
    envio = _envio(pub)
    with pytest.raises(RecusaPublicacao, match='não visto na tela'):
        _publicar(pub, envio, justificativa_excecao='Lista antiga', erros_vistos=['regra outra: erro grave não atendido (x)'])
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()


def test_administrador_com_excecao_publica_e_liga_a_excecao_ao_resultado(pub):
    envio = _envio(pub)
    versao = _publicar(pub, envio, justificativa_excecao='Erro aceito na publicação', erros_vistos=_erros_da_tela(pub, envio))
    assert versao.pk is not None
    excecao = ExcecaoRegra.objects.get()
    assert excecao.resultado.regra.codigo == 'erro_matricula'
    assert excecao.mesma_pessoa_que_publicou is True  # quem publica aceita a própria exceção (decisão 21)
    assert not EnvioCamada.objects.filter(pk=envio.pk).exists()
    assert EventoAuditoria.objects.filter(acao='excecao_registrada', pessoa_id=pub.admin.pk).exists()
    evento = EventoAuditoria.objects.get(acao='excecao_registrada', pessoa_id=pub.admin.pk)
    assert evento.detalhes['resultado_id'] == excecao.resultado_id
    assert 'Erro aceito na publicação' not in str(evento.detalhes)  # justificativa fica na exceção, não no evento


@pytest.mark.parametrize('bruta', ['', '   ', '<>', 'x' * 2001])
def test_justificativa_invalida_na_publicacao_recusa_e_mantem_o_envio(pub, bruta):
    envio = _envio(pub)
    with pytest.raises(RecusaPublicacao):
        _publicar(pub, envio, justificativa_excecao=bruta, erros_vistos=_erros_da_tela(pub, envio))
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()
    assert not ExcecaoRegra.objects.exists()


def test_justificativa_com_html_e_gravada_sem_marcacao_na_publicacao(pub):
    envio = _envio(pub)
    _publicar(pub, envio, justificativa_excecao='<b>aceito</b> pela direção', erros_vistos=_erros_da_tela(pub, envio))
    texto = ExcecaoRegra.objects.get().justificativa
    assert '<' not in texto
    assert '>' not in texto
    assert 'aceito' in texto


@pytest.mark.parametrize('pub', ESCOPOS_DA_APROVACAO, indirect=True)
def test_perfil_de_aprovacao_publica_com_erro_grave_e_liga_a_excecao(pub):
    # Positivo (decisão do mantenedor, 2026-12-10): o perfil de aprovação da fazenda aceita o erro grave na publicação.
    envio = _envio(pub, pessoa=pub.aprovador)
    _publicar(pub, envio, pessoa=pub.aprovador, justificativa_excecao='Erro aceito pela aprovação',
              erros_vistos=_erros_da_tela(pub, envio, pessoa=pub.aprovador))
    excecao = ExcecaoRegra.objects.get()
    assert excecao.resultado.severidade == 'erro_grave'
    assert excecao.registrada_por_id == pub.aprovador.pk


def test_curador_sem_aprovacao_com_justificativa_recusa_erro_grave(pub):
    envio = _envio(pub, pessoa=pub.curador)
    with pytest.raises(RecusaPublicacao, match='erro grave não atendido'):
        _publicar(pub, envio, pessoa=pub.curador, justificativa_excecao='Tentativa da curadoria',
                  erros_vistos=_erros_da_tela(pub, envio, pessoa=pub.curador))
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()


def test_hash_visto_diferente_na_publicacao_recusa_com_excecao(pub):
    envio = _envio(pub)
    with pytest.raises(RecusaPublicacao, match='recarregue a página'):
        _publicar(pub, envio, justificativa_excecao='Com regras antigas', entrada_hash_vista=HASH_QUALQUER)
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()


def test_reenvio_da_mesma_chave_nao_duplica_a_excecao(pub):
    envio = _envio(pub)
    chave = '6e1f0c2a-1111-4222-8333-444455556666'
    vistos = _erros_da_tela(pub, envio)
    _publicar(pub, envio, justificativa_excecao='Primeiro envio', chave_excecao=chave, erros_vistos=vistos)
    excecao = ExcecaoRegra.objects.get()
    with pytest.raises(EnvioNaoEncontrado):  # o envio saiu na publicação: o reenvio não publica de novo
        _publicar(pub, envio, justificativa_excecao='Primeiro envio', chave_excecao=chave, erros_vistos=vistos)
    repetida = aceitar_erros_graves_da_publicacao(pub.admin, excecao.revisao, [excecao.resultado], 'Primeiro envio', chave)
    assert repetida[0].pk == excecao.pk
    assert ExcecaoRegra.objects.count() == 1


def test_chave_de_excecao_invalida_recusa_a_publicacao_e_nao_grava_excecao(pub):
    # CodeRabbit R12: `ValueError` ao ler a chave vira `RecusaRevisao` (publicação: `RecusaPublicacao`), com a justificativa
    # válida e o administrador autorizado. O envio fica, e nenhuma exceção é gravada.
    envio = _envio(pub)
    with pytest.raises(RecusaPublicacao, match='chave de envio inválida'):
        _publicar(pub, envio, justificativa_excecao='Aceito pela direção', chave_excecao='invalida',
                  erros_vistos=_erros_da_tela(pub, envio))
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()
    assert not ExcecaoRegra.objects.exists()


def test_sem_erro_grave_pendente_a_justificativa_e_ignorada(pub):
    Regra.objects.filter(codigo='erro_matricula').update(parametros={'atributo': 'valor'})  # a feição tem `valor`
    versao = _publicar(pub, _envio(pub), justificativa_excecao='Sem efeito')
    assert versao.pk is not None
    assert not ExcecaoRegra.objects.exists()


def test_justificativa_sem_hash_visto_recusa_antes_de_gravar_excecao(pub):
    # Achado CodeRabbit 3 (fail-closed): com justificativa, o hash visto é obrigatório. Ausente recusa, sem exceção gravada.
    envio = _envio(pub)
    with pytest.raises(RecusaPublicacao, match='recarregue a página'):
        _publicar(pub, envio, justificativa_excecao='Sem hash visto', entrada_hash_vista=publicacao.AUSENTE)
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()


def test_publicacao_sem_excecao_e_sem_hash_visto_passa(pub):
    # Controle do achado 3: sem justificativa, publicar segue aceito sem hash (a tela só manda o hash junto da exceção).
    Regra.objects.filter(codigo='erro_matricula').update(parametros={'atributo': 'valor'})
    versao = _publicar(pub, _envio(pub), entrada_hash_vista=publicacao.AUSENTE)
    assert versao.pk is not None
    assert not ExcecaoRegra.objects.exists()


# ---------------------------------------------------------------- presença de camada obrigatória (R3, decisão 13)


def _camada_esperada(m, sigla, obrigatoriedade):
    """Camada esperada sintética do tema do estudo (spec 014, R2)."""
    return CamadaEsperada.objects.create(
        tema=m.estudo.tema, empresa=m.x, sigla=sigla, nome=f'Camada {sigla}', geometrias=['poligono'],
        obrigatoriedade=obrigatoriedade, ordem_cadastro=1, ordem_desenho=1,
    )


def _regra_de_presenca(m):
    return _regra(m, 'presenca_obrigatorias', 'alerta_de_regra', tipo='presenca', parametros={})


def test_camada_obrigatoria_ausente_gera_alerta_e_a_aprovacao_registra_a_excecao(mundo):
    # PR 163, P1-a: o alerta de camada obrigatória ausente não bloqueia a aprovação; ela registra a exceção do alerta.
    _camada_esperada(mundo, 'APR', 'obrigatoria')
    _regra_de_presenca(mundo)
    _execucao(mundo)
    resultado = _resultado(mundo, 'presenca_obrigatorias')
    assert (resultado.estado, resultado.severidade) == ('nao_atendido', 'alerta_de_regra')
    assert 'APR' in resultado.motivo
    _vigente(mundo)
    assert ExcecaoRegra.objects.get(revisao=mundo.revisao).resultado.pk == resultado.pk


def test_camada_nao_marcada_ausente_nao_gera_alerta(mundo):
    _camada_esperada(mundo, 'OPC', 'opcional')
    _regra_de_presenca(mundo)
    _execucao(mundo)
    assert _resultado(mundo, 'presenca_obrigatorias').estado == 'atendido'
    _vigente(mundo)
    assert RevisaoEstudo.objects.get(pk=mundo.revisao.pk).estado == 'vigente'


def test_camada_obrigatoria_presente_na_revisao_fica_atendida(mundo):
    apr = _camada_esperada(mundo, 'APR', 'obrigatoria')
    ItemRevisao.objects.filter(revisao=mundo.revisao, camada=mundo.camada).update(camada_esperada=apr)
    _regra_de_presenca(mundo)
    _execucao(mundo)
    assert _resultado(mundo, 'presenca_obrigatorias').estado == 'atendido'


def test_camada_obrigatoria_arquivada_nao_gera_alerta(mundo):
    apr = _camada_esperada(mundo, 'APR', 'obrigatoria')
    CamadaEsperada.objects.filter(pk=apr.pk).update(
        arquivada_em=timezone.now(), arquivada_por=mundo.admin, arquivamento=uuid.uuid4())
    _regra_de_presenca(mundo)
    _execucao(mundo)
    assert _resultado(mundo, 'presenca_obrigatorias').estado == 'atendido'


def test_mudar_a_obrigatoriedade_muda_a_entrada_da_execucao(mundo):
    apr = _camada_esperada(mundo, 'APR', 'obrigatoria')
    _regra_de_presenca(mundo)
    execucao = _execucao(mundo)
    assert execucao is not None  # há regra avaliável nesta revisão
    antes = execucao.entrada_hash
    CamadaEsperada.objects.filter(pk=apr.pk).update(obrigatoriedade='opcional')
    assert motor.hash_da_entrada_atual(mundo.admin, mundo.revisao) != antes


def test_teto_de_feicoes_excedido_nao_esconde_camada_obrigatoria_ausente(mundo, settings):
    # Teto negativo: `count > -1` é sempre verdadeiro, então o teto está excedido sem depender das feições do fixture.
    settings.REGRAS_TETO_FEICOES = -1
    _camada_esperada(mundo, 'APR', 'obrigatoria')
    _regra_de_presenca(mundo)
    _execucao(mundo)
    resultado = _resultado(mundo, 'presenca_obrigatorias')
    assert resultado.estado == 'nao_atendido'
    assert 'transitorio' not in resultado.detalhe  # falha de camada não é teto de execução: reaproveitável
    assert 'APR' in resultado.motivo


def test_teto_de_feicoes_excedido_com_camada_opcional_ausente_fica_atendido(mundo, settings):
    settings.REGRAS_TETO_FEICOES = -1
    _camada_esperada(mundo, 'OPC', 'opcional')
    _regra_de_presenca(mundo)
    _execucao(mundo)
    assert _resultado(mundo, 'presenca_obrigatorias').estado == 'atendido'


def test_teto_de_feicoes_excedido_segue_transitorio_para_regra_que_le_feicao(mundo, settings):
    # Controle: a regra de atributo continua dependendo das feições; com o teto excedido ela não é avaliada (transitória).
    settings.REGRAS_TETO_FEICOES = -1
    _regra(mundo, 'atr_mat', 'alerta_de_regra', tipo='atributo', parametros={'atributo': 'matricula'})
    _execucao(mundo)
    resultado = _resultado(mundo, 'atr_mat')
    assert resultado.estado == 'nao_verificado'
    assert resultado.detalhe.get('transitorio') is True


@pytest.mark.django_db(transaction=True)
def test_corrida_de_chave_entre_estudos_distintos_grava_uma_e_recusa_a_outra(mundo, monkeypatch):
    # CodeRabbit R14: duas revisões em análise de estudos distintos da mesma empresa, mesma chave de envio, no mesmo instante.
    # As duas passam da checagem de chave antes de qualquer gravação; uma grava, a outra recebe colisão e é recusada
    # (outra revisão), sem devolver a exceção alheia nem derrubar o processo.
    _regra(mundo, 'alerta_matricula', 'alerta_de_regra')
    _execucao(mundo)
    resultado_1 = _resultado(mundo, 'alerta_matricula')
    estudo_2 = Estudo.objects.create(empresa=mundo.x, fazenda=mundo.cenario.f1, tema=mundo.estudo.tema, nome='Estudo dois')
    revisao_2 = RevisaoEstudo.objects.create(empresa=mundo.x, fazenda=mundo.cenario.f1, estudo=estudo_2, numero=1,
                                             criada_por=mundo.admin, estado='em_analise')
    motor.execucao_vigente(mundo.admin, revisao_2)
    resultado_2 = ResultadoRegra.objects.get(execucao__alvo_revisao=revisao_2, regra__codigo='alerta_matricula')

    original = modulo_revisao._criar_excecao
    chegaram = threading.Event()
    liberar = threading.Event()
    entradas = {'n': 0}
    trava = threading.Lock()

    def pausar(*args, **kwargs):
        with trava:
            entradas['n'] += 1
            if entradas['n'] == 2:
                chegaram.set()
        liberar.wait(timeout=30)
        return original(*args, **kwargs)

    monkeypatch.setattr(modulo_revisao, '_criar_excecao', pausar)
    chave = uuid.uuid4()
    resultado = {}

    def registrar(nome, revisao, resultado_pk, texto):
        try:
            resultado[nome] = modulo_revisao.registrar_excecao(mundo.admin, revisao, resultado_pk, texto, chave_envio=chave)
        except Exception as erro:  # o erro aparece na asserção, não some na thread
            resultado[nome] = erro
        finally:
            connection.close()

    primeira = threading.Thread(target=registrar, args=('primeira', mundo.revisao, resultado_1.pk, 'Primeira'))
    segunda = threading.Thread(target=registrar, args=('segunda', revisao_2, resultado_2.pk, 'Segunda'))
    primeira.start()
    segunda.start()
    try:
        assert chegaram.wait(timeout=30)
    finally:
        liberar.set()
        primeira.join(timeout=60)
        segunda.join(timeout=60)
    gravadas = [v for v in resultado.values() if isinstance(v, ExcecaoRegra)]
    recusadas = [v for v in resultado.values() if isinstance(v, RecusaRevisao)]
    assert len(gravadas) == 1, resultado
    assert len(recusadas) == 1, resultado
    assert ExcecaoRegra.objects.filter(chave_envio=chave).count() == 1


# ---------------------------------------------------------------- leitura de cruzamento incompleta (achados CodeRabbit 7 e 8)

def _regra_entre_matriculas(m):
    return Regra.objects.create(empresa=m.x, codigo='uni_entre', versao=1, tipo='unicidade',
                                parametros={'entre_matriculas': True, 'camada': 'MAT'}, severidade='alerta_de_regra')


def test_leitura_de_cruzamento_incompleta_recusa_a_publicacao_com_ou_sem_excecao(pub, settings):
    # Teto de tempo zero: o cruzamento não termina e a leitura fica incompleta. Publicar recusa mesmo com justificativa da
    # base administrador (a exceção não cobre o que não foi lido), sem gravar exceção e sem tirar o envio.
    # `settings` (pytest-django) cria e desfaz REGRAS_TETO_SEGUNDOS: o motor lê com getattr, o setting não existe por padrão.
    _regra_entre_matriculas(pub)
    settings.REGRAS_TETO_SEGUNDOS = 0
    envio = _envio(pub)
    with pytest.raises(RecusaPublicacao, match='cruzamento com outras matrículas não terminou'):
        _publicar(pub, envio, justificativa_excecao='Aceito pela direção')
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()


def test_leitura_de_cruzamento_incompleta_recusa_registrar_excecao_do_resultado(pub, settings):
    _regra_entre_matriculas(pub)
    settings.REGRAS_TETO_SEGUNDOS = 0
    revisao = modulo_revisao.revisao_em_analise(pub.estudo) or modulo_revisao.abrir_em_analise(pub.estudo, pub.admin)
    execucao = motor.execucao_vigente(pub.admin, revisao)
    resultado = ResultadoRegra.objects.get(execucao=execucao, regra__codigo='uni_entre')
    with pytest.raises(RecusaRevisao, match='cruzamento com outras matrículas não terminou'):
        modulo_revisao.registrar_excecao(pub.admin, revisao, resultado.pk, 'Aceito pela direção')
    assert not ExcecaoRegra.objects.exists()


def test_publicacao_toma_a_trava_da_empresa_antes_de_ler_cruzamentos(pub, monkeypatch):
    # Achado CodeRabbit 8: a publicação com exceção lê cruzamentos (hash e execução), então pega a mesma trava de
    # `tornar_vigente`, uma vez por empresa. Mutação: sem a chamada, a lista fica vazia e o teste falha.
    Regra.objects.filter(codigo='erro_matricula').update(parametros={'atributo': 'valor'})
    chamadas = []
    trava = modulo_revisao._serializar_aprovacoes_da_empresa

    def registrar_trava(empresa_id):
        chamadas.append(empresa_id)
        trava(empresa_id)

    monkeypatch.setattr(modulo_revisao, '_serializar_aprovacoes_da_empresa', registrar_trava)
    _publicar(pub, _envio(pub))
    assert chamadas == [pub.x.pk]
