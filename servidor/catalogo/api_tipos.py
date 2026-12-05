"""API de tipos de estudo e de camadas esperadas (spec 015, R24; 014 R9).

Rotas REST em roteador próprio, registrado em `projeto/api.py`. Chama só os serviços de `catalogo/estudos.py`, que já
fazem `pode()` e auditoria. Alvo por empresa em `_empresa_visivel`: sem a ação ou de outra empresa, 404 (nunca 403;
D063), no molde de `_fazenda_visivel` de `catalogo/api.py`. A rota de camada esperada confere o tipo e a empresa do
tipo, além da empresa da URL. Erro de regra sai em `_recusado`, 422, no mesmo formato da API de camadas.
"""

from typing import Annotated

from django.core.exceptions import ValidationError
from ninja import Router, Schema, Status
from ninja.params import functions as parametros

from catalogo import estudos
from catalogo.api import LIMITE_MAXIMO, LIMITE_PADRAO, _recusado
from catalogo.models import CamadaEsperada, Tema
from permissao.pode import exige_permissao, pode
from territorio.models import Empresa

roteador = Router(tags=['catalogo'])
ACAO = 'gerenciar_tipo_estudo'


class EntradaTipoEstudo(Schema):
    nome: str
    descricao: str = ''


class EntradaTipoEstudoAlterar(Schema):
    # PATCH: `descricao` ausente ou nula mantém a armazenada (o serviço relê no momento da gravação). Por isso o
    # schema de alteração não publica default "": o vazio explícito é uma substituição, não a ausência.
    nome: str
    descricao: str | None = None


class SaidaTipoEstudo(Schema):
    id: int
    empresa_id: int
    nome: str
    descricao: str
    arquivado: bool


class EntradaCamadaEsperada(Schema):
    sigla: str
    nome: str
    geometrias: list[str]
    obrigatoriedade: str
    ordem_cadastro: int
    ordem_desenho: int
    descricao: str = ''


class EntradaCamadaEsperadaAlterar(Schema):
    # Mesma regra do tipo: no PATCH, ausente/nula preserva; enviada (mesmo vazia) substitui.
    sigla: str
    nome: str
    geometrias: list[str]
    obrigatoriedade: str
    ordem_cadastro: int
    ordem_desenho: int
    descricao: str | None = None


class SaidaCamadaEsperada(Schema):
    id: int
    tema_id: int
    empresa_id: int
    sigla: str
    nome: str
    descricao: str
    geometrias: list[str]
    obrigatoriedade: str
    ordem_cadastro: int
    ordem_desenho: int
    arquivada: bool


def _empresa_visivel(acao):
    """Alvo da rota por empresa. Sem `pode` ou inexistente: 404 igual (R24; D063)."""
    def obter(requisicao, empresa_id, **_):
        empresa = Empresa.objects.filter(pk=empresa_id).first()
        if empresa is None or not pode(requisicao.user, acao, empresa):
            raise Empresa.DoesNotExist()
        return empresa
    return obter


def _tipo(empresa, tema_id):
    """Tipo dentro da empresa da URL; de outra empresa é 404, nunca 403."""
    tipo = Tema.objects.filter(pk=tema_id, empresa_id=empresa.pk).first()
    if tipo is None:
        raise Tema.DoesNotExist()
    return tipo


def _esperada(tipo, camada_esperada_id):
    """Camada esperada dentro do tipo da URL; de outro tipo é 404."""
    esperada = CamadaEsperada.objects.filter(pk=camada_esperada_id, tema_id=tipo.pk).first()
    if esperada is None:
        raise CamadaEsperada.DoesNotExist()
    return esperada


def _saida_tipo(tipo):
    return {'id': tipo.pk, 'empresa_id': tipo.empresa_id, 'nome': tipo.nome,
            'descricao': tipo.descricao, 'arquivado': tipo.arquivada_em is not None}


def _saida_esperada(esperada):
    return {'id': esperada.pk, 'tema_id': esperada.tema_id, 'empresa_id': esperada.empresa_id,
            'sigla': esperada.sigla, 'nome': esperada.nome, 'descricao': esperada.descricao,
            'geometrias': list(esperada.geometrias), 'obrigatoriedade': esperada.obrigatoriedade,
            'ordem_cadastro': esperada.ordem_cadastro, 'ordem_desenho': esperada.ordem_desenho,
            'arquivada': esperada.arquivada_em is not None}


