"""Regra única de alcance das camadas (spec 012, R23; 008 R11; spec 015, R9): a API, o contador e a tabela leem `catalogo/alcance.py`.

Spec 015: a situação é da revisão. Técnico e Usuário não veem revisão em análise nem arquivada (A7); quem tem `ver` só num
nó não lê a versão só em análise (A8); camada sem item na revisão atual não existe para a leitura (A25).
"""

from unittest import mock
from uuid import uuid4

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.utils import timezone

from catalogo.alcance import (alcance_de_feicoes, alcance_de_feicoes_em_lote, camadas_do_estudo_para_publicar, camadas_visiveis,
                              classe_consultavel_da_camada, filtro_de_alcance, revisoes_atuais, tem_acesso_integral,
                              versoes_visiveis)
from catalogo.models import Camada, Estudo, Feicao, ItemRevisao, RevisaoEstudo, Tema, VersaoCamada
from permissao.models import Cargo, CargoPermissao
from permissao.pode import escopos_da_acao, esquecer
from permissao.pode import pode as pode_real

pytestmark = pytest.mark.django_db

QUADRADO = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)


def _decisao(pessoa, estado):
    """Campos de decisão que a revisão decidida exige (CHECK do banco); em análise não tem nenhum."""
    if estado == 'em_analise':
        return {}
    campos = {'decidida_por': pessoa, 'decidida_em': timezone.now(), 'justificativa': 'Aprovação sintética',
              'resumo_mudanca': 'Resumo sintético'}
    if estado == 'substituida':
        campos['substituida_em'] = timezone.now()
    return campos


def _camada(fazenda, enviou, nos=(), estado: str | None = 'vigente'):
    """Camada sintética com uma versão numa revisão de `estado`; cada item de `nos` põe uma feição nela (`None`: feição da
    fazenda, sem nó). `estado=None`: versão sem item nenhum (camada que nenhuma revisão leva)."""
    sufixo = uuid4().hex
    tema = Tema.objects.create(empresa=fazenda.empresa, nome=f'Tema {sufixo}')
    estudo = Estudo.objects.create(empresa=fazenda.empresa, fazenda=fazenda, tema=tema, nome=f'Estudo {sufixo}')
    camada = Camada.objects.create(estudo=estudo, empresa=fazenda.empresa, fazenda=fazenda, nome=f'Camada {sufixo}')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=fazenda.empresa, fazenda=fazenda, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintetico', hash_original='a' * 64, caminho_original='x.bin', enviada_por=enviou,
        estudo=estudo,
    )
    for no in nos:
        Feicao.objects.create(versao=versao, empresa=fazenda.empresa, fazenda=fazenda, geometria=QUADRADO, sub_area=no, valores={})
    if estado is not None:
        revisao = RevisaoEstudo.objects.create(
            empresa=fazenda.empresa, fazenda=fazenda, estudo=estudo, numero=1, estado=estado, criada_por=enviou, edicao=1,
            **_decisao(enviou, estado),
        )
        ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=versao, estudo=estudo, empresa=fazenda.empresa,
                                   fazenda=fazenda)
    return camada


def _leitor_de(fabrica_pessoa, conceder_direto, cenario, no):
    pessoa = fabrica_pessoa(f'Leitor de {no.nome}')
    conceder_direto(pessoa, cenario.cargos_x['usuario'], no)
    return pessoa


