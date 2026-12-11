"""Quadro de áreas por estudo (spec 017, fase 5; R28 a R30; T5.2 e T5.5). Dado sintético.

Caminho feliz: exemplo do Rev06 (720,13 + 79,87 = 800,00; 90,02% e 9,98%), total por união com método "calculada" e overlap
contado uma vez (decisão 24). Caminho infeliz: total "Sem dados" sem geometria vinculada, referência ausente, área não
informada (nunca zero), float, texto, negativo, NaN, limite, mais de duas casas, classe de outro tema, estudo de outra fazenda,
sem a ação (404 pela API e pela URL direta). Importação de planilha (R31, T5.3) no fim do arquivo, com planilha gerada no teste.
Mutação (saída no relatório da tarefa): trocar a união por soma de áreas faz o teste de overlap falhar.
"""

import io
import json
import re
import zipfile
from decimal import Decimal
from types import SimpleNamespace

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import IntegrityError, connection, transaction
from django.test import Client
from django.utils import timezone
from openpyxl import Workbook

from catalogo import quadro_areas
from catalogo.models import (ESTADO_EM_ANALISE, ESTADO_SUBSTITUIDA, Camada, CamadaEsperada, Estudo, Feicao, ItemQuadroArea,
                             ItemRevisao, QuadroAreas, RevisaoEstudo, Tema, VersaoCamada)
from catalogo.testes.test_regras_acervo import _camada, _camada_esperada, _estudo, _poligono, mundo  # noqa: F401 (fixture)
from comum.models import EventoAuditoria
from identidade import sessao
from territorio.models import Fazenda

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])


@pytest.fixture(autouse=True)
def _catalogo_recarregado(catalogo_da_corrida):
    """O teste transacional esvazia o catálogo de permissões; recarrega antes do `cenario` (conftest)."""


@pytest.fixture
def base(mundo, fabrica_pessoa, conceder_direto):
    """Estudo da F1 com quadro sintético; Administradora com a ação de fábrica e Técnica sem ela."""
    cenario = mundo.cenario
    admin = fabrica_pessoa('Administradora sintética do quadro')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    tecnica = fabrica_pessoa('Técnica sintética do quadro')
    conceder_direto(tecnica, cenario.cargos_x['tecnico'], cenario.x)
    estudo = _estudo(mundo, cenario.f1)
    return SimpleNamespace(mundo=mundo, cenario=cenario, estudo=estudo, admin=admin, tecnica=tecnica)


def _area_de(feicao_id):
    """Área em m² da feição lida direto do banco (ST_Area sobre geography, arredondada como o serviço): a referência do teste."""
    with connection.cursor() as cursor:
        cursor.execute('SELECT ROUND(ST_Area(geometria::geography)::numeric, 2) FROM catalogo_feicao WHERE id = %s', [feicao_id])
        return cursor.fetchone()[0]


def _itens(*linhas):
    return [dict(classe=classe, area_informada=area, camada_esperada_id=ce, sobreposta=False)
            for classe, area, ce in linhas]


def _criar(base, *, referencia: object = Decimal('800.00'), itens=None, pessoa=None, estudo=None):
    pessoa = pessoa or base.admin
    return quadro_areas.criar_quadro(
        pessoa, base.cenario.f1, (estudo or base.estudo).pk, referencia=referencia,
        itens=itens if itens is not None else _itens(('Cultivo', Decimal('720.13'), None), ('Reserva', Decimal('79.87'), None)),
    )


def _token(pessoa):
    return {'Authorization': f'Bearer {sessao.emitir_acesso(pessoa, "teste")}'}


def _url(base):
    return f'/api/v1/fazendas/{base.cenario.f1.pk}/quadros-de-areas'


def _corpo(base, **campos):
    corpo = {'estudo_id': base.estudo.pk, 'referencia': '800.00', 'linhas': [
        {'classe': 'Cultivo', 'area_informada': '720.13'}, {'classe': 'Reserva', 'area_informada': '79.87'}]}
    corpo.update(campos)
    return json.dumps(corpo)


def _post(base, pessoa, corpo):
    return Client().post(_url(base), data=corpo, content_type='application/json', headers=_token(pessoa))


def _camada_fora_da_vigente(base, mundo, sigla, geometria, estado):
    """Camada `sigla` com uma feição numa revisão `estado` (substituída ou em análise), sem item na vigente. A revisão recebe
    o número seguinte ao das existentes, para não colidir com a vigente criada depois pelo `_camada`."""
    fazenda = base.cenario.f1
    estudo = _estudo(mundo, fazenda)
    camada = Camada.objects.create(estudo=estudo, empresa=base.cenario.x, fazenda=fazenda, nome=f'{sigla} fora da vigente',
                                   camada_esperada=_camada_esperada(mundo, sigla))
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=base.cenario.x, fazenda=fazenda, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='d' * 64, caminho_original='originais/fora_da_vigente.bin',
        enviada_por=base.admin, data_referencia=None)
    Feicao.objects.create(versao=versao, empresa=base.cenario.x, fazenda=fazenda, geometria=geometria, valores={})
    numero = RevisaoEstudo.objects.filter(estudo=estudo).count() + 1
    decidida = estado == ESTADO_SUBSTITUIDA
    revisao = RevisaoEstudo.objects.create(
        empresa_id=base.cenario.x.pk, fazenda=fazenda, estudo=estudo, numero=numero, estado=estado, criada_por=base.admin,
        resumo_mudanca='Resumo sintético' if decidida else '', decidida_por=base.admin if decidida else None,
        decidida_em=timezone.now() if decidida else None, justificativa='Decisão sintética' if decidida else '',
        substituida_em=timezone.now() if decidida else None)
    ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=versao, estudo=estudo, empresa_id=base.cenario.x.pk,
                               fazenda_id=fazenda.pk, camada_esperada_id=camada.camada_esperada_id)


