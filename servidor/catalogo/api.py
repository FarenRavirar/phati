"""API do catálogo (008 T3.2; R3, R9, R11, R12, R13, R14, R21; D061): envio, prévia, publicação e leitura paginada.

Toda rota passa por `exige_permissao`, que abre `com_permissao` e decide com `pode`. Para envio, camada e fazenda sem
permissão, fora do escopo ou inexistentes, a resposta é a mesma 404 `nao_encontrado` (R11). Atributo oculto
(`visivel=False`) nunca sai na resposta, nem em filtro, nem em busca: coluna oculta ou inexistente no filtro é 422.
"""

import json
from datetime import date, datetime
from decimal import Decimal
from types import SimpleNamespace
from typing import Annotated, Any
from uuid import UUID

from django.conf import settings
from django.db.models import Count, OuterRef, Q, Subquery
from ninja import Router, Schema, Status
from ninja.params import functions as parametros  # as funções reais: o `File`/`Query` de `ninja` é alias para o type checker
from ninja.errors import HttpError
from ninja.files import UploadedFile
from pydantic import BaseModel, ConfigDict, StrictBool, StrictInt, ValidationError

from catalogo import atributos, envios, fundiario, publicacao, quadro_areas, regras
from catalogo.atributos import RecusaAtributo, lidos_por_no, nos_que_leem
from catalogo.alcance import (alcance_de_feicoes, camadas_visiveis, classe_consultavel_da_camada, filtro_de_alcance,
                              revisoes_atuais, versoes_visiveis)
from catalogo.ingestao import LIMITES_PADRAO, MENSAGEM_TAMANHO, RecusaIngestao
from catalogo.models import (ESTADO_EM_ANALISE, Camada, EnvioCamada, Feicao, ItemRevisao, PropostaAtributo,
                             VersaoCamada)
from catalogo.publicacao import (AUSENTE, AlvoDaPublicacao, EnvioNaoEncontrado, ExcecaoDaPublicacao, RecusaPublicacao,
                                 publicar_envio)
from permissao.pode import exige_permissao, pode
from territorio.models import Empresa, Fazenda, SubArea

roteador = Router(tags=['catalogo'])
LIMITE_PADRAO = 50
LIMITE_MAXIMO = 100


class EntradaPublicacao(Schema):
    estudo_id: int
    metadados: dict
    camada_id: UUID | None = None  # id público (R1), o mesmo que a API devolve
    camada_esperada_id: int | None = None  # omitido = mantém o vínculo; nulo = remove e vira "não prevista" (spec 014, R7)
    ocultos: list[str] = []
    nos: list[int | None] = []
    coluna_no: str | None = None
    limite: bool | None = None
    coluna_cultura: str | None = None
    sistema_confirmado: bool = False
    # Exceção de erro grave (R10): ausente = sem exceção, e a publicação com erro grave recusa. Só a base administrador aceita.
    justificativa_excecao: str | None = None
    entrada_hash_vista: str | None = None  # hash das regras que a tela mostrou; se mudou, recusa (ALTO-2)
    chave_excecao: str | None = None  # chave de envio da exceção: o reenvio não duplica
    erros_vistos: list[str] = []  # linhas de erro grave da recusa anterior; a exceção só vale sobre elas (R10)


def _recusado(erros):
    # Só a lista de erros: sem valor de atributo e sem caminho interno (R14, R15).
    return Status(422, {'detalhe': 'recusado', 'erros': erros})


def _recusado_atributo(erro):
    # 422 de regra; 409 quando a feição está travada por outra operação (`TravaOcupada`, nova tentativa). Mesma forma de corpo.
    return Status(erro.status, {'detalhe': 'recusado', 'erros': erro.erros})


def _fazenda_visivel(acao, pelo_alcance=False):
    """Alvo da rota por fazenda. Sem `pode` ou inexistente: 404 igual (R11). `pelo_alcance`: a leitura também vale com
    `ver` só num nó da fazenda (spec 015, R9/A31: a lista de camadas mostra as que o nó alcança)."""
    def obter(requisicao, fazenda_id, **_):
        fazenda = Fazenda.objects.filter(pk=fazenda_id).first()
        if fazenda is None:
            raise Fazenda.DoesNotExist()
        if pode(requisicao.user, acao, fazenda):
            return fazenda
        alcance = alcance_de_feicoes(requisicao.user, fazenda) if pelo_alcance else None
        if not alcance:  # sem nó alcançado: 404 igual ao de inexistente (R11)
            raise Fazenda.DoesNotExist()
        return SubArea.objects.get(pk=alcance[0])  # o alvo é um nó que a pessoa lê (como em `_camada_visivel`)
    return obter


def _empresa_visivel(acao):
    """Alvo da rota de empresa inteira (regra do acervo, C4). Sem `pode` ou inexistente: 404 igual (R11)."""
    def obter(requisicao, empresa_id, **_):
        empresa = Empresa.objects.filter(pk=empresa_id).first()
        if empresa is None or not pode(requisicao.user, acao, empresa):
            raise Empresa.DoesNotExist()
        return empresa
    return obter


