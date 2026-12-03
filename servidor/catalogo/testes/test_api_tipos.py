"""API de tipos de estudo e de camadas esperadas (015 R24, A23).

Caminho feliz: Administrador cria, renomeia, arquiva e restaura tipo e camada esperada pela URL real. Caminho infeliz:
Curador, Técnico, Usuário e Administrador da empresa B recebem 404 (nunca 403) por URL direta; alvo de outra empresa ou
de outro tipo também é 404; erro de regra dá 422 sem gravar nada. Dado sintético."""

import json
from types import SimpleNamespace

import pytest
from django.test import Client

from catalogo import estudos
from catalogo.models import CamadaEsperada, Tema
from identidade import sessao

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])
NAO_ENCONTRADO = {'detalhe': 'nao_encontrado'}
ENTRADA_TIPO = {'nome': 'Uso do Solo', 'descricao': 'Descrição sintética'}
ENTRADA_CAMADA = {'sigla': 'APP', 'nome': 'Área de Preservação', 'geometrias': ['poligono'],
                  'obrigatoriedade': 'obrigatoria', 'ordem_cadastro': 1, 'ordem_desenho': 2, 'descricao': 'x'}


@pytest.fixture
def mundo(catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    m = SimpleNamespace(x=cenario.x, y=cenario.y)
    m.admin = fabrica_pessoa('Admin X')
    conceder_direto(m.admin, cenario.cargos_x['administrador'], cenario.x)
    m.admin_y = fabrica_pessoa('Admin Y')
    conceder_direto(m.admin_y, cenario.cargos_y['administrador'], cenario.y)
    m.curador = fabrica_pessoa('Curador X')
    conceder_direto(m.curador, cenario.cargos_x['curador'], cenario.x)
    m.tecnico = fabrica_pessoa('Tecnico X')
    conceder_direto(m.tecnico, cenario.cargos_x['tecnico'], cenario.x)
    m.usuario = fabrica_pessoa('Usuario X')
    conceder_direto(m.usuario, cenario.cargos_x['usuario'], cenario.x)
    return m


def _cabecalho(pessoa):
    return {'Authorization': f'Bearer {sessao.emitir_acesso(pessoa, "teste")}'}


def _url(empresa, *partes):
    cauda = ''.join(f'/{parte}' for parte in partes)
    return f'empresas/{empresa.pk}/tipos-estudo{cauda}'


def _get(pessoa, caminho, **consulta):
    return Client().get(f'/api/v1/{caminho}', data=consulta, headers=_cabecalho(pessoa))


def _post(pessoa, caminho, corpo=None):
    return Client().post(f'/api/v1/{caminho}', data=json.dumps(corpo or {}), content_type='application/json',
                         headers=_cabecalho(pessoa))


def _patch(pessoa, caminho, corpo):
    return Client().patch(f'/api/v1/{caminho}', data=json.dumps(corpo), content_type='application/json',
                          headers=_cabecalho(pessoa))


def _criar_tipo(mundo, nome='Uso do Solo'):
    resposta = _post(mundo.admin, _url(mundo.x), {'nome': nome})
    assert resposta.status_code == 201, resposta.content
    return resposta.json()['id']


def _criar_camada(mundo, tipo_id, **campos):
    resposta = _post(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas'), {**ENTRADA_CAMADA, **campos})
    assert resposta.status_code == 201, resposta.content
    return resposta.json()['id']


def _chamar(pessoa, metodo, caminho, corpo=None):
    if metodo == 'get':
        return _get(pessoa, caminho)
    if metodo == 'post':
        return _post(pessoa, caminho, corpo)
    return _patch(pessoa, caminho, corpo)


# --- caminho feliz ---------------------------------------------------------------------------------------------------


def test_administrador_cria_renomeia_arquiva_e_restaura_tipo(mundo):
    criado = _post(mundo.admin, _url(mundo.x), ENTRADA_TIPO)
    assert criado.status_code == 201, criado.content
    assert criado.json()['nome'] == 'Uso do Solo'
    assert criado.json()['arquivado'] is False
    tipo_id = criado.json()['id']

    alterado = _patch(mundo.admin, _url(mundo.x, tipo_id), {'nome': 'Uso e Ocupação'})
    assert alterado.status_code == 200, alterado.content
    assert alterado.json()['nome'] == 'Uso e Ocupação'
    assert alterado.json()['descricao'] == 'Descrição sintética'  # omitida preserva a armazenada

    arquivado = _post(mundo.admin, _url(mundo.x, tipo_id, 'arquivar'))
    assert arquivado.status_code == 200, arquivado.content
    assert arquivado.json()['arquivado'] is True

    restaurado = _post(mundo.admin, _url(mundo.x, tipo_id, 'desarquivar'))
    assert restaurado.status_code == 200, restaurado.content
    assert restaurado.json()['arquivado'] is False


def test_administrador_cria_altera_arquiva_e_restaura_camada_esperada(mundo):
    tipo_id = _criar_tipo(mundo)
    criada = _post(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas'), ENTRADA_CAMADA)
    assert criada.status_code == 201, criada.content
    assert criada.json()['sigla'] == 'APP'
    camada_id = criada.json()['id']

    alterada = _patch(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id),
                      {**ENTRADA_CAMADA, 'nome': 'Área de Preservação Permanente'})
    assert alterada.status_code == 200, alterada.content
    assert alterada.json()['nome'] == 'Área de Preservação Permanente'

    arquivada = _post(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id, 'arquivar'))
    assert arquivada.status_code == 200, arquivada.content
    assert arquivada.json()['arquivada'] is True

    restaurada = _post(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id, 'desarquivar'))
    assert restaurada.status_code == 200, restaurada.content
    assert restaurada.json()['arquivada'] is False


