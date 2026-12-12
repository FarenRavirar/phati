"""Atributo restrito nas saídas (spec 017, T05.8 a T05.11; R34, R35; C1, C2, C5; A11). Dado sintético.

Coluna "CPF do titular" é restrita pelo padrão pessoal de fábrica (decisão 28). Quem não tem a categoria "Dado pessoal"
(técnico e usuário sem a categoria) não a lê na lista, no filtro, na busca, na exportação, na cultura da área nem nas
opções de cultura da revisão. Administrador e a pessoa com a categoria leem. A API é chamada pela URL real, com token.
"""

import json
from datetime import date
from types import SimpleNamespace

import pytest
from django.contrib.auth.models import AnonymousUser
from django.test import Client

from catalogo.area import resolver_divisao
from catalogo import regras
from catalogo.atributos import atributos_visiveis, nomes_lidos
from catalogo.exportacao_area import exportar_area
from catalogo.envios import criar_envio
from catalogo.models import AtributoVersao, Camada, CamadaEsperada, EnvioCamada, Feicao, ItemRevisao, MarcaAtributo, RevisaoEstudo
from catalogo import publicacao
from catalogo.publicacao import AlvoDaPublicacao, RecusaPublicacao, ler_previa, publicar_envio
from catalogo.padroes_pessoais import carregar_padroes_pessoais
from catalogo.testes.suporte_area import atributo, feicao, nova_camada
from catalogo.testes.suporte_revisao import na_revisao_vigente
from identidade import sessao
from permissao.categorias_dado import NOME_CATEGORIA_PESSOAL
from permissao.models import Cargo, CargoPermissao, CategoriaDado, ConcessaoCategoria
from projeto.revisoes_paginas import _opcoes_de_cultura

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])
METADADOS = {'nome': 'Camada sintetica', 'tema': 'Solo', 'origem': 'Levantamento sintetico'}

COLUNA_PESSOAL = 'CPF do titular'
COLUNA_COMUM = 'valor'
COLUNA_MARCADA = 'Renda do arrendatario'
VALOR_PESSOAL = 'titular sintetico'


