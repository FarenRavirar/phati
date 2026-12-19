"""Instância da API: tratamento de erro e as duas autenticações (R15, R17; A4)."""

import http.client
import json
import pytest
from django.contrib.sessions.backends.db import SessionStore
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.test import RequestFactory
from django.urls import ResolverMatch
from ninja.errors import HttpError
from ninja.errors import ValidationError as ErroDeEntrada

from identidade import sessao
from projeto import api as api_do_projeto
from projeto.api import AutenticacaoAplicativo, AutenticacaoNavegador, _liberar


def _requisicao(url_name=None):
    requisicao = RequestFactory().get('/')
    requisicao.resolver_match = ResolverMatch(func=lambda: None, args=(), kwargs={}, url_name=url_name)
    requisicao.session = SessionStore()
    return requisicao


def _corpo(resposta):
    return resposta.status_code, json.loads(resposta.content)


def _descricoes_do_status(esquema, status):
    return [
        resposta['description']
        for operacoes in esquema['paths'].values()
        for operacao in operacoes.values()
        if isinstance(operacao, dict)
        for codigo, resposta in operacao.get('responses', {}).items()
        if str(codigo) == status
    ]


def test_422_do_contrato_nao_depende_da_frase_da_biblioteca_padrao(monkeypatch):
    # Em Python 3.15 o `http.client` diz 'Unprocessable Content' para 422; o contrato commitado segue 'Unprocessable Entity'.
    monkeypatch.setitem(http.client.responses, 422, 'Unprocessable Content')
    descricoes = _descricoes_do_status(api_do_projeto.api.get_openapi_schema(), '422')
    assert descricoes
    assert set(descricoes) == {'Unprocessable Entity'}


def test_normalizar_descricao_422_troca_so_o_422():
    esquema = {'paths': {'/a': {'get': {'responses': {'200': {'description': 'OK'}, '422': {'description': 'x'}}}}}}
    api_do_projeto._normalizar_descricao_422(esquema)
    respostas = esquema['paths']['/a']['get']['responses']
    assert respostas['422']['description'] == 'Unprocessable Entity'
    assert respostas['200']['description'] == 'OK'


def test_normalizar_descricao_422_ignora_o_que_nao_e_operacao():
    # Item de caminho traz `parameters` (lista), que não é operação: não pode quebrar a varredura.
    esquema = {'paths': {'/a': {'parameters': [], 'post': {'responses': {'422': {'description': 'x'}}}}}}
    api_do_projeto._normalizar_descricao_422(esquema)
    assert esquema['paths']['/a']['post']['responses']['422']['description'] == 'Unprocessable Entity'


def test_operacoes_devolve_so_os_dicts_de_operacao():
    esquema = {'paths': {'/a': {'parameters': [], 'get': {'x': 1}, 'post': {'y': 2}}, '/b': {'put': {'z': 3}}}}
    assert list(api_do_projeto._operacoes(esquema)) == [{'x': 1}, {'y': 2}, {'z': 3}]


def test_operacoes_sem_caminhos_ou_so_parametros_nao_devolve_nada():
    assert list(api_do_projeto._operacoes({})) == []
    assert list(api_do_projeto._operacoes({'paths': {'/a': {'parameters': []}}})) == []


def test_normalizar_descricao_422_sem_caminhos_nao_quebra():
    esquema = {}
    api_do_projeto._normalizar_descricao_422(esquema)
    assert esquema == {}


def test_outro_status_segue_a_descricao_da_biblioteca(monkeypatch):
    monkeypatch.setitem(http.client.responses, 200, 'Trocado')
    descricoes = _descricoes_do_status(api_do_projeto.api.get_openapi_schema(), '200')
    assert descricoes
    assert set(descricoes) == {'Trocado'}


def test_erro_de_entrada_nao_devolve_o_valor_recusado():
    erro = ErroDeEntrada([{'loc': ('body', 'senha'), 'type': 'string_type', 'msg': 'x', 'input': 'valor-secreto-731'}])
    status, corpo = _corpo(api_do_projeto.entrada_invalida(_requisicao(), erro))
    assert status == 422
    assert 'valor-secreto-731' not in json.dumps(corpo)
    assert corpo == {'detalhe': 'entrada_invalida', 'campos': [{'campo': ['body', 'senha'], 'tipo': 'string_type'}]}


def test_regra_recusada_devolve_so_o_codigo_e_sem_codigo_devolve_invalido():
    assert _corpo(api_do_projeto.regra_recusada(_requisicao(), ValidationError('texto interno', code='cpf_duplicado'))) == (
        400, {'detalhe': 'cpf_duplicado'}
    )
    assert _corpo(api_do_projeto.regra_recusada(_requisicao(), ValidationError('texto interno'))) == (400, {'detalhe': 'invalido'})


def test_permissao_negada_e_objeto_ausente_viram_403_e_404():
    assert _corpo(api_do_projeto.negado(_requisicao(), PermissionDenied())) == (403, {'detalhe': 'negado'})
    assert _corpo(api_do_projeto.nao_encontrado(_requisicao(), ObjectDoesNotExist())) == (404, {'detalhe': 'nao_encontrado'})


def test_pessoa_que_deve_trocar_a_senha_so_passa_nas_rotas_da_troca(fabrica_pessoa):
    pessoa = fabrica_pessoa()
    pessoa.deve_trocar_senha = True
    for liberada in ('trocar_senha', 'sair'):
        assert _liberar(_requisicao(liberada), pessoa) is pessoa
    for bloqueada in ('fazendas_listar', None):
        requisicao = _requisicao(bloqueada)
        with pytest.raises(HttpError) as erro:
            _liberar(requisicao, pessoa)
        assert erro.value.status_code == 403


def test_pessoa_sem_troca_pendente_passa_e_vira_o_usuario_da_requisicao(fabrica_pessoa):
    pessoa = fabrica_pessoa()
    requisicao = _requisicao('fazendas_listar')
    assert _liberar(requisicao, pessoa) is pessoa
    assert requisicao.user is pessoa


def test_navegador_sem_cookie_ou_com_sessao_vencida_nao_autentica(fabrica_pessoa):
    autenticacao = AutenticacaoNavegador()
    assert autenticacao.authenticate(_requisicao(), None) is None
    requisicao = _requisicao()
    requisicao.user = fabrica_pessoa()  # cookie presente, mas a sessão não tem `entrada_em`
    assert autenticacao.authenticate(requisicao, 'qualquer') is None


def test_aplicativo_com_segredo_desconhecido_ou_revogado_nao_autentica(fabrica_pessoa):
    pessoa = fabrica_pessoa()
    autenticacao = AutenticacaoAplicativo()
    assert autenticacao.authenticate(_requisicao(), 'segredo-que-nao-existe') is None
    segredo = sessao.emitir_acesso(pessoa, 'celular')
    requisicao = _requisicao('fazendas_listar')
    autenticada = autenticacao.authenticate(requisicao, segredo)
    assert autenticada is not None
    assert autenticada.pk == pessoa.pk
    sessao.revogar_acesso(segredo)
    assert autenticacao.authenticate(_requisicao(), segredo) is None


def test_toda_resposta_da_api_leva_referrer_policy_no_referrer(db):
    # Achado do CodeRabbit (PR #14): a configuração existe, falta a prova na resposta HTTP.
    from django.test import Client

    resposta = Client().get('/api/v1/fazendas')
    assert resposta.status_code == 401
    assert resposta['Referrer-Policy'] == 'same-origin'