def _envio_visivel(acao):
    """Alvo da rota por envio: o envio sob a RLS e `pode` sobre a fazenda dele. Sem permissão ou de outra empresa: 404."""
    def obter(requisicao, envio_id, **_):
        envio = EnvioCamada.objects.filter(publico_id=envio_id).select_related('fazenda').first()
        if envio is None or not pode(requisicao.user, acao, envio.fazenda):
            raise EnvioCamada.DoesNotExist()
        return envio.fazenda
    return obter


def _camada_visivel(acao):
    """Alvo da rota por camada: a fazenda (ver na fazenda) ou um nó visível (plan.md:63: alvo SubArea ou Fazenda). Sem nenhum,
    ou camada sem item consultável com feição no alcance da pessoa: 404 igual ao de camada inexistente (R11; spec 015, A42)."""
    def obter(requisicao, camada_id, **_):
        camada = Camada.objects.filter(publico_id=camada_id).select_related('fazenda').first()
        if camada is None or not classe_consultavel_da_camada(requisicao.user, camada):
            raise Camada.DoesNotExist()
        if pode(requisicao.user, acao, camada.fazenda):
            return camada.fazenda
        alcance = alcance_de_feicoes(requisicao.user, camada.fazenda)
        assert alcance, 'camada consultável sem nó alcançado: `classe_consultavel_da_camada` deveria ter barrado'  # lista não vazia aqui
        return SubArea.objects.get(pk=alcance[0])
    return obter


def _ler_limitado(arquivo):
    """Conteúdo do arquivo, ou None se passa do limite (R16). `size` conhecido acima do limite recusa sem ler. Tamanho
    desconhecido (`size` None) não é presumido: lê no máximo limite+1 bytes e recusa se passar."""
    limite = LIMITES_PADRAO.tamanho_bytes
    if arquivo.size is not None and arquivo.size > limite:
        return None
    dados = arquivo.read(limite + 1)
    return None if len(dados) > limite else dados



def _camada_pk(camada_publica):
    """Camada pelo id público, dentro da RLS da pessoa. Inexistente ou de outro estudo: a mesma recusa (sem vazar)."""
    if camada_publica is None:
        return None
    camada = Camada.objects.filter(publico_id=camada_publica).first()
    if camada is None:
        raise RecusaPublicacao(['camada não encontrada neste estudo'])
    return camada.pk


@roteador.post('fazendas/{fazenda_id}/envios', url_name='catalogo_criar_envio', response={201: dict, 422: dict})
@exige_permissao('publicar_camada', _fazenda_visivel('publicar_camada'))
def criar_envio(request, fazenda_id: int, arquivo: Annotated[UploadedFile, parametros.File()],
                nome_camada: Annotated[str | None, parametros.Form()] = None,
                estudo_id: Annotated[int | None, parametros.Form()] = None,
                camada_esperada_id: Annotated[int | None, parametros.Form()] = None,
                camada_id: Annotated[UUID | None, parametros.Form()] = None):
    # `nome_camada` é campo opcional: o app que só manda `arquivo` segue igual (sem quebra da API Android). O antigo
    # `tipo` saiu do envio (spec 014, R7); cliente que ainda o mande tem o campo extra ignorado. `estudo_id`,
    # `camada_esperada_id` e `camada_id` vêm da janela do estudo (R7) e são nulos no envio solto; `criar_envio` confere
    # o contexto, inclusive a camada publicada que o link levou.
    dados = _ler_limitado(arquivo)
    if dados is None:
        return _recusado([MENSAGEM_TAMANHO])
    fazenda = Fazenda.objects.get(pk=fazenda_id)
    try:
        envio = envios.criar_envio(
            request.user, fazenda, dados, nome_original=arquivo.name, nome_camada=nome_camada,
            estudo_id=estudo_id, camada_esperada_id=camada_esperada_id, camada_id=camada_id,
        )
    except RecusaIngestao as erro:
        return _recusado(erro.erros)
    return Status(201, {'envio_id': str(envio.publico_id)})


@roteador.get('envios/{envio_id}', url_name='catalogo_previa', response={200: dict, 422: dict})
@exige_permissao('publicar_camada', _envio_visivel('publicar_camada'))
def previa(request, envio_id: UUID):
    envio = EnvioCamada.objects.get(publico_id=envio_id)
    try:
        return publicacao.ler_previa(envio, request.user)
    except (RecusaPublicacao, RecusaIngestao) as erro:
        return _recusado(erro.erros)