@pytest.fixture
def mundo(catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    """Camada com uma feição no nó T1, colunas comum e restrita, e a versão na revisão vigente do estudo."""
    m = SimpleNamespace(x=cenario.x, f1=cenario.f1, t1=cenario.t1, g1=cenario.g1)
    m.admin = fabrica_pessoa('Admin sintetico')
    conceder_direto(m.admin, cenario.cargos_x['administrador'], cenario.x)
    m.tecnica = fabrica_pessoa('Tecnica sem categoria')
    conceder_direto(m.tecnica, cenario.cargos_x['tecnico'], cenario.f1)
    m.usuario = fabrica_pessoa('Usuario sem categoria')
    conceder_direto(m.usuario, cenario.cargos_x['usuario'], cenario.f1)
    carregar_padroes_pessoais(cenario.x)
    m.categoria = CategoriaDado.objects.get(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL)
    m.tecnica_com_categoria = fabrica_pessoa('Tecnica com categoria')
    conceder_direto(m.tecnica_com_categoria, cenario.cargos_x['tecnico'], cenario.f1, categorias=(m.categoria,))
    m.estudo, m.camada, m.versao = nova_camada(cenario.f1, m.admin)
    atributo(m.versao, COLUNA_COMUM)
    atributo(m.versao, COLUNA_PESSOAL)
    feicao(m.versao, sub_area=cenario.t1, valores={COLUNA_COMUM: 'soja', COLUNA_PESSOAL: VALOR_PESSOAL})
    na_revisao_vigente(m.camada, m.admin)
    return m


@pytest.fixture
def divisao_com_cultura_restrita(mundo, cenario, conceder_direto):
    """O item vigente da camada é a divisão (coluna_no) e tem a cultura na coluna restrita. Exportadora técnica com
    `exportar_dados` e `ver` na fazenda, sem categoria."""
    ItemRevisao.objects.filter(camada=mundo.camada).update(coluna_no='NOME', coluna_cultura=COLUNA_PESSOAL)
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Exportadora tecnica', base='tecnico')
    CargoPermissao.objects.bulk_create([
        CargoPermissao(cargo=cargo, permissao_id='exportar_dados'), CargoPermissao(cargo=cargo, permissao_id='ver'),
    ])
    conceder_direto(mundo.tecnica, cargo, mundo.f1)
    return ItemRevisao.objects.get(camada=mundo.camada)


def _cabecalho(pessoa):
    return {'Authorization': f'Bearer {sessao.emitir_acesso(pessoa, "teste")}'}


def _feicoes(pessoa, camada, query=''):
    return Client().get(f'/api/v1/camadas/{camada.publico_id}/versoes/1/feicoes{query}', headers=_cabecalho(pessoa))


# --- API: lista, filtro e busca (R34, R35) ----------------------------------------------------------------------------

def test_admin_le_a_coluna_restrita_na_lista(mundo):
    resposta = _feicoes(mundo.admin, mundo.camada)
    assert resposta.status_code == 200
    assert resposta.json()['itens'][0]['valores'] == {COLUNA_COMUM: 'soja', COLUNA_PESSOAL: VALOR_PESSOAL}


@pytest.mark.parametrize('pessoa', ['tecnica', 'usuario'])
def test_tecnico_e_usuario_sem_categoria_nao_veem_a_coluna_na_lista(mundo, pessoa):
    resposta = _feicoes(getattr(mundo, pessoa), mundo.camada)
    assert resposta.status_code == 200
    assert resposta.json()['itens'][0]['valores'] == {COLUNA_COMUM: 'soja'}


def test_pessoa_com_a_categoria_le_a_coluna(mundo):
    resposta = _feicoes(mundo.tecnica_com_categoria, mundo.camada)
    assert resposta.json()['itens'][0]['valores'][COLUNA_PESSOAL] == VALOR_PESSOAL


def test_filtro_em_coluna_restrita_sem_categoria_responde_422(mundo):
    # Negativo (R35): a coluna restrita some do filtro; a resposta é a de coluna inexistente.
    resposta = _feicoes(mundo.tecnica, mundo.camada, f'?coluna={COLUNA_PESSOAL}&valor={VALOR_PESSOAL}')
    assert resposta.status_code == 422
    assert b'filtro_invalido' in resposta.content
    assert VALOR_PESSOAL.encode() not in resposta.content  # C7: a resposta de erro não traz o valor


def test_filtro_em_coluna_restrita_com_categoria_funciona(mundo):
    resposta = _feicoes(mundo.admin, mundo.camada, f'?coluna={COLUNA_PESSOAL}&valor={VALOR_PESSOAL}')
    assert resposta.status_code == 200
    assert len(resposta.json()['itens']) == 1


def test_busca_nao_casa_texto_de_coluna_restrita_sem_categoria(mundo):
    # Negativo (R35): o texto existe só na coluna restrita; quem não a lê não acha a feição por ele.
    assert _feicoes(mundo.tecnica, mundo.camada, '?busca=titular').json()['itens'] == []
    assert len(_feicoes(mundo.admin, mundo.camada, '?busca=titular').json()['itens']) == 1


def test_padrao_sem_categoria_na_empresa_deixa_a_coluna_restrita(mundo, cenario):
    # Caminho infeliz (C1): sem a categoria "Dado pessoal" na empresa, o técnico sem categoria continua sem a coluna.
    ConcessaoCategoria.objects.filter(categoria=mundo.categoria).delete()  # as concessões soltam a categoria antes
    CategoriaDado.objects.filter(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL).delete()
    resposta = _feicoes(mundo.tecnica, mundo.camada)
    assert COLUNA_PESSOAL not in resposta.json()['itens'][0]['valores']


# --- exportação (R34, R16) ---------------------------------------------------------------------------------------------

# --- Resultado de regra sobre coluna restrita (R34): quem não lê a coluna não vê nome, contagem nem grupo dela -----------

def _regra_de_unicidade_na_coluna_restrita(mundo, cenario):
    """Duas feições com o mesmo valor da coluna restrita: a unicidade acusa grupo repetido, com os ids das feições."""
    feicao(mundo.versao, sub_area=cenario.t1, valores={COLUNA_COMUM: 'milho', COLUNA_PESSOAL: VALOR_PESSOAL})
    regra = regras.Regra.objects.create(empresa=cenario.x, codigo='uni_titular', versao=1, tipo='unicidade',
                                        parametros={'atributo': COLUNA_PESSOAL}, severidade='alerta_de_regra')
    revisao = ItemRevisao.objects.get(camada=mundo.camada).revisao
    regras.executar_regras(mundo.admin, revisao, [regra])


def test_regra_sobre_coluna_restrita_sem_leitura_nao_mostra_nome_nem_grupo(mundo, cenario):
    _regra_de_unicidade_na_coluna_restrita(mundo, cenario)
    itens = regras.resultados_da_fazenda(mundo.tecnica, cenario.f1)
    assert [(item['motivo'], item['detalhe'], item['fora_do_seu_alcance']) for item in itens] == [
        (regras.MOTIVO_ATRIBUTO_RESTRITO, {}, 0)]
    assert COLUNA_PESSOAL not in json.dumps(itens)


def test_regra_sobre_coluna_restrita_com_categoria_mostra_o_grupo(mundo, cenario):
    _regra_de_unicidade_na_coluna_restrita(mundo, cenario)
    com_categoria = regras.resultados_da_fazenda(mundo.tecnica_com_categoria, cenario.f1)
    assert len(com_categoria) == 1
    assert 'repetido' in com_categoria[0]['motivo']
    # A unicidade grava o grupo dentro de `modos` (regras._unicidade -> _agregar), não no topo do detalhe.
    grupos = com_categoria[0]['detalhe']['modos'][0]['grupos']
    assert len(grupos) == 1
    assert len(grupos[0]) == 2
    administrador = regras.resultados_da_fazenda(mundo.admin, cenario.f1)
    assert 'repetido' in administrador[0]['motivo']


def test_motivo_de_atributo_ausente_nao_expoe_o_nome_da_coluna_restrita(mundo, cenario):
    # Achado CodeRabbit 4: sem valor em nenhuma feição, o motivo não traz o nome da coluna. Quem lê a coluna vê o motivo
    # "atributo ausente em todas as feições". Quem não lê (Codex P1, fail-closed: a regra abrange feições sem id no detalhe)
    # vê o motivo neutro. O estado é o mesmo para os dois (sem regressão de estado).
    Feicao.objects.filter(versao=mundo.versao).update(valores={COLUNA_COMUM: 'soja', COLUNA_PESSOAL: None})
    regra = regras.Regra.objects.create(empresa=cenario.x, codigo='uni_titular', versao=1, tipo='unicidade',
                                        parametros={'atributo': COLUNA_PESSOAL}, severidade='alerta_de_regra')
    revisao = ItemRevisao.objects.get(camada=mundo.camada).revisao
    regras.executar_regras(mundo.admin, revisao, [regra])
    lida = next(i for i in regras.resultados_da_fazenda(mundo.tecnica_com_categoria, cenario.f1) if i['regra'] == 'uni_titular')
    oculta = next(i for i in regras.resultados_da_fazenda(mundo.tecnica, cenario.f1) if i['regra'] == 'uni_titular')
    assert (lida['estado'], lida['motivo']) == ('nao_verificado', 'atributo ausente em todas as feições')
    assert (oculta['estado'], oculta['motivo']) == ('nao_verificado', regras.MOTIVO_ATRIBUTO_RESTRITO)
    assert COLUNA_PESSOAL not in json.dumps(oculta)


def test_duas_regras_sobre_a_mesma_feicao_neutralizam_so_a_da_coluna_restrita(mundo, cenario):
    # Achado CodeRabbit 6: a neutralização é por resultado. A regra sobre a coluna restrita sai sem motivo nem detalhe; a
    # regra sobre a coluna lida, citando as mesmas feições, mantém o motivo e o grupo (ids filtrados por alcance).
    feicao(mundo.versao, sub_area=cenario.t1, valores={COLUNA_COMUM: 'milho', COLUNA_PESSOAL: VALOR_PESSOAL})
    Feicao.objects.filter(versao=mundo.versao).update(valores={COLUNA_COMUM: 'milho', COLUNA_PESSOAL: VALOR_PESSOAL})
    restrita = regras.Regra.objects.create(empresa=cenario.x, codigo='uni_titular', versao=1, tipo='unicidade',
                                           parametros={'atributo': COLUNA_PESSOAL}, severidade='alerta_de_regra')
    comum = regras.Regra.objects.create(empresa=cenario.x, codigo='uni_comum', versao=1, tipo='unicidade',
                                        parametros={'atributo': COLUNA_COMUM}, severidade='alerta_de_regra')
    revisao = ItemRevisao.objects.get(camada=mundo.camada).revisao
    regras.executar_regras(mundo.admin, revisao, [restrita, comum])
    itens = {i['regra']: i for i in regras.resultados_da_fazenda(mundo.tecnica, cenario.f1)}
    assert itens['uni_titular']['motivo'] == regras.MOTIVO_ATRIBUTO_RESTRITO
    assert itens['uni_titular']['detalhe'] == {}
    assert itens['uni_comum']['motivo'] != regras.MOTIVO_ATRIBUTO_RESTRITO
    assert 'repetido' in itens['uni_comum']['motivo']
    grupos = itens['uni_comum']['detalhe']['modos'][0]['grupos']
    assert len(grupos) == 1
    assert len(grupos[0]) == 2


def _regra_de_validade_sem_data_na_coluna_restrita(mundo, cenario):
    """Feição sem data na coluna restrita: a validade acusa "validade ausente ou inválida" sem id no detalhe (`_validade`)."""
    Feicao.objects.filter(versao=mundo.versao).update(valores={COLUNA_COMUM: 'soja', COLUNA_PESSOAL: None})
    regra = regras.Regra.objects.create(empresa=cenario.x, codigo='valida_titular', versao=1, tipo='validade',
                                        parametros={'atributo': COLUNA_PESSOAL}, severidade='alerta_de_regra')
    revisao = ItemRevisao.objects.get(camada=mundo.camada).revisao
    RevisaoEstudo.objects.filter(pk=revisao.pk).update(data_referencia=date(2026, 12, 1))  # `_validade` exige a data da revisão
    revisao.refresh_from_db()
    regras.executar_regras(mundo.admin, revisao, [regra])


def test_validade_sem_data_na_coluna_restrita_nao_mostra_contagem_a_quem_nao_le(mundo, cenario):
    # Negativo (R34, achado Codex P1): a contagem "em N feição(ões)" sai do motivo e a regra vira motivo neutro, mesmo sem id.
    _regra_de_validade_sem_data_na_coluna_restrita(mundo, cenario)
    itens = regras.resultados_da_fazenda(mundo.tecnica, cenario.f1)
    assert [(item['motivo'], item['detalhe'], item['fora_do_seu_alcance']) for item in itens] == [
        (regras.MOTIVO_ATRIBUTO_RESTRITO, {}, 0)]
    assert 'validade ausente' not in json.dumps(itens)


def test_validade_sem_data_na_coluna_lida_mantem_a_contagem(mundo, cenario):
    # Controle (R34): quem tem a categoria lê a coluna e vê o motivo com a contagem.
    _regra_de_validade_sem_data_na_coluna_restrita(mundo, cenario)
    itens = regras.resultados_da_fazenda(mundo.tecnica_com_categoria, cenario.f1)
    assert [item['motivo'] for item in itens] == ['validade ausente ou inválida em 1 feição(ões)']


def test_exportacao_nao_sai_com_a_coluna_restrita_para_quem_nao_le(mundo, divisao_com_cultura_restrita):
    colecao = exportar_area(mundo.tecnica, mundo.estudo, 'divisao')
    assert colecao['features'], 'a feição do nó tem de sair'
    for feature in colecao['features']:
        assert COLUNA_PESSOAL not in feature['properties']
        assert VALOR_PESSOAL not in str(feature)


def test_exportacao_leva_a_coluna_restrita_para_o_administrador(mundo, divisao_com_cultura_restrita):
    colecao = exportar_area(mundo.admin, mundo.estudo, 'divisao')
    assert colecao['features'][0]['properties'][COLUNA_PESSOAL] == VALOR_PESSOAL


# --- cultura da área (R34, `_cultura_do_item`) -------------------------------------------------------------------------

def test_cultura_restrita_nao_sai_para_quem_nao_le(mundo, divisao_com_cultura_restrita):
    _, cultura, _ = resolver_divisao(mundo.tecnica, mundo.t1)
    assert cultura is None


def test_cultura_restrita_sai_para_o_administrador(mundo, divisao_com_cultura_restrita):
    _, cultura, _ = resolver_divisao(mundo.admin, mundo.t1)
    assert cultura is not None
    assert cultura.valores == (VALOR_PESSOAL,)


def test_cultura_restrita_sai_para_quem_tem_a_categoria(mundo, divisao_com_cultura_restrita):
    # Controle (R34): quem tem a categoria pessoal lê a cultura da coluna restrita no nó; o negativo fica no teste acima.
    _, cultura, _ = resolver_divisao(mundo.tecnica_com_categoria, mundo.t1)
    assert cultura is not None
    assert cultura.valores == (VALOR_PESSOAL,)


# --- opções de cultura da revisão (R34, `_opcoes_de_cultura`) ----------------------------------------------------------

def test_opcoes_de_cultura_omitem_a_coluna_restrita_para_quem_nao_le(mundo, divisao_com_cultura_restrita):
    rotulos = [opcao['rotulo'] for opcao in _opcoes_de_cultura(mundo.tecnica, divisao_com_cultura_restrita)]
    assert COLUNA_PESSOAL not in rotulos
    assert COLUNA_COMUM in rotulos


def test_opcoes_de_cultura_trazem_a_coluna_restrita_para_o_administrador(mundo, divisao_com_cultura_restrita):
    rotulos = [opcao['rotulo'] for opcao in _opcoes_de_cultura(mundo.admin, divisao_com_cultura_restrita)]
    assert COLUNA_PESSOAL in rotulos


# --- prévia do envio (R34, C5, C7): o envio não tem versão, então a decisão é por nome e lugar -------------------------

@pytest.fixture
def camadas(settings, tmp_path):
    settings.CAMADAS_DIR = tmp_path / 'camadas'
    settings.CAMADAS_DIR.mkdir()
    return settings.CAMADAS_DIR


def _envio_com_coluna_restrita(mundo):
    """Envio sintético com a coluna comum e a restrita, enviado pelo administrador na fazenda F1."""
    dados = json.dumps({'type': 'FeatureCollection', 'features': [{
        'type': 'Feature', 'properties': {COLUNA_COMUM: 'soja', COLUNA_PESSOAL: VALOR_PESSOAL},
        'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]},
    }]}).encode()
    return criar_envio(mundo.admin, mundo.f1, dados, nome_original='camada.geojson')


def test_previa_lista_a_coluna_restrita_para_o_administrador(camadas, mundo):
    previa = ler_previa(_envio_com_coluna_restrita(mundo), mundo.admin)
    assert COLUNA_PESSOAL in previa['colunas']
    assert COLUNA_PESSOAL in [detalhe['nome'] for detalhe in previa['colunas_detalhe']]


@pytest.mark.parametrize('pessoa', ['tecnica', 'usuario'])
def test_previa_nao_mostra_nome_nem_tipo_da_coluna_restrita_para_quem_nao_le(camadas, mundo, pessoa):
    # Negativo (R34, C7): nem o nome, nem o tipo, nem a contagem da coluna restrita saem; o valor também não.
    previa = ler_previa(_envio_com_coluna_restrita(mundo), getattr(mundo, pessoa))
    assert previa['colunas'] == [COLUNA_COMUM]
    assert [detalhe['nome'] for detalhe in previa['colunas_detalhe']] == [COLUNA_COMUM]
    assert COLUNA_PESSOAL not in str(previa)
    assert VALOR_PESSOAL not in str(previa)


def test_previa_com_a_categoria_mostra_a_coluna_restrita(camadas, mundo):
    previa = ler_previa(_envio_com_coluna_restrita(mundo), mundo.tecnica_com_categoria)
    assert COLUNA_PESSOAL in previa['colunas']


def test_previa_usa_a_marca_da_camada_esperada_do_destino_ja_vinculado(camadas, mundo, cenario):
    # Envio sem vínculo próprio, mas com destino (camada publicada) já ligado a uma camada esperada que marca a coluna:
    # a marca vale na prévia (PR 149, P-prévia). Negativo: a técnica sem categoria não lê; o administrador lê.
    esperada = CamadaEsperada.objects.create(
        tema=mundo.estudo.tema, empresa=cenario.x, sigla='DEST', nome='Destino', geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=3, ordem_desenho=3,
    )
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=esperada, nome=COLUNA_MARCADA, categoria_dado=mundo.categoria)
    destino = Camada.objects.create(
        estudo=mundo.estudo, empresa=cenario.x, fazenda=cenario.f1, nome='Destino vinculado', camada_esperada=esperada,
    )
    dados = json.dumps({'type': 'FeatureCollection', 'features': [{
        'type': 'Feature', 'properties': {COLUNA_COMUM: 'soja', COLUNA_MARCADA: 'renda sintetica'},
        'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]},
    }]}).encode()
    envio = criar_envio(mundo.admin, mundo.f1, dados, nome_original='camada.geojson')
    EnvioCamada.objects.filter(pk=envio.pk).update(camada=destino)
    envio.refresh_from_db()
    assert envio.camada_esperada_id is None  # sem vínculo próprio: só o destino traz a marca
    assert COLUNA_MARCADA not in ler_previa(envio, mundo.tecnica)['colunas']
    assert COLUNA_MARCADA in ler_previa(envio, mundo.admin)['colunas']