# --- T5.2: exemplo do Rev06, percentual, informada preservada e ausência ------------------------------------------------------


def test_exemplo_rev06_soma_percentuais_e_sem_alerta(base):
    quadro = _criar(base)
    assert [(l['area_informada'], l['percentual']) for l in quadro['linhas']] == [('720.13', '90.02'), ('79.87', '9.98')]
    assert quadro['area_referencia'] == '800.00'
    assert quadro['alerta'] is None  # 720,13 + 79,87 = 800,00: não passa da referência


def test_area_informada_e_guardada_como_veio_sem_recalcular(base):
    quadro = _criar(base, itens=_itens(('Cultivo', Decimal('0.10'), None), ('Pasto', Decimal('12.00'), None)),
                    referencia=Decimal('12.10'))
    assert [l['area_informada'] for l in quadro['linhas']] == ['0.10', '12.00']
    assert ItemQuadroArea.objects.get(quadro_id=quadro['quadro_id'], classe='Pasto').area_informada == Decimal('12.00')


def test_alterar_geometria_nao_muda_a_area_informada(base, mundo):
    versao = _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {})])
    feicao = Feicao.objects.get(versao=versao)
    quadro = _criar(base, itens=_itens(('Cultivo', Decimal('720.13'), None)), referencia=Decimal('800.00'))
    Feicao.objects.filter(pk=feicao.pk).update(geometria=_poligono(0, 0, 2, 2))  # negativo R29: a geometria não entra na área
    assert quadro['linhas'][0]['area_informada'] == '720.13'
    assert ItemQuadroArea.objects.get(quadro_id=quadro['quadro_id']).area_informada == Decimal('720.13')


def test_area_nao_informada_e_rotulada_e_nunca_zero(base):
    quadro = _criar(base, itens=_itens(('Cultivo', None, None), ('Reserva', Decimal('79.87'), None)), referencia=None)
    linha = quadro['linhas'][0]
    assert (linha['area_informada'], linha['rotulo'], linha['percentual']) == (None, 'não informada', None)
    assert quadro['alerta'] is None  # área faltando: não há alerta de soma


def test_referencia_ausente_e_sem_dados_e_nao_zero(base):
    quadro = _criar(base, referencia=None)
    assert quadro['area_referencia'] is None
    assert [l['percentual'] for l in quadro['linhas']] == [None, None]
    assert quadro['alerta'] is None


def test_referencia_zero_nao_divide_e_mostra_sem_dados(base):
    quadro = _criar(base, referencia=Decimal('0.00'))
    assert [l['percentual'] for l in quadro['linhas']] == [None, None]


# --- T5.2: total por união, decisão 24 -----------------------------------------------------------------------------------------


def test_total_por_uniao_conta_sobreposicao_uma_vez_e_tem_metodo(base, mundo):
    # Duas classes com o mesmo polígono: a união é o próprio polígono. Somar as áreas daria o dobro (decisão 24).
    ce_a = _camada_esperada(mundo, 'ALFA').pk
    ce_b = _camada_esperada(mundo, 'BETA').pk
    versao_a = _camada(mundo, 'ALFA', [(_poligono(0, 0, 1, 1), {})])
    _camada(mundo, 'BETA', [(_poligono(0, 0, 1, 1), {})])
    quadro = _criar(base, itens=_itens(('Classe A', Decimal('1.00'), ce_a), ('Classe B', Decimal('1.00'), ce_b)),
                    referencia=Decimal('2.00'))
    feicao = Feicao.objects.get(versao=versao_a)
    total = quadro['total_uniao']
    assert total['rotulo'] == 'calculada'
    assert Decimal(total['valor']) == _area_de(feicao.pk)
    assert Decimal(total['valor']) != 2 * _area_de(feicao.pk)
    assert total['metodo'] == quadro_areas.METODO_TOTAL
    assert QuadroAreas.objects.get(pk=quadro['quadro_id']).calculada_em is not None


def test_classe_sem_geometria_vinculada_da_total_sem_dados_e_nao_zero(base, mundo):
    ce = _camada_esperada(mundo, 'GAMA').pk
    _camada(mundo, 'GAMA', [(_poligono(0, 0, 1, 1), {})])
    quadro = _criar(base, itens=_itens(('Com geometria', Decimal('1.00'), ce), ('Sem geometria', Decimal('1.00'), None)),
                    referencia=Decimal('2.00'))
    assert quadro['total_uniao']['valor'] is None
    assert quadro['total_uniao']['rotulo'] == 'Sem dados'