def test_alcance_de_quem_ve_a_fazenda_inteira_e_none(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    assert alcance_de_feicoes(admin, cenario.f1) is None  # None: todas as feições, sem filtro


def test_acesso_integral_distingue_fazenda_de_concessao_so_de_no(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    so_no = fabrica_pessoa('So no')
    conceder_direto(so_no, cenario.cargos_x['usuario'], cenario.t1)

    assert tem_acesso_integral(escopos_da_acao(admin, 'ver'), cenario.f1) is True
    assert tem_acesso_integral(escopos_da_acao(so_no, 'ver'), cenario.f1) is False


def test_alcance_de_no_inclui_os_descendentes_e_nao_o_irmao(cenario, fabrica_pessoa, conceder_direto):
    g1_somente = _leitor_de(fabrica_pessoa, conceder_direto, cenario, cenario.g1)
    alcance = alcance_de_feicoes(g1_somente, cenario.f1)
    assert alcance is not None  # sem `ver` na fazenda inteira, o alcance é a lista dos nós
    assert set(alcance) == {cenario.g1.pk, cenario.t1.pk}  # T1 é filho de G1
    assert cenario.g2.pk not in alcance  # negativo: a irmã não entra


def test_alcance_de_quem_nao_tem_nenhum_no_e_lista_vazia(cenario, fabrica_pessoa):
    assert alcance_de_feicoes(fabrica_pessoa('Sem nada'), cenario.f1) == []


def test_filtro_de_alcance_none_le_tudo_e_lista_so_os_nos(cenario, fabrica_pessoa):
    camada = _camada(cenario.f1, fabrica_pessoa('Enviou'), nos=(cenario.g2, cenario.t1, None))
    feicoes = Feicao.objects.filter(versao__camada=camada)
    assert feicoes.filter(filtro_de_alcance(None)).count() == 3  # sem filtro: inclusive a da fazenda (nó None)
    so_t1 = filtro_de_alcance([cenario.t1.pk])
    assert [f.sub_area_id for f in feicoes.filter(so_t1)] == [cenario.t1.pk]  # negativo: G2 e a da fazenda ficam de fora


def test_camadas_visiveis_de_quem_ve_a_fazenda_inteira_sao_todas(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    primeira = _camada(cenario.f1, admin)  # sem feição nenhuma: continua visível para quem vê a fazenda inteira
    segunda = _camada(cenario.f1, admin, nos=(cenario.g2,))
    assert set(camadas_visiveis(admin, cenario.f1)) == {primeira, segunda}


def test_camadas_visiveis_so_as_com_feicao_no_alcance(cenario, fabrica_pessoa, conceder_direto):
    enviou = fabrica_pessoa('Enviou')
    t1 = _leitor_de(fabrica_pessoa, conceder_direto, cenario, cenario.t1)
    so_g2 = _camada(cenario.f1, enviou, nos=(cenario.g2,))
    da_fazenda = _camada(cenario.f1, enviou, nos=(None,))
    no_t1 = _camada(cenario.f1, enviou, nos=(cenario.t1, cenario.g2))
    visiveis = set(camadas_visiveis(t1, cenario.f1))
    assert visiveis == {no_t1}  # negativo: a da G2 e a da fazenda inteira não existem para quem só vê o T1
    assert so_g2 not in visiveis
    assert da_fazenda not in visiveis


def test_tecnico_nao_ve_revisao_em_analise_nem_arquivada(cenario, fabrica_pessoa, conceder_direto):
    """A7: Técnico não tem `ver_revisao_em_analise`; a camada só em análise e a só arquivada somem da lista."""
    enviou = fabrica_pessoa('Enviou')
    tecnico = fabrica_pessoa('Técnico')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    vigente = _camada(cenario.f1, enviou, estado='vigente')
    em_analise = _camada(cenario.f1, enviou, estado='em_analise')
    arquivada = _camada(cenario.f1, enviou, estado='arquivada')
    assert set(camadas_visiveis(tecnico, cenario.f1)) == {vigente}  # negativo: as duas outras não existem para ele
    assert em_analise not in set(camadas_visiveis(tecnico, cenario.f1))
    assert arquivada not in set(camadas_visiveis(tecnico, cenario.f1))


def test_administrador_ve_a_revisao_em_analise_e_nao_a_arquivada_como_atual(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    enviou = fabrica_pessoa('Enviou')
    em_analise = _camada(cenario.f1, enviou, estado='em_analise')
    arquivada = _camada(cenario.f1, enviou, estado='arquivada')
    atuais = set(camadas_visiveis(admin, cenario.f1))
    assert em_analise in atuais  # com `ver_revisao_em_analise` a em análise entra na lista
    assert arquivada not in atuais  # a arquivada é consultável, não atual (R9)


def test_camada_sem_item_na_revisao_atual_nao_aparece(cenario, fabrica_pessoa, conceder_direto):
    """A25: camada que nenhuma revisão atual leva (retirada e aprovada, ou versão sem item) não está na lista."""
    admin = fabrica_pessoa('Admin')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    sem_item = _camada(cenario.f1, admin, estado=None)
    assert sem_item not in set(camadas_visiveis(admin, cenario.f1))


def test_substituida_so_e_consultavel_por_quem_tem_alcance(cenario, fabrica_pessoa, conceder_direto):
    enviou = fabrica_pessoa('Enviou')
    tecnico = fabrica_pessoa('Técnico')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    substituida = _camada(cenario.f1, enviou, estado='substituida')
    assert substituida not in set(camadas_visiveis(tecnico, cenario.f1))  # a atual não é a substituída
    assert classe_consultavel_da_camada(tecnico, substituida)  # mas o histórico lê (A42: `ver` na fazenda)
    assert versoes_visiveis(tecnico, cenario.f1, consultaveis=True).filter(camada=substituida).exists()


def test_versao_so_em_analise_nao_e_consultavel_sem_a_acao(cenario, fabrica_pessoa, conceder_direto):
    """A8/A42: versão só em análise é 404 para quem não tem `ver_revisao_em_analise`, mesmo com `ver` num nó."""
    enviou = fabrica_pessoa('Enviou')
    t1 = _leitor_de(fabrica_pessoa, conceder_direto, cenario, cenario.t1)
    em_analise = _camada(cenario.f1, enviou, nos=(cenario.t1,), estado='em_analise')
    assert not classe_consultavel_da_camada(t1, em_analise)  # negativo: o nó não lê a versão que só existe em análise
    assert not versoes_visiveis(t1, cenario.f1, consultaveis=True).filter(camada=em_analise).exists()


def test_arquivada_consultavel_so_com_ver_revisao_em_analise(cenario, fabrica_pessoa, conceder_direto):
    enviou = fabrica_pessoa('Enviou')
    tecnico = fabrica_pessoa('Técnico')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    admin = fabrica_pessoa('Admin')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    arquivada = _camada(cenario.f1, enviou, estado='arquivada')
    assert not classe_consultavel_da_camada(tecnico, arquivada)  # negativo: Técnico não lê a arquivada
    assert classe_consultavel_da_camada(admin, arquivada)


def test_revisoes_atuais_sao_so_a_vigente_para_quem_nao_ve_analise(cenario, fabrica_pessoa, conceder_direto):
    enviou = fabrica_pessoa('Enviou')
    tecnico = fabrica_pessoa('Técnico')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    _camada(cenario.f1, enviou, estado='em_analise')
    vigente = _camada(cenario.f1, enviou, estado='vigente')
    estados = set(revisoes_atuais(tecnico, cenario.f1).values_list('estado', flat=True))
    assert estados == {'vigente'}  # negativo: a em análise não é atual para o Técnico
    assert RevisaoEstudo.objects.filter(estudo=vigente.estudo, estado='vigente').exists()


def test_publicar_lista_todas_as_camadas_do_estudo_para_quem_tem_publicar(cenario, fabrica_pessoa, conceder_direto):
    """A41: quem tem `publicar_camada` vê também a camada retirada (sem item), para reenvio pelo mesmo nome."""
    enviou = fabrica_pessoa('Enviou')
    publicador = fabrica_pessoa('Publicador')
    conceder_direto(publicador, cenario.cargos_x['administrador'], cenario.f1)  # Curador de base não tem `publicar_camada`
    retirada = _camada(cenario.f1, enviou, estado=None)
    assert retirada in set(camadas_do_estudo_para_publicar(publicador, retirada.estudo))


def test_publicar_nega_quem_nao_tem_a_acao(cenario, fabrica_pessoa, conceder_direto):
    """A41 (negativo): Técnico sem `publicar_camada` não recebe a lista de camadas para envio."""
    enviou = fabrica_pessoa('Enviou')
    tecnico = fabrica_pessoa('Técnico')
    conceder_direto(tecnico, cenario.cargos_x['usuario'], cenario.f1)
    camada = _camada(cenario.f1, enviou, estado=None)
    assert not camadas_do_estudo_para_publicar(tecnico, camada.estudo).exists()


def test_publicar_nao_lista_camada_de_outro_no(cenario, fabrica_pessoa, conceder_direto):
    """L4 (negativo): quem publica na fazenda mas só alcança o G1 não vê a camada que só tem feição na G2."""
    enviou = fabrica_pessoa('Enviou')
    publicador = fabrica_pessoa('Publicador do G1')
    publica = Cargo.objects.create(empresa=cenario.x, nome='Publica sem ver tudo', base='curador')
    CargoPermissao.objects.create(cargo=publica, permissao_id='publicar_camada')
    conceder_direto(publicador, publica, cenario.f1)
    ve_g1 = Cargo.objects.create(empresa=cenario.x, nome='Vê só a G1', base='usuario')
    CargoPermissao.objects.create(cargo=ve_g1, permissao_id='ver')
    conceder_direto(publicador, ve_g1, cenario.g1)
    da_g1 = _camada(cenario.f1, enviou, nos=(cenario.g1,))
    da_g2 = _camada(cenario.f1, enviou, nos=(cenario.g2,))
    assert set(camadas_do_estudo_para_publicar(publicador, da_g1.estudo)) == {da_g1}
    assert not camadas_do_estudo_para_publicar(publicador, da_g2.estudo).exists()  # negativo: a da G2 não entra


def test_aviso_so_aparece_sem_revisao_de_trabalho_para_quem_lê(cenario, fabrica_pessoa, conceder_direto):
    """Caminho feliz e infeliz de `aviso_do_checklist` (spec 015, R12): com vigente, o Técnico não recebe aviso; sem vigente,
    recebe. A revisão em análise nunca é aviso para quem não a vê."""
    from catalogo import estudos
    enviou = fabrica_pessoa('Enviou')
    tecnico = fabrica_pessoa('Técnico')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    com_vigente = _camada(cenario.f1, enviou, estado='vigente')
    assert estudos.aviso_do_checklist(tecnico, com_vigente.estudo) is None  # feliz: há vigente para quem lê
    sem_vigente = _camada(cenario.f1, enviou, estado='em_analise')
    assert estudos.aviso_do_checklist(tecnico, sem_vigente.estudo) == 'Sem revisão vigente'  # infeliz: só em análise


def test_alcance_repetido_na_requisicao_nao_refaz_o_pode_por_no(cenario, fabrica_pessoa, conceder_direto):
    """PR #131 (Sourcery, médio): camadas e decorador calculavam o mesmo alcance em laço. Na mesma requisição, a segunda
    chamada sai da memória: nenhum `pode` por sub-área de novo."""
    leitor = _leitor_de(fabrica_pessoa, conceder_direto, cenario, cenario.g1)
    assert set(alcance_de_feicoes(leitor, cenario.f1)) == {cenario.g1.pk, cenario.t1.pk}
    with mock.patch('catalogo.alcance.pode', wraps=pode_real) as chamadas:
        assert set(alcance_de_feicoes(leitor, cenario.f1)) == {cenario.g1.pk, cenario.t1.pk}
    assert chamadas.call_count == 0  # negativo de custo: sem o memo, seriam 1 + N chamadas de `pode` de novo


def test_alcance_so_muda_depois_de_esquecer_como_o_pode(cenario, fabrica_pessoa, conceder_direto):
    """A memória da requisição vale até `esquecer` (a mesma invalidação de `pode`): concessão nova só aparece depois dele."""
    pessoa = fabrica_pessoa('Ganha no depois')
    assert alcance_de_feicoes(pessoa, cenario.f1) == []  # negativo: sem concessão, lista vazia
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.g1)
    assert alcance_de_feicoes(pessoa, cenario.f1) == []  # memória da requisição ainda vale
    esquecer(pessoa)
    assert set(alcance_de_feicoes(pessoa, cenario.f1)) == {cenario.g1.pk, cenario.t1.pk}  # positivo: depois de esquecer


def test_alcance_sem_pessoa_identificada_e_lista_vazia(cenario):
    """Caminho infeliz: sem pessoa autenticada não há memória para guardar e o alcance é vazio (como `pode`, que nega)."""
    assert alcance_de_feicoes(None, cenario.f1) == []


def test_alcance_em_lote_bate_com_o_por_fazenda_e_nao_consulta_por_fazenda(cenario, fabrica_pessoa, conceder_direto):
    """Item (c), CodeRabbit: as sub-áreas de fazendas parciais saem numa consulta só. Medido antes da correção: com 1 fazenda
    parcial, 23 consultas; com 2, 24 (uma `SubArea` por fazenda). Depois: as duas quantidades são iguais."""
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    from territorio.models import SubArea

    h1 = SubArea.objects.create(empresa=cenario.x, fazenda=cenario.f2, nivel=1, nome='H1')
    h1.refresh_from_db()
    pessoa = fabrica_pessoa('Leitor de sub-área em duas fazendas')
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.g1)
    conceder_direto(pessoa, cenario.cargos_x['usuario'], h1)
    esperado = {cenario.f1.pk: [cenario.g1.pk, cenario.t1.pk], cenario.f2.pk: [h1.pk]}
    esquecer(pessoa)
    with CaptureQueriesContext(connection) as uma:
        assert alcance_de_feicoes_em_lote(pessoa, [cenario.f1]) == {cenario.f1.pk: esperado[cenario.f1.pk]}
    esquecer(pessoa)
    with CaptureQueriesContext(connection) as duas:
        assert alcance_de_feicoes_em_lote(pessoa, [cenario.f1, cenario.f2]) == esperado
    assert len(duas.captured_queries) == len(uma.captured_queries)  # sem N+1: a segunda fazenda não custa consulta
    for fazenda in (cenario.f1, cenario.f2):
        esquecer(pessoa)
        assert alcance_de_feicoes(pessoa, fazenda) == esperado[fazenda.pk]  # a versão por fazenda é a mesma regra


def test_alcance_em_lote_infeliz_sem_pessoa_ou_sem_concessao_e_lista_vazia(cenario, fabrica_pessoa, conceder_direto):
    """Caminho infeliz do lote: sem pessoa identificada, todas vazias; fazenda sem concessão fica vazia ao lado de uma com alcance."""
    assert alcance_de_feicoes_em_lote(None, [cenario.f1, cenario.f2]) == {cenario.f1.pk: [], cenario.f2.pk: []}
    pessoa = fabrica_pessoa('Só na F1')
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.g1)
    assert alcance_de_feicoes_em_lote(pessoa, [cenario.f1, cenario.f2]) == {
        cenario.f1.pk: [cenario.g1.pk, cenario.t1.pk], cenario.f2.pk: []}


def test_alcance_em_lote_fazenda_inteira_vira_none(cenario, fabrica_pessoa, conceder_direto):
    """Caminho feliz do `None`: quem tem `ver` na fazenda inteira fica com None no lote, sem consulta de sub-área."""
    pessoa = fabrica_pessoa('Fazenda inteira')
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1)
    assert alcance_de_feicoes_em_lote(pessoa, [cenario.f1, cenario.f2]) == {cenario.f1.pk: None, cenario.f2.pk: []}