# --- tipo de estudo ---


@roteador.get('empresas/{empresa_id}/tipos-estudo', url_name='catalogo_tipos_listar', response={200: dict})
@exige_permissao(ACAO, _empresa_visivel(ACAO))
def listar_tipos(request, empresa_id: int, limite: Annotated[int, parametros.Query(ge=1, le=LIMITE_MAXIMO)] = LIMITE_PADRAO,
                 deslocamento: Annotated[int, parametros.Query(ge=0)] = 0):
    tipos = Tema.objects.filter(empresa_id=empresa_id).order_by('id')[deslocamento:deslocamento + limite]
    return {'itens': [_saida_tipo(tipo) for tipo in tipos], 'limite': limite, 'deslocamento': deslocamento}


@roteador.post('empresas/{empresa_id}/tipos-estudo', url_name='catalogo_tipo_criar',
               response={201: SaidaTipoEstudo, 422: dict})
@exige_permissao(ACAO, _empresa_visivel(ACAO))
def criar_tipo(request, empresa_id: int, dados: EntradaTipoEstudo):
    empresa = Empresa.objects.get(pk=empresa_id)
    try:
        tipo = estudos.criar_tipo_estudo(request.user, empresa, dados.nome, dados.descricao)
    except ValidationError as erro:
        return _recusado(list(erro.messages))
    return Status(201, _saida_tipo(tipo))


@roteador.patch('empresas/{empresa_id}/tipos-estudo/{tema_id}', url_name='catalogo_tipo_alterar',
                response={200: SaidaTipoEstudo, 422: dict})
@exige_permissao(ACAO, _empresa_visivel(ACAO))
def alterar_tipo(request, empresa_id: int, tema_id: int, dados: EntradaTipoEstudoAlterar):
    tipo = _tipo(Empresa.objects.get(pk=empresa_id), tema_id)
    # PATCH: `descricao` ausente/nula preserva a armazenada e é repassada como `None` (o serviço relê no momento da
    # gravação); enviada (mesmo vazia) substitui. O schema de alteração não distingue; o default None já diz "manter".
    try:
        tipo = estudos.alterar_tipo_estudo(request.user, tipo, dados.nome, dados.descricao)
    except ValidationError as erro:
        return _recusado(list(erro.messages))
    return _saida_tipo(tipo)


@roteador.post('empresas/{empresa_id}/tipos-estudo/{tema_id}/arquivar', url_name='catalogo_tipo_arquivar',
               response={200: SaidaTipoEstudo, 422: dict})
@exige_permissao(ACAO, _empresa_visivel(ACAO))
def arquivar_tipo(request, empresa_id: int, tema_id: int):
    tipo = _tipo(Empresa.objects.get(pk=empresa_id), tema_id)
    try:
        tipo = estudos.arquivar_tipo_estudo(request.user, tipo)
    except ValidationError as erro:
        return _recusado(list(erro.messages))
    return _saida_tipo(tipo)


@roteador.post('empresas/{empresa_id}/tipos-estudo/{tema_id}/desarquivar', url_name='catalogo_tipo_desarquivar',
               response={200: SaidaTipoEstudo, 422: dict})
@exige_permissao(ACAO, _empresa_visivel(ACAO))
def desarquivar_tipo(request, empresa_id: int, tema_id: int):
    tipo = _tipo(Empresa.objects.get(pk=empresa_id), tema_id)
    try:
        tipo = estudos.desarquivar_tipo_estudo(request.user, tipo)
    except ValidationError as erro:
        return _recusado(list(erro.messages))
    return _saida_tipo(tipo)


# --- camada esperada ---


@roteador.get('empresas/{empresa_id}/tipos-estudo/{tema_id}/camadas-esperadas',
              url_name='catalogo_camadas_esperadas_listar', response={200: dict})