def test_classe_vinculada_sem_feicao_visivel_da_total_sem_dados(base, mundo):
    ce = _camada_esperada(mundo, 'DELTA').pk  # classe prevista, sem camada com feição no estudo
    quadro = _criar(base, itens=_itens(('Vazia', Decimal('1.00'), ce)), referencia=Decimal('2.00'))
    assert quadro['total_uniao']['rotulo'] == 'Sem dados'
    assert quadro['total_uniao']['valor'] is None


# Regressão (Codex P1): o total usa só a revisão vigente. Antes, a união pegava substituída, arquivada e em análise.


def test_revisao_substituida_com_area_maior_nao_entra_no_total(base, mundo):
    ce = _camada_esperada(mundo, 'ALFA').pk
    _camada_fora_da_vigente(base, mundo, 'ALFA', _poligono(0, 0, 10, 10), ESTADO_SUBSTITUIDA)  # antiga, 100 vezes maior
    versao_nova = _camada(mundo, 'ALFA', [(_poligono(0, 0, 1, 1), {})])
    quadro = _criar(base, itens=_itens(('Classe A', Decimal('1.00'), ce)), referencia=Decimal('2.00'))
    assert Decimal(quadro['total_uniao']['valor']) == _area_de(Feicao.objects.get(versao=versao_nova).pk)


def test_total_usa_o_vinculo_do_item_da_vigente_mesmo_sem_reserva_na_camada(base, mundo):
    # Regressão (CodeRabbit): a reserva `Camada.camada_esperada` vazia não pode apagar a classe que a vigente publicou.
    ce = _camada_esperada(mundo, 'ALFA').pk
    versao = _camada(mundo, 'ALFA', [(_poligono(0, 0, 1, 1), {})])
    Camada.objects.filter(pk=versao.camada_id).update(camada_esperada=None)
    quadro = _criar(base, itens=_itens(('Classe A', Decimal('1.00'), ce)), referencia=Decimal('2.00'))
    assert Decimal(quadro['total_uniao']['valor']) == _area_de(Feicao.objects.get(versao=versao).pk)


def test_total_ignora_reserva_desatualizada_da_camada(base, mundo):
    # Regressão (CodeRabbit): a reserva aponta outra classe; a vigente publicou ALFA. A classe BETA não tem feição vinculada.
    ce_alfa = _camada_esperada(mundo, 'ALFA').pk
    ce_beta = _camada_esperada(mundo, 'BETA').pk
    versao = _camada(mundo, 'ALFA', [(_poligono(0, 0, 1, 1), {})])
    Camada.objects.filter(pk=versao.camada_id).update(camada_esperada_id=ce_beta)
    quadro = _criar(base, itens=_itens(('Beta', Decimal('1.00'), ce_beta)), referencia=Decimal('2.00'))
    assert quadro['total_uniao']['rotulo'] == 'Sem dados'
    assert quadro['total_uniao']['valor'] is None
    quadro_alfa = _criar(base, itens=_itens(('Alfa', Decimal('1.00'), ce_alfa)), referencia=Decimal('2.00'))
    assert Decimal(quadro_alfa['total_uniao']['valor']) == _area_de(Feicao.objects.get(versao=versao).pk)


def test_classe_retirada_da_vigente_nao_conta_no_total(base, mundo):
    ce_alfa = _camada_esperada(mundo, 'ALFA').pk
    ce_beta = _camada_esperada(mundo, 'BETA').pk
    _camada(mundo, 'ALFA', [(_poligono(0, 0, 1, 1), {})])
    _camada_fora_da_vigente(base, mundo, 'BETA', _poligono(0, 0, 10, 10), ESTADO_SUBSTITUIDA)  # BETA saiu da vigente
    quadro = _criar(base, itens=_itens(('Alfa', Decimal('1.00'), ce_alfa), ('Beta', Decimal('1.00'), ce_beta)),
                    referencia=Decimal('2.00'))
    assert quadro['total_uniao']['rotulo'] == 'Sem dados'
    assert quadro['total_uniao']['valor'] is None


def test_so_revisao_em_analise_da_total_sem_dados(base, mundo):
    ce = _camada_esperada(mundo, 'ALFA').pk
    _camada_fora_da_vigente(base, mundo, 'ALFA', _poligono(0, 0, 1, 1), ESTADO_EM_ANALISE)  # sem vigente: análise não substitui
    quadro = _criar(base, itens=_itens(('Classe A', Decimal('1.00'), ce)), referencia=Decimal('2.00'))
    assert quadro['total_uniao']['rotulo'] == 'Sem dados'
    assert quadro['total_uniao']['valor'] is None


def test_classe_de_outro_tema_e_recusada(base, mundo):
    outro_tema = Tema.objects.create(empresa=base.cenario.x, nome='Outro tipo de estudo')
    ce_outra = CamadaEsperada.objects.create(
        tema=outro_tema, empresa=base.cenario.x, sigla='OMEGA', nome='Omega', geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=99, ordem_desenho=99)
    itens = _itens(('Fora', Decimal('1.00'), ce_outra.pk))
    with pytest.raises(quadro_areas.RecusaQuadro):
        _criar(base, itens=itens)


# --- T5.2: alerta de soma (decisão 25) -----------------------------------------------------------------------------------------


