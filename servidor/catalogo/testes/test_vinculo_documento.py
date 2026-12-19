"""Vínculo de anexo a feição e saldo de AEF (spec 017, fase 3; R20, R21, R22; T3.1 a T3.5).

Caminho feliz e infeliz: documento de outra fazenda recusado pelo banco, feição de outra fazenda, vínculo repetido, pessoa sem
permissão no anexo (inclusive por URL direta), AEF vencida, validade ausente ou inválida, data de referência ausente e camadas
com datas divergentes. Dado só sintético (polígonos e nomes de fábrica, link de exemplo sem arquivo real).
"""

from datetime import date
from types import SimpleNamespace

import pytest
from django.core.exceptions import PermissionDenied
from django.db import IntegrityError, transaction

from catalogo import documentos
from catalogo.models import CategoriaDocumento, Documento, Feicao, VinculoDocumentoFeicao
from catalogo.regras import ROTULO_AEF_VENCIDA, executar_regras, saldo_aef_disponivel
from catalogo.testes.test_regras_acervo import _camada, _poligono, _regra, _resultado, _revisao, mundo  # noqa: F401 (fixture)
from permissao.models import CategoriaDado

pytestmark = pytest.mark.django_db

LINK = 'https://drive.google.com/file/d/ID_SINTETICO/view'
REFERENCIA = date(2026, 12, 1)


@pytest.fixture
def base(mundo, fabrica_pessoa, conceder_direto):
    """Categoria de documento e de dado, uma pessoa com baixar na categoria e uma feição de AEF na F1 (validade 2026-11-30)."""
    cenario = mundo.cenario
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=30)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    versao = _camada(mundo, 'AEF', [(_poligono(0, 0, 1, 1), {'validade': '2026-11-30'})])
    return SimpleNamespace(
        mundo=mundo, cenario=cenario, categoria=categoria, dado=dado,
        feicao=Feicao.objects.get(versao=versao), pessoa=fabrica_pessoa('Quem lê o anexo'),
        conceder_direto=conceder_direto,
    )


def _documento(base, fazenda=None, **campos):
    """Anexo de link ativo (sem arquivo, sem provedor). Cada teste troca só o campo que quer testar."""
    dados = {
        'empresa': base.cenario.x, 'fazenda': fazenda or base.cenario.f1, 'categoria_documento': base.categoria,
        'categoria_dado': base.dado, 'origem': 'link_drive', 'link_url': LINK, 'nome_exibicao': 'Laudo sintético',
        'tamanho_bytes': None, 'estado': 'ativo', 'criado_por': base.pessoa,
    }
    dados.update(campos)
    return Documento.objects.create(**dados)


def _vinculo(base, documento, feicao=None, fazenda=None):
    return VinculoDocumentoFeicao.objects.create(
        empresa=base.cenario.x, fazenda=fazenda or base.cenario.f1, documento=documento, feicao=feicao or base.feicao,
    )


def _com_permissao(base, com_categoria=True):
    """Pessoa com o cargo técnico de fábrica na empresa X; `com_categoria` concede a categoria de dado do anexo."""
    pessoa = base.pessoa
    base.conceder_direto(pessoa, base.cenario.cargos_x['tecnico'], base.cenario.x,
                         categorias=(base.dado,) if com_categoria else ())
    return pessoa


# --- T3.1: vínculo com FK composta (caminho feliz e infeliz no banco) --------------------------------------------------


def test_vinculo_da_mesma_fazenda_e_gravado(base):
    vinculo = _vinculo(base, _documento(base))
    vinculo.refresh_from_db()
    assert vinculo.fazenda_id == base.cenario.f1.pk
    assert VinculoDocumentoFeicao.objects.count() == 1


def test_documento_de_outra_fazenda_e_recusado_pelo_banco(base):
    # Documento na F2 (mesma empresa) e feição na F1: a FK composta (documento_id, empresa_id, fazenda_id) recusa.
    documento_f2 = _documento(base, fazenda=base.cenario.f2)
    with pytest.raises(IntegrityError), transaction.atomic():
        _vinculo(base, documento_f2, fazenda=base.cenario.f1)