def test_patch_de_tipo_preserva_descricao_omitida_e_substitui_quando_enviada(mundo):
    tipo_id = _post(mundo.admin, _url(mundo.x), ENTRADA_TIPO).json()['id']
    omitida = _patch(mundo.admin, _url(mundo.x, tipo_id), {'nome': 'Outro nome'})
    assert omitida.status_code == 200, omitida.content
    assert omitida.json()['descricao'] == 'Descrição sintética'
    vazia = _patch(mundo.admin, _url(mundo.x, tipo_id), {'nome': 'Outro nome', 'descricao': ''})
    assert vazia.status_code == 200, vazia.content
    assert vazia.json()['descricao'] == ''


def test_patch_de_camada_esperada_preserva_descricao_omitida_e_substitui_quando_enviada(mundo):
    tipo_id = _criar_tipo(mundo)
    camada_id = _criar_camada(mundo, tipo_id)  # descricao 'x'
    corpo = {chave: valor for chave, valor in ENTRADA_CAMADA.items() if chave != 'descricao'}
    omitida = _patch(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id), corpo)
    assert omitida.status_code == 200, omitida.content
    assert omitida.json()['descricao'] == 'x'
    vazia = _patch(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id), {**corpo, 'descricao': ''})
    assert vazia.status_code == 200, vazia.content
    assert vazia.json()['descricao'] == ''


def test_patch_de_tipo_omisso_preserva_descricao_alterada_em_concorrencia(mundo, monkeypatch):
    tipo_id = _criar_tipo(mundo)  # descricao 'Descrição sintética'
    original = estudos.alterar_tipo_estudo

    def alterar_com_corrida(pessoa, tipo, nome, descricao=None):
        # Outro pedido altera a descrição entre a leitura da rota e a gravação do serviço.
        Tema.objects.filter(pk=tipo_id).update(descricao='Alterada em paralelo')
        return original(pessoa, tipo, nome, descricao)

    monkeypatch.setattr(estudos, 'alterar_tipo_estudo', alterar_com_corrida)
    resposta = _patch(mundo.admin, _url(mundo.x, tipo_id), {'nome': 'Outro nome'})
    assert resposta.status_code == 200, resposta.content
    assert Tema.objects.get(pk=tipo_id).descricao == 'Alterada em paralelo'