def test_publicacao_nao_quebra_para_quem_envia_sem_a_categoria(camadas, mundo, cenario, fabrica_pessoa, conceder_direto):
    # Trava da pergunta do coordenador: esconder a coluna na prévia não pode impedir a publicação de quem envia.
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Publicadora sem categoria', base='tecnico', de_base=False)
    CargoPermissao.objects.bulk_create([
        CargoPermissao(cargo=cargo, permissao_id='publicar_camada'), CargoPermissao(cargo=cargo, permissao_id='ver'),
    ])
    enviadora = fabrica_pessoa('Envia sem categoria')
    conceder_direto(enviadora, cargo, cenario.f1)
    envio = _envio_com_coluna_restrita(mundo)
    previa = ler_previa(envio, enviadora)
    assert COLUNA_PESSOAL not in previa['colunas']
    # Uma feição, uma escolha de nó (`nos` tem de ter o tamanho das feições; nó ativo da fazenda).
    versao = publicar_envio(enviadora, envio.pk, estudo_id=mundo.estudo.pk, metadados=METADADOS, nos=[mundo.g1.pk],
                            sistema_confirmado=True)
    assert versao.numero == 1
    # A coluna segue na versão publicada (a prévia só esconde, não apaga): quem lê com categoria a vê.
    assert AtributoVersao.objects.filter(versao=versao, nome=COLUNA_PESSOAL).exists()