@roteador.get('envios/{envio_id}/geometria', url_name='catalogo_geometria', response={200: dict, 422: dict})
@exige_permissao('publicar_camada', _envio_visivel('publicar_camada'))
def geometria(request, envio_id: UUID,
              limite: Annotated[int, parametros.Query(ge=1, le=settings.CATALOGO_GEOMETRIA_LIMITE_MAXIMO)] = settings.CATALOGO_GEOMETRIA_LIMITE_PADRAO):
    envio = EnvioCamada.objects.get(publico_id=envio_id)
    try:
        return publicacao.ler_geometria(envio, limite)
    except EnvioNaoEncontrado:
        raise EnvioCamada.DoesNotExist() from None
    except (RecusaPublicacao, RecusaIngestao) as erro:
        return _recusado(erro.erros)


@roteador.post('envios/{envio_id}/publicar', url_name='catalogo_publicar', response={201: dict, 422: dict})
@exige_permissao('publicar_camada', _envio_visivel('publicar_camada'))
def publicar(request, envio_id: UUID, dados: EntradaPublicacao):
    envio = EnvioCamada.objects.get(publico_id=envio_id)
    # Ausente e nulo explícito têm significados diferentes (R15): omitido herda a marca do item anterior; nulo/falso
    # remove; texto/verdadeiro define. O schema não distingue sozinho; `model_fields_set` diz se o cliente mandou o campo.
    campos = dados.model_fields_set
    camada_esperada_id = dados.camada_esperada_id if 'camada_esperada_id' in campos else AUSENTE
    coluna_no = dados.coluna_no if 'coluna_no' in campos else AUSENTE
    limite = dados.limite if 'limite' in campos else AUSENTE
    coluna_cultura = dados.coluna_cultura if 'coluna_cultura' in campos else AUSENTE
    # Exceção: ausente não é nulo. Nulo explícito de justificativa chega ao serviço e recusa (422), não vira "sem exceção".
    excecao = ExcecaoDaPublicacao(
        justificativa=dados.justificativa_excecao if 'justificativa_excecao' in campos else AUSENTE,
        entrada_hash_vista=dados.entrada_hash_vista if 'entrada_hash_vista' in campos else AUSENTE,
        chave=dados.chave_excecao,
        erros_vistos=tuple(dados.erros_vistos),
    )
    try:
        versao = publicar_envio(
            request.user, envio.pk, estudo_id=dados.estudo_id, metadados=dados.metadados,
            alvo=AlvoDaPublicacao(camada_id=_camada_pk(dados.camada_id), camada_esperada_id=camada_esperada_id),
            ocultos=tuple(dados.ocultos), nos=dados.nos,
            coluna_no=coluna_no, limite=limite, coluna_cultura=coluna_cultura,
            sistema_confirmado=dados.sistema_confirmado, excecao=excecao,
        )
    except EnvioNaoEncontrado:
        raise EnvioCamada.DoesNotExist() from None
    except (RecusaPublicacao, RecusaIngestao) as erro:
        return _recusado(erro.erros)
    return Status(201, {'camada_id': str(versao.camada.publico_id), 'versao': versao.numero})


@roteador.get('fazendas/{fazenda_id}/resultados', url_name='catalogo_resultados_listar', response={200: dict})
@exige_permissao('ver_resultado_conferencia', _fazenda_visivel('ver_resultado_conferencia'))
def resultados(request, fazenda_id: int):
    # 017 R52 (T2.9b): a checagem é só a do `exige_permissao` (`pode()` com a ação no alvo da fazenda). Sem ela: 404, pela
    # API e pela URL direta, igual ao de fazenda inexistente (R11). Sem nome de cargo no código.
    fazenda = Fazenda.objects.get(pk=fazenda_id)
    return {'itens': regras.resultados_da_fazenda(request.user, fazenda)}


@roteador.get('fazendas/{fazenda_id}/camadas', url_name='catalogo_camadas_listar', response={200: dict})
@exige_permissao('ver', _fazenda_visivel('ver', pelo_alcance=True))
def camadas(request, fazenda_id: int, limite: Annotated[int, parametros.Query(ge=1, le=LIMITE_MAXIMO)] = LIMITE_PADRAO,
            deslocamento: Annotated[int, parametros.Query(ge=0)] = 0):
    fazenda = Fazenda.objects.get(pk=fazenda_id)
    camadas_pagina = list(camadas_visiveis(request.user, fazenda).order_by('id')[deslocamento:deslocamento + limite])
    # Divisão do item atual visível (spec 015, R9/E10): o item em análise vale quando a pessoa a vê; senão, o da vigente.
    # Só a página pedida é consultada, em uma leitura.
    divisao_por_camada = {}
    atuais = ItemRevisao.objects.filter(camada_id__in=[c.pk for c in camadas_pagina], revisao__in=revisoes_atuais(request.user, fazenda))
    for camada_id, estado, coluna_no in atuais.values_list('camada_id', 'revisao__estado', 'coluna_no'):
        if estado == ESTADO_EM_ANALISE or camada_id not in divisao_por_camada:
            divisao_por_camada[camada_id] = bool(coluna_no)
    itens = [
        {'camada_id': str(c.publico_id), 'nome': c.nome, 'divisao': divisao_por_camada.get(c.pk, False)}
        for c in camadas_pagina
    ]
    return {'itens': itens, 'limite': limite, 'deslocamento': deslocamento}


