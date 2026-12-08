"""Telas de categoria de dado da empresa (spec 016, decisão de 2026-12-08: "Tela + uma de fábrica").

Mesmo molde de `documentos_paginas.categorias` (categoria de documento): a view checa `pode_gerenciar_categoria_dado` no
servidor, e o serviço de `permissao/categorias_dado.py` checa de novo antes de gravar. Sem a ação, de outra empresa ou
inexistente, a rota responde 404. Recusa de regra volta na casca (400); edição com nome já visto diferente vira 409.
Arquivar e desarquivar são só POST, sem página de confirmação própria (a confirmação fica no botão).
"""

from django.core.exceptions import PermissionDenied
from django.http import Http404, HttpResponseNotAllowed
from django.shortcuts import redirect
from django.urls import reverse

from permissao import categorias_dado
from permissao.categorias_dado import CategoriaDadoDesatualizada, CategoriaDadoRecusada
from permissao.models import CategoriaDado
from permissao.pode import ACAO_GERENCIAR_CATEGORIA_DADO, com_permissao, pode_gerenciar_categoria_dado
from projeto.paginas_autenticadas import campo, formulario, pagina, renderizar_na_casca
from territorio.models import Empresa

_FEITOS = {
    'categoria_dado_criada': 'Categoria de dado criada.',
    'categoria_dado_alterada': 'Categoria de dado alterada.',
    'categoria_dado_arquivada': 'Categoria de dado arquivada. Ela sai das opções de envio novo.',
    'categoria_dado_desarquivada': 'Categoria de dado desarquivada.',
}
_SALVAR = 'Salvar categoria de dado'
_TEMPLATE = 'categorias_dado.html'
RECUSA_DE_REGRA = 400  # recusa de regra volta na casca com 400; a edição com nome visto diferente é 409


def _empresa_gerenciavel(requisicao, empresa_id):
    """Só com `pode_gerenciar_categoria_dado` (a mesma checagem do serviço); sem ela, 404."""
    with com_permissao(requisicao.user, 'ver', ACAO_GERENCIAR_CATEGORIA_DADO):
        empresa = Empresa.objects.filter(pk=empresa_id).first()
        if empresa is None or not pode_gerenciar_categoria_dado(requisicao.user, empresa_id):
            raise Http404
    return empresa


def _categoria_da_empresa(requisicao, empresa, categoria_id):
    with com_permissao(requisicao.user, 'ver', ACAO_GERENCIAR_CATEGORIA_DADO):
        categoria = CategoriaDado.objects.filter(pk=categoria_id, empresa_id=empresa.pk).first()
    if categoria is None:
        raise Http404
    return categoria


def _contexto(requisicao, empresa, *, erro=None, nome=''):
    """Ativas e arquivadas numa consulta só. `nome` volta ao formulário quando a criação é recusada."""
    todas = categorias_dado.listar_categorias_dado(requisicao.user, empresa, incluir_arquivadas=True)
    feito = _FEITOS.get(requisicao.GET.get('feito', ''))
    return {
        'titulo': 'Categorias de dado', 'subtitulo': empresa.nome, 'erro': erro, 'aviso_feito': feito,
        'categorias': [categoria for categoria in todas if categoria.arquivada_em is None],
        'arquivadas': [categoria for categoria in todas if categoria.arquivada_em is not None],
        'nome_novo': nome,
    }


@pagina('gerenciar_categoria_dado')
def categorias(requisicao, empresa_id):
    empresa = _empresa_gerenciavel(requisicao, empresa_id)
    if requisicao.method == 'POST':
        nome = requisicao.POST.get('nome', '')
        try:
            categorias_dado.criar_categoria_dado(requisicao.user, empresa, nome)
        except PermissionDenied:
            raise Http404 from None
        except CategoriaDadoRecusada as erro:
            resposta = renderizar_na_casca(
                requisicao, _TEMPLATE, _contexto(requisicao, empresa, erro=str(erro), nome=nome), empresa=empresa)
            resposta.status_code = RECUSA_DE_REGRA
            return resposta
        return redirect(reverse('categorias_dado', kwargs={'empresa_id': empresa.pk}) + '?feito=categoria_dado_criada')
    return renderizar_na_casca(requisicao, _TEMPLATE, _contexto(requisicao, empresa), empresa=empresa)


