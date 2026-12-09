"""Auditoria fail-closed (017 R42, ALTO-7; A29). Dado sintético: o valor "R$ 10" é texto de teste, não dado de cliente.

Ação sem entrada em `CAMPOS_PERMITIDOS` grava detalhe vazio; ação com entrada grava só as chaves listadas. Antes da 017 a
ação sem entrada gravava o que o chamador passava (`comum/auditoria.py:96`), e um valor restrito ia para o banco.
"""

import pytest

from comum.auditoria import ACOES, CAMPOS_PERMITIDOS, auditar
from comum.models import EventoAuditoria

pytestmark = pytest.mark.django_db

ACOES_R42 = [
    'esquema_alterado', 'regra_alterada', 'validacao_executada', 'excecao_registrada', 'quadro_alterado',
    'certificacao_registrada', 'cruzamento_executado', 'atributo_proposto', 'atributo_validado', 'atributo_recusado',
    'lote_proposto', 'lote_decidido', 'mapeamento_salvo', 'restricao_alterada', 'rotulo_alterado',
    'data_referencia_alterada',
]


def test_acoes_do_r42_estao_em_acoes_e_em_campos_permitidos():
    assert set(ACOES_R42) <= ACOES
    assert set(ACOES_R42) <= set(CAMPOS_PERMITIDOS)


def test_acao_sem_entrada_em_campos_grava_detalhe_vazio(cenario, plataforma):
    # Caminho infeliz: `fazenda_criada` não tem entrada em CAMPOS_PERMITIDOS. Com o fail-open, o valor sairia no banco.
    assert 'fazenda_criada' not in CAMPOS_PERMITIDOS
    evento = auditar('fazenda_criada', plataforma, cenario.f1, cenario.x.pk, {'nome': 'F1', 'valor': 'R$ 10'})
    evento.refresh_from_db()
    assert evento.detalhes == {}


def test_acao_com_entrada_grava_so_as_chaves_listadas(cenario, plataforma):
    # Caminho feliz: a chave listada passa; a chave de valor, que não está na lista, sai.
    evento = auditar(
        'atributo_validado', plataforma, None, cenario.x.pk,
        {'feicao_id': 7, 'atributo_id': 3, 'versao': 2, 'valor': 'R$ 10'},
    )
    evento.refresh_from_db()
    assert evento.detalhes == {'feicao_id': 7, 'atributo_id': 3, 'versao': 2}


@pytest.mark.parametrize('acao', ACOES_R42)
def test_nenhuma_acao_do_r42_grava_valor_restrito(cenario, plataforma, acao):
    # A29: valor restrito no detalhe nunca sai no evento, em nenhuma ação da 017.
    evento = auditar(acao, plataforma, None, cenario.x.pk, {'valor': 'valor restrito', 'contagem': 3})
    evento.refresh_from_db()
    assert 'valor' not in evento.detalhes
    assert 'valor restrito' not in str(evento.detalhes)


def test_detalhe_ausente_ou_vazio_grava_vazio(cenario, plataforma):
    # Caminho infeliz: sem detalhe (None e dicionário vazio) o evento grava {}, sem erro.
    assert auditar('atributo_validado', plataforma, None, cenario.x.pk, None).detalhes == {}
    assert auditar('atributo_validado', plataforma, None, cenario.x.pk, {}).detalhes == {}


def test_acao_fora_de_acoes_continua_recusada(cenario, plataforma):
    with pytest.raises(ValueError, match='desconhecida'):
        auditar('acao_inventada', plataforma, None, cenario.x.pk, {'valor': 'x'})
    assert EventoAuditoria.objects.filter(acao='acao_inventada').count() == 0