def test_nomes_lidos_nega_identidade_ausente_e_mantem_as_colunas_comuns(mundo):
    # Caminho infeliz: sem identidade não lê nenhum nome; com identidade sem categoria, só o que não é restrito.
    assert nomes_lidos(AnonymousUser(), mundo.x.pk, mundo.f1.pk, None, [COLUNA_COMUM, COLUNA_PESSOAL]) == set()
    assert nomes_lidos(None, mundo.x.pk, mundo.f1.pk, None, [COLUNA_COMUM, COLUNA_PESSOAL]) == set()
    assert nomes_lidos(mundo.tecnica, mundo.x.pk, mundo.f1.pk, None, [COLUNA_COMUM, COLUNA_PESSOAL]) == {COLUNA_COMUM}
    assert nomes_lidos(mundo.tecnica, mundo.x.pk, mundo.f1.pk, None, []) == set()


def test_marca_da_camada_esperada_vale_na_versao_publicada_como_prevista(camadas, mundo, cenario):
    # Regressão (PR 149, achado 2): a versão publicada como prevista não tem `Camada.camada_esperada`; o vínculo fica no
    # item da revisão. Sem ele a marca não vale e a coluna aparece para técnico sem categoria.
    esperada = CamadaEsperada.objects.create(
        tema=mundo.estudo.tema, empresa=cenario.x, sigla='REN', nome='Renda', geometrias=['ponto'],
        obrigatoriedade='opcional', ordem_cadastro=1, ordem_desenho=1,
    )
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=esperada, nome=COLUNA_MARCADA, categoria_dado=mundo.categoria)
    dados = json.dumps({'type': 'FeatureCollection', 'features': [{
        'type': 'Feature', 'properties': {COLUNA_COMUM: 'soja', COLUNA_MARCADA: 'valor sintetico'},
        'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]},
    }]}).encode()
    envio = criar_envio(mundo.admin, mundo.f1, dados, nome_original='camada.geojson')
    versao = publicar_envio(mundo.admin, envio.pk, estudo_id=mundo.estudo.pk, metadados=METADADOS, nos=[mundo.g1.pk],
                            sistema_confirmado=True, alvo=AlvoDaPublicacao(camada_esperada_id=esperada.pk))
    # Medição: a camada da versão está sem vínculo, e o item da revisão tem o vínculo gravado na publicação.
    assert versao.camada.camada_esperada_id is None
    assert ItemRevisao.objects.filter(versao=versao, camada_esperada=esperada).exists()
    assert COLUNA_MARCADA not in [atributo.nome for atributo in atributos_visiveis(mundo.tecnica, versao)]
    assert COLUNA_MARCADA not in [atributo.nome for atributo in atributos_visiveis(mundo.usuario, versao)]
    assert COLUNA_MARCADA in [atributo.nome for atributo in atributos_visiveis(mundo.tecnica_com_categoria, versao)]
    assert COLUNA_MARCADA in [atributo.nome for atributo in atributos_visiveis(mundo.admin, versao)]


