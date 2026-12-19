"""API do catálogo pela URL real (008 T3.2; R9, R11, R14, R15, R16, R21): envio, prévia, publicação, leitura paginada.

Caminho feliz e infeliz: 404 idêntico (outra empresa x inexistente x sem permissão), 401 sem credencial, coluna oculta
fora da resposta, do filtro e da busca, texto com marcação escapado, limite de página, arquivo acima do limite, KML
hostil. Dado sintético (R17)."""

import json
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import connection
from django.test import Client
from django.utils import timezone

from catalogo import regras as motor
from catalogo import revisao
from catalogo.ingestao import Limites, MENSAGEM_TAMANHO
from catalogo.padroes_pessoais import carregar_padroes_pessoais
from catalogo.models import (AtributoVersao, Camada, CamadaEsperada, EnvioCamada, Estudo, ExcecaoRegra, Feicao, ItemRevisao,
                             Regra, RevisaoEstudo, Tema, VersaoCamada)
from catalogo.testes.suporte_revisao import na_revisao_vigente
from catalogo.testes.test_excecoes_regra import _cargo_com_todas_as_acoes
from catalogo.testes.test_ingestao import geojson
from identidade import cpf as modulo_cpf
from projeto.ficha import CAMPOS, SEM_INFORMACAO
from identidade import senha, sessao
from permissao.cargos_base import criar_cargos_base
from permissao.models import Cargo, CargoPermissao
from territorio.cadastro import arquivar

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])
NAO_ENCONTRADO = {'detalhe': 'nao_encontrado'}
METADADOS = {'nome': 'Camada sintetica', 'tema': 'Solo', 'origem': 'Levantamento sintetico'}


@pytest.fixture
def camadas(settings, tmp_path):
    settings.CAMADAS_DIR = tmp_path / 'camadas'
    settings.CAMADAS_DIR.mkdir()
    return settings.CAMADAS_DIR


@pytest.fixture
def mundo(camadas, catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    m = SimpleNamespace(x=cenario.x, f1=cenario.f1, f2=cenario.f2, g1=cenario.g1, g2=cenario.g2)
    m.operador = fabrica_pessoa('Operadora Sintetica')
    conceder_direto(m.operador, cenario.cargos_x['administrador'], cenario.x)
    m.intrusa = fabrica_pessoa('Intrusa de Y')
    conceder_direto(m.intrusa, cenario.cargos_y['administrador'], cenario.y)
    m.sem_permissao = fabrica_pessoa('Sem Permissao')
    m.tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    m.estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=m.tema, nome='Estudo F1')
    return m