@pagina('gerenciar_categoria_dado')
def categoria_editar(requisicao, empresa_id, categoria_id):
    empresa = _empresa_gerenciavel(requisicao, empresa_id)
    categoria = _categoria_da_empresa(requisicao, empresa, categoria_id)
    cancelar = reverse('categorias_dado', kwargs={'empresa_id': empresa.pk})
    titulo = f'Renomear {categoria.nome}'
    if requisicao.method != 'POST':
        campos = [campo('nome', 'Nome da categoria', categoria.nome, obrigatorio=True)]
        return formulario(requisicao, titulo, campos, _SALVAR, cancelar, subtitulo=empresa.nome, empresa=empresa,
                          escondidos={'nome_visto': categoria.nome})
    nome = requisicao.POST.get('nome', '')
    nome_visto = requisicao.POST.get('nome_visto', '')
    campos = [campo('nome', 'Nome da categoria', nome, obrigatorio=True)]
    try:
        categorias_dado.renomear_categoria_dado(requisicao.user, categoria, nome, nome_visto=nome_visto)
    except PermissionDenied:
        raise Http404 from None
    except CategoriaDadoDesatualizada as erro:
        # O nome visto não muda em silêncio: o link reabre a edição por GET, que mostra o nome atual para confirmar.
        reabrir = [{'rotulo': 'Reabrir a edição com o nome atual',
                    'destino': reverse('categoria_dado_editar', kwargs={'empresa_id': empresa.pk, 'categoria_id': categoria.pk})}]
        return formulario(requisicao, titulo, campos, _SALVAR, cancelar, erro=str(erro), subtitulo=empresa.nome,
                          empresa=empresa, codigo_http=409, acoes=reabrir, escondidos={'nome_visto': nome_visto})
    except CategoriaDadoRecusada as erro:
        return formulario(requisicao, titulo, campos, _SALVAR, cancelar, erro=str(erro), subtitulo=empresa.nome,
                          empresa=empresa, codigo_http=RECUSA_DE_REGRA, escondidos={'nome_visto': nome_visto})
    return redirect(cancelar + '?feito=categoria_dado_alterada')


@pagina('gerenciar_categoria_dado')
def categoria_arquivar(requisicao, empresa_id, categoria_id):
    empresa = _empresa_gerenciavel(requisicao, empresa_id)
    categoria = _categoria_da_empresa(requisicao, empresa, categoria_id)
    if requisicao.method != 'POST':  # depois da checagem de acesso: sem permissão continua 404, não 405
        return HttpResponseNotAllowed(['POST'])
    cancelar = reverse('categorias_dado', kwargs={'empresa_id': empresa.pk})
    try:
        categorias_dado.arquivar_categoria_dado(requisicao.user, categoria)
    except PermissionDenied:
        raise Http404 from None
    except CategoriaDadoRecusada as erro:
        resposta = renderizar_na_casca(requisicao, _TEMPLATE, _contexto(requisicao, empresa, erro=str(erro)),
                                       empresa=empresa)
        resposta.status_code = RECUSA_DE_REGRA
        return resposta
    return redirect(cancelar + '?feito=categoria_dado_arquivada')


@pagina('gerenciar_categoria_dado')
def categoria_desarquivar(requisicao, empresa_id, categoria_id):
    empresa = _empresa_gerenciavel(requisicao, empresa_id)
    categoria = _categoria_da_empresa(requisicao, empresa, categoria_id)
    if requisicao.method != 'POST':  # depois da checagem de acesso: sem permissão continua 404, não 405
        return HttpResponseNotAllowed(['POST'])
    cancelar = reverse('categorias_dado', kwargs={'empresa_id': empresa.pk})
    try:
        categorias_dado.desarquivar_categoria_dado(requisicao.user, categoria)
    except PermissionDenied:
        raise Http404 from None
    except CategoriaDadoRecusada as erro:
        resposta = renderizar_na_casca(requisicao, _TEMPLATE, _contexto(requisicao, empresa, erro=str(erro)),
                                       empresa=empresa)
        resposta.status_code = RECUSA_DE_REGRA
        return resposta
    return redirect(cancelar + '?feito=categoria_dado_desarquivada')
