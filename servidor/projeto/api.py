"""API JSON `/api/v1/` (R17; plan.md §API e painel): instância, autenticação e tratamento de erro.

Duas formas de entrar, as duas gravam `requisicao.user` (é de onde `exige_permissao` lê a pessoa):
cookie de sessão do navegador (com CSRF, conferido pelo `APIKeyCookie`) e `Authorization: Bearer` do aplicativo.
Pessoa que ainda deve trocar a senha só alcança `trocar_senha` e `sair` (A4). `docs` e `openapi.json` ficam
desligados: o contrato é o arquivo commitado em `contrato/openapi.json`.
"""

from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from ninja import NinjaAPI
from ninja.errors import HttpError
from ninja.errors import ValidationError as ErroDeEntrada
from ninja.parser import Parser
from ninja.security import APIKeyCookie, HttpBearer

from identidade import sessao
from identidade.api import roteador as roteador_identidade
from permissao.api import roteador as roteador_permissao
from catalogo.api import COMPONENTES_EXTRAS as COMPONENTES_CATALOGO
from catalogo.api import CORPOS_SUBSTITUIDOS as CORPOS_CATALOGO
from catalogo.api import roteador as roteador_catalogo
from catalogo.api_tipos import roteador as roteador_catalogo_tipos
from territorio.api import roteador as roteador_territorio

_ROTAS_DA_TROCA = frozenset({'trocar_senha', 'sair'})


def _liberar(requisicao, pessoa):
    nome = getattr(requisicao.resolver_match, 'url_name', None)
    if pessoa.deve_trocar_senha and nome not in _ROTAS_DA_TROCA:
        raise HttpError(403, 'troca_de_senha_obrigatoria')
    requisicao.user = pessoa
    return pessoa


class AutenticacaoNavegador(APIKeyCookie):
    param_name = settings.SESSION_COOKIE_NAME

    def authenticate(self, request, key):
        if key is None or not sessao.sessao_vigente(request) or not request.user.is_authenticated:
            return None
        return _liberar(request, request.user)


class AutenticacaoAplicativo(HttpBearer):
    def authenticate(self, request, token):
        pessoa = sessao.pessoa_do_acesso(token)
        if pessoa is None:
            return None
        return _liberar(request, pessoa)


class LeitorJson(Parser):
    """Só `application/json` entra. O ninja lê o corpo como JSON seja qual for o tipo, e um formulário `text/plain`
    de outro site passa por cima do CORS: sem este teste, `entrar` criaria sessão a pedido de qualquer página
    (login CSRF; achado do Qodo, PR #14)."""

    def parse_body(self, request):
        if request.content_type != 'application/json':
            raise ValueError('tipo_de_conteudo_invalido')  # o ninja responde 400 a qualquer falha de leitura do corpo
        return super().parse_body(request)


_DESCRICAO_422 = 'Unprocessable Entity'  # a do contrato commitado; o `http.client` de 3.15 diz 'Unprocessable Content'


def _operacoes(esquema):
    # Só os dicts de operação: o item de caminho traz também `parameters` (lista), que não é operação.
    for operacoes in esquema.get('paths', {}).values():
        for operacao in operacoes.values():
            if isinstance(operacao, dict):
                yield operacao


def _completar_esquema_do_catalogo(esquema):
    # Componentes que as rotas referenciam sem `$defs` próprio (catalogo.api, achado do CodeRabbit no quadro de áreas).
    esquema.setdefault('components', {}).setdefault('schemas', {}).update(COMPONENTES_CATALOGO)
    # shortcut: o ninja mescla `openapi_extra` no corpo gerado dos parâmetros e mantém o `anyOf` com null; o corpo
    # listado em `CORPOS_CATALOGO` substitui o gerado. Remover quando o ninja trocar o corpo em vez de mesclar.
    for operacao in _operacoes(esquema):
        if operacao.get('operationId') in CORPOS_CATALOGO:
            operacao['requestBody'] = CORPOS_CATALOGO[operacao['operationId']]


def _normalizar_descricao_422(esquema):
    # shortcut: troca só a descrição do 422 no esquema, porque o ninja a lê de `http.client.responses` (muda por versão do
    # Python; medido: 3.10 e 3.12 dão 'Unprocessable Entity', 3.15 dá 'Unprocessable Content'). Remover quando o ninja
    # aceitar descrição por status.
    for operacao in _operacoes(esquema):
        for codigo, resposta in operacao.get('responses', {}).items():
            if str(codigo) == '422':
                resposta['description'] = _DESCRICAO_422


class _ApiEstavel(NinjaAPI):
    def get_openapi_schema(self, *args, **kwargs):
        esquema = super().get_openapi_schema(*args, **kwargs)
        _completar_esquema_do_catalogo(esquema)
        _normalizar_descricao_422(esquema)
        return esquema


api = _ApiEstavel(
    title='phati',
    version='1',
    urls_namespace='api_v1',
    docs_url=None,
    openapi_url=None,
    # Bearer primeiro: o `APIKeyCookie` confere o CSRF antes de olhar o cookie e, falhando, interrompe a cadeia; o
    # aplicativo não tem cookie e levaria 403 em toda escrita (achado do CodeRabbit, PR #14). O `HttpBearer` devolve
    # `None` sem o cabeçalho, e o navegador cai no cookie.
    auth=[AutenticacaoAplicativo(), AutenticacaoNavegador()],
    parser=LeitorJson(),
)
api.add_router('', roteador_identidade)
api.add_router('', roteador_territorio)
api.add_router('', roteador_permissao)
api.add_router('', roteador_catalogo)
api.add_router('', roteador_catalogo_tipos)


@api.exception_handler(ErroDeEntrada)
def entrada_invalida(requisicao, erro):
    # Sem `input` nem `msg`: o valor recusado pode ser uma senha, e o Pydantic o devolveria na resposta.
    campos = [{'campo': [str(parte) for parte in item['loc']], 'tipo': item['type']} for item in erro.errors]
    return api.create_response(requisicao, {'detalhe': 'entrada_invalida', 'campos': campos}, status=422)


# Uma forma só de erro: sem isto o ninja responde `detail` nos erros dele (401, 403 de CSRF) e `detalhe` nos nossos.
@api.exception_handler(HttpError)
def erro_http(requisicao, erro):
    return api.create_response(requisicao, {'detalhe': erro.message}, status=erro.status_code)


@api.exception_handler(ValidationError)
def regra_recusada(requisicao, erro):
    return api.create_response(requisicao, {'detalhe': getattr(erro, 'code', None) or 'invalido'}, status=400)


@api.exception_handler(PermissionDenied)
def negado(requisicao, erro):
    return api.create_response(requisicao, {'detalhe': 'negado'}, status=403)


# Sob a RLS o alvo fora do escopo nem existe para o papel `app`: responde como não encontrado, não como 500.
@api.exception_handler(ObjectDoesNotExist)
def nao_encontrado(requisicao, erro):
    return api.create_response(requisicao, {'detalhe': 'nao_encontrado'}, status=404)