def test_soma_das_classes_acima_da_referencia_gera_alerta_quadro(base):
    quadro = _criar(base, itens=_itens(('Cultivo', Decimal('80.00'), None), ('Reserva', Decimal('30.00'), None)),
                    referencia=Decimal('100.00'))
    assert quadro['alerta'] == {'tipo': 'quadro', 'mensagem': 'soma das classes maior que a área de referência',
                                'soma': '110.00', 'referencia': '100.00'}


def test_soma_igual_a_referencia_nao_gera_alerta(base):
    quadro = _criar(base, itens=_itens(('Cultivo', Decimal('70.00'), None), ('Reserva', Decimal('30.00'), None)),
                    referencia=Decimal('100.00'))
    assert quadro['alerta'] is None


# --- T5.2: recusa antes do banco, versão e auditoria ---------------------------------------------------------------------------


@pytest.mark.parametrize('valor', [720.13, '720.13', Decimal('-1'), Decimal('NaN'), Decimal('Infinity'), Decimal('1E+13'),
                                   Decimal('720.131')], ids=['float', 'texto', 'negativo', 'nan', 'infinito', 'limite', 'tres_casas'])
def test_valor_invalido_e_recusado_antes_do_banco(base, valor):
    itens = _itens(('Cultivo', valor, None))
    with pytest.raises(quadro_areas.RecusaQuadro):
        _criar(base, itens=itens)
    assert not QuadroAreas.objects.exists()


def test_referencia_invalida_e_recusada(base):
    with pytest.raises(quadro_areas.RecusaQuadro):
        _criar(base, referencia=-5)


@pytest.mark.parametrize('itens', [[], [{'classe': '  ', 'area_informada': Decimal('1')}],
                                   [{'classe': 'C' * 201, 'area_informada': Decimal('1')}],
                                   [{'classe': 'C', 'area_informada': Decimal('1'), 'sobreposta': 'sim'}]],
                         ids=['sem_linhas', 'classe_vazia', 'classe_longa', 'sobreposta_nao_booleana'])
def test_linhas_invalidas_sao_recusadas(base, itens):
    with pytest.raises(quadro_areas.RecusaQuadro):
        _criar(base, itens=itens)
    assert not QuadroAreas.objects.exists()


def test_origem_desconhecida_e_recusada(base):
    itens = _itens(('C', Decimal('1'), None))
    with pytest.raises(quadro_areas.RecusaQuadro):
        quadro_areas.criar_quadro(base.admin, base.cenario.f1, base.estudo.pk, referencia=None, itens=itens, origem='pdf')


def test_estudo_de_outra_fazenda_e_recusado_como_inexistente(base):
    outra = Estudo.objects.create(empresa=base.cenario.x, fazenda=base.cenario.f2, tema=base.mundo.tema, nome='Estudo F2')
    with pytest.raises(quadro_areas.RecusaQuadro):
        _criar(base, estudo=outra)


def test_cada_gravacao_e_versao_nova_e_a_anterior_fica(base):
    primeiro = _criar(base)
    segundo = _criar(base, itens=_itens(('Cultivo', Decimal('800.00'), None)), referencia=Decimal('800.00'))
    assert (primeiro['versao'], segundo['versao']) == (1, 2)
    assert ItemQuadroArea.objects.filter(quadro_id=primeiro['quadro_id']).count() == 2


def test_gravacao_audita_quadro_alterado(base):
    quadro = _criar(base)
    evento = EventoAuditoria.objects.get(acao='quadro_alterado', alvo_id=quadro['quadro_id'])
    # As chaves são as da allowlist de `comum/auditoria.py` (R42): fora dela o detalhe some em silêncio.
    assert evento.detalhes == {'estudo_id': base.estudo.pk, 'versao': 1, 'contagem': 2}
    # Lugar da fazenda do quadro (PR 169, P2): sem ele o evento some da atividade de quem só vê a fazenda.
    assert (evento.fazenda_id, evento.sub_area_id) == (base.cenario.f1.pk, None)


# --- T5.5: o banco recusa valor negativo mesmo fora do serviço (CHECK) ---------------------------------------------------------


def test_check_do_banco_recusa_area_negativa(base):
    quadro = _criar(base)
    with pytest.raises(IntegrityError), transaction.atomic():
        ItemQuadroArea.objects.create(empresa=base.cenario.x, fazenda=base.cenario.f1, quadro_id=quadro['quadro_id'],
                                      classe='Negativa', area_informada=Decimal('-1.00'), ordem=9)


def test_check_do_banco_recusa_referencia_negativa(base):
    with pytest.raises(IntegrityError), transaction.atomic():
        QuadroAreas.objects.create(empresa=base.cenario.x, fazenda=base.cenario.f1, estudo=base.estudo, versao=7,
                                   origem='digitado', area_referencia=Decimal('-1.00'))


# --- T5.5: acesso (404 igual ao de inexistente, pela API e pela URL direta) ----------------------------------------------------


def test_sem_a_acao_o_servico_recusa_e_nao_grava(base):
    with pytest.raises(Fazenda.DoesNotExist):
        _criar(base, pessoa=base.tecnica)
    assert not QuadroAreas.objects.exists()