# --- por feição e por nó (PR 149, P1): a categoria de um nó não vale na feição de outro -------------------------------

def test_valor_restrito_sai_so_na_feicao_do_no_com_a_categoria(mundo, cenario, conceder_direto, fabrica_pessoa):
    # P1 na API: `ver` na fazenda sem categoria e categoria pessoal só no T1. A feição de G2 não traz o valor pessoal, a
    # de T1 traz. Filtro e busca casam só nas feições dos nós que a pessoa lê a coluna.
    feicao(mundo.versao, sub_area=cenario.g2, valores={COLUNA_COMUM: 'milho', COLUNA_PESSOAL: 'dado de outro nó'})
    pessoa = fabrica_pessoa('Tecnica da fazenda, categoria so no talhao')
    conceder_direto(pessoa, cenario.cargos_x['tecnico'], cenario.f1)
    conceder_direto(pessoa, cenario.cargos_x['tecnico'], cenario.t1, categorias=(mundo.categoria,))
    itens = _feicoes(pessoa, mundo.camada).json()['itens']
    assert itens[0]['valores'] == {COLUNA_COMUM: 'soja', COLUNA_PESSOAL: VALOR_PESSOAL}
    assert itens[1]['valores'] == {COLUNA_COMUM: 'milho'}
    assert 'dado de outro nó' not in json.dumps(itens)
    # Filtro na coluna restrita casa só a feição de T1, que a pessoa lê.
    filtrada = _feicoes(pessoa, mundo.camada, f'?coluna={COLUNA_PESSOAL}&valor={VALOR_PESSOAL}')
    assert filtrada.status_code == 200
    assert [item['indice'] for item in filtrada.json()['itens']] == [itens[0]['indice']]