def _nos_q(chaves):
    """Q das feições cujo nó está em `chaves` (ids de nó e None para feição sem nó). Lista vazia não casa nada."""
    ids = [chave for chave in chaves if chave is not None]
    cond = Q(sub_area_id__in=ids) if ids else Q(pk__in=[])
    return cond | Q(sub_area__isnull=True) if None in chaves else cond


@roteador.get('camadas/{camada_id}/versoes/{numero}/feicoes', url_name='catalogo_feicoes_listar', response={200: dict, 422: dict})
@exige_permissao('ver', _camada_visivel('ver'))
def feicoes(request, camada_id: UUID, numero: int, limite: Annotated[int, parametros.Query(ge=1, le=LIMITE_MAXIMO)] = LIMITE_PADRAO,
            deslocamento: Annotated[int, parametros.Query(ge=0)] = 0, coluna: str | None = None, valor: str | None = None,
            busca: str | None = None):
    camada = Camada.objects.get(publico_id=camada_id)
    versao = VersaoCamada.objects.get(camada=camada, numero=numero)
    # Versão pedida pelo número precisa estar numa revisão consultável (A8, A42): versão só em análise sem a ação é 404.
    if not versoes_visiveis(request.user, camada.fazenda, consultaveis=True).filter(pk=versao.pk).exists():
        raise VersaoCamada.DoesNotExist()
    alcance = alcance_de_feicoes(request.user, camada.fazenda)
    # Filtro único de leitura (`catalogo.alcance`): o ordinal também conta só o alcance, para não vazar a posição das feições de outros nós.
    filtro = filtro_de_alcance(alcance)
    # 017 R34/R35: coluna restrita que a pessoa não lê fica fora da lista, do filtro e da busca, como a oculta. Filtro e
    # busca casam só nas feições dos nós que leem a coluna; o valor de cada feição sai só com a leitura do nó dela (PR 149, P1).
    # Uma decisão só: `lidos_por_no` calculado uma vez; as colunas visíveis são a união dele (a mesma da validação e da execução).
    lidos_da_versao = lidos_por_no(request.user, versao)
    visiveis = sorted(set().union(*lidos_da_versao.values()))
    if coluna is not None and (coluna not in visiveis or valor is None):
        raise HttpError(422, 'filtro_invalido')  # coluna oculta ou inexistente: 422, nunca "sem resultado" (R9)
    # `_indice`: ordinal da feição na versão COMPLETA (pela pk), calculado antes de filtrar, então não muda com filtro,
    # busca ou página. Subconsulta correlata: conta as feições da versão com pk ≤ a da linha (custo por linha, não medido).
    ordinal = Feicao.objects.filter(versao=versao).filter(filtro, pk__lte=OuterRef('pk')).order_by().values('versao').annotate(
        total=Count('pk')).values('total')
    qs = Feicao.objects.filter(versao=versao).filter(filtro).annotate(_indice=Subquery(ordinal)).order_by('id')
    if coluna is not None:
        # Só casa feição de nó que a pessoa lê a coluna (017 R34/R35): fora dele não entra no filtro nem na contagem.
        # O filtro casa o valor oficial (último validado, ou o importado), o mesmo que a página mostra (achado 2).
        qs = qs.annotate(_filtro=atributos.valor_oficial_texto(coluna)).filter(_filtro=valor).filter(_nos_q(nos_que_leem(lidos_da_versao, coluna)))
    if busca:
        # Busca só nas colunas visíveis e só nos nós que lêem cada coluna: a oculta não entra no alcance da busca (R9).
        qs = qs.annotate(**{f'_c{i}': atributos.valor_oficial_texto(nome) for i, nome in enumerate(visiveis)})
        alcance = Q(pk__in=[])
        for i, nome in enumerate(visiveis):
            alcance |= _nos_q(nos_que_leem(lidos_da_versao, nome)) & Q(**{f'_c{i}__icontains': busca})
        qs = qs.filter(alcance)
    # Validados e página na mesma instrução (achado 2 da PR 172): a subconsulta `_validados` sai com a linha, sem segunda leitura.
    linhas = list(qs.annotate(_validados=atributos.valores_validados_da_feicao()).values(
        'id', '_indice', 'geometria', 'valores', 'sub_area_id', '_validados')[deslocamento:deslocamento + limite])
    definicoes = {atributo.nome: atributo for atributo in atributos.AtributoVersao.objects.filter(
        versao_id=versao.pk).select_related('esquema_atributo')}
    itens = []
    for linha in linhas:
        nomes = sorted(lidos_da_versao.get(linha['sub_area_id'], frozenset()))
        da_feicao = linha['_validados'] or {}
        importado = linha['valores'] if isinstance(linha['valores'], dict) else {}
        # Proveniência só nos nomes com validado (ausente não vira zero); `validado_em` volta da JSON como texto ISO.
        proveniencia = {nome: atributos.proveniencia(definicoes[nome], SimpleNamespace(
            validado_em=datetime.fromisoformat(da_feicao[nome]['validado_em']))) for nome in nomes if nome in da_feicao and nome in definicoes}
        itens.append({
            'indice': linha['_indice'], 'feicao_id': linha['id'], 'geometria': json.loads(linha['geometria'].json),
            'valores': {nome: da_feicao[nome]['valor'] if nome in da_feicao else importado.get(nome) for nome in nomes},
            'proveniencia': proveniencia,
        })
    return {'itens': itens, 'limite': limite, 'deslocamento': deslocamento}