def test_feicao_de_outra_fazenda_e_recusada_pelo_banco(base):
    # Feição da F2 com documento e vínculo na F1: a FK composta (feicao_id, empresa_id, fazenda_id) recusa.
    versao_f2 = _camada(base.mundo, 'AEF', [(_poligono(0, 0, 1, 1), {'validade': '2026-12-20'})], fazenda=base.cenario.f2)
    feicao_f2 = Feicao.objects.get(versao=versao_f2)
    with pytest.raises(IntegrityError), transaction.atomic():
        _vinculo(base, _documento(base), feicao=feicao_f2)


def test_vinculo_repetido_para_o_mesmo_par_e_recusado(base):
    documento = _documento(base)
    _vinculo(base, documento)
    with pytest.raises(IntegrityError), transaction.atomic():
        _vinculo(base, documento)


def test_vinculo_de_outra_empresa_e_recusado_pelo_banco(base):
    # Empresa Y com fazenda FY: a chave da fazenda com a empresa recusa (a FK simples não basta).
    with pytest.raises(IntegrityError), transaction.atomic():
        VinculoDocumentoFeicao.objects.create(empresa=base.cenario.y, fazenda=base.cenario.f1, documento=_documento(base),
                                              feicao=base.feicao)


# --- T3.4: o vínculo herda a permissão do documento ---------------------------------------------------------------


def test_quem_le_o_documento_ve_o_vinculo_na_feicao(base):
    documento = _documento(base)
    _vinculo(base, documento)
    pessoa = _com_permissao(base)
    assert documentos.documentos_da_feicao(pessoa, base.cenario.f1, base.feicao.pk) == [documento]


def test_pessoa_sem_categoria_do_documento_nao_ve_o_vinculo(base):
    _vinculo(base, _documento(base))
    pessoa = _com_permissao(base, com_categoria=False)
    assert documentos.documentos_da_feicao(pessoa, base.cenario.f1, base.feicao.pk) == []


def test_pessoa_sem_baixar_nao_ve_o_vinculo_e_nao_baixa_o_anexo_por_url_direta(base):
    documento = _documento(base)
    _vinculo(base, documento)
    pessoa = base.pessoa  # sem concessão nenhuma: nada de `baixar_documento`
    assert documentos.documentos_da_feicao(pessoa, base.cenario.f1, base.feicao.pk) == []
    # URL direta: o `publico_id` do anexo é conhecido, mas a leitura do documento segue negada (404 na rota).
    with pytest.raises(PermissionDenied):
        documentos.baixar_documento(pessoa, documento.publico_id)


def test_vinculo_de_documento_pendente_nao_aparece(base):
    _vinculo(base, _documento(base, estado='pendente'))
    pessoa = _com_permissao(base)
    assert documentos.documentos_da_feicao(pessoa, base.cenario.f1, base.feicao.pk) == []


def test_feicao_de_outra_fazenda_nao_lista_o_vinculo_desta_fazenda(base):
    _vinculo(base, _documento(base))
    pessoa = _com_permissao(base)
    assert documentos.documentos_da_feicao(pessoa, base.cenario.f2, base.feicao.pk) == []


@pytest.fixture
def anexo_em_revisao_vigente_antes_do_app(base):
    """Anexo ativo ligado à revisão vigente da F1 e vinculado à feição, gravado como dono antes de `como_app`."""
    revisao = _revisao(base.mundo)
    documento = _documento(base, revisao=revisao, estudo=revisao.estudo)  # a constraint exige o estudo junto da revisão
    _vinculo(base, documento)
    return SimpleNamespace(pessoa=_com_permissao(base), documento=documento)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_pessoa_com_permissao_lista_vinculo_de_anexo_em_revisao_vigente_sob_o_papel_app(
        catalogo_da_corrida, base, anexo_em_revisao_vigente_antes_do_app, como_app):
    """Regressão: a consulta de revisões rodava fora de `com_permissao`. Sob o papel `app`, sem contexto externo, a RLS
    escondia a revisão vigente, `_listavel` descartava o anexo e a feição voltava vazia mesmo com permissão.
    `catalogo_da_corrida` vem antes de `base`: um teste transacional anterior no mesmo worker apaga o catálogo de
    `permissao` por `flush`, e os cargos-base precisam dele."""
    caso = anexo_em_revisao_vigente_antes_do_app
    assert documentos.documentos_da_feicao(caso.pessoa, base.cenario.f1, base.feicao.pk) == [caso.documento]


# --- T3.3: saldo de AEF pela data de referência da revisão (R22) --------------------------------------------------------