def _pontos(obs='sintetico'):
    return geojson([
        {'type': 'Feature', 'properties': {'valor': 0, 'obs': obs}, 'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]}},
        {'type': 'Feature', 'properties': {'valor': None, 'obs': None}, 'geometry': {'type': 'Point', 'coordinates': [-48.29, -10.69]}},
    ])


def _cabecalho(pessoa):
    return {'Authorization': f'Bearer {sessao.emitir_acesso(pessoa, "teste")}'}


def _subir(pessoa, fazenda_id, dados, nome='camada.geojson'):
    arquivo = SimpleUploadedFile(nome, dados, content_type='application/geo+json')
    return Client().post(f'/api/v1/fazendas/{fazenda_id}/envios', data={'arquivo': arquivo}, headers=_cabecalho(pessoa))


def _ler(pessoa, caminho):
    return Client().get(f'/api/v1/{caminho}', headers=_cabecalho(pessoa))


def _publicar(pessoa, envio_id, **corpo):
    dados = {'estudo_id': corpo.pop('estudo_id'), 'metadados': METADADOS, 'nos': [], 'sistema_confirmado': True, **corpo}
    return Client().post(f'/api/v1/envios/{envio_id}/publicar', data=json.dumps(dados), content_type='application/json',
                         headers=_cabecalho(pessoa))


def _envio_do_operador(mundo, dados=None):
    resposta = _subir(mundo.operador, mundo.f1.pk, dados if dados is not None else _pontos())
    assert resposta.status_code == 201, resposta.content
    return resposta.json()['envio_id']


def _feliz(mundo, obs='sintetico', ocultos=(), nos=None):
    envio_id = _envio_do_operador(mundo, _pontos(obs))
    nos = nos if nos is not None else [mundo.g1.pk, mundo.g1.pk]
    resposta = _publicar(mundo.operador, envio_id, estudo_id=mundo.estudo.pk, ocultos=list(ocultos), nos=nos)
    assert resposta.status_code == 201, resposta.content
    return resposta.json()


# --- caminho feliz ---------------------------------------------------------------------------------------------------

def test_feliz_envia_le_previa_publica_lista_e_le_feicoes(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    previa = _ler(mundo.operador, f'envios/{envio_id}')
    assert previa.status_code == 200
    assert previa.json()['colunas'] == ['valor', 'obs']
    assert previa.json()['transformacao'] == 'equivalencia'  # WGS84 assumido: a prévia diz (R4)
    publicada = _publicar(mundo.operador, envio_id, estudo_id=mundo.estudo.pk, nos=[mundo.g1.pk, mundo.g1.pk])
    assert publicada.status_code == 201, publicada.content
    camada_id = publicada.json()['camada_id']
    lista = _ler(mundo.operador, f'fazendas/{mundo.f1.pk}/camadas')
    assert [i['camada_id'] for i in lista.json()['itens']] == [camada_id]
    feicoes = _ler(mundo.operador, f'camadas/{camada_id}/versoes/1/feicoes')
    assert feicoes.status_code == 200
    assert len(feicoes.json()['itens']) == 2
    assert feicoes.json()['itens'][0]['valores'] == {'obs': 'sintetico', 'valor': 0}
    assert [i['indice'] for i in feicoes.json()['itens']] == [1, 2]  # ordinal na versão, sem a pk (T3.8)
    assert all('id' not in item for item in feicoes.json()['itens'])
    # Segunda versão da mesma camada: as pks já passam de 2, então o ordinal e a pk não se confundem (T3.8).
    # Só ids devolvidos pela API: o id público da camada, nunca a pk.
    segunda = _publicar(mundo.operador, _envio_do_operador(mundo), estudo_id=mundo.estudo.pk, camada_id=camada_id,
                        nos=[mundo.g1.pk, mundo.g1.pk])
    assert segunda.status_code == 201, segunda.content
    assert segunda.json()['versao'] == 2
    v2 = _ler(mundo.operador, f'camadas/{camada_id}/versoes/2/feicoes').json()
    assert [i['indice'] for i in v2['itens']] == [1, 2]
    pks = list(Feicao.objects.filter(versao__camada__publico_id=camada_id, versao__numero=2).order_by('id').values_list('id', flat=True))
    assert pks[0] > 2


# --- divisão na listagem: só a marca do item vigente ----------------------------------------------------------------

def _camada_com_divisao(mundo, *, estado, coluna_no, numero=1):
    camada = Camada.objects.create(estudo=mundo.estudo, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk,
                                   nome=f'Divisão {numero}')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintetico', hash_original='a' * 64, caminho_original='d.bin', enviada_por=mundo.operador,
        estudo_id=mundo.estudo.pk,
    )
    revisao_estudo = RevisaoEstudo.objects.create(
        empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk, estudo=mundo.estudo, numero=numero, estado=estado,
        criada_por=mundo.operador, resumo_mudanca='Resumo sintético',
    )
    ItemRevisao.objects.create(revisao=revisao_estudo, camada=camada, versao=versao, estudo=mundo.estudo,
                               empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk, coluna_no=coluna_no)
    return camada, revisao_estudo


def _divisao_da_lista(mundo, quem=None):
    quem = quem or mundo.operador
    return {item['nome']: item['divisao']
            for item in _ler(quem, f'fazendas/{mundo.f1.pk}/camadas').json()['itens']}


def _edicao_de(revisao_estudo):
    return RevisaoEstudo.objects.get(pk=revisao_estudo.pk).edicao


def test_lista_de_camadas_mostra_divisao_do_item_atual_visivel(camadas, mundo, cenario, fabrica_pessoa, conceder_direto):
    # R9/E10: a divisão é a marca do item atual visível. Quem vê a em análise (operador) vê a dela; quem não vê, a da vigente.
    tecnico = fabrica_pessoa('Técnico sem análise')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    _, em_analise = _camada_com_divisao(mundo, estado='em_analise', coluna_no='no')
    assert _divisao_da_lista(mundo) == {'Divisão 1': True}  # operador vê a em análise com a divisão marcada
    assert _divisao_da_lista(mundo, tecnico) == {}  # negativo: sem vigente, o Técnico não vê a camada
    revisao.tornar_vigente(mundo.operador, em_analise, 'Aprovação sintética', _edicao_de(em_analise))
    assert _divisao_da_lista(mundo, tecnico) == {'Divisão 1': True}
    # A retirada da divisão em análise aparece para quem vê a análise; o Técnico segue com a vigente, que ainda tem divisão.
    vigente = RevisaoEstudo.objects.get(pk=em_analise.pk)
    nova = revisao.nova_a_partir_de(mundo.operador, vigente)
    item = ItemRevisao.objects.get(revisao=nova)
    revisao.editar_item(mundo.operador, nova, item, _edicao_de(nova), retirar_divisao=True)
    assert _divisao_da_lista(mundo) == {'Divisão 1': False}
    assert _divisao_da_lista(mundo, tecnico) == {'Divisão 1': True}
    revisao.editar(mundo.operador, nova, 'Retira a divisão', '', '', _edicao_de(nova))
    revisao.tornar_vigente(mundo.operador, nova, 'Retirada aprovada', _edicao_de(nova))
    assert _divisao_da_lista(mundo, tecnico) == {'Divisão 1': False}


def test_revisao_em_analise_some_da_lista_e_da_feicao_sem_a_acao(camadas, mundo, cenario, fabrica_pessoa, conceder_direto):
    # A7 (URL direta, spec 015 R9): sem `ver_revisao_em_analise`, a camada só em análise não entra na lista e a versão dela dá
    # 404 igual ao de inexistente. Com a ação (operador), entra e lê. A camada vigente segue visível para os dois.
    tecnico = fabrica_pessoa('Técnico sem análise')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    vigente = _camada_com_feicoes_por_no(mundo, cenario)
    em_analise, _ = _camada_com_divisao(mundo, estado='em_analise', coluna_no='', numero=2)
    lista_do_tecnico = {item['camada_id'] for item in _ler(tecnico, f'fazendas/{mundo.f1.pk}/camadas').json()['itens']}
    assert str(vigente.publico_id) in lista_do_tecnico
    assert str(em_analise.publico_id) not in lista_do_tecnico  # negativo: a em análise não existe para o Técnico
    assert _ler(tecnico, f'camadas/{em_analise.publico_id}/versoes/1/feicoes').status_code == 404
    lista_do_operador = {item['camada_id'] for item in _ler(mundo.operador, f'fazendas/{mundo.f1.pk}/camadas').json()['itens']}
    assert str(em_analise.publico_id) in lista_do_operador
    assert _ler(mundo.operador, f'camadas/{em_analise.publico_id}/versoes/1/feicoes').status_code == 200


def test_versao_em_analise_da_mesma_camada_so_abre_com_a_acao_e_404_igual_ao_inexistente(camadas, mundo, cenario, fabrica_pessoa, conceder_direto):
    # A7 (URL direta, spec 015 R9): a camada tem a v1 vigente e a v2 só em análise. A checagem da versão pedida pelo número
    # (api.py, `versoes_visiveis(consultaveis=True)`) é que barra a v2 do Técnico; a camada, sozinha, já passa.
    tecnico = fabrica_pessoa('Técnico sem análise')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    camada = _camada_com_feicoes_por_no(mundo, cenario)  # v1 numa revisão vigente
    v2 = VersaoCamada.objects.create(camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=2,
                                     sistema_original='WGS 84', origem='Sintético', enviada_por=mundo.operador)
    em_analise = RevisaoEstudo.objects.create(empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, estudo=mundo.estudo, numero=2,
                                              estado='em_analise', criada_por=mundo.operador, resumo_mudanca='Resumo sintético')
    ItemRevisao.objects.create(revisao=em_analise, camada=camada, versao=v2, estudo=mundo.estudo, empresa_id=cenario.x.pk,
                               fazenda_id=cenario.f1.pk, coluna_no='')
    url = f'camadas/{camada.publico_id}/versoes'
    assert _ler(tecnico, f'{url}/1/feicoes').status_code == 200  # a vigente é legível
    sem_acao = _ler(tecnico, f'{url}/2/feicoes')
    inexistente = _ler(tecnico, f'{url}/9/feicoes')
    assert sem_acao.status_code == inexistente.status_code == 404  # negativo: em análise sem a ação é igual a inexistente
    assert sem_acao.json() == inexistente.json() == NAO_ENCONTRADO
    assert _ler(mundo.operador, f'{url}/2/feicoes').status_code == 200  # com `ver_revisao_em_analise`, a em análise abre


# --- geometria da prévia para o mapa (R12) -----------------------------------------------------------------------------

def _geometria(pessoa, envio_id, consulta=''):
    return _ler(pessoa, f'envios/{envio_id}/geometria{consulta}')


def _vencer(envio_id):
    EnvioCamada.objects.filter(publico_id=envio_id).update(expira_em=timezone.now() - timedelta(minutes=1))


def test_geometria_feliz_devolve_feicoes_em_4326_com_total_e_sem_truncado(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    resposta = _geometria(mundo.operador, envio_id)
    corpo = resposta.json()
    assert resposta.status_code == 200
    assert corpo['type'] == 'FeatureCollection'  # GeoJSON: `type`, não `tipo`
    assert corpo['limite'] == 500
    assert corpo['total'] == 2
    assert corpo['truncado'] is False
    assert [f['properties']['indice'] for f in corpo['features']] == [1, 2]
    # Contrato do mapa.js: `camada_id` string (o id público do envio) e `cor` string; sem isso o mapa recusa a coleção.
    assert all(f['properties']['camada_id'] == envio_id for f in corpo['features'])
    assert all(f['properties']['camada'] == 'Prévia do envio (em análise)' for f in corpo['features'])
    # `cor` é nome de variável CSS: o mapa.js resolve com `getPropertyValue`, e nome sem valor em camadas.css derruba o mapa.
    css = (Path(__file__).resolve().parents[2] / 'projeto' / 'static' / 'projeto' / 'camadas.css').read_text(encoding='utf-8')
    assert all(f'{f["properties"]["cor"]}:' in css for f in corpo['features'])
    # Contrato do mapa.js (`CAMPOS_DA_FICHA`): todo campo da ficha é string; o que o envio não tem vai "Sem informação".
    for feicao in corpo['features']:
        for campo in CAMPOS:
            assert isinstance(feicao['properties'][campo], str), campo
        assert feicao['properties']['fonte'] == SEM_INFORMACAO
    # Contrato do painel (`grupo`, spec 012 R22): texto em toda feição; a prévia não tem tema, então "Sem informação", nunca grupo inventado.
    assert all(f['properties']['grupo'] == SEM_INFORMACAO for f in corpo['features'])
    assert corpo['features'][0]['geometry']['type'] == 'Point'
    assert corpo['features'][0]['geometry']['coordinates'] == pytest.approx([-48.3, -10.7], abs=1e-4)


def test_geometria_com_limite_menor_que_o_total_marca_truncado(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    corpo = _geometria(mundo.operador, envio_id, '?limite=1').json()
    assert corpo['total'] == 2  # total real, não zero nem o tamanho da página
    assert corpo['truncado'] is True
    assert len(corpo['features']) == 1


@pytest.mark.parametrize('consulta', ['?limite=0', '?limite=2001'])
def test_geometria_com_limite_fora_da_faixa_e_422(camadas, mundo, consulta):
    envio_id = _envio_do_operador(mundo)
    assert _geometria(mundo.operador, envio_id, consulta).status_code == 422


def test_geometria_sem_acesso_outra_empresa_e_inexistente_recebem_o_mesmo_404(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    sem = _geometria(mundo.sem_permissao, envio_id)
    outra = _geometria(mundo.intrusa, envio_id)
    ausente = _geometria(mundo.operador, uuid4())
    assert sem.status_code == outra.status_code == ausente.status_code == 404
    assert sem.json() == outra.json() == ausente.json() == NAO_ENCONTRADO


def test_geometria_de_envio_vencido_e_404(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    _vencer(envio_id)
    resposta = _geometria(mundo.operador, envio_id)
    assert resposta.status_code == 404
    assert resposta.json() == NAO_ENCONTRADO


def test_previa_de_envio_vencido_e_recusada(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    _vencer(envio_id)
    resposta = _ler(mundo.operador, f'envios/{envio_id}')
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == ['envio vencido']


def test_previa_por_http_esconde_coluna_restrita_de_tecnica_sem_categoria(camadas, mundo, cenario, fabrica_pessoa, conceder_direto):
    # 017 R34, pela URL real: técnica publica na fazenda mas não tem a categoria pessoal. A prévia responde 200 sem a coluna
    # restrita (nem o nome, nem o tipo, nem o valor); o administrador vê a mesma coluna. Dado sintético.
    carregar_padroes_pessoais(cenario.x)
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Publicadora sem categoria', base='tecnico', de_base=False)
    CargoPermissao.objects.create(cargo=cargo, permissao_id='publicar_camada')
    tecnica = fabrica_pessoa('Tecnica sem categoria')
    conceder_direto(tecnica, cargo, cenario.x)
    dados = geojson([{'type': 'Feature', 'properties': {'valor': 0, 'CPF do titular': 'SINTETICO-123'},
                      'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]}}])
    envio_id = _envio_do_operador(mundo, dados)
    resposta = _ler(tecnica, f'envios/{envio_id}')
    assert resposta.status_code == 200, resposta.content
    corpo = resposta.json()
    assert corpo['colunas'] == ['valor']
    assert [detalhe['nome'] for detalhe in corpo['colunas_detalhe']] == ['valor']
    assert 'SINTETICO-123' not in resposta.content.decode()
    administradora = _ler(mundo.operador, f'envios/{envio_id}')
    assert 'CPF do titular' in administradora.json()['colunas']


# --- 404 idêntico (R11) ------------------------------------------------------------------------------------------------

def test_outra_empresa_e_inexistente_recebem_o_mesmo_404(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    de_outra_empresa = _ler(mundo.intrusa, f'envios/{envio_id}')
    inexistente = _ler(mundo.intrusa, f'envios/{uuid4()}')
    assert de_outra_empresa.status_code == inexistente.status_code == 404
    assert de_outra_empresa.json() == inexistente.json() == NAO_ENCONTRADO


def test_sem_permissao_recebe_o_mesmo_404_que_inexistente(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    sem = _ler(mundo.sem_permissao, f'envios/{envio_id}')
    assert sem.status_code == 404
    assert sem.json() == NAO_ENCONTRADO
    lista = _ler(mundo.sem_permissao, f'fazendas/{mundo.f1.pk}/camadas')
    assert lista.status_code == 404
    assert lista.json() == NAO_ENCONTRADO
    fazenda_inexistente = _ler(mundo.operador, 'fazendas/999999/camadas')
    assert fazenda_inexistente.json() == NAO_ENCONTRADO


def test_sem_credencial_recebe_401(camadas, mundo):
    assert Client().get(f'/api/v1/envios/{uuid4()}').status_code == 401


def test_publicar_envio_de_outra_empresa_responde_404(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    resposta = _publicar(mundo.intrusa, envio_id, estudo_id=mundo.estudo.pk, nos=[mundo.g1.pk, mundo.g1.pk])
    assert resposta.status_code == 404
    assert resposta.json() == NAO_ENCONTRADO
    assert not VersaoCamada.objects.exists()


# --- atributo oculto (R9) ----------------------------------------------------------------------------------------------

def test_coluna_oculta_fica_fora_da_resposta_do_filtro_e_da_busca(camadas, mundo):
    publicada = _feliz(mundo, obs='segredo sintetico', ocultos=['obs'])
    camada_id = publicada['camada_id']
    feicoes = _ler(mundo.operador, f'camadas/{camada_id}/versoes/1/feicoes').json()
    assert all('obs' not in item['valores'] for item in feicoes['itens'])
    assert 'segredo sintetico' not in json.dumps(feicoes)  # o valor não sai nem sem a coluna no esquema
    filtro = _ler(mundo.operador, f'camadas/{camada_id}/versoes/1/feicoes?coluna=obs&valor=segredo%20sintetico')
    assert filtro.status_code == 422
    busca = _ler(mundo.operador, f'camadas/{camada_id}/versoes/1/feicoes?busca=segredo')
    assert busca.status_code == 200  # a busca não alcança a coluna oculta
    assert busca.json()['itens'] == []


def test_filtro_por_coluna_visivel_funciona(camadas, mundo):
    camada_id = _feliz(mundo)['camada_id']
    resposta = _ler(mundo.operador, f'camadas/{camada_id}/versoes/1/feicoes?coluna=valor&valor=0')
    assert resposta.status_code == 200
    assert [item['valores']['valor'] for item in resposta.json()['itens']] == [0]


# --- escape e limite --------------------------------------------------------------------------------------------------

def test_texto_com_marcacao_sai_como_texto_no_json(camadas, mundo):
    camada_id = _feliz(mundo, obs='<b>x</b>')['camada_id']
    resposta = _ler(mundo.operador, f'camadas/{camada_id}/versoes/1/feicoes')
    assert resposta['Content-Type'].startswith('application/json')
    assert resposta.json()['itens'][0]['valores']['obs'] == '<b>x</b>'  # valor literal, dentro de string JSON


def test_paginacao_respeita_o_limite_maximo(camadas, mundo):
    camada_id = _feliz(mundo)['camada_id']
    assert _ler(mundo.operador, f'camadas/{camada_id}/versoes/1/feicoes?limite=101').status_code == 422
    pagina = _ler(mundo.operador, f'camadas/{camada_id}/versoes/1/feicoes?limite=1&deslocamento=1').json()
    assert len(pagina['itens']) == 1
    assert pagina['deslocamento'] == 1
    assert pagina['itens'][0]['indice'] == 2  # a segunda feição, com o mesmo ordinal de sempre


# --- envio recusado (R16, R14) -----------------------------------------------------------------------------------------

def test_arquivo_acima_do_limite_e_recusado_sem_arquivo_nem_linha(camadas, mundo, monkeypatch):
    from catalogo import api
    monkeypatch.setattr(api, 'LIMITES_PADRAO', Limites(tamanho_bytes=10))
    antes = EnvioCamada.objects.count()
    resposta = _subir(mundo.operador, mundo.f1.pk, _pontos())
    assert resposta.status_code == 422
    assert resposta.json() == {'detalhe': 'recusado', 'erros': [MENSAGEM_TAMANHO]}
    assert EnvioCamada.objects.count() == antes
    assert list(camadas.iterdir()) == []


def test_kml_hostil_e_recusado_ponta_a_ponta_sem_caminho_interno(camadas, mundo):
    hostil = b'<!DOCTYPE kml [<!ENTITY e SYSTEM "file:///etc/passwd">]><kml><Document/></kml>'
    antes = EnvioCamada.objects.count()
    resposta = _subir(mundo.operador, mundo.f1.pk, hostil, nome='hostil.kml')
    assert resposta.status_code == 422
    texto = resposta.content.decode()
    assert '/etc/passwd' not in texto
    assert str(camadas) not in texto
    assert EnvioCamada.objects.count() == antes
    assert list(camadas.iterdir()) == []


def _camada_esperada(mundo, *, geometrias=('poligono',), tema=None, arquivada=False):
    tema = tema or mundo.tema
    esperada = CamadaEsperada.objects.create(
        tema=tema, empresa=tema.empresa, sigla=f'CE{uuid4().hex[:8]}', nome='Camada esperada sintética',
        geometrias=list(geometrias), obrigatoriedade='opcional', ordem_cadastro=1, ordem_desenho=1,
    )
    if arquivada:
        CamadaEsperada.objects.filter(pk=esperada.pk).update(
            arquivada_em=timezone.now(), arquivada_por=mundo.operador, arquivamento=uuid4())
        esperada.refresh_from_db()
    return esperada


def test_publicacao_com_geometria_incompativel_responde_422_sem_gravar(camadas, mundo):
    # Ponto enviado para camada esperada só de polígono: a API recusa no mesmo caminho de `_recusado` (R8).
    esperada = _camada_esperada(mundo, geometrias=('poligono',))
    envio_id = _envio_do_operador(mundo)  # dois pontos
    resposta = _publicar(mundo.operador, envio_id, estudo_id=mundo.estudo.pk, camada_esperada_id=esperada.pk,
                         nos=[mundo.g1.pk, mundo.g1.pk])
    assert resposta.status_code == 422
    assert resposta.json() == {'detalhe': 'recusado', 'erros': ['geometria do arquivo (ponto) não aceita por esta camada esperada']}
    assert not VersaoCamada.objects.exists()
    assert not Camada.objects.exists()


def test_publicacao_com_camada_esperada_de_outro_tema_responde_422(camadas, mundo):
    outro_tema = Tema.objects.create(empresa=mundo.x, nome='Outro tema')
    esperada = _camada_esperada(mundo, tema=outro_tema)
    resposta = _publicar(mundo.operador, _envio_do_operador(mundo), estudo_id=mundo.estudo.pk, camada_esperada_id=esperada.pk,
                         nos=[mundo.g1.pk, mundo.g1.pk])
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == ['camada esperada de outro tema do estudo']
    assert not VersaoCamada.objects.exists()


def test_publicacao_com_camada_esperada_arquivada_responde_422(camadas, mundo):
    esperada = _camada_esperada(mundo, arquivada=True)
    resposta = _publicar(mundo.operador, _envio_do_operador(mundo), estudo_id=mundo.estudo.pk, camada_esperada_id=esperada.pk,
                         nos=[mundo.g1.pk, mundo.g1.pk])
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == ['camada esperada arquivada']
    assert not VersaoCamada.objects.exists()


def test_publicacao_sem_camada_esperada_id_publica_como_nao_prevista(camadas, mundo):
    resposta = _publicar(mundo.operador, _envio_do_operador(mundo), estudo_id=mundo.estudo.pk, nos=[mundo.g1.pk, mundo.g1.pk])
    assert resposta.status_code == 201, resposta.content
    versao = VersaoCamada.objects.get()
    assert versao.camada.camada_esperada_id is None  # "não prevista" (R7)


def test_publicacao_em_estudo_arquivado_recusa_responde_422_sem_gravar(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    Estudo.objects.filter(pk=mundo.estudo.pk).update(
        arquivada_em=timezone.now(), arquivada_por=mundo.operador, arquivamento=uuid4())
    resposta = _publicar(mundo.operador, envio_id, estudo_id=mundo.estudo.pk, nos=[mundo.g1.pk, mundo.g1.pk])
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == ['estudo arquivado']
    assert not Camada.objects.exists()
    assert not VersaoCamada.objects.exists()


def test_camada_esperada_ausente_mantem_e_nula_remove_o_vinculo(camadas, mundo):
    esperada = _camada_esperada(mundo, geometrias=('ponto',))
    nos = [mundo.g1.pk, mundo.g1.pk]
    primeira = _publicar(mundo.operador, _envio_do_operador(mundo), estudo_id=mundo.estudo.pk,
                         camada_esperada_id=esperada.pk, nos=nos)
    assert primeira.status_code == 201, primeira.content
    camada_id = primeira.json()['camada_id']

    sem_campo = _publicar(mundo.operador, _envio_do_operador(mundo), estudo_id=mundo.estudo.pk, camada_id=camada_id, nos=nos)
    assert sem_campo.status_code == 201, sem_campo.content
    item = ItemRevisao.objects.get(camada__publico_id=camada_id, revisao__estado='em_analise')
    assert item.camada_esperada_id == esperada.pk  # ausente mantém a do item (R3)

    CamadaEsperada.objects.filter(pk=esperada.pk).update(
        arquivada_em=timezone.now(), arquivada_por=mundo.operador, arquivamento=uuid4())
    nula = _publicar(mundo.operador, _envio_do_operador(mundo), estudo_id=mundo.estudo.pk, camada_id=camada_id,
                     camada_esperada_id=None, nos=nos)
    assert nula.status_code == 201, nula.content
    item = ItemRevisao.objects.get(camada__publico_id=camada_id, revisao__estado='em_analise')
    assert item.camada_esperada_id is None  # nulo remove, mesmo com a anterior arquivada


# --- marcas da publicação pela URL real: omitido herda, nulo/falso remove, texto/verdadeiro define (R15) ---------------


def _poligonos_das_marcas():
    return geojson([_poligono(no='G1', cult='Soja', cult2='Milho'), _poligono(no='G2', cult='Soja', cult2='Milho')])


def _item_em_analise_da(camada_id):
    return ItemRevisao.objects.get(camada__publico_id=camada_id, revisao__estado='em_analise')


def test_publicacao_http_campos_omitidos_herdam_divisao_limite_e_cultura(camadas, mundo):
    primeira = _publicar(mundo.operador, _envio_do_operador(mundo, _poligonos_das_marcas()), estudo_id=mundo.estudo.pk,
                         coluna_no='no', limite=True, coluna_cultura='cult')
    assert primeira.status_code == 201, primeira.content
    camada_id = primeira.json()['camada_id']
    # Segundo envio sem nenhuma das três marcas: herda o item anterior da camada (R15).
    segunda = _publicar(mundo.operador, _envio_do_operador(mundo, _poligonos_das_marcas()), estudo_id=mundo.estudo.pk,
                        camada_id=camada_id)
    assert segunda.status_code == 201, segunda.content
    item = _item_em_analise_da(camada_id)
    assert (item.coluna_no, item.coluna_cultura, item.limite) == ('no', 'cult', True)


def test_publicacao_http_coluna_no_nula_remove_divisao_e_cultura(camadas, mundo):
    primeira = _publicar(mundo.operador, _envio_do_operador(mundo, _poligonos_das_marcas()), estudo_id=mundo.estudo.pk,
                         coluna_no='no', coluna_cultura='cult')
    assert primeira.status_code == 201, primeira.content
    camada_id = primeira.json()['camada_id']
    # Nulo explícito retira a divisão; a cultura herdada cai junto, sem ser informada (R15).
    segunda = _publicar(mundo.operador, _envio_do_operador(mundo, _poligonos_das_marcas()), estudo_id=mundo.estudo.pk,
                        camada_id=camada_id, coluna_no=None, nos=[mundo.g1.pk, mundo.g1.pk])
    assert segunda.status_code == 201, segunda.content
    item = _item_em_analise_da(camada_id)
    assert (item.coluna_no, item.coluna_cultura) == ('', '')


def test_publicacao_http_coluna_cultura_nula_limpa_e_texto_define(camadas, mundo):
    primeira = _publicar(mundo.operador, _envio_do_operador(mundo, _poligonos_das_marcas()), estudo_id=mundo.estudo.pk,
                         coluna_no='no', coluna_cultura='cult')
    assert primeira.status_code == 201, primeira.content
    camada_id = primeira.json()['camada_id']
    # Nulo explícito limpa a cultura, mantendo a divisão herdada.
    nula = _publicar(mundo.operador, _envio_do_operador(mundo, _poligonos_das_marcas()), estudo_id=mundo.estudo.pk,
                     camada_id=camada_id, coluna_cultura=None)
    assert nula.status_code == 201, nula.content
    item = _item_em_analise_da(camada_id)
    assert (item.coluna_no, item.coluna_cultura) == ('no', '')
    # Texto define outra coluna de cultura, com a divisão ainda herdada.
    texto = _publicar(mundo.operador, _envio_do_operador(mundo, _poligonos_das_marcas()), estudo_id=mundo.estudo.pk,
                      camada_id=camada_id, coluna_cultura='cult2')
    assert texto.status_code == 201, texto.content
    item = _item_em_analise_da(camada_id)
    assert (item.coluna_no, item.coluna_cultura) == ('no', 'cult2')


def test_publicacao_http_limite_verdadeiro_e_falso_define_a_marca(camadas, mundo):
    primeira = _publicar(mundo.operador, _envio_do_operador(mundo, _poligonos_das_marcas()), estudo_id=mundo.estudo.pk,
                         limite=True, nos=[mundo.g1.pk, mundo.g1.pk])
    assert primeira.status_code == 201, primeira.content
    camada_id = primeira.json()['camada_id']
    assert _item_em_analise_da(camada_id).limite is True
    # Falso explícito remove o limite.
    segunda = _publicar(mundo.operador, _envio_do_operador(mundo, _poligonos_das_marcas()), estudo_id=mundo.estudo.pk,
                        camada_id=camada_id, limite=False, nos=[mundo.g1.pk, mundo.g1.pk])
    assert segunda.status_code == 201, segunda.content
    assert _item_em_analise_da(camada_id).limite is False


def test_envio_pelo_navegador_exige_o_token_csrf(camadas, mundo):
    # Sessão de navegador (cookie) com CSRF conferido: POST sem token é 403; com o token do cookie, 201.
    senha_texto = 'uma senha longa e unica 2026'
    senha.definir_senha(mundo.operador, senha_texto)
    entrada = Client().post('/api/v1/entrar', data=json.dumps({'cpf': modulo_cpf.decifrar(mundo.operador.cpf_cifrado), 'senha': senha_texto}),
                            content_type='application/json')
    assert entrada.status_code == 200
    navegador = Client(enforce_csrf_checks=True)
    navegador.cookies.update(entrada.cookies)
    arquivo = lambda: SimpleUploadedFile('camada.geojson', _pontos(), content_type='application/geo+json')
    url = f'/api/v1/fazendas/{mundo.f1.pk}/envios'
    assert navegador.post(url, data={'arquivo': arquivo()}).status_code == 403
    token = navegador.cookies['csrftoken'].value
    aceito = navegador.post(url, data={'arquivo': arquivo()}, headers={'X-CSRFToken': token})
    assert aceito.status_code == 201, aceito.content
    assert EnvioCamada.objects.count() == 1


def test_corpo_nao_arquivo_acima_de_data_upload_max_memory_size_e_recusado_pelo_django(settings):
    corpo = json.dumps({'cpf': '52998224725', 'senha': 'x' * (settings.DATA_UPLOAD_MAX_MEMORY_SIZE + 1)})
    resposta = Client().post('/api/v1/entrar', data=corpo, content_type='application/json')
    assert resposta.status_code == 400  # RequestDataTooBig: o Django recusa o corpo bruto antes da rota


def test_arquivo_acima_de_data_upload_max_memory_size_nao_e_recusado_por_ele(camadas, mundo, settings):
    # DATA_UPLOAD_MAX_MEMORY_SIZE não conta dado de arquivo em request.POST: o envio passa e o tipo é que recusa (422, não 400).
    resposta = _subir(mundo.operador, mundo.f1.pk, b'x' * (settings.DATA_UPLOAD_MAX_MEMORY_SIZE + 1), nome='grande.bin')
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == ['tipo de arquivo não suportado']


# --- índice estável, camada pelo id público e leitura limitada (T3.2, R9, R16) ----------------------------------------------

def test_indice_e_o_ordinal_da_versao_com_e_sem_filtro(camadas, mundo):
    features = [{'type': 'Feature', 'properties': {'valor': v}, 'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7 + i / 100]}}
                for i, v in enumerate(['a', 'b', 'a'])]
    envio_id = _envio_do_operador(mundo, geojson(features))
    publicada = _publicar(mundo.operador, envio_id, estudo_id=mundo.estudo.pk, nos=[mundo.g1.pk] * 3)
    assert publicada.status_code == 201, publicada.content
    caminho = f"camadas/{publicada.json()['camada_id']}/versoes/1/feicoes"
    sem_filtro = _ler(mundo.operador, caminho).json()['itens']
    assert [i['indice'] for i in sem_filtro] == [1, 2, 3]
    filtrado = _ler(mundo.operador, f'{caminho}?coluna=valor&valor=a').json()['itens']
    assert [i['indice'] for i in filtrado] == [1, 3]  # a terceira feição continua sendo a 3ª da versão, não a 2ª do filtro
    assert [i['valores']['valor'] for i in filtrado] == ['a', 'a']


def test_camada_de_outro_estudo_ou_inexistente_recebe_a_mesma_recusa(camadas, mundo):
    publicada = _feliz(mundo)
    outro = Estudo.objects.create(empresa=mundo.x, fazenda=mundo.f1, tema=mundo.tema, nome='Outro estudo')
    antes = VersaoCamada.objects.count()
    nos = [mundo.g1.pk, mundo.g1.pk]
    de_outro = _publicar(mundo.operador, _envio_do_operador(mundo), estudo_id=outro.pk, camada_id=publicada['camada_id'], nos=nos)
    inexistente = _publicar(mundo.operador, _envio_do_operador(mundo), estudo_id=mundo.estudo.pk, camada_id=str(uuid4()), nos=nos)
    recusa = {'detalhe': 'recusado', 'erros': ['camada não encontrada neste estudo']}
    assert de_outro.status_code == 422
    assert inexistente.status_code == 422
    assert de_outro.json() == recusa
    assert inexistente.json() == recusa  # mesma resposta: não revela se a camada existe em outro estudo
    assert VersaoCamada.objects.count() == antes


class _Arquivo:
    """Arquivo de mentira com `size` controlado: `read` guarda o tamanho pedido, para conferir que não lê além do limite."""

    def __init__(self, dados, size):
        self._dados = dados
        self.size = size
        self.pedidos = []

    def read(self, tamanho=-1):
        self.pedidos.append(tamanho)
        return self._dados[:tamanho] if tamanho >= 0 else self._dados


def test_ler_limitado_aceita_no_limite_e_recusa_um_byte_a_mais(monkeypatch):
    from catalogo import api
    monkeypatch.setattr(api, 'LIMITES_PADRAO', Limites(tamanho_bytes=10))
    assert api._ler_limitado(_Arquivo(b'0123456789', 10)) == b'0123456789'
    assert api._ler_limitado(_Arquivo(b'01234567890', 11)) is None


def test_ler_limitado_com_tamanho_desconhecido_nao_presume_e_recusa_acima_do_limite(monkeypatch):
    from catalogo import api
    monkeypatch.setattr(api, 'LIMITES_PADRAO', Limites(tamanho_bytes=10))
    dentro = _Arquivo(b'0123456789', None)
    assert api._ler_limitado(dentro) == b'0123456789'
    assert dentro.pedidos == [11]  # lê no máximo limite+1 bytes
    acima = _Arquivo(b'01234567890123', None)
    assert api._ler_limitado(acima) is None
    assert acima.pedidos == [11]  # não lê o arquivo inteiro para descobrir que passou


def test_ler_limitado_com_tamanho_conhecido_acima_do_limite_nao_le(monkeypatch):
    from catalogo import api
    monkeypatch.setattr(api, 'LIMITES_PADRAO', Limites(tamanho_bytes=10))
    arquivo = _Arquivo(b'x' * 50, 50)
    assert api._ler_limitado(arquivo) is None
    assert arquivo.pedidos == []  # recusa pelo tamanho antes de ler


def test_coluna_com_nome_numerico_filtra_e_entra_na_busca(camadas, mundo):
    # Regressão (achado Codex, P2): nome numérico não pode virar índice de array no filtro nem na busca.
    features = [
        {'type': 'Feature', 'properties': {'2026': 7, 'valor': 'a'}, 'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]}},
        {'type': 'Feature', 'properties': {'2026': 8, 'valor': 'b'}, 'geometry': {'type': 'Point', 'coordinates': [-48.29, -10.69]}},
    ]
    envio_id = _envio_do_operador(mundo, geojson(features))
    publicada = _publicar(mundo.operador, envio_id, estudo_id=mundo.estudo.pk, nos=[mundo.g1.pk, mundo.g1.pk])
    assert publicada.status_code == 201, publicada.content
    caminho = f"camadas/{publicada.json()['camada_id']}/versoes/1/feicoes"
    filtrado = _ler(mundo.operador, f'{caminho}?coluna=2026&valor=7').json()['itens']
    assert [i['valores']['2026'] for i in filtrado] == [7]
    busca = _ler(mundo.operador, f'{caminho}?busca=8').json()['itens']
    assert [i['valores']['2026'] for i in busca] == [8]


# --- leitura de feição por nó (plan.md:63, R11; decisão do mantenedor): ver no nó lê só as feições do nó ----------------------

def _camada_com_feicoes_por_no(mundo, cenario):
    from django.contrib.gis.geos import GEOSGeometry  # noqa: PLC0415 (import local: só esta fixture usa geometria)
    camada = Camada.objects.create(estudo=mundo.estudo, empresa=cenario.x, fazenda=cenario.f1, nome='Camada por nó')
    versao = VersaoCamada.objects.create(camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=1,
                                         sistema_original='WGS 84', origem='Sintético', enviada_por=mundo.operador)
    quadrado = 'POLYGON((-48.3 -10.7, -48.29 -10.7, -48.29 -10.69, -48.3 -10.69, -48.3 -10.7))'
    AtributoVersao.objects.create(versao=versao, empresa=cenario.x, fazenda=cenario.f1, nome='no')  # coluna visível: a resposta traz o valor
    for no in (cenario.g2, cenario.g1, None):  # G2 antes de G1: a feição proibida vem antes da permitida (ordinal, T3.8)
        Feicao.objects.create(versao=versao, empresa=cenario.x, fazenda=cenario.f1, sub_area=no,
                              geometria=GEOSGeometry(quadrado, srid=4674), valores={'no': no.nome if no else 'fazenda'})
    na_revisao_vigente(camada, mundo.operador)  # spec 015, R9: a leitura só vê camada com item na revisão atual
    return camada


def test_no_com_ver_le_so_as_feicoes_do_proprio_no(camadas, mundo, cenario, fabrica_pessoa, conceder_direto):
    camada = _camada_com_feicoes_por_no(mundo, cenario)
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Ver no G1', base='usuario')
    CargoPermissao.objects.create(cargo=cargo, permissao_id='ver')
    so_g1 = fabrica_pessoa('So G1')
    conceder_direto(so_g1, cargo, cenario.g1)
    resposta = _ler(so_g1, f'camadas/{camada.publico_id}/versoes/1/feicoes')
    assert resposta.status_code == 200
    itens = resposta.json()['itens']
    assert [i['valores']['no'] for i in itens] == ['G1']  # nem G2 nem a da fazenda (nó None)
    assert itens[0]['indice'] == 1  # o ordinal conta só o que a pessoa lê: não vaza a posição das outras
    # Os valores de nó de outras feições não aparecem em nenhum lugar da resposta.
    assert 'G2' not in resposta.content.decode() and 'fazenda' not in resposta.content.decode()


def _camada_por_no(mundo, cenario, nos, estado='vigente'):
    # Camada com uma feição por nó de `nos`. `vigente`: item na revisão vigente; `em_analise`: item só na revisão em análise.
    from django.contrib.gis.geos import GEOSGeometry  # noqa: PLC0415 (import local: só estes testes usam geometria)
    camada = Camada.objects.create(estudo=mundo.estudo, empresa=cenario.x, fazenda=cenario.f1, nome=f'Camada {uuid4().hex[:8]}')
    versao = VersaoCamada.objects.create(camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=1,
                                         sistema_original='WGS 84', origem='Sintético', enviada_por=mundo.operador)
    quadrado = 'POLYGON((-48.3 -10.7, -48.29 -10.7, -48.29 -10.69, -48.3 -10.69, -48.3 -10.7))'
    AtributoVersao.objects.create(versao=versao, empresa=cenario.x, fazenda=cenario.f1, nome='no')
    for no in nos:
        Feicao.objects.create(versao=versao, empresa=cenario.x, fazenda=cenario.f1, sub_area=no,
                              geometria=GEOSGeometry(quadrado, srid=4674), valores={'no': no.nome})
    if estado == 'vigente':
        na_revisao_vigente(camada, mundo.operador)
    else:
        revisao_analise = RevisaoEstudo.objects.create(
            empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, estudo=mundo.estudo, numero=2, estado='em_analise',
            criada_por=mundo.operador, resumo_mudanca='Resumo sintético')
        ItemRevisao.objects.create(revisao=revisao_analise, camada=camada, versao=versao, estudo=mundo.estudo,
                                   empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, coluna_no='')
    return camada


def test_lista_de_camadas_do_no_so_as_com_feicao_no_alcance(camadas, mundo, cenario, fabrica_pessoa, conceder_direto):
    # A31 (R9, R10; URL direta): quem tem `ver` só no G1 lista a camada com feição no G1 e não a só da G2 nem a só em análise
    # (sem `ver_revisao_em_analise`). Em feição, a camada com G1 e G2 devolve só a feição do G1.
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Ver no G1 (lista)', base='usuario')
    CargoPermissao.objects.create(cargo=cargo, permissao_id='ver')
    so_g1 = fabrica_pessoa('So G1 lista')
    conceder_direto(so_g1, cargo, cenario.g1)
    com_g1 = _camada_por_no(mundo, cenario, nos=(cenario.g1,))
    com_g1_e_g2 = _camada_por_no(mundo, cenario, nos=(cenario.g1, cenario.g2))
    so_g2 = _camada_por_no(mundo, cenario, nos=(cenario.g2,))
    em_analise = _camada_por_no(mundo, cenario, nos=(cenario.g1,), estado='em_analise')
    lista = {item['camada_id'] for item in _ler(so_g1, f'fazendas/{mundo.f1.pk}/camadas').json()['itens']}
    assert {str(com_g1.publico_id), str(com_g1_e_g2.publico_id)} <= lista
    sem_nada = fabrica_pessoa('Sem nada na fazenda')
    assert _ler(sem_nada, f'fazendas/{mundo.f1.pk}/camadas').status_code == 404  # negativo: sem nó nem fazenda, 404 igual
    assert str(so_g2.publico_id) not in lista  # negativo: a da G2 não existe para quem só vê o G1
    assert str(em_analise.publico_id) not in lista  # negativo: a só em análise some sem `ver_revisao_em_analise`
    assert _ler(so_g1, f'camadas/{so_g2.publico_id}/versoes/1/feicoes').status_code == 404
    assert _ler(so_g1, f'camadas/{em_analise.publico_id}/versoes/1/feicoes').status_code == 404
    feicoes = _ler(so_g1, f'camadas/{com_g1_e_g2.publico_id}/versoes/1/feicoes')
    assert feicoes.status_code == 200
    assert [i['valores']['no'] for i in feicoes.json()['itens']] == ['G1']  # o filtro de alcance tira a feição da G2


def test_admin_da_fazenda_le_todas_as_feicoes_inclusive_da_fazenda(camadas, mundo, cenario):
    camada = _camada_com_feicoes_por_no(mundo, cenario)
    itens = _ler(mundo.operador, f'camadas/{camada.publico_id}/versoes/1/feicoes').json()['itens']
    assert sorted(i['valores']['no'] for i in itens) == ['G1', 'G2', 'fazenda']


def test_sem_nenhum_ver_na_camada_e_404_igual_a_inexistente(camadas, mundo, cenario, fabrica_pessoa):
    camada = _camada_com_feicoes_por_no(mundo, cenario)
    sem = fabrica_pessoa('Sem ver nenhum')
    de_fora = _ler(sem, f'camadas/{camada.publico_id}/versoes/1/feicoes')
    inexistente = _ler(sem, f'camadas/{uuid4()}/versoes/1/feicoes')
    assert de_fora.status_code == inexistente.status_code == 404
    assert de_fora.json() == inexistente.json() == NAO_ENCONTRADO


def test_no_arquivado_com_ver_continua_lendo_as_proprias_feicoes(camadas, mundo, cenario, fabrica_pessoa, conceder_direto):
    # 003 R11: `ver` é ação de leitura e vale em escopo arquivado (`ACOES_DE_LEITURA`). Nó arquivado não some do alcance.
    camada = _camada_com_feicoes_por_no(mundo, cenario)
    arquivar(mundo.operador, cenario.g1)  # o ato do próprio cadastro (grava `arquivamento`, como a tela)
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Ver no G1 arquivado', base='usuario')
    CargoPermissao.objects.create(cargo=cargo, permissao_id='ver')
    leitor = fabrica_pessoa('Leitor de G1 arquivado')
    conceder_direto(leitor, cargo, cenario.g1)
    resposta = _ler(leitor, f'camadas/{camada.publico_id}/versoes/1/feicoes')
    assert resposta.status_code == 200
    assert [i['valores']['no'] for i in resposta.json()['itens']] == ['G1']


def test_camada_sem_feicao_no_alcance_e_404_igual_a_inexistente_e_a_alcancada_segue_200(camadas, mundo, cenario, fabrica_pessoa, conceder_direto):
    # Regra única (catalogo/alcance.py): quem tem `ver` só no G1 não vê a camada que tem feição só na G2. Antes, a rota
    # respondia 200 com lista vazia; agora é 404 igual ao de camada inexistente (R11). A camada com feição no G1 segue 200.
    from django.contrib.gis.geos import GEOSGeometry  # noqa: PLC0415 (import local: só este teste usa geometria)

    camada_do_g1 = _camada_com_feicoes_por_no(mundo, cenario)
    so_g2 = Camada.objects.create(estudo=mundo.estudo, empresa=cenario.x, fazenda=cenario.f1, nome='So G2')
    versao = VersaoCamada.objects.create(camada=so_g2, empresa=cenario.x, fazenda=cenario.f1, numero=1, sistema_original='WGS 84',
                                         origem='Sintético', enviada_por=mundo.operador)
    quadrado = 'POLYGON((-48.3 -10.7, -48.29 -10.7, -48.29 -10.69, -48.3 -10.69, -48.3 -10.7))'
    Feicao.objects.create(versao=versao, empresa=cenario.x, fazenda=cenario.f1, sub_area=cenario.g2,
                          geometria=GEOSGeometry(quadrado, srid=4674), valores={})
    na_revisao_vigente(so_g2, mundo.operador)
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Ver no G1 (alcance)', base='usuario')
    CargoPermissao.objects.create(cargo=cargo, permissao_id='ver')
    so_g1 = fabrica_pessoa('So G1 (alcance)')
    conceder_direto(so_g1, cargo, cenario.g1)
    de_fora = _ler(so_g1, f'camadas/{so_g2.publico_id}/versoes/1/feicoes')
    inexistente = _ler(so_g1, f'camadas/{uuid4()}/versoes/1/feicoes')
    assert de_fora.status_code == inexistente.status_code == 404  # negativo: a camada da G2 não existe para quem só vê o G1
    assert de_fora.json() == inexistente.json() == NAO_ENCONTRADO
    assert _ler(so_g1, f'camadas/{camada_do_g1.publico_id}/versoes/1/feicoes').status_code == 200  # positivo: tem feição no G1


# --- campos novos do envio (spec 012 T7.0, R24, Q22): opcionais, sem quebra da API Android -----------------------------

def _subir_com_campos(pessoa, fazenda_id, dados, nome='camada.geojson', **campos):
    arquivo = SimpleUploadedFile(nome, dados, content_type='application/geo+json')
    return Client().post(f'/api/v1/fazendas/{fazenda_id}/envios', data={'arquivo': arquivo, **campos}, headers=_cabecalho(pessoa))


def test_envio_so_com_arquivo_segue_201_e_os_campos_novos_ficam_nulos(camadas, mundo):
    resposta = _subir(mundo.operador, mundo.f1.pk, _pontos(), nome='antigo.geojson')
    assert resposta.status_code == 201
    envio = EnvioCamada.objects.get(publico_id=resposta.json()['envio_id'])
    assert (envio.nome_original, envio.nome_camada) == ('antigo.geojson', None)
    assert (envio.estudo_id, envio.camada_esperada_id) == (None, None)


def test_envio_com_nome_da_camada_grava_o_campo(camadas, mundo):
    resposta = _subir_com_campos(mundo.operador, mundo.f1.pk, _pontos(), nome='divisao.geojson', nome_camada='APP 2026')
    assert resposta.status_code == 201, resposta.content
    envio = EnvioCamada.objects.get(publico_id=resposta.json()['envio_id'])
    assert (envio.nome_original, envio.nome_camada) == ('divisao.geojson', 'APP 2026')


def test_tipo_extra_no_formulario_e_ignorado_sem_quebrar_a_api(camadas, mundo):
    # Spec 014, R7: o campo Tipo saiu do envio; cliente antigo que ainda o mande não quebra (campo extra ignorado).
    resposta = _subir_com_campos(mundo.operador, mundo.f1.pk, _pontos(), tipo='Solo')
    assert resposta.status_code == 201, resposta.content
    envio = EnvioCamada.objects.get(publico_id=resposta.json()['envio_id'])
    assert (envio.estudo_id, envio.camada_esperada_id) == (None, None)


def test_envio_com_estudo_e_camada_esperada_grava_o_contexto_da_janela(camadas, mundo):
    esperada = CamadaEsperada.objects.create(
        tema=mundo.tema, empresa=mundo.x, sigla='APP', nome='Área', geometrias=['poligono'],
        obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1,
    )
    resposta = _subir_com_campos(mundo.operador, mundo.f1.pk, _pontos(), estudo_id=mundo.estudo.pk, camada_esperada_id=esperada.pk)
    assert resposta.status_code == 201, resposta.content
    envio = EnvioCamada.objects.get(publico_id=resposta.json()['envio_id'])
    assert (envio.estudo_id, envio.camada_esperada_id) == (mundo.estudo.pk, esperada.pk)


def test_envio_com_camada_publicada_grava_o_vinculo(camadas, mundo):
    esperada = CamadaEsperada.objects.create(
        tema=mundo.tema, empresa=mundo.x, sigla='APP', nome='Área', geometrias=['poligono'],
        obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1,
    )
    camada = Camada.objects.create(estudo=mundo.estudo, empresa=mundo.x, fazenda=mundo.f1, nome='APP 2026',
                                   camada_esperada=esperada)
    resposta = _subir_com_campos(mundo.operador, mundo.f1.pk, _pontos(), estudo_id=mundo.estudo.pk,
                                 camada_esperada_id=esperada.pk, camada_id=camada.publico_id)
    assert resposta.status_code == 201, resposta.content
    envio = EnvioCamada.objects.get(publico_id=resposta.json()['envio_id'])
    assert (envio.estudo_id, envio.camada_esperada_id, envio.camada_id) == (mundo.estudo.pk, esperada.pk, camada.pk)


def test_envio_com_camada_de_outro_estudo_recusa_sem_gravar_e_sem_vazar_nome(camadas, mundo):
    esperada = CamadaEsperada.objects.create(
        tema=mundo.tema, empresa=mundo.x, sigla='APP', nome='Área', geometrias=['poligono'],
        obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1,
    )
    outro = Estudo.objects.create(empresa=mundo.x, fazenda=mundo.f1, tema=mundo.tema, nome='Outro estudo')
    camada = Camada.objects.create(estudo=outro, empresa=mundo.x, fazenda=mundo.f1, nome='Nome secreto',
                                   camada_esperada=esperada)
    antes = EnvioCamada.objects.count()
    resposta = _subir_com_campos(mundo.operador, mundo.f1.pk, _pontos(), estudo_id=mundo.estudo.pk,
                                 camada_esperada_id=esperada.pk, camada_id=camada.publico_id)
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == ['camada não encontrada neste estudo']
    assert 'Nome secreto' not in resposta.content.decode()
    assert EnvioCamada.objects.count() == antes
    assert list(camadas.iterdir()) == []


def test_envio_com_estudo_de_outra_fazenda_recusa_sem_gravar(camadas, mundo):
    outro = Estudo.objects.create(empresa=mundo.x, fazenda=mundo.f2, tema=mundo.tema, nome='Estudo F2')
    antes = EnvioCamada.objects.count()
    resposta = _subir_com_campos(mundo.operador, mundo.f1.pk, _pontos(), estudo_id=outro.pk)
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == ['estudo não encontrado nesta fazenda']
    assert not EnvioCamada.objects.filter(estudo_id=outro.pk).exists()
    assert EnvioCamada.objects.count() == antes
    assert list(camadas.iterdir()) == []


def test_envio_com_camada_esperada_de_outro_tema_recusa_sem_gravar(camadas, mundo):
    outro_tema = Tema.objects.create(empresa=mundo.x, nome='Outro tema')
    esperada = CamadaEsperada.objects.create(
        tema=outro_tema, empresa=mundo.x, sigla='OUT', nome='Outra', geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=1, ordem_desenho=1,
    )
    antes = EnvioCamada.objects.count()
    resposta = _subir_com_campos(mundo.operador, mundo.f1.pk, _pontos(), estudo_id=mundo.estudo.pk, camada_esperada_id=esperada.pk)
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == ['camada esperada não encontrada neste estudo']
    assert not EnvioCamada.objects.filter(camada_esperada_id=esperada.pk).exists()
    assert EnvioCamada.objects.count() == antes
    assert list(camadas.iterdir()) == []


def test_envio_com_camada_esperada_arquivada_recusa_sem_gravar(camadas, mundo):
    esperada = CamadaEsperada.objects.create(
        tema=mundo.tema, empresa=mundo.x, sigla='ARQ', nome='Arquivada', geometrias=['poligono'],
        obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1,
        arquivada_em=timezone.now(), arquivada_por=mundo.operador, arquivamento=uuid4(),
    )
    antes = EnvioCamada.objects.count()
    resposta = _subir_com_campos(mundo.operador, mundo.f1.pk, _pontos(), estudo_id=mundo.estudo.pk, camada_esperada_id=esperada.pk)
    assert resposta.status_code == 422
    assert not EnvioCamada.objects.filter(camada_esperada_id=esperada.pk).exists()
    assert EnvioCamada.objects.count() == antes
    assert list(camadas.iterdir()) == []


def test_nome_hostil_no_upload_e_sanitizado_antes_de_gravar(camadas, mundo):
    resposta = _subir(mundo.operador, mundo.f1.pk, _pontos(), nome='../../<script>x.geojson')
    assert resposta.status_code == 201
    envio = EnvioCamada.objects.get(publico_id=resposta.json()['envio_id'])
    assert envio.nome_original == 'scriptx.geojson'


def test_envio_sem_permissao_nao_aceita_os_campos_novos(camadas, mundo):
    resposta = _subir_com_campos(mundo.sem_permissao, mundo.f1.pk, _pontos(), nome_camada='APP 2026')
    assert resposta.status_code == 404  # `_fazenda_visivel`: sem permissão, a mesma resposta de inexistente (R11)
    assert resposta.json() == NAO_ENCONTRADO
    assert not EnvioCamada.objects.filter(nome_camada='APP 2026').exists()


# --- prévia com área, colunas preenchidas e nomes do envio (spec 012 T7.1, R24) ----------------------------------------


def _poligono(valor=0, obs='', **extras):
    """Quadrado sintético de ~0,01° × 0,01° (~1,2 km²) em SRID 4674, como o da publicação."""
    return {'type': 'Feature', 'properties': {'valor': valor, 'obs': obs, **extras},
            'geometry': {'type': 'Polygon', 'coordinates': [[[-48.30, -10.70], [-48.29, -10.70], [-48.29, -10.69],
                                                             [-48.30, -10.69], [-48.30, -10.70]]]}}


def _linha():
    return {'type': 'Feature', 'properties': {'valor': 1, 'obs': 'linha'},
            'geometry': {'type': 'LineString', 'coordinates': [[-48.30, -10.70], [-48.29, -10.69]]}}


def _area_do_banco_wkt():
    """Área do quadrado pelo mesmo método (ST_Area sobre geography), numa consulta independente do código."""
    with connection.cursor() as cursor:
        cursor.execute("SELECT ST_Area(ST_GeomFromText('POLYGON((-48.30 -10.70,-48.29 -10.70,-48.29 -10.69,-48.30 -10.69,"
                       "-48.30 -10.70))', 4674)::geography)")
        return float(cursor.fetchone()[0])


def test_previa_feliz_traz_area_colunas_detalhadas_e_nomes_do_envio(camadas, mundo):
    dados = geojson([_poligono(valor=0, obs=''), _poligono(valor=5, obs='sintetico')])
    envio = _subir_com_campos(mundo.operador, mundo.f1.pk, dados, nome_camada='APP 2026')
    assert envio.status_code == 201, envio.content
    resposta = _ler(mundo.operador, f'envios/{envio.json()["envio_id"]}')
    assert resposta.status_code == 200
    corpo = resposta.json()
    assert corpo['colunas'] == ['valor', 'obs']  # o campo antigo segue igual
    assert corpo['tipo'] == 'poligono'  # `tipo` da prévia é a família da geometria, não o removido tipo do envio
    assert corpo['area_somada_m2'] == pytest.approx(2 * _area_do_banco_wkt(), rel=1e-9)
    assert corpo['colunas_detalhe'] == [
        {'nome': 'valor', 'tipo': 'numero', 'preenchidas': 2},  # 0 conta como preenchido
        {'nome': 'obs', 'tipo': 'texto', 'preenchidas': 1},  # '' não conta
    ]
    assert corpo['nome_original'] == 'camada.geojson'
    assert corpo['nome_camada'] == 'APP 2026'
    assert 'tipo_camada' not in corpo  # o tipo do envio saiu (spec 014, R7)


def test_previa_de_ponto_e_de_linha_responde_area_ausente_e_nao_zero(camadas, mundo):
    for dados in (_pontos(), geojson([_linha()])):
        envio_id = _envio_do_operador(mundo, dados)
        corpo = _ler(mundo.operador, f'envios/{envio_id}').json()
        assert corpo['area_somada_m2'] is None
        assert corpo['tipo'] in ('ponto', 'linha')


def test_mistura_de_poligono_e_linha_e_recusada_na_criacao_do_envio(camadas, mundo):
    envio = _subir(mundo.operador, mundo.f1.pk, geojson([_poligono(), _linha()]))
    assert envio.status_code == 422
    assert any('tipo misturado na mesma camada' in erro for erro in envio.json()['erros'])
    assert EnvioCamada.objects.count() == 0  # recusa sem linha de envio (R13)


def test_coluna_vazia_e_coluna_com_zero_na_previa(camadas, mundo):
    dados = geojson([
        {'type': 'Feature', 'properties': {'valor': 0, 'vazia': '  '}, 'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]}},
        {'type': 'Feature', 'properties': {'valor': None, 'vazia': None}, 'geometry': {'type': 'Point', 'coordinates': [-48.29, -10.69]}},
    ])
    corpo = _ler(mundo.operador, f'envios/{_envio_do_operador(mundo, dados)}').json()
    assert corpo['colunas_detalhe'] == [
        {'nome': 'valor', 'tipo': 'numero', 'preenchidas': 1},
        {'nome': 'vazia', 'tipo': None, 'preenchidas': 0},
    ]


def test_envio_antigo_sem_os_campos_novos_responde_nulos(camadas, mundo):
    envio_id = _envio_do_operador(mundo)
    EnvioCamada.objects.filter(publico_id=envio_id).update(nome_original=None, nome_camada=None)
    corpo = _ler(mundo.operador, f'envios/{envio_id}').json()
    assert (corpo['nome_original'], corpo['nome_camada']) == (None, None)
    assert 'tipo_camada' not in corpo


def test_acesso_negado_por_url_nao_mostra_previa_nem_area(camadas, mundo):
    envio_id = _envio_do_operador(mundo, geojson([_poligono()]))
    for pessoa in (mundo.intrusa, mundo.sem_permissao):
        resposta = _ler(pessoa, f'envios/{envio_id}')
        assert resposta.status_code == 404
        assert resposta.json() == NAO_ENCONTRADO
        assert 'area_somada_m2' not in resposta.json()


# --- exceção de erro grave na publicação pela API (spec 017, R10; T2.8): justificativa, hash visto e chave -------------

@pytest.fixture
def erro_grave(mundo):
    # Regra que a publicação não atende (sem o atributo `matricula`): publicar exige exceção da base administrador.
    Regra.objects.create(empresa=mundo.x, codigo='erro_matricula', versao=1, tipo='atributo',
                         parametros={'atributo': 'matricula'}, severidade='erro_grave')
    return mundo


def _publicar_com_erro_grave(pessoa, envio_id, mundo, **corpo):
    return _publicar(pessoa, envio_id, estudo_id=mundo.estudo.pk, nos=[mundo.g1.pk, mundo.g1.pk], **corpo)


def _hash_visto(mundo):
    """Hash das regras que a tela mostra antes de publicar (achado CodeRabbit 3): o da revisão em análise do estudo."""
    em_analise = revisao.revisao_em_analise(mundo.estudo) or revisao.abrir_em_analise(mundo.estudo, mundo.operador)
    return motor.hash_da_entrada_atual(mundo.operador, em_analise)


def _erros_da_tela_api(mundo, envio_id):
    """Linhas da recusa sem exceção, como a tela as recebe; a tela as devolve em `erros_vistos` (R10)."""
    resposta = _publicar_com_erro_grave(mundo.operador, envio_id, mundo)
    assert resposta.status_code == 422, resposta.content
    return resposta.json()['erros']


def test_administrador_com_justificativa_publica_com_erro_grave_e_grava_a_excecao(camadas, erro_grave):
    envio_id = _envio_do_operador(erro_grave)
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave,
                                        justificativa_excecao='Erro aceito pela direção', entrada_hash_vista=_hash_visto(erro_grave),
                                        erros_vistos=_erros_da_tela_api(erro_grave, envio_id))
    assert resposta.status_code == 201, resposta.content
    excecao = ExcecaoRegra.objects.get()
    assert excecao.resultado.regra.codigo == 'erro_matricula'
    assert 'Erro aceito pela direção' in excecao.justificativa


def test_excecao_sem_erros_vistos_na_publicacao_recusa_422_sem_gravar_excecao(camadas, erro_grave):
    # Regressão (CodeRabbit Major): a exceção não cobre erro grave que a tela não mostrou. Sem `erros_vistos`, 422.
    envio_id = _envio_do_operador(erro_grave)
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave,
                                        justificativa_excecao='Erro aceito pela direção', entrada_hash_vista=_hash_visto(erro_grave))
    assert resposta.status_code == 422, resposta.content
    assert 'não visto na tela' in str(resposta.json()['erros'])
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(publico_id=envio_id).exists()


def test_erros_vistos_que_nao_batem_na_publicacao_recusa_422(camadas, erro_grave):
    envio_id = _envio_do_operador(erro_grave)
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave,
                                        justificativa_excecao='Erro aceito pela direção', entrada_hash_vista=_hash_visto(erro_grave),
                                        erros_vistos=['regra antiga: erro grave não atendido (outro motivo)'])
    assert resposta.status_code == 422, resposta.content
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(publico_id=envio_id).exists()


def test_sem_justificativa_publica_com_erro_grave_recusa_422_e_mantem_o_envio(camadas, erro_grave):
    envio_id = _envio_do_operador(erro_grave)
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave)
    assert resposta.status_code == 422, resposta.content
    assert 'erro grave não atendido' in str(resposta.json()['erros'])
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(publico_id=envio_id).exists()


@pytest.mark.parametrize('bruta', ['', '   ', '<>', None])
def test_justificativa_vazia_ou_nula_na_publicacao_recusa_422(camadas, erro_grave, bruta):
    envio_id = _envio_do_operador(erro_grave)
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave, justificativa_excecao=bruta,
                                        entrada_hash_vista=_hash_visto(erro_grave))
    assert resposta.status_code == 422, resposta.content
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(publico_id=envio_id).exists()


def test_curador_sem_base_administrador_com_justificativa_recusa_422_sem_gravar_excecao(camadas, erro_grave, fabrica_pessoa, conceder_direto):
    # Cargo com todas as ações (inclusive publicar_camada) menos tornar_revisao_vigente: a permissão de publicar passa,
    # a de decidir erro grave não. A recusa é a mesma lista de erros, sem dizer que a exceção existe (R10).
    curador = fabrica_pessoa('Curadora sintetica de publicacao')
    conceder_direto(curador, _cargo_com_todas_as_acoes(erro_grave.x, 'curador', excluir=('tornar_revisao_vigente',)),
                    erro_grave.x)
    envio_id = _envio_do_operador(erro_grave)
    resposta = _publicar_com_erro_grave(curador, envio_id, erro_grave, justificativa_excecao='Tentativa da curadoria',
                                        entrada_hash_vista=_hash_visto(erro_grave))
    assert resposta.status_code == 422, resposta.content
    assert 'erro grave não atendido' in str(resposta.json()['erros'])
    assert not ExcecaoRegra.objects.exists()


def test_hash_visto_diferente_na_publicacao_com_excecao_recusa_422(camadas, erro_grave):
    envio_id = _envio_do_operador(erro_grave)
    _hash_visto(erro_grave)  # cria a revisão em análise: com ela existente, o hash visto é conferido
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave,
                                        justificativa_excecao='Erro aceito', entrada_hash_vista='0' * 64)
    assert resposta.status_code == 422, resposta.content
    assert 'recarregue a página' in str(resposta.json()['erros'])
    assert not ExcecaoRegra.objects.exists()


def test_justificativa_sem_hash_visto_na_publicacao_recusa_422_sem_gravar_excecao(camadas, erro_grave):
    # Achado CodeRabbit 3 (fail-closed): com revisão em análise, a tela manda justificativa sem o hash visto. Recusa 422.
    envio_id = _envio_do_operador(erro_grave)
    _hash_visto(erro_grave)  # cria a revisão em análise: o hash visto é obrigatório com ela
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave, justificativa_excecao='Erro aceito')
    assert resposta.status_code == 422, resposta.content
    assert 'recarregue a página' in str(resposta.json()['erros'])
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(publico_id=envio_id).exists()


def test_chave_de_excecao_invalida_na_publicacao_recusa_422(camadas, erro_grave):
    envio_id = _envio_do_operador(erro_grave)
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave,
                                        justificativa_excecao='Erro aceito', chave_excecao='nao-e-uuid',
                                        entrada_hash_vista=_hash_visto(erro_grave),
                                        erros_vistos=_erros_da_tela_api(erro_grave, envio_id))
    assert resposta.status_code == 422, resposta.content
    assert 'chave de envio inválida' in str(resposta.json()['erros'])
    assert not ExcecaoRegra.objects.exists()


# --- primeira publicação do estudo (sem revisão em análise): sem hash, a exceção vale sobre `erros_vistos` ----------------

def _sem_revisao_em_analise(mundo):
    # Medição: a primeira publicação cria a revisão dentro da transação; nenhum teste abre a revisão antes do pedido.
    assert revisao.revisao_em_analise(mundo.estudo) is None


def test_primeira_publicacao_com_erro_grave_devolve_linhas_e_publica_com_erros_vistos(camadas, erro_grave):
    envio_id = _envio_do_operador(erro_grave)
    _sem_revisao_em_analise(erro_grave)
    erros = _erros_da_tela_api(erro_grave, envio_id)
    assert 'erro grave não atendido' in str(erros)
    assert revisao.revisao_em_analise(erro_grave.estudo) is None  # a recusa desfez a revisão aberta na tentativa
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave,
                                        justificativa_excecao='Erro aceito pela direção', erros_vistos=erros)
    assert resposta.status_code == 201, resposta.content
    assert ExcecaoRegra.objects.get().resultado.regra.codigo == 'erro_matricula'


def test_primeira_publicacao_sem_erros_vistos_recusa_422_sem_gravar_excecao(camadas, erro_grave):
    envio_id = _envio_do_operador(erro_grave)
    _sem_revisao_em_analise(erro_grave)
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave, justificativa_excecao='Erro aceito pela direção')
    assert resposta.status_code == 422, resposta.content
    assert 'não visto na tela' in str(resposta.json()['erros'])
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(publico_id=envio_id).exists()


def test_primeira_publicacao_com_erros_vistos_diferentes_recusa_422_sem_gravar_excecao(camadas, erro_grave):
    envio_id = _envio_do_operador(erro_grave)
    _sem_revisao_em_analise(erro_grave)
    resposta = _publicar_com_erro_grave(erro_grave.operador, envio_id, erro_grave, justificativa_excecao='Erro aceito pela direção',
                                        erros_vistos=['regra antiga: erro grave não atendido (outro motivo)'])
    assert resposta.status_code == 422, resposta.content
    assert not ExcecaoRegra.objects.exists()
    assert EnvioCamada.objects.filter(publico_id=envio_id).exists()


def test_primeira_publicacao_de_curador_sem_aprovacao_recusa_422(camadas, erro_grave, fabrica_pessoa, conceder_direto):
    curador = fabrica_pessoa('Curadora sintetica de publicacao')
    conceder_direto(curador, _cargo_com_todas_as_acoes(erro_grave.x, 'curador', excluir=('tornar_revisao_vigente',)),
                    erro_grave.x)
    envio_id = _envio_do_operador(erro_grave)
    _sem_revisao_em_analise(erro_grave)
    erros = _publicar_com_erro_grave(curador, envio_id, erro_grave).json()['erros']
    resposta = _publicar_com_erro_grave(curador, envio_id, erro_grave, justificativa_excecao='Tentativa da curadoria',
                                        erros_vistos=erros)
    assert resposta.status_code == 422, resposta.content
    assert not ExcecaoRegra.objects.exists()