# ---------------------------------------------------------------- rotas reservadas do acervo (017 T05.7, R43)
# Cinco ações de R43 ganham rota agora, para que a checagem por `pode()` valha desde a primeira entrega: sem a ação, 404
# `nao_encontrado` pela API e pela URL direta (o mesmo de inexistente); com a ação, 404 `nao_disponivel`, porque o serviço e
# a tela ainda não existem. Sem corpo de requisição: a checagem roda antes de qualquer validação de entrada.


def _reservada_ate_a_tela():
    # shortcut: sem serviço nem tela ainda (fase 9, T9.x); trocar pelo serviço da ação quando ele existir.
    raise HttpError(404, 'nao_disponivel')


@roteador.post('fazendas/{fazenda_id}/esquema-atributos', url_name='catalogo_esquema_atributo_gerenciar', response={404: dict})
@exige_permissao('gerenciar_esquema_atributo', _fazenda_visivel('gerenciar_esquema_atributo'))
def gerenciar_esquema_atributo(request, fazenda_id: int):
    _reservada_ate_a_tela()


@roteador.post('empresas/{empresa_id}/regras-acervo', url_name='catalogo_regras_acervo_gerenciar', response={404: dict})
@exige_permissao('gerenciar_regras_acervo', _empresa_visivel('gerenciar_regras_acervo'))
def gerenciar_regras_acervo(request, empresa_id: int):
    _reservada_ate_a_tela()


class EntradaLinhaQuadro(Schema):
    classe: str
    area_informada: Decimal | None = None
    camada_esperada_id: int | None = None
    sobreposta: bool = False


class EntradaQuadro(Schema):
    estudo_id: int
    referencia: Decimal | None = None
    origem: str = 'digitado'
    linhas: list[EntradaLinhaQuadro]


# O `$defs` que o pydantic põe no corpo não resolve no documento: o schema aponta para `components/schemas`, onde
# `projeto.api` registra `COMPONENTES_EXTRAS`. Sem o `$defs`, a referência fica completa.
def _sem_defs(modelo):
    esquema = modelo.model_json_schema(ref_template='#/components/schemas/{model}')
    esquema.pop('$defs', None)
    return esquema


COMPONENTES_EXTRAS = {'EntradaLinhaQuadro': _sem_defs(EntradaLinhaQuadro)}
# Planilha: `arquivo` e `estudo_id` obrigatórios no contrato, sem alternativa nula. A assinatura da rota segue opcional de
# propósito: o ninja validaria antes da permissão e responderia 422 a quem não tem a ação (R11). A checagem de `None` é no corpo.
# O corpo substitui o gerado pelo ninja por `operationId` (`projeto.api`): `openapi_extra` mescla e mantém o `anyOf` com null.
CORPOS_SUBSTITUIDOS = {'catalogo_api_quadro_areas_planilha': {'required': True, 'content': {'multipart/form-data': {'schema': {
    'type': 'object', 'required': ['arquivo', 'estudo_id'],
    'properties': {'arquivo': {'type': 'string', 'format': 'binary'}, 'estudo_id': {'type': 'string'},
                   'referencia': {'type': 'string'}}}}}}}


class EntradaCertificacao(Schema):
    feicao_id: int
    sistema: str
    situacao: str
    codigo: str = ''
    area_certificada: Decimal | None = None
    data_consulta: date | None = None
    fonte: str = ''


# 017 R25 (T4.2): sem `registrar_certificacao`, 404 pela API e pela URL direta (R11). Cada registro é uma linha nova.
# O corpo entra no contrato por `openapi_extra`, já que a rota lê `request.body` depois da permissão (sem schema de entrada do Ninja).
@roteador.post('fazendas/{fazenda_id}/certificacoes', url_name='catalogo_certificacao_registrar', response={201: dict, 422: dict, 404: dict},
               openapi_extra={'requestBody': {'required': True, 'content': {'application/json': {'schema': EntradaCertificacao.model_json_schema()}}}})