def test_filtro_e_busca_na_coluna_restrita_nao_casam_feicao_fora_do_no(mundo, cenario, conceder_direto, fabrica_pessoa):
    # Negativo com contagem (decisão do mantenedor, sub-área): o valor pessoal que só existe no G2 não casa, nem o texto
    # da busca; a resposta não tem total nem contagem de feição que a pessoa não lê.
    feicao(mundo.versao, sub_area=cenario.g2, valores={COLUNA_COMUM: 'milho', COLUNA_PESSOAL: 'dado de outro nó'})
    pessoa = fabrica_pessoa('Tecnica so com categoria no talhao')
    conceder_direto(pessoa, cenario.cargos_x['tecnico'], cenario.f1)
    conceder_direto(pessoa, cenario.cargos_x['tecnico'], cenario.t1, categorias=(mundo.categoria,))
    assert _feicoes(pessoa, mundo.camada, '?coluna=' + COLUNA_PESSOAL + '&valor=dado%20de%20outro%20n%C3%B3').json()['itens'] == []
    assert _feicoes(pessoa, mundo.camada, '?busca=outro%20n').json()['itens'] == []
    resposta = _feicoes(pessoa, mundo.camada, '?busca=titular').json()
    assert [item['valores'][COLUNA_PESSOAL] for item in resposta['itens']] == [VALOR_PESSOAL]
    assert set(resposta) == {'itens', 'limite', 'deslocamento'}