def test_sem_a_acao_a_api_responde_404_nao_encontrado(base):
    resposta = _post(base, base.tecnica, _corpo(base))
    assert resposta.status_code == 404
    assert resposta.json() == {'detalhe': 'nao_encontrado'}
    assert not QuadroAreas.objects.exists()


def test_sem_a_acao_a_url_direta_responde_o_mesmo_404(base):
    # A rota é a mesma para a URL direta (sem a tela): o 404 de quem não tem a ação é o de inexistente.
    resposta = _post(base, base.tecnica, _corpo(base, estudo_id=999_999_999))
    assert resposta.status_code == 404
    assert resposta.json() == {'detalhe': 'nao_encontrado'}


def test_planilha_sem_arquivo_e_sem_a_acao_responde_404_antes_da_validacao(base):
    # R11: a permissão é checada antes do corpo; sem a ação, o envio incompleto ainda é 404, nunca 422.
    resposta = Client().post(f'{_url(base)}/planilha', data={'estudo_id': str(base.estudo.pk)}, headers=_token(base.tecnica))
    assert resposta.status_code == 404
    assert not QuadroAreas.objects.exists()


def test_planilha_sem_arquivo_com_a_acao_responde_422(base):
    resposta = Client().post(f'{_url(base)}/planilha', data={'estudo_id': str(base.estudo.pk)}, headers=_token(base.admin))
    assert resposta.status_code == 422
    assert not QuadroAreas.objects.exists()


def test_sem_credencial_recebe_401(base):
    assert Client().post(_url(base), data=_corpo(base), content_type='application/json').status_code == 401


def test_com_a_acao_a_api_grava_e_devolve_a_montagem(base):
    resposta = _post(base, base.admin, _corpo(base))
    assert resposta.status_code == 201
    corpo = resposta.json()
    assert [l['percentual'] for l in corpo['linhas']] == ['90.02', '9.98']
    assert corpo['total_uniao']['rotulo'] == 'Sem dados'


def test_api_sem_corpo_valido_recebe_422(base):
    resposta = Client().post(_url(base), data='{"estudo_id": "nao é número"}', content_type='application/json',
                             headers=_token(base.admin))
    assert resposta.status_code == 422


def test_numero_json_com_centavos_guarda_o_valor_exato(base):
    # JSON com número (não texto): 720.13 vai como 720.13, sem passar por float (centavos exatos).
    corpo = _corpo(base, linhas=[{'classe': 'Cultivo', 'area_informada': 720.13}, {'classe': 'Reserva', 'area_informada': 79.87}])
    resposta = _post(base, base.admin, corpo)
    assert resposta.status_code == 201
    assert [l['area_informada'] for l in resposta.json()['linhas']] == ['720.13', '79.87']


# --- T5.3: importação de planilha (R31) e escape na exportação (ALTO-6). Planilha gerada no teste; nenhum dado real ------------


def _xlsx(*linhas, cabecalho=True):
    """`.xlsx` em memória: linha 1 é cabeçalho (como o modelo), depois as linhas dadas. Texto que começa com `=` vira fórmula."""
    livro = Workbook()
    folha = livro.worksheets[0]
    if cabecalho:
        folha.append(['classe', 'área informada', 'sobreposta'])
    for linha in linhas:
        folha.append(list(linha))
    arquivo = io.BytesIO()
    livro.save(arquivo)
    return arquivo.getvalue()


def _importar(base, dados, *, pessoa=None, referencia: str | None = '800.00'):
    return quadro_areas.importar_planilha(pessoa or base.admin, base.cenario.f1, base.estudo.pk, referencia_texto=referencia,
                                          dados=dados)