@exige_permissao('registrar_certificacao', _fazenda_visivel('registrar_certificacao'))
def registrar_certificacao(request, fazenda_id: int):
    # O corpo é lido aqui, depois do `exige_permissao`: a ninja validaria o corpo antes e responderia 400/422 a quem não
    # tem a ação, em vez do 404 de R11. Dado externo é unknown até o validador tipado (AGENTS §Código).
    try:
        dados = EntradaCertificacao.model_validate_json(request.body)
    except ValidationError:
        return _recusado(['corpo da certificação inválido'])
    try:
        certificacao = fundiario.registrar_certificacao(
            request.user, Fazenda.objects.get(pk=fazenda_id), dados.feicao_id, sistema=dados.sistema, situacao=dados.situacao,
            codigo=dados.codigo, area_certificada=dados.area_certificada, data_consulta=dados.data_consulta, fonte=dados.fonte,
        )
    except fundiario.RecusaFundiaria as erro:
        return _recusado(erro.erros)
    return Status(201, {'certificacao_id': certificacao.pk})


# 017 R26 e R54 (T4.3 e T4.3a): upload do arquivo baixado à mão. Mesma checagem da certificação; o original não tem rota.
@roteador.post('fazendas/{fazenda_id}/cruzamentos', url_name='catalogo_cruzamento_enviar', response={201: dict, 404: dict, 422: dict})
@exige_permissao('registrar_certificacao', _fazenda_visivel('registrar_certificacao'))
def cruzamento_enviar(request, fazenda_id: int, arquivo: Annotated[UploadedFile | None, parametros.File()] = None,
                      feicao_id: Annotated[str | None, parametros.Form()] = None, sistema: Annotated[str | None, parametros.Form()] = None):
    # Campos opcionais e como texto na assinatura: a ninja validaria antes da permissão (422 a quem não tem a ação). O id é
    # convertido aqui, depois de `exige_permissao`.
    if arquivo is None or feicao_id is None or sistema is None:
        return _recusado(['envio incompleto: arquivo, feicao_id e sistema são obrigatórios'])
    try:
        feicao_pk = int(feicao_id)
    except ValueError:
        return _recusado(['feicao_id deve ser um número inteiro'])
    dados = _ler_limitado(arquivo)
    if dados is None:
        return _recusado([MENSAGEM_TAMANHO])
    try:
        cruzamento = fundiario.cruzar_geometria(request.user, Fazenda.objects.get(pk=fazenda_id), feicao_pk, sistema, dados)
    except (fundiario.RecusaFundiaria, RecusaIngestao) as erro:
        return _recusado(erro.erros)
    return Status(201, {'cruzamento_id': cruzamento.pk, 'sistema': cruzamento.sistema, 'resultado': cruzamento.resultado})


# 017 R28 a R30 (T5.2): quadro de áreas por estudo, versão nova a cada gravação. Sem `gerenciar_quadro_areas`, 404 pela API e
# pela URL direta (R11); o corpo é lido depois da permissão, como em certificação.
@roteador.post('fazendas/{fazenda_id}/quadros-de-areas', url_name='catalogo_quadro_areas_gerenciar', response={201: dict, 422: dict, 404: dict},
               openapi_extra={'requestBody': {'required': True, 'content': {'application/json': {'schema': _sem_defs(EntradaQuadro)}}}})
@exige_permissao('gerenciar_quadro_areas', _fazenda_visivel('gerenciar_quadro_areas'))
def gerenciar_quadro_areas(request, fazenda_id: int):
    try:
        dados = EntradaQuadro.model_validate_json(request.body)
    except ValidationError:
        return _recusado(['corpo do quadro inválido'])
    linhas = [linha.model_dump() for linha in dados.linhas]
    try:
        quadro = quadro_areas.criar_quadro(request.user, Fazenda.objects.get(pk=fazenda_id), dados.estudo_id,
                                           referencia=dados.referencia, itens=linhas, origem=dados.origem)
    except quadro_areas.RecusaQuadro as erro:
        return _recusado(erro.erros)
    return Status(201, quadro)


# 017 R31 (T5.3): importação da primeira planilha do quadro, tudo ou nada. Sem `gerenciar_quadro_areas`, 404 (R11); o arquivo
# é lido depois da permissão, como no cruzamento. Campos opcionais como texto para a permissão vir antes da validação.
@roteador.post('fazendas/{fazenda_id}/quadros-de-areas/planilha', url_name='catalogo_quadro_areas_planilha', response={201: dict, 404: dict, 422: dict})
@exige_permissao('gerenciar_quadro_areas', _fazenda_visivel('gerenciar_quadro_areas'))
def quadro_areas_planilha(request, fazenda_id: int, arquivo: Annotated[UploadedFile | None, parametros.File()] = None,
                          estudo_id: Annotated[str | None, parametros.Form()] = None,
                          referencia: Annotated[str | None, parametros.Form()] = None):
    if arquivo is None or estudo_id is None:
        return _recusado(['envio incompleto: arquivo e estudo_id são obrigatórios'])
    try:
        estudo_pk = int(estudo_id)
    except ValueError:
        return _recusado(['estudo_id deve ser um número inteiro'])
    dados = _ler_limitado(arquivo)
    if dados is None:
        return _recusado([MENSAGEM_TAMANHO])
    try:
        quadro = quadro_areas.importar_planilha(request.user, Fazenda.objects.get(pk=fazenda_id), estudo_pk,
                                                referencia_texto=referencia, dados=dados)
    except quadro_areas.RecusaQuadro as erro:
        return _recusado(erro.erros)
    return Status(201, quadro)