def test_busca_na_coluna_restrita_sem_categoria_em_nenhum_no_nao_casa(mundo):
    # Caminho infeliz (C1): quem não lê a coluna em nó nenhum não a casa na busca, nem pelo texto do valor.
    assert _feicoes(mundo.tecnica, mundo.camada, '?busca=titular').json()['itens'] == []


# --- edição de revisão (PR 149 P2): marca herdada não some para quem não lê a coluna ------------------------------

@pytest.fixture
def revisao_em_analise_com_cultura_restrita(mundo):
    """Revisão em análise com a divisão (coluna NOME) e a cultura na coluna restrita, herdadas do item vigente."""
    from catalogo import revisao as servico_revisao
    AtributoVersao.objects.create(versao=mundo.versao, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk, nome='NOME')
    ItemRevisao.objects.filter(camada=mundo.camada).update(coluna_no='NOME', coluna_cultura=COLUNA_PESSOAL)
    nova = servico_revisao.abrir_em_analise(mundo.estudo, mundo.admin)
    return servico_revisao, nova


def _edicao_da(revisao_estudo):
    from catalogo.models import RevisaoEstudo
    return RevisaoEstudo.objects.get(pk=revisao_estudo.pk).edicao


def _editora_sem_categoria(mundo, cenario, fabrica_pessoa, conceder_direto):
    """Técnica com `publicar_camada` na fazenda e sem a categoria pessoal: edita a revisão, não lê a coluna restrita."""
    from permissao.models import Cargo, CargoPermissao
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Publicadora tecnica', base='tecnico')
    CargoPermissao.objects.bulk_create([
        CargoPermissao(cargo=cargo, permissao_id='publicar_camada'), CargoPermissao(cargo=cargo, permissao_id='ver'),
    ])
    editora = fabrica_pessoa('Publicadora tecnica sem categoria')
    conceder_direto(editora, cargo, cenario.f1)
    return editora


def test_editar_vinculo_preserva_cultura_herdada_que_quem_edita_nao_le(mundo, cenario, fabrica_pessoa, conceder_direto,
                                                                        revisao_em_analise_com_cultura_restrita):
    # P2 (PR 149): editar só o vínculo não pode recusar nem apagar a marca de cultura herdada que a editora não lê.
    servico_revisao, nova = revisao_em_analise_com_cultura_restrita
    editora = _editora_sem_categoria(mundo, cenario, fabrica_pessoa, conceder_direto)
    item = ItemRevisao.objects.get(revisao=nova)
    novo = servico_revisao.editar_item(editora, nova, item, _edicao_da(nova), vinculo=None)
    assert (novo.coluna_no, novo.coluna_cultura) == ('NOME', COLUNA_PESSOAL)


def test_escolher_cultura_que_quem_edita_nao_le_segue_recusada(mundo, cenario, fabrica_pessoa, conceder_direto,
                                                                revisao_em_analise_com_cultura_restrita):
    # Negativo: escolher a coluna restrita explicitamente continua recusado como coluna inexistente (sem vazar a existência).
    from catalogo.revisao import RecusaRevisao
    servico_revisao, nova = revisao_em_analise_com_cultura_restrita
    editora = _editora_sem_categoria(mundo, cenario, fabrica_pessoa, conceder_direto)
    item = ItemRevisao.objects.get(revisao=nova)
    edicao = _edicao_da(nova)
    with pytest.raises(RecusaRevisao, match='não existe no arquivo'):
        servico_revisao.editar_item(editora, nova, item, edicao, coluna_cultura=COLUNA_PESSOAL)


# --- categoria só no nó A (T1): exportação, cultura do nó B, prévia (PR 149, P1 e item 3 da revisão) --------------------

COLUNA_NO = 'NOME'
VALOR_DO_OUTRO_NO = 'milho restrito de outro no'