def _feicao(id_, validade):
    return SimpleNamespace(id=id_, valores={'validade': validade} if validade is not None else {})


def test_validade_anterior_a_referencia_sai_do_disponivel_com_rotulo():
    saldo = saldo_aef_disponivel([_feicao(1, '2026-11-30'), _feicao(2, '2027-06-01')], REFERENCIA)
    assert saldo['vencidas'] == [1]
    assert saldo['disponiveis'] == [2]
    assert saldo['rotulo'] == ROTULO_AEF_VENCIDA == 'AEF vencida: não disponível'


def test_validade_igual_a_referencia_nao_e_vencida():
    saldo = saldo_aef_disponivel([_feicao(1, '2026-12-01')], REFERENCIA)
    assert saldo['disponiveis'] == [1]
    assert saldo['vencidas'] == []
    assert saldo['rotulo'] is None


def test_validade_ausente_fica_a_parte_com_aviso_nao_soma_e_nao_e_vencida():
    saldo = saldo_aef_disponivel([_feicao(1, None), _feicao(2, '  ')], REFERENCIA)
    assert saldo['sem_validade'] == [{'id': 1, 'aviso': 'validade faltando'}, {'id': 2, 'aviso': 'validade faltando'}]
    assert saldo['vencidas'] == []
    assert saldo['disponiveis'] == []
    assert saldo['rotulo'] is None


def test_validade_invalida_fica_a_parte_com_aviso_nao_soma_e_nao_e_vencida():
    saldo = saldo_aef_disponivel([_feicao(1, 'não é data')], REFERENCIA)
    assert saldo['sem_validade'] == [{'id': 1, 'aviso': 'validade inválida'}]
    assert saldo['vencidas'] == []
    assert saldo['disponiveis'] == []
    assert saldo['rotulo'] is None


def test_mistura_separa_vigente_vencida_faltando_e_invalida_sem_somar_as_que_nao_valem():
    feicoes = [_feicao(1, '2027-06-01'), _feicao(2, '2026-11-30'), _feicao(3, None), _feicao(4, '31/12/2026')]
    saldo = saldo_aef_disponivel(feicoes, REFERENCIA)
    assert saldo['disponiveis'] == [1]
    assert saldo['vencidas'] == [2]
    assert saldo['sem_validade'] == [{'id': 3, 'aviso': 'validade faltando'}, {'id': 4, 'aviso': 'validade inválida'}]
    assert saldo['rotulo'] == ROTULO_AEF_VENCIDA


def test_data_de_referencia_ausente_gera_nao_verificado_sem_disponivel():
    saldo = saldo_aef_disponivel([_feicao(1, '2027-06-01')], None)
    assert saldo['situacao'] == 'nao_verificado'
    assert saldo['motivo'] == 'data de referência da revisão ausente'
    assert saldo['disponiveis'] == []


def test_camadas_com_datas_divergentes_nao_verificam_o_fechamento_da_aef(mundo):
    # R14: datas de referência diferentes entre camadas do fechamento dão "não verificado", nunca atendido. O motor já cobre
    # o caso; aqui o caminho infeliz fica no arquivo do vínculo para o acervo da AEF não passar sem ele.
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2, 2), {})], data_versao=date(2026, 6, 1))
    _camada(mundo, 'AEF_ABERTA', [(_poligono(0, 0, 1, 2), {})], data_versao=date(2026, 7, 1))
    _camada(mundo, 'ARD', [(_poligono(1, 0, 2, 2), {})], data_versao=date(2026, 6, 1))
    regra = _regra(mundo, 'fech_aef', 'fechamento', {'alvo': 'AEF', 'soma': ['AEF_ABERTA', 'ARD'], 'tolerancia': 100_000_000})
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, 'fech_aef').estado == 'nao_verificado'
    assert _resultado(execucao, 'fech_aef').motivo == 'datas de referência divergentes entre camadas'


def test_saldo_usa_a_referencia_da_revisao_e_nao_a_data_da_consulta(base):
    # Regra de data (R22, ALTO-10): o saldo recebe só a data de referência; a data da consulta não entra no cálculo.
    feicoes = [Feicao.objects.get(pk=base.feicao.pk)]
    assert saldo_aef_disponivel(feicoes, date(2026, 11, 1))['disponiveis'] == [base.feicao.pk]
    assert saldo_aef_disponivel(feicoes, date(2026, 12, 1))['vencidas'] == [base.feicao.pk]