@roteador.post('fazendas/{fazenda_id}/restricoes-de-atributo', url_name='catalogo_restricao_atributo_definir', response={404: dict})
@exige_permissao('definir_restricao_atributo', _fazenda_visivel('definir_restricao_atributo'))
def definir_restricao_atributo(request, fazenda_id: int):
    _reservada_ate_a_tela()


# ---------------------------------------------------------------- edição de atributo (017 fase 7a; R36 a R40, C5)
# Alvo da permissão: o nó da feição (ou a fazenda, sem nó). Sem a ação, inexistente ou de outra empresa: 404 igual (R11).
# O corpo é lido depois da permissão. Campo fora do contrato, geometria incluída, é recusado com 422 (R39): a edição não
# muda geometria; mudança dela é novo envio.


def _feicao_visivel(acao):
    def obter(requisicao, feicao_id, **_):
        return atributos.alvo_da_feicao(atributos.feicao_da_pessoa(requisicao.user, acao, feicao_id))
    return obter


def _proposta_visivel(acao):
    def obter(requisicao, proposta_id, **_):
        proposta = PropostaAtributo.objects.select_related('feicao').filter(pk=proposta_id).first()
        if proposta is None:
            raise PropostaAtributo.DoesNotExist()
        return atributos.alvo_da_feicao(atributos.feicao_da_pessoa(requisicao.user, acao, proposta.feicao_id))
    return obter


class EntradaProposta(BaseModel):
    model_config = ConfigDict(extra='forbid')  # geometria e qualquer campo fora do contrato saem por aqui (R39)
    nome: str
    valor: Any
    chave_envio: UUID | None = None


class EntradaDecisao(BaseModel):
    model_config = ConfigDict(extra='forbid')
    aceitar: StrictBool  # booleano JSON: o modo normal do pydantic aceita "yes" e 1 como True (medido na rodada 2026-12-12)
    justificativa: str = ''


class RespostaProposta(BaseModel):
    """Resposta 200/201 da proposta e da decisão: o id e o estado gravados (R36, R37). Fechada: é o corpo que a rota devolve."""
    model_config = ConfigDict(extra='forbid')
    proposta_id: int
    estado: str


@roteador.post('feicoes/{feicao_id}/propostas', url_name='catalogo_proposta_atributo_propor', response={201: RespostaProposta, 404: dict, 409: dict, 422: dict},
               openapi_extra={'requestBody': {'required': True, 'content': {'application/json': {'schema': _sem_defs(EntradaProposta)}}}})
@exige_permissao(atributos.ACAO_PROPOR, _feicao_visivel(atributos.ACAO_PROPOR))
def propor_atributo(request, feicao_id: int):
    try:
        dados = EntradaProposta.model_validate_json(request.body)
    except ValidationError:
        return _recusado(['corpo da proposta inválido: só nome, valor e chave_envio; geometria não se edita aqui (R39)'])
    try:
        proposta = atributos.propor_valor(request.user, feicao_id, dados.nome, dados.valor, chave_envio=dados.chave_envio)
    except RecusaAtributo as erro:
        return _recusado_atributo(erro)
    return Status(201, {'proposta_id': proposta.pk, 'estado': proposta.estado})


@roteador.post('propostas/{proposta_id}/decisao', url_name='catalogo_proposta_atributo_decidir', response={200: RespostaProposta, 404: dict, 409: dict, 422: dict},
               openapi_extra={'requestBody': {'required': True, 'content': {'application/json': {'schema': _sem_defs(EntradaDecisao)}}}})
@exige_permissao(atributos.ACAO_VALIDAR, _proposta_visivel(atributos.ACAO_VALIDAR))
def decidir_atributo(request, proposta_id: int):
    try:
        dados = EntradaDecisao.model_validate_json(request.body)
    except ValidationError:
        return _recusado(['corpo da decisão inválido: aceitar (booleano) e justificativa (texto)'])
    try:
        proposta = atributos.decidir_proposta(request.user, proposta_id, aceitar=dados.aceitar, justificativa=dados.justificativa)
    except RecusaAtributo as erro:
        return _recusado_atributo(erro)
    return {'proposta_id': proposta.pk, 'estado': proposta.estado}