def test_patch_de_camada_omisso_preserva_descricao_alterada_em_concorrencia(mundo, monkeypatch):
    tipo_id = _criar_tipo(mundo)
    camada_id = _criar_camada(mundo, tipo_id)  # descricao 'x'
    original = estudos.alterar_camada_esperada

    def alterar_com_corrida(pessoa, esperada, sigla, nome, geometrias, obrigatoriedade, ordem_cadastro,
                            ordem_desenho, descricao=None):
        CamadaEsperada.objects.filter(pk=camada_id).update(descricao='Alterada em paralelo')
        return original(pessoa, esperada, sigla, nome, geometrias, obrigatoriedade, ordem_cadastro,
                        ordem_desenho, descricao)

    monkeypatch.setattr(estudos, 'alterar_camada_esperada', alterar_com_corrida)
    corpo = {chave: valor for chave, valor in ENTRADA_CAMADA.items() if chave != 'descricao'}
    resposta = _patch(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id), corpo)
    assert resposta.status_code == 200, resposta.content
    assert CamadaEsperada.objects.get(pk=camada_id).descricao == 'Alterada em paralelo'


def test_lista_de_tipos_pagina_por_limite_e_deslocamento(mundo):
    for nome in ('A', 'B', 'C'):
        _criar_tipo(mundo, nome=nome)
    lista = _get(mundo.admin, _url(mundo.x), limite=1, deslocamento=1)
    assert lista.status_code == 200, lista.content
    corpo = lista.json()
    assert corpo['limite'] == 1
    assert corpo['deslocamento'] == 1
    assert [item['nome'] for item in corpo['itens']] == ['B']


def test_lista_de_camadas_esperadas_por_tipo(mundo):
    tipo_id = _criar_tipo(mundo)
    _criar_camada(mundo, tipo_id, sigla='APP')
    _criar_camada(mundo, tipo_id, sigla='TALH', ordem_cadastro=2, ordem_desenho=1)
    lista = _get(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas'))
    assert lista.status_code == 200, lista.content
    assert [item['sigla'] for item in lista.json()['itens']] == ['APP', 'TALH']


# --- acesso negado: 404, nunca 403 (A23) -----------------------------------------------------------------------------


def _operacoes(mundo, tipo_id, camada_id):
    return [
        ('get', _url(mundo.x)),
        ('post', _url(mundo.x), ENTRADA_TIPO),
        ('patch', _url(mundo.x, tipo_id), {'nome': 'Outro nome'}),
        ('post', _url(mundo.x, tipo_id, 'arquivar')),
        ('post', _url(mundo.x, tipo_id, 'desarquivar')),
        ('get', _url(mundo.x, tipo_id, 'camadas-esperadas')),
        ('post', _url(mundo.x, tipo_id, 'camadas-esperadas'), ENTRADA_CAMADA),
        ('patch', _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id), ENTRADA_CAMADA),
        ('post', _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id, 'arquivar')),
        ('post', _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id, 'desarquivar')),
    ]


@pytest.mark.parametrize('perfil', ['curador', 'tecnico', 'usuario', 'admin_y'])
def test_sem_a_acao_por_url_direta_recebe_404(mundo, perfil):
    pessoa = getattr(mundo, perfil)
    tipo_id = _criar_tipo(mundo)
    camada_id = _criar_camada(mundo, tipo_id)
    for metodo, caminho, *corpo in _operacoes(mundo, tipo_id, camada_id):
        resposta = _chamar(pessoa, metodo, caminho, corpo[0] if corpo else None)
        assert resposta.status_code == 404, (perfil, metodo, caminho, resposta.content)
        assert resposta.json() == NAO_ENCONTRADO


def test_tipo_de_outra_empresa_sob_a_url_da_empresa_x_e_404(mundo):
    tipo_y = Tema.objects.create(empresa=mundo.y, nome='Tipo de Y')
    resposta = _post(mundo.admin, _url(mundo.x, tipo_y.pk, 'arquivar'))
    assert resposta.status_code == 404
    assert resposta.json() == NAO_ENCONTRADO


