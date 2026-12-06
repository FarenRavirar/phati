"""Serviço de anexos: data-base local da validade (America/Sao_Paulo) e trava da revisão ao desarquivar (016, achados 1 e 2).

Dado sintético. Cada caso tem o feliz e o que segue negado; o teste de trava confere a consulta `FOR UPDATE` na revisão,
que some se a trava for removida.
"""

from datetime import date, datetime, timezone as fuso

import pytest
from django.core.exceptions import PermissionDenied
from django.db import connection
from django.test.utils import CaptureQueriesContext

from catalogo import documentos
from catalogo.models import CategoriaDocumento, Estudo, RevisaoEstudo, Tema
from catalogo.testes.suporte_anexos import ArmazenamentoEmMemoria
from permissao.models import Cargo, CargoPermissao, CategoriaDado

pytestmark = pytest.mark.django_db

PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40
AGORA = datetime(2026, 12, 5, 12, 0, tzinfo=fuso.utc)


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def base(cenario, fabrica_pessoa, conceder_direto):
    """Categoria de documento com validade usual de 30 dias; técnico (sem definir validade) e administrador da empresa."""
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=30)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')
    # Cargo sem `definir_validade_documento`: a validade é a usual da categoria, imposta pelo servidor.
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Envia sem validade', base='tecnico', de_base=False)
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in ('ver', 'subir_documento'))
    sem_validade = fabrica_pessoa('Envia sem validade')
    conceder_direto(sem_validade, cargo, cenario.x, categorias=(dado,))
    admin = fabrica_pessoa('Administrador sintético')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    return {'categoria': categoria, 'dado': dado, 'estudo': estudo, 'tecnico': sem_validade, 'admin': admin,
            'cenario': cenario}


# --- 1. Data-base local da validade ---------------------------------------------------------------------------------------


@pytest.mark.parametrize(('agora_utc', 'validade_esperada'), [
    # 22h de 05/12 em São Paulo já é 01h de 06/12 em UTC: a validade segue o dia local (05/12 + 30).
    (datetime(2026, 12, 6, 1, 0, tzinfo=fuso.utc), date(2027, 1, 4)),
    # 23h de 04/12 em São Paulo ainda é 02h de 05/12 em UTC: a validade segue o dia local (04/12 + 30).
    (datetime(2026, 12, 5, 2, 0, tzinfo=fuso.utc), date(2027, 1, 3)),
])
def test_validade_usual_segue_a_data_local_do_envio(base, arm, cenario, agora_utc, validade_esperada):
    documento = documentos.enviar_documento(
        base['tecnico'], cenario.f1, PDF, 'laudo.pdf', base['categoria'], base['dado'], agora=agora_utc)
    documento.refresh_from_db()
    assert documento.validade_em == validade_esperada


def test_validade_sem_validade_usual_fica_nula_mesmo_com_data_local(base, arm, cenario):
    """Negativo: categoria sem validade usual não ganha data, em nenhum fuso (não informado, nunca zero)."""
    CategoriaDocumento.objects.filter(pk=base['categoria'].pk).update(validade_usual_dias=None)
    base['categoria'].refresh_from_db()
    documento = documentos.enviar_documento(
        base['tecnico'], cenario.f1, PDF, 'laudo.pdf', base['categoria'], base['dado'],
        agora=datetime(2026, 12, 6, 1, 0, tzinfo=fuso.utc))
    documento.refresh_from_db()
    assert documento.validade_em is None


# --- 2. Trava da revisão ao desarquivar -----------------------------------------------------------------------------------


@pytest.fixture
def documento_em_revisao(base, arm, cenario):
    revisao = RevisaoEstudo.objects.create(
        empresa=cenario.x, fazenda=cenario.f1, estudo=base['estudo'], numero=1, criada_por=base['admin'])
    documento = documentos.enviar_documento(
        base['admin'], cenario.f1, PDF, 'laudo.pdf', base['categoria'], base['dado'], revisao=revisao, agora=AGORA)
    documentos.arquivar_documento(base['admin'], documento, agora=AGORA)
    return documento, revisao


def test_desarquivar_trava_a_revisao_antes_de_checar_a_visibilidade(base, documento_em_revisao):
    documento, _ = documento_em_revisao
    with CaptureQueriesContext(connection) as consultas:
        restaurado = documentos.desarquivar_documento(base['admin'], documento)
    # A trava da revisão é a consulta de `catalogo_revisao_estudo` que termina em `FOR UPDATE` puro. A consulta do documento
    # também junta a revisão, mas trava só `OF "catalogo_documento"`: por isso o filtro é esse, e não só a presença do texto.
    travas = [q['sql'] for q in consultas.captured_queries
              if q['sql'].rstrip().endswith('FOR UPDATE') and 'FROM "catalogo_revisao_estudo"' in q['sql']]
    assert travas, 'desarquivar tem de travar a revisão (select_for_update), como em `_ativar_documento`'
    assert restaurado.estado == 'ativo'


def test_desarquivar_em_revisao_sem_ver_revisao_em_analise_negado_e_mantem_arquivado(base, documento_em_revisao):
    """Negativo: quem tem `subir_documento` mas não `ver_revisao_em_analise` não escreve numa revisão em análise. Nega, e o
    anexo segue arquivado (a trava não muda a decisão de visibilidade)."""
    documento, _ = documento_em_revisao
    with pytest.raises(PermissionDenied):
        documentos.desarquivar_documento(base['tecnico'], documento)
    documento.refresh_from_db()
    assert documento.estado == 'arquivado'