@roteador.get('feicoes/{feicao_id}/atributos/historico', url_name='catalogo_atributo_historico', response={200: dict, 404: dict, 422: dict})
@exige_permissao(atributos.ACAO_DE_LEITURA, _feicao_visivel(atributos.ACAO_DE_LEITURA))
def historico_atributo(request, feicao_id: int, nome: str):
    # `nome` vai na consulta: nome de coluna pode ter barra (`area/ha`, `catalogo/metadados.py`), e o segmento de caminho não a aceita (404).
    try:
        return atributos.historico(request.user, feicao_id, nome)
    except RecusaAtributo as erro:
        return _recusado_atributo(erro)


# ---------------------------------------------------------------- edição em massa (017 fase 7b; R47 a R50, C5)
# Lote com várias feições não tem um alvo só: `multialvo=True` abre o bloco da ação e o serviço checa cada feição no nó dela
# (`_feicoes_do_lote`, `decidir_lote`). Sem a ação em nenhum alcance: 404 (R49a); feição fora do alcance: 422 do lote (R49c).


class EntradaLoteEdicao(BaseModel):
    model_config = ConfigDict(extra='forbid')  # geometria e qualquer campo fora do contrato saem por aqui (R39)
    feicao_ids: list[StrictInt]  # inteiro JSON: "2" e true não viram id (o modo normal do pydantic os converte)
    nome: str
    valor: Any
    chave_envio: UUID | None = None


class PropostaDoLote(BaseModel):
    model_config = ConfigDict(extra='forbid')
    feicao_id: int
    proposta_id: int


class RespostaLoteEdicao(BaseModel):
    """Resposta 201 da criação do lote: os IDs que a decisão em lote pede (achado 2). Fechada: propriedade fora daqui não existe."""
    model_config = ConfigDict(extra='forbid')
    lote_id: int
    total_feicoes: int
    propostas: list[PropostaDoLote]


class ItemDecisaoLote(BaseModel):
    model_config = ConfigDict(extra='forbid')
    proposta_id: StrictInt
    aceitar: StrictBool
    justificativa: str = ''


class EntradaDecisaoLote(BaseModel):
    model_config = ConfigDict(extra='forbid')
    itens: list[ItemDecisaoLote]


# `EntradaDecisaoLote` aponta para `ItemDecisaoLote` pela `$ref`; sem o componente registrado, a referência não resolve (achado 13).
COMPONENTES_EXTRAS['ItemDecisaoLote'] = _sem_defs(ItemDecisaoLote)


@roteador.post('lotes-edicao', url_name='catalogo_lote_edicao_propor', response={201: RespostaLoteEdicao, 404: dict, 409: dict, 422: dict},
               openapi_extra={'requestBody': {'required': True, 'content': {'application/json': {'schema': _sem_defs(EntradaLoteEdicao)}}}})
@exige_permissao(atributos.ACAO_PROPOR, multialvo=True)
def propor_lote_edicao(request):
    # R49a: sem a ação em nenhum alcance, 404 antes de olhar o corpo (multialvo=True não checa `pode`).
    if not atributos.age_exercivel(request.user, atributos.ACAO_PROPOR):
        raise Feicao.DoesNotExist()
    try:
        dados = EntradaLoteEdicao.model_validate_json(request.body)
    except ValidationError:
        return _recusado(['corpo do lote inválido: feicao_ids (lista de inteiros), nome, valor e chave_envio; geometria não se edita aqui (R39)'])
    try:
        lote = atributos.propor_em_massa(request.user, dados.feicao_ids, dados.nome, dados.valor, chave_envio=dados.chave_envio)
    except RecusaAtributo as erro:
        return _recusado_atributo(erro)
    # `propostas`: o `proposta_id` de cada feição, que a decisão em lote pede (achado 2 do CodeRabbit: fluxo sem IDs ausentes).
    return Status(201, {'lote_id': lote.pk, 'total_feicoes': lote.total_feicoes, 'propostas': atributos.propostas_do_lote(lote)})


@roteador.post('lotes-edicao/{lote_id}/decisao', url_name='catalogo_lote_edicao_decidir', response={200: dict, 404: dict, 409: dict, 422: dict},
               openapi_extra={'requestBody': {'required': True, 'content': {'application/json': {'schema': _sem_defs(EntradaDecisaoLote)}}}})
@exige_permissao(atributos.ACAO_VALIDAR, multialvo=True)
def decidir_lote_edicao(request, lote_id: int):
    # R49a: sem `validar_atributo` em nenhum alcance, 404 antes de olhar o corpo.
    if not atributos.age_exercivel(request.user, atributos.ACAO_VALIDAR):
        raise atributos.LoteEdicao.DoesNotExist()
    try:
        dados = EntradaDecisaoLote.model_validate_json(request.body)
    except ValidationError:
        return _recusado(['corpo da decisão do lote inválido: itens (proposta_id, aceitar e justificativa)'])
    try:
        return atributos.decidir_lote(request.user, lote_id, [item.model_dump() for item in dados.itens])
    except RecusaAtributo as erro:
        return _recusado_atributo(erro)