def test_camada_esperada_de_outro_tipo_e_404(mundo):
    tipo_1 = _criar_tipo(mundo, nome='Tipo 1')
    tipo_2 = _criar_tipo(mundo, nome='Tipo 2')
    camada_do_tipo_2 = _criar_camada(mundo, tipo_2)
    resposta = _post(mundo.admin, _url(mundo.x, tipo_1, 'camadas-esperadas', camada_do_tipo_2, 'arquivar'))
    assert resposta.status_code == 404
    assert resposta.json() == NAO_ENCONTRADO


# --- erro de regra: 422 e nada gravado -------------------------------------------------------------------------------


def test_nome_de_tipo_repetido_e_422_sem_gravar(mundo):
    _criar_tipo(mundo)
    antes = Tema.objects.filter(empresa_id=mundo.x.pk).count()
    resposta = _post(mundo.admin, _url(mundo.x), {'nome': 'uso do solo'})
    assert resposta.status_code == 422, resposta.content
    assert resposta.json()['detalhe'] == 'recusado'
    assert Tema.objects.filter(empresa_id=mundo.x.pk).count() == antes


def test_sigla_de_camada_repetida_e_422_sem_gravar(mundo):
    tipo_id = _criar_tipo(mundo)
    _criar_camada(mundo, tipo_id)
    antes = CamadaEsperada.objects.filter(tema_id=tipo_id).count()
    resposta = _post(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas'),
                     {**ENTRADA_CAMADA, 'sigla': 'app', 'ordem_cadastro': 2, 'ordem_desenho': 3})
    assert resposta.status_code == 422, resposta.content
    assert CamadaEsperada.objects.filter(tema_id=tipo_id).count() == antes


def test_geometria_desconhecida_e_422_sem_gravar(mundo):
    tipo_id = _criar_tipo(mundo)
    resposta = _post(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas'),
                     {**ENTRADA_CAMADA, 'geometrias': ['desconhecida']})
    assert resposta.status_code == 422, resposta.content
    assert CamadaEsperada.objects.filter(tema_id=tipo_id).count() == 0


def test_restaurar_tipo_com_colisao_e_422_e_continua_arquivado(mundo):
    tipo_id = _criar_tipo(mundo)
    assert _post(mundo.admin, _url(mundo.x, tipo_id, 'arquivar')).status_code == 200
    Tema.objects.create(empresa=mundo.x, nome='Uso do Solo')  # ativo, mesmo nome do arquivado
    resposta = _post(mundo.admin, _url(mundo.x, tipo_id, 'desarquivar'))
    assert resposta.status_code == 422, resposta.content
    assert Tema.objects.get(pk=tipo_id).arquivada_em is not None


def test_restaurar_camada_com_sigla_em_colisao_e_422_e_continua_arquivada(mundo):
    tipo_id = _criar_tipo(mundo)
    camada_id = _criar_camada(mundo, tipo_id)
    assert _post(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id, 'arquivar')).status_code == 200
    _criar_camada(mundo, tipo_id, ordem_cadastro=2, ordem_desenho=3)  # mesma sigla, agora ativa
    resposta = _post(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas', camada_id, 'desarquivar'))
    assert resposta.status_code == 422, resposta.content
    assert CamadaEsperada.objects.get(pk=camada_id).arquivada_em is not None


def test_tipo_arquivado_recusa_criar_camada_esperada_com_422_sem_gravar(mundo):
    tipo_id = _criar_tipo(mundo)
    assert _post(mundo.admin, _url(mundo.x, tipo_id, 'arquivar')).status_code == 200
    resposta = _post(mundo.admin, _url(mundo.x, tipo_id, 'camadas-esperadas'), ENTRADA_CAMADA)
    assert resposta.status_code == 422, resposta.content
    assert CamadaEsperada.objects.filter(tema_id=tipo_id).count() == 0


def test_tipo_arquivado_recusa_alteracao_com_422_sem_gravar(mundo):
    tipo_id = _criar_tipo(mundo)
    assert _post(mundo.admin, _url(mundo.x, tipo_id, 'arquivar')).status_code == 200
    resposta = _patch(mundo.admin, _url(mundo.x, tipo_id), {'nome': 'Novo nome'})
    assert resposta.status_code == 422, resposta.content
    assert Tema.objects.get(pk=tipo_id).nome == 'Uso do Solo'