def _post_planilha(base, pessoa, dados, *, estudo_id=None):
    arquivo = SimpleUploadedFile('quadro.xlsx', dados, content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    campos = {'arquivo': arquivo, 'estudo_id': str(base.estudo.pk if estudo_id is None else estudo_id), 'referencia': '800.00'}
    return Client().post(f'{_url(base)}/planilha', data=campos, headers=_token(pessoa))


def test_planilha_valida_grava_quadro_com_origem_planilha(base):
    quadro = _importar(base, _xlsx(('Cultivo', 720.13, False), ('Reserva', 79.87, None)))
    assert quadro['origem'] == 'planilha'
    assert [(l['area_informada'], l['percentual']) for l in quadro['linhas']] == [('720.13', '90.02'), ('79.87', '9.98')]
    assert quadro['area_referencia'] == '800.00'
    assert QuadroAreas.objects.get(pk=quadro['quadro_id']).origem == 'planilha'
    assert EventoAuditoria.objects.get(acao='quadro_alterado', alvo_id=quadro['quadro_id']).detalhes['contagem'] == 2


def test_planilha_area_vazia_e_nao_informada_e_nunca_zero(base):
    quadro = _importar(base, _xlsx(('Cultivo', None, None), ('Reserva', 79.87, None)), referencia=None)
    assert (quadro['linhas'][0]['area_informada'], quadro['linhas'][0]['rotulo']) == (None, 'não informada')
    assert quadro['area_referencia'] is None


def test_planilha_sem_linhas_de_dados_e_recusada(base):
    dados = _xlsx()
    with pytest.raises(quadro_areas.RecusaQuadro):
        _importar(base, dados)
    assert not QuadroAreas.objects.exists()


def test_formula_na_area_e_recusada_e_nada_e_gravado(base):
    dados = _xlsx(('Cultivo', '=720.13+0', None))
    with pytest.raises(quadro_areas.RecusaQuadro) as erro:
        _importar(base, dados)
    assert erro.value.erros == ['linha 2: fórmula não aceita na área']
    assert not QuadroAreas.objects.exists()


def test_formula_na_classe_e_recusada(base):
    dados = _xlsx(('=SOMA(A1:A2)', 1.0, None))
    with pytest.raises(quadro_areas.RecusaQuadro):
        _importar(base, dados)
    assert not QuadroAreas.objects.exists()


def test_numero_com_mais_de_duas_casas_e_recusado(base):
    dados = _xlsx(('Cultivo', 720.131, None))
    with pytest.raises(quadro_areas.RecusaQuadro) as erro:
        _importar(base, dados)
    assert erro.value.erros == ['linha 2: no máximo duas casas decimais']
    assert not QuadroAreas.objects.exists()


def test_area_em_texto_ambigua_e_recusada(base):
    dados = _xlsx(('Cultivo', '720,13', None))
    with pytest.raises(quadro_areas.RecusaQuadro) as erro:
        _importar(base, dados)
    assert erro.value.erros == ['linha 2: área deve ser número, não texto']


def test_tudo_ou_nada_uma_linha_ruim_nao_grava_nenhuma(base):
    dados = _xlsx(('Cultivo', 720.13, None), ('Reserva', 79.87, None), ('Pasto', -1, None))
    with pytest.raises(quadro_areas.RecusaQuadro) as erro:
        _importar(base, dados)
    assert erro.value.erros == ['linha 4: área não pode ser negativa']
    assert not QuadroAreas.objects.exists()
    assert not ItemQuadroArea.objects.exists()


@pytest.mark.parametrize('linha, erro', [
    ((12, 1.0, None), 'linha 2: classe obrigatória, em texto, de até 200 caracteres'),
    (('  ', 1.0, None), 'linha 2: classe obrigatória, em texto, de até 200 caracteres'),
    (('Cultivo', 1.0, 'sim'), 'linha 2: sobreposta deve ser verdadeiro ou falso'),
], ids=['classe_numero', 'classe_vazia', 'sobreposta_texto'])
def test_linha_com_tipo_invalido_e_recusada(base, linha, erro):
    dados = _xlsx(linha)
    with pytest.raises(quadro_areas.RecusaQuadro) as recusa:
        _importar(base, dados)
    assert recusa.value.erros == [erro]
    assert not QuadroAreas.objects.exists()


@pytest.mark.parametrize('referencia', ['abc', '1,5'], ids=['texto', 'virgula'])
def test_referencia_que_nao_e_decimal_e_recusada(base, referencia):
    dados = _xlsx(('Cultivo', 1.0, None))
    with pytest.raises(quadro_areas.RecusaQuadro):
        _importar(base, dados, referencia=referencia)
    assert not QuadroAreas.objects.exists()


@pytest.mark.parametrize('dados', [b'', b'nao e planilha', b'PK\x03\x04 lixo'], ids=['vazio', 'texto', 'zip_quebrado'])
def test_arquivo_que_nao_e_xlsx_e_recusado(base, dados):
    with pytest.raises(quadro_areas.RecusaQuadro):
        _importar(base, dados)
    assert not QuadroAreas.objects.exists()


def test_zip_que_nao_e_planilha_e_recusado(base):
    arquivo = io.BytesIO()
    with zipfile.ZipFile(arquivo, 'w') as zf:
        zf.writestr('readme.txt', 'sem planilha')
    dados = arquivo.getvalue()
    with pytest.raises(quadro_areas.RecusaQuadro):
        _importar(base, dados)
    assert not QuadroAreas.objects.exists()


def _reescrever_aba(dados, padrao, novo):
    """Troca no XML da primeira aba (`xl/worksheets/sheet1.xml`) o trecho que casa com `padrao`. Exige uma troca: senão o teste
    estaria medindo um `.xlsx` que não é o que descreve."""
    origem = zipfile.ZipFile(io.BytesIO(dados))
    saida = io.BytesIO()
    trocas = 0
    with zipfile.ZipFile(saida, 'w', zipfile.ZIP_DEFLATED) as destino:
        for info in origem.infolist():
            conteudo = origem.read(info.filename)
            if info.filename == 'xl/worksheets/sheet1.xml':
                texto, trocas = re.subn(padrao, novo, conteudo.decode('utf-8'), count=1)
                conteudo = texto.encode('utf-8')
            destino.writestr(info.filename, conteudo)
    assert trocas == 1
    return saida.getvalue()


def test_dimensao_declarada_menor_que_os_dados_nao_corta_as_linhas(base):
    # A `<dimension>` declara só a linha 1, mas há duas linhas de dados: a leitura percorre a aba inteira (read_only do openpyxl).
    dados = _reescrever_aba(_xlsx(('Cultivo', 720.13, False), ('Reserva', 79.87, None)),
                            r'<dimension ref="[^"]*"\s*/>', '<dimension ref="A1:C1"/>')
    quadro = _importar(base, dados)
    assert [linha['classe'] for linha in quadro['linhas']] == ['Cultivo', 'Reserva']


def test_teto_de_linhas_ainda_recusa_com_dimensao_pequena(base, monkeypatch):
    # Dimensão declarada pequena não pode burlar o teto: três linhas de dados com teto 2 são recusadas.
    monkeypatch.setattr(quadro_areas, 'MAXIMO_LINHAS', 2)
    dados = _reescrever_aba(_xlsx(('A', 1.0, None), ('B', 1.0, None), ('C', 1.0, None)),
                            r'<dimension ref="[^"]*"\s*/>', '<dimension ref="A1:C1"/>')
    with pytest.raises(quadro_areas.RecusaQuadro) as erro:
        _importar(base, dados)
    assert erro.value.erros == [quadro_areas.MENSAGEM_LINHAS_DEMAIS.format(2)]
    assert not QuadroAreas.objects.exists()


def test_indice_de_texto_compartilhado_inexistente_e_ilegivel(base):
    # Célula `t="s"` apontando para fora da tabela de textos: o openpyxl levanta IndexError ao ler; vira recusa legível, não erro 500.
    # O openpyxl grava texto como `inlineStr`; a célula passa a apontar para o índice 999 de uma tabela que não existe.
    dados = _reescrever_aba(_xlsx(('Cultivo', 720.13, None)), r'<c r="A2" t="inlineStr"><is><t>Cultivo</t></is></c>',
                            '<c r="A2" t="s"><v>999</v></c>')
    with pytest.raises(quadro_areas.RecusaQuadro) as erro:
        _importar(base, dados)
    assert erro.value.erros == [quadro_areas.MENSAGEM_ILEGIVEL]
    assert not QuadroAreas.objects.exists()


def test_importar_sem_a_acao_recusa_antes_de_ler_o_arquivo(base):
    # Sem a ação, o arquivo nem é lido: 404 (Fazenda.DoesNotExist) mesmo com bytes que não são planilha.
    with pytest.raises(Fazenda.DoesNotExist):
        _importar(base, b'nao e planilha', pessoa=base.tecnica)
    assert not QuadroAreas.objects.exists()


def test_escape_de_formula_na_exportacao(base):
    # ALTO-6: texto que começa com = + - @ tabulador ou retorno ganha apóstrofo; o resto passa igual.
    assert quadro_areas.escapar_celula_exportacao('=SOMA(A1:A2)') == "'=SOMA(A1:A2)"
    assert quadro_areas.escapar_celula_exportacao('+1') == "'+1"
    assert quadro_areas.escapar_celula_exportacao('-1') == "'-1"
    assert quadro_areas.escapar_celula_exportacao('@x') == "'@x"
    assert quadro_areas.escapar_celula_exportacao('\tx') == "'\tx"
    assert quadro_areas.escapar_celula_exportacao('\rx') == "'\rx"
    # OWASP (2026-12-11): avanço de linha e variantes de largura total também viram fórmula em algumas localidades.
    assert quadro_areas.escapar_celula_exportacao('\nx') == "'\nx"
    assert quadro_areas.escapar_celula_exportacao('＝SOMA(A1)') == "'＝SOMA(A1)"
    assert quadro_areas.escapar_celula_exportacao('＋1') == "'＋1"
    assert quadro_areas.escapar_celula_exportacao('－1') == "'－1"
    assert quadro_areas.escapar_celula_exportacao('＠x') == "'＠x"
    assert quadro_areas.escapar_celula_exportacao('Cultivo') == 'Cultivo'
    assert quadro_areas.escapar_celula_exportacao('a=b') == 'a=b'
    assert quadro_areas.escapar_celula_exportacao(None) is None
    assert quadro_areas.escapar_celula_exportacao(Decimal('1.00')) == Decimal('1.00')


def test_api_planilha_com_a_acao_grava_e_devolve_201(base):
    resposta = _post_planilha(base, base.admin, _xlsx(('Cultivo', 720.13, None), ('Reserva', 79.87, None)))
    assert resposta.status_code == 201
    assert resposta.json()['origem'] == 'planilha'
    assert [l['percentual'] for l in resposta.json()['linhas']] == ['90.02', '9.98']


def test_api_planilha_sem_a_acao_responde_404_e_nao_grava(base):
    resposta = _post_planilha(base, base.tecnica, _xlsx(('Cultivo', 720.13, None)))
    assert resposta.status_code == 404
    assert resposta.json() == {'detalhe': 'nao_encontrado'}
    assert not QuadroAreas.objects.exists()


def test_api_planilha_sem_credencial_recebe_401(base):
    arquivo = SimpleUploadedFile('q.xlsx', _xlsx(('Cultivo', 1.0, None)))
    assert Client().post(f'{_url(base)}/planilha', data={'arquivo': arquivo, 'estudo_id': str(base.estudo.pk)}).status_code == 401


def test_api_planilha_com_formula_responde_422_e_nao_grava(base):
    resposta = _post_planilha(base, base.admin, _xlsx(('Cultivo', '=1+1', None)))
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == ['linha 2: fórmula não aceita na área']
    assert not QuadroAreas.objects.exists()


def test_api_planilha_sem_arquivo_ou_estudo_responde_422(base):
    sem_arquivo = Client().post(f'{_url(base)}/planilha', data={'estudo_id': str(base.estudo.pk)}, headers=_token(base.admin))
    assert sem_arquivo.status_code == 422
    estudo_invalido = _post_planilha(base, base.admin, _xlsx(('Cultivo', 1.0, None)), estudo_id='nao-numero')
    assert estudo_invalido.status_code == 422
    assert not QuadroAreas.objects.exists()


# Regressão (Codex P2): célula numérica com texto no XML levantava ValueError na iteração das linhas (fora do tratamento) e a
# rota respondia 500. O .xlsx abaixo é montado à mão em ZIP OOXML: a célula B2 tem `<v>abc</v>` sem `t`, ou seja, número.

_XML = '<?xml version="1.0" encoding="UTF-8"?>'
_NS_PLANILHA = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
_NS_RELACAO = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'


def _xlsx_com_celula_b2(celula_b2, *, abas='<sheet name="Quadro" sheetId="1" r:id="rId1"/>'):
    partes = {
        '[Content_Types].xml': f'{_XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                               '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                               '<Default Extension="xml" ContentType="application/xml"/>'
                               '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.'
                               'spreadsheetml.sheet.main+xml"/>'
                               '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-'
                               'officedocument.spreadsheetml.worksheet+xml"/></Types>',
        '_rels/.rels': f'{_XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                       f'<Relationship Id="rId1" Type="{_NS_RELACAO}/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        'xl/workbook.xml': f'{_XML}<workbook xmlns="{_NS_PLANILHA}" xmlns:r="{_NS_RELACAO}"><sheets>{abas}</sheets></workbook>',
        'xl/_rels/workbook.xml.rels': f'{_XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                                      f'<Relationship Id="rId1" Type="{_NS_RELACAO}/worksheet" Target="worksheets/sheet1.xml"/>'
                                      '</Relationships>',
        'xl/worksheets/sheet1.xml': f'{_XML}<worksheet xmlns="{_NS_PLANILHA}"><sheetData>'
                                    '<row r="1"><c r="A1" t="inlineStr"><is><t>classe</t></is></c></row>'
                                    f'<row r="2"><c r="A2" t="inlineStr"><is><t>Cultivo</t></is></c>{celula_b2}</row>'
                                    '</sheetData></worksheet>',
    }
    arquivo = io.BytesIO()
    with zipfile.ZipFile(arquivo, 'w') as zf:
        for nome, conteudo in partes.items():
            zf.writestr(nome, conteudo)
    return arquivo.getvalue()


def test_xlsx_com_numero_textual_no_xml_e_recusado_sem_excecao(base):
    dados = _xlsx_com_celula_b2('<c r="B2"><v>abc</v></c>')
    with pytest.raises(quadro_areas.RecusaQuadro) as erro:
        _importar(base, dados)
    assert erro.value.erros == ['planilha ilegível: conteúdo de célula não pode ser lido']
    assert not QuadroAreas.objects.exists()


def test_api_xlsx_com_numero_textual_responde_422_e_nao_500(base):
    resposta = _post_planilha(base, base.admin, _xlsx_com_celula_b2('<c r="B2"><v>abc</v></c>'))
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == ['planilha ilegível: conteúdo de célula não pode ser lido']
    assert not QuadroAreas.objects.exists()


def test_xlsx_montado_a_mao_com_numero_valido_e_lido(base):
    # Controle do helper: a mesma planilha com número válido passa, então a recusa acima vem do valor, não da montagem.
    quadro = _importar(base, _xlsx_com_celula_b2('<c r="B2"><v>720.13</v></c>'))
    assert quadro['linhas'][0]['area_informada'] == '720.13'


def test_planilha_no_limite_de_linhas_e_aceita(base, monkeypatch):
    monkeypatch.setattr(quadro_areas, 'MAXIMO_LINHAS', 2)
    quadro = _importar(base, _xlsx(('Cultivo', 1.0, None), ('Reserva', 2.0, None)), referencia=None)
    assert len(quadro['linhas']) == 2


def test_planilha_acima_do_limite_de_linhas_e_recusada_e_nada_e_gravado(base, monkeypatch):
    monkeypatch.setattr(quadro_areas, 'MAXIMO_LINHAS', 2)
    dados = _xlsx(('Cultivo', 1.0, None), ('Reserva', 2.0, None), ('Pasto', 3.0, None))
    with pytest.raises(quadro_areas.RecusaQuadro) as erro:
        _importar(base, dados)
    assert erro.value.erros == ['planilha com mais de 2 linhas de dados']
    assert not QuadroAreas.objects.exists()
    assert not ItemQuadroArea.objects.exists()


def test_planilha_sem_aba_e_recusada(base):
    dados = _xlsx_com_celula_b2('<c r="B2"><v>1</v></c>', abas='')  # o openpyxl não grava livro sem aba visível: monta-se à mão
    with pytest.raises(quadro_areas.RecusaQuadro) as erro:
        _importar(base, dados)
    assert erro.value.erros == ['planilha sem abas']
    assert not QuadroAreas.objects.exists()