@pytest.fixture
def talhao_com_categoria_no_t1(mundo, cenario, fabrica_pessoa, conceder_direto, divisao_com_cultura_restrita):
    """Feição em T1 (soja, pessoal) e em G2 (milho, pessoal) com a divisão e a cultura restrita. A pessoa tem `ver` e
    `exportar_dados` na fazenda sem categoria, e a categoria pessoal só na sub-área T1."""
    from permissao.models import Cargo, CargoPermissao
    AtributoVersao.objects.get_or_create(versao=mundo.versao, nome=COLUNA_NO,
                                         defaults={'empresa_id': mundo.x.pk, 'fazenda_id': mundo.f1.pk})
    feicao(mundo.versao, sub_area=cenario.g2, valores={COLUNA_COMUM: 'milho', COLUNA_PESSOAL: VALOR_DO_OUTRO_NO})
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Exportadora de talhao', base='tecnico')
    CargoPermissao.objects.bulk_create([
        CargoPermissao(cargo=cargo, permissao_id='exportar_dados'), CargoPermissao(cargo=cargo, permissao_id='ver'),
    ])
    pessoa = fabrica_pessoa('Talhao com categoria so no nó')
    conceder_direto(pessoa, cargo, mundo.f1)
    conceder_direto(pessoa, cargo, cenario.t1, categorias=(mundo.categoria,))
    return pessoa


def test_exportacao_leva_a_coluna_restrita_so_no_no_que_a_pessoa_le(mundo, talhao_com_categoria_no_t1):
    # Feliz e negativo: a feição de T1 sai com o valor pessoal; a de G2 não sai com ele.
    colecao = exportar_area(talhao_com_categoria_no_t1, mundo.estudo, 'divisao')
    por_valor = {feature['properties'].get(COLUNA_COMUM): feature['properties'] for feature in colecao['features']}
    assert por_valor['soja'][COLUNA_PESSOAL] == VALOR_PESSOAL
    assert COLUNA_PESSOAL not in por_valor['milho']
    assert VALOR_DO_OUTRO_NO not in str(colecao)


def test_cultura_do_no_com_a_categoria_sai_e_a_do_outro_no_nao(mundo, talhao_com_categoria_no_t1, cenario):
    # Feliz no T1, negativo no G2: a cultura restrita sai só no nó que a pessoa lê.
    _, cultura_t1, _ = resolver_divisao(talhao_com_categoria_no_t1, cenario.t1)
    assert cultura_t1 is not None
    assert cultura_t1.valores == (VALOR_PESSOAL,)
    _, cultura_g2, _ = resolver_divisao(talhao_com_categoria_no_t1, cenario.g2)
    assert cultura_g2 is None
    assert VALOR_DO_OUTRO_NO not in str(cultura_g2)


def test_previa_nao_revela_coluna_restrita_a_quem_so_a_le_em_um_no(camadas, mundo, talhao_com_categoria_no_t1):
    # A prévia decide no nível da fazenda (não há nó no envio): a coluna restrita sai inteira, com nome, tipo e contagem,
    # para quem só a lê num nó. Assim a contagem de feições de outro nó não aparece (fail-closed, C7).
    previa = ler_previa(_envio_com_coluna_restrita(mundo), talhao_com_categoria_no_t1)
    assert previa['colunas'] == [COLUNA_COMUM]
    assert [detalhe['nome'] for detalhe in previa['colunas_detalhe']] == [COLUNA_COMUM]
    assert COLUNA_PESSOAL not in str(previa)
    assert VALOR_PESSOAL not in str(previa)


def test_recusa_da_publicacao_nao_mostra_o_nome_da_coluna_restrita_a_quem_nao_le(mundo, cenario):
    # Achado CodeRabbit (recusa da publicação): erro grave sobre coluna restrita. Quem não lê a coluna recebe o motivo neutro,
    # sem o nome; quem lê recebe o nome (diagnóstico para leitor autorizado).
    feicao(mundo.versao, sub_area=cenario.t1, valores={COLUNA_COMUM: 'milho', COLUNA_PESSOAL: None})
    regra = regras.Regra.objects.create(empresa=cenario.x, codigo='erro_pessoal', versao=1, tipo='atributo',
                                        parametros={'atributo': COLUNA_PESSOAL}, severidade='erro_grave')
    revisao = ItemRevisao.objects.get(camada=mundo.camada).revisao
    regras.executar_regras(mundo.admin, revisao, [regra])
    with pytest.raises(RecusaPublicacao) as oculta:
        publicacao._conferir_erros_graves(mundo.tecnica, revisao)
    assert COLUNA_PESSOAL not in str(oculta.value)
    assert regras.MOTIVO_ATRIBUTO_RESTRITO in str(oculta.value)
    with pytest.raises(RecusaPublicacao) as lida:
        publicacao._conferir_erros_graves(mundo.tecnica_com_categoria, revisao)
    assert COLUNA_PESSOAL in str(lida.value)