@exige_permissao(ACAO, _empresa_visivel(ACAO))
def listar_camadas_esperadas(request, empresa_id: int, tema_id: int,
                             limite: Annotated[int, parametros.Query(ge=1, le=LIMITE_MAXIMO)] = LIMITE_PADRAO,
                             deslocamento: Annotated[int, parametros.Query(ge=0)] = 0):
    tipo = _tipo(Empresa.objects.get(pk=empresa_id), tema_id)
    esperadas = CamadaEsperada.objects.filter(tema_id=tipo.pk).order_by('id')[deslocamento:deslocamento + limite]
    return {'itens': [_saida_esperada(esperada) for esperada in esperadas],
            'limite': limite, 'deslocamento': deslocamento}


@roteador.post('empresas/{empresa_id}/tipos-estudo/{tema_id}/camadas-esperadas',
               url_name='catalogo_camada_esperada_criar', response={201: SaidaCamadaEsperada, 422: dict})
@exige_permissao(ACAO, _empresa_visivel(ACAO))
def criar_camada_esperada(request, empresa_id: int, tema_id: int, dados: EntradaCamadaEsperada):
    tipo = _tipo(Empresa.objects.get(pk=empresa_id), tema_id)
    try:
        esperada = estudos.criar_camada_esperada(
            request.user, tipo, dados.sigla, dados.nome, dados.geometrias, dados.obrigatoriedade,
            dados.ordem_cadastro, dados.ordem_desenho, dados.descricao,
        )
    except ValidationError as erro:
        return _recusado(list(erro.messages))
    return Status(201, _saida_esperada(esperada))


@roteador.patch('empresas/{empresa_id}/tipos-estudo/{tema_id}/camadas-esperadas/{camada_esperada_id}',
                url_name='catalogo_camada_esperada_alterar', response={200: SaidaCamadaEsperada, 422: dict})
@exige_permissao(ACAO, _empresa_visivel(ACAO))
def alterar_camada_esperada(request, empresa_id: int, tema_id: int, camada_esperada_id: int,
                            dados: EntradaCamadaEsperadaAlterar):
    tipo = _tipo(Empresa.objects.get(pk=empresa_id), tema_id)
    esperada = _esperada(tipo, camada_esperada_id)
    # Mesma regra do tipo: `descricao` ausente/nula preserva; enviada (mesmo vazia) substitui.
    try:
        esperada = estudos.alterar_camada_esperada(
            request.user, esperada, dados.sigla, dados.nome, dados.geometrias, dados.obrigatoriedade,
            dados.ordem_cadastro, dados.ordem_desenho, dados.descricao,
        )
    except ValidationError as erro:
        return _recusado(list(erro.messages))
    return _saida_esperada(esperada)


@roteador.post('empresas/{empresa_id}/tipos-estudo/{tema_id}/camadas-esperadas/{camada_esperada_id}/arquivar',
               url_name='catalogo_camada_esperada_arquivar', response={200: SaidaCamadaEsperada, 422: dict})
@exige_permissao(ACAO, _empresa_visivel(ACAO))
def arquivar_camada_esperada(request, empresa_id: int, tema_id: int, camada_esperada_id: int):
    tipo = _tipo(Empresa.objects.get(pk=empresa_id), tema_id)
    esperada = _esperada(tipo, camada_esperada_id)
    try:
        esperada = estudos.arquivar_camada_esperada(request.user, esperada)
    except ValidationError as erro:
        return _recusado(list(erro.messages))
    return _saida_esperada(esperada)


@roteador.post('empresas/{empresa_id}/tipos-estudo/{tema_id}/camadas-esperadas/{camada_esperada_id}/desarquivar',
               url_name='catalogo_camada_esperada_desarquivar', response={200: SaidaCamadaEsperada, 422: dict})
@exige_permissao(ACAO, _empresa_visivel(ACAO))
def desarquivar_camada_esperada(request, empresa_id: int, tema_id: int, camada_esperada_id: int):
    tipo = _tipo(Empresa.objects.get(pk=empresa_id), tema_id)
    esperada = _esperada(tipo, camada_esperada_id)
    try:
        esperada = estudos.desarquivar_camada_esperada(request.user, esperada)
    except ValidationError as erro:
        return _recusado(list(erro.messages))
    return _saida_esperada(esperada)
