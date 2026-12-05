"""Histórico do estudo e "o que mudou" (spec 015, R11; A14, A16).

A comparação usa `precedente`, não `base`: a revisão 4 aberta da 2 com vigente 3 compara com a 3. Cobre camada
acrescentada, retirada, trocada (com os dois números) e mantida, a contagem de feições pelo alcance e a paginação.
Dado sintético.
"""

import pytest
from django.core.exceptions import PermissionDenied

from catalogo.historico import ACRESCENTADA, MANTIDA, RETIRADA, TROCADA, o_que_mudou, revisoes_do_estudo
from catalogo.models import VersaoCamada
from catalogo.testes.suporte_area import feicao, item, nova_camada, nova_versao, revisao

pytestmark = pytest.mark.django_db


def _admin(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin do historico')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    return admin


def _cenario_historico(cenario, admin):
    """Rev 2 (substituida), rev 3 (vigente) e rev 4 (em análise, aberta da 2, com precedente 3)."""
    estudo, camada_a, v1 = nova_camada(cenario.f1, admin, nome='A')
    v2 = nova_versao(camada_a, admin, numero=2)
    _, camada_b, b1 = nova_camada(cenario.f1, admin, nome='B', estudo=estudo)
    _, camada_c, c1 = nova_camada(cenario.f1, admin, nome='C', estudo=estudo)
    _, camada_d, d1 = nova_camada(cenario.f1, admin, nome='D', estudo=estudo)
    for versao in (v1, v2, b1, c1, d1):
        feicao(versao, sub_area=cenario.t1)
    rev2 = revisao(estudo, admin, numero=2, estado='substituida')
    rev3 = revisao(estudo, admin, numero=3, estado='vigente', precedente=rev2)
    item(rev2, camada_a, v1)
    item(rev2, camada_b, b1)
    item(rev3, camada_a, v2)
    item(rev3, camada_c, c1)
    item(rev3, camada_d, d1)
    rev4 = revisao(estudo, admin, numero=4, estado='em_analise', base=rev2, precedente=rev3)
    item(rev4, camada_a, v1)
    item(rev4, camada_b, b1)
    item(rev4, camada_d, d1)
    return estudo, rev2, rev3, rev4, camada_a, camada_b, camada_c, camada_d


def test_o_que_mudou_compara_com_a_precedente_e_nao_com_a_base(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, rev2, rev3, rev4, camada_a, camada_b, camada_c, camada_d = _cenario_historico(cenario, admin)

    assert rev4.base_id == rev2.pk
    assert rev4.precedente_id == rev3.pk
    mudancas = {mudanca.camada: mudanca for mudanca in o_que_mudou(rev4, rev3, admin)}

    trocada = mudancas[camada_a.nome]
    assert (trocada.situacao, trocada.versao_anterior, trocada.versao_atual) == (TROCADA, 2, 1)
    assert (trocada.feicoes_anterior, trocada.feicoes_atual) == (1, 1)
    # B está na base 2, mas não na precedente 3: para a 4 ela é acrescentada, não "mantida".
    assert mudancas[camada_b.nome].situacao == ACRESCENTADA
    assert mudancas[camada_c.nome].situacao == RETIRADA
    assert mudancas[camada_d.nome].situacao == MANTIDA


def test_revisao_sem_precedente_lista_tudo_como_acrescentada(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    rev = revisao(estudo, admin)
    item(rev, camada, versao)

    mudancas = o_que_mudou(rev, None, admin)
    assert {mudanca.situacao for mudanca in mudancas} == {ACRESCENTADA}
    assert len(mudancas) == 1  # sem precedente não há lado antigo


def test_o_que_mudou_recusa_precedente_diferente_da_gravada(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    _, rev2, rev3, rev4, *_ = _cenario_historico(cenario, admin)

    with pytest.raises(ValueError):
        o_que_mudou(rev4, rev2, admin)  # rev4.precedente é a rev3


def test_o_que_mudou_recusa_revisao_nao_consultavel(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    rev = revisao(estudo, admin, estado='em_analise')
    item(rev, camada, versao)
    leitor = fabrica_pessoa('Leitor sem ver revisao em analise')
    conceder_direto(leitor, cenario.cargos_x['usuario'], cenario.x)  # `ver` na fazenda, sem a ação da revisão

    with pytest.raises(PermissionDenied):
        o_que_mudou(rev, None, leitor)


def test_o_que_mudou_nao_expoe_camada_fora_do_alcance_de_no(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada_a, versao_a = nova_camada(cenario.f1, admin, nome='A')
    _, camada_b, versao_b = nova_camada(cenario.f1, admin, nome='B', estudo=estudo)
    feicao(versao_a, sub_area=cenario.t1)
    feicao(versao_b, sub_area=cenario.g2)  # fora do alcance do leitor de T1
    rev = revisao(estudo, admin)
    item(rev, camada_a, versao_a)
    item(rev, camada_b, versao_b)
    leitor = fabrica_pessoa('Leitor de T1')
    conceder_direto(leitor, cenario.cargos_x['usuario'], cenario.t1)

    nomes = {mudanca.camada for mudanca in o_que_mudou(rev, None, leitor)}

    assert nomes == {camada_a.nome}  # a camada da G2 não aparece nem pelo nome


def test_contagem_de_feicoes_respeita_o_alcance_de_no(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, _, rev3, _, camada_a, _, _, _ = _cenario_historico(cenario, admin)
    v2 = VersaoCamada.objects.get(camada=camada_a, numero=2)
    feicao(v2, sub_area=cenario.g2)  # fora do alcance do leitor de T1
    leitor = fabrica_pessoa('Leitor de T1')
    conceder_direto(leitor, cenario.cargos_x['usuario'], cenario.t1)

    mudancas = {mudanca.camada: mudanca for mudanca in o_que_mudou(rev3, rev3.precedente, leitor)}

    assert mudancas[camada_a.nome].feicoes_atual == 1


def test_versao_sem_feicao_conta_zero_e_nao_sem_dado(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    rev = revisao(estudo, admin)
    item(rev, camada, versao)

    mudanca = o_que_mudou(rev, None, admin)[0]

    assert mudanca.feicoes_atual == 0  # contagem real da versão que não tem feição


def test_lista_de_revisoes_e_paginada_em_ordem_decrescente(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, _ = nova_camada(cenario.f1, admin)
    for numero in range(1, 28):
        revisao(estudo, admin, numero=numero, estado='substituida')

    primeira = revisoes_do_estudo(admin, estudo)
    segunda = revisoes_do_estudo(admin, estudo, pagina=2)

    assert primeira.paginator.count == 27
    assert [rev.numero for rev in primeira] == list(range(27, 2, -1))
    assert [rev.numero for rev in segunda] == [2, 1]


@pytest.fixture
def historico_antes_do_app(catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, _, _ = nova_camada(cenario.f1, admin)
    for numero in range(1, 4):
        revisao(estudo, admin, numero=numero, estado='substituida')
    return admin, estudo


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_revisoes_do_estudo_sob_o_papel_app_materializa_a_pagina(
        catalogo_da_corrida, historico_antes_do_app, como_app):
    # Antes da correção, a fatia preguiçosa do Paginator era lida fora de `com_permissao` e voltava vazia sob RLS.
    admin, estudo = historico_antes_do_app
    pagina = revisoes_do_estudo(admin, estudo)

    assert pagina.paginator.count == 3
    assert [rev.numero for rev in pagina] == [3, 2, 1]
