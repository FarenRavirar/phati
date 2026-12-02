"""Telas de tipos de estudo e camadas esperadas (spec 014, R1, R2, R10; T3.1 e T3.1a).

Entrada igual à de Cargos: item no menu Gestão e "Mais ações" da empresa, com `gerenciar_tipo_estudo` na empresa inteira. Sem
a ação, 404 igual ao de alvo inexistente (D063), inclusive por URL direta. Nenhuma regra de negócio aqui: criar, editar,
arquivar e restaurar chamam `catalogo.estudos`, a mesma função que carrega a auditoria.
"""

from django.core.exceptions import PermissionDenied, ValidationError
from django.db.models import Count
from django.http import Http404
from django.shortcuts import redirect
from django.urls import reverse
from django.views.decorators.http import require_GET

from catalogo import estudos
from catalogo.models import GEOMETRIAS, OBRIGATORIEDADES, CamadaEsperada, Tema
from permissao.pode import com_permissao
from projeto.paginas_autenticadas import campo, confirmacao, exigir, formulario, pagina, renderizar_na_casca, texto_do_erro
from projeto.pessoas_paginas import _aviso_do_endereco
from territorio.models import Empresa

ACAO = 'gerenciar_tipo_estudo'
ROTULOS_DA_GEOMETRIA = {'ponto': 'Ponto', 'linha': 'Linha', 'poligono': 'Polígono', 'raster': 'Raster'}
TITULO = 'Tipos de estudo'


def _empresa(requisicao, empresa_id):
    """Empresa da URL; sem a ação, 404 igual ao de empresa inexistente (D063). Lida dentro da RLS da ação."""
    with com_permissao(requisicao.user, ACAO, 'ver'):
        empresa = Empresa.objects.filter(pk=empresa_id).first()
        if empresa is None:
            raise Http404
        exigir(requisicao, ACAO, empresa, nao_encontrado=True)
    return empresa


def _tipo(requisicao, empresa, tema_id):
    with com_permissao(requisicao.user, ACAO):
        tipo = Tema.objects.filter(pk=tema_id, empresa_id=empresa.pk).first()
    if tipo is None:
        raise Http404
    return tipo


def _camada(requisicao, tipo, camada_esperada_id):
    with com_permissao(requisicao.user, ACAO):
        esperada = CamadaEsperada.objects.filter(pk=camada_esperada_id, tema_id=tipo.pk).first()
    if esperada is None:
        raise Http404
    return esperada


def _caminho_lista(empresa):
    return reverse('tipos_de_estudo', kwargs={'empresa_id': empresa.pk})


def _caminho_tipo(empresa, tipo):
    return reverse('tipo_estudo', kwargs={'empresa_id': empresa.pk, 'tema_id': tipo.pk})


def _linha_camada(empresa, tipo, esperada):
    return {
        'sigla': esperada.sigla, 'nome': esperada.nome, 'descricao': esperada.descricao,
        'geometrias': ', '.join(ROTULOS_DA_GEOMETRIA[g] for g in esperada.geometrias),
        'obrigatoriedade': estudos.ROTULOS_DA_OBRIGATORIEDADE[esperada.obrigatoriedade],
        'ordem_cadastro': esperada.ordem_cadastro, 'ordem_desenho': esperada.ordem_desenho,
        'editar': reverse('camada_esperada_editar', kwargs={
            'empresa_id': empresa.pk, 'tema_id': tipo.pk, 'camada_esperada_id': esperada.pk}),
        'arquivar': reverse('camada_esperada_arquivar', kwargs={
            'empresa_id': empresa.pk, 'tema_id': tipo.pk, 'camada_esperada_id': esperada.pk}),
    }


# --- lista e detalhe ---


@require_GET
@pagina(ACAO)
def tipos_de_estudo(requisicao, empresa_id):
    empresa = _empresa(requisicao, empresa_id)
    with com_permissao(requisicao.user, ACAO):
        ativos = list(Tema.objects.filter(empresa_id=empresa.pk, arquivada_em__isnull=True).order_by('nome', 'pk'))
        arquivados = list(Tema.objects.filter(empresa_id=empresa.pk, arquivada_em__isnull=False).order_by('nome', 'pk'))
        total = dict(
            CamadaEsperada.objects.filter(tema_id__in=[t.pk for t in ativos], arquivada_em__isnull=True)
            .order_by().values('tema_id').annotate(n=Count('pk')).values_list('tema_id', 'n')
        )
    linhas = [
        {'nome': tipo.nome, 'total': total.get(tipo.pk, 0), 'consulta': _caminho_tipo(empresa, tipo),
         'editar': reverse('tipo_estudo_editar', kwargs={'empresa_id': empresa.pk, 'tema_id': tipo.pk}),
         'arquivar': reverse('tipo_estudo_arquivar', kwargs={'empresa_id': empresa.pk, 'tema_id': tipo.pk})}
        for tipo in ativos
    ]
    linhas_arquivadas = [
        {'nome': tipo.nome, 'consulta': _caminho_tipo(empresa, tipo),
         'restaurar': reverse('tipo_estudo_desarquivar', kwargs={'empresa_id': empresa.pk, 'tema_id': tipo.pk})}
        for tipo in arquivados
    ]
    contexto = {'linhas': linhas, 'linhas_arquivadas': linhas_arquivadas,
                'destino_criar': reverse('tipo_estudo_novo', kwargs={'empresa_id': empresa.pk}),
                'aviso': _aviso_do_endereco(requisicao)}
    return renderizar_na_casca(requisicao, 'tipos_estudo.html', contexto, empresa=empresa)


@require_GET
@pagina(ACAO)
def tipo_estudo(requisicao, empresa_id, tema_id):
    empresa = _empresa(requisicao, empresa_id)
    tipo = _tipo(requisicao, empresa, tema_id)
    with com_permissao(requisicao.user, ACAO):
        ativas = list(CamadaEsperada.objects.filter(tema_id=tipo.pk, arquivada_em__isnull=True).order_by('ordem_cadastro', 'pk'))
        arquivadas = list(CamadaEsperada.objects.filter(tema_id=tipo.pk, arquivada_em__isnull=False).order_by('sigla', 'pk'))
    restaurar_tipo = reverse('tipo_estudo_desarquivar', kwargs={'empresa_id': empresa.pk, 'tema_id': tipo.pk})
    contexto = {
        'tipo': tipo, 'linhas': [_linha_camada(empresa, tipo, e) for e in ativas],
        'linhas_arquivadas': [
            {'sigla': e.sigla, 'nome': e.nome, 'restaurar': reverse('camada_esperada_desarquivar', kwargs={
                'empresa_id': empresa.pk, 'tema_id': tipo.pk, 'camada_esperada_id': e.pk})}
            for e in arquivadas
        ],
        'acoes': ([{'rotulo': 'Restaurar tipo', 'destino': restaurar_tipo}] if tipo.arquivada_em is not None else [
            {'rotulo': 'Editar tipo', 'destino': reverse('tipo_estudo_editar', kwargs={'empresa_id': empresa.pk, 'tema_id': tipo.pk})},
            {'rotulo': 'Arquivar tipo', 'destino': reverse('tipo_estudo_arquivar', kwargs={'empresa_id': empresa.pk, 'tema_id': tipo.pk})},
        ]),
        'destino_criar': reverse('camada_esperada_nova', kwargs={'empresa_id': empresa.pk, 'tema_id': tipo.pk}) if tipo.arquivada_em is None else None,
        'aviso': _aviso_do_endereco(requisicao),
    }
    return renderizar_na_casca(requisicao, 'tipo_estudo.html', contexto, empresa=empresa)


# --- formulários do tipo ---


def _formulario_tipo(requisicao, empresa, tipo=None):
    dados = requisicao.POST if requisicao.method == 'POST' else {}
    nome = dados.get('nome', tipo.nome if tipo is not None else '')
    descricao = dados.get('descricao', tipo.descricao if tipo is not None else '')
    campos = [
        campo('nome', 'Nome do tipo', nome, obrigatorio=True),
        campo('descricao', 'Descrição', descricao, tipo='textarea', ajuda='Opcional.'),
    ]
    titulo = f'Editar {tipo.nome}' if tipo is not None else 'Novo tipo de estudo'
    botao = 'Salvar tipo' if tipo is not None else 'Criar tipo'
    cancelar = _caminho_tipo(empresa, tipo) if tipo is not None else _caminho_lista(empresa)
    if requisicao.method == 'GET':
        return formulario(requisicao, titulo, campos, botao, cancelar, empresa=empresa)
    try:
        if tipo is None:
            novo = estudos.criar_tipo_estudo(requisicao.user, empresa, nome, descricao)
        else:
            novo = estudos.alterar_tipo_estudo(requisicao.user, tipo, nome, descricao)
    except PermissionDenied:
        raise Http404 from None
    except ValidationError as erro:
        alvo = 'descricao' if erro.code == 'descricao_invalida' else 'nome'
        next(c for c in campos if c['nome'] == alvo)['erro'] = texto_do_erro(erro)
        return formulario(requisicao, titulo, campos, botao, cancelar, empresa=empresa, codigo_http=400)
    feito = 'tipo_estudo_alterado' if tipo is not None else 'tipo_estudo_criado'
    return redirect(_caminho_tipo(empresa, novo) + f'?feito={feito}')


@pagina(ACAO)
def tipo_estudo_novo(requisicao, empresa_id):
    return _formulario_tipo(requisicao, _empresa(requisicao, empresa_id))


@pagina(ACAO)
def tipo_estudo_editar(requisicao, empresa_id, tema_id):
    empresa = _empresa(requisicao, empresa_id)
    return _formulario_tipo(requisicao, empresa, _tipo(requisicao, empresa, tema_id))


# --- arquivar e restaurar o tipo ---


@pagina(ACAO)
def tipo_estudo_arquivar(requisicao, empresa_id, tema_id):
    empresa = _empresa(requisicao, empresa_id)
    tipo = _tipo(requisicao, empresa, tema_id)
    if requisicao.method == 'POST':
        try:
            estudos.arquivar_tipo_estudo(requisicao.user, tipo)
        except PermissionDenied:
            raise Http404 from None
        except ValidationError as erro:
            return _recusa(requisicao, empresa, tipo, erro, restaurar=False)
        return redirect(_caminho_lista(empresa))
    return confirmacao(
        requisicao, _caminho_tipo(empresa, tipo), titulo=f'Arquivar {tipo.nome}?',
        texto='Arquivado, o tipo sai da criação de estudo novo; os estudos dele continuam. Nada é apagado.',
        efeitos=[], botao='Arquivar', perigo=True, empresa=empresa,
    )


@pagina(ACAO)
def tipo_estudo_desarquivar(requisicao, empresa_id, tema_id):
    empresa = _empresa(requisicao, empresa_id)
    tipo = _tipo(requisicao, empresa, tema_id)
    if requisicao.method == 'POST':
        try:
            estudos.desarquivar_tipo_estudo(requisicao.user, tipo)
        except PermissionDenied:
            raise Http404 from None
        except ValidationError as erro:
            return _recusa(requisicao, empresa, tipo, erro, restaurar=True)
        return redirect(_caminho_lista(empresa))
    return confirmacao(
        requisicao, _caminho_lista(empresa), titulo=f'Restaurar {tipo.nome}?',
        texto='O tipo volta a aparecer para criar estudo novo. O nome precisa estar livre entre os tipos ativos.',
        efeitos=[], botao='Restaurar', empresa=empresa,
    )


def _recusa(requisicao, empresa, tipo, erro, *, restaurar):
    cancelar = _caminho_lista(empresa) if restaurar else _caminho_tipo(empresa, tipo)
    resposta = confirmacao(
        requisicao, cancelar, titulo=(f'Restaurar {tipo.nome}?' if restaurar else f'Arquivar {tipo.nome}?'),
        texto='', erro=texto_do_erro(erro), efeitos=[], botao='Tentar de novo', empresa=empresa,
    )
    resposta.status_code = 400
    return resposta


# --- formulário da camada esperada ---


def _opcoes_geometrias(marcadas):
    return [{'valor': g, 'rotulo': ROTULOS_DA_GEOMETRIA[g], 'marcada': g in marcadas} for g in GEOMETRIAS]


def _opcoes_obrigatoriedade(valor):
    return [{'valor': o, 'rotulo': estudos.ROTULOS_DA_OBRIGATORIEDADE[o]} for o in OBRIGATORIEDADES]


def _formulario_camada(requisicao, empresa, tipo, esperada=None):
    if requisicao.method == 'POST':
        dados = requisicao.POST
        valores = {
            'sigla': dados.get('sigla', ''), 'nome': dados.get('nome', ''), 'descricao': dados.get('descricao', ''),
            'geometrias': dados.getlist('geometrias'), 'obrigatoriedade': dados.get('obrigatoriedade', ''),
            'ordem_cadastro': dados.get('ordem_cadastro', ''), 'ordem_desenho': dados.get('ordem_desenho', ''),
        }
    elif esperada is not None:
        valores = {'sigla': esperada.sigla, 'nome': esperada.nome, 'descricao': esperada.descricao,
                   'geometrias': list(esperada.geometrias), 'obrigatoriedade': esperada.obrigatoriedade,
                   'ordem_cadastro': esperada.ordem_cadastro, 'ordem_desenho': esperada.ordem_desenho}
    else:
        valores = {'sigla': '', 'nome': '', 'descricao': '', 'geometrias': [], 'obrigatoriedade': '',
                   'ordem_cadastro': '', 'ordem_desenho': ''}
    campos = [
        campo('sigla', 'Sigla', valores['sigla'], obrigatorio=True),
        campo('nome', 'Nome', valores['nome'], obrigatorio=True),
        campo('descricao', 'Descrição', valores['descricao'], tipo='textarea', ajuda='Opcional.'),
        campo('geometrias', 'Geometrias aceitas', tipo='caixas', opcoes=_opcoes_geometrias(set(valores['geometrias']))),
        campo('obrigatoriedade', 'Obrigatoriedade', valores['obrigatoriedade'], tipo='select', obrigatorio=True,
              opcoes=[{'valor': '', 'rotulo': 'Escolha a obrigatoriedade'}, *_opcoes_obrigatoriedade(valores['obrigatoriedade'])]),
        campo('ordem_cadastro', 'Ordem de cadastro', valores['ordem_cadastro'], tipo='number', obrigatorio=True),
        campo('ordem_desenho', 'Ordem de desenho', valores['ordem_desenho'], tipo='number', obrigatorio=True),
    ]
    titulo = f'Editar {esperada.sigla} · {esperada.nome}' if esperada is not None else 'Nova camada esperada'
    botao = 'Salvar camada' if esperada is not None else 'Criar camada'
    cancelar = _caminho_tipo(empresa, tipo)
    if requisicao.method == 'GET':
        return formulario(requisicao, titulo, campos, botao, cancelar, subtitulo=tipo.nome, empresa=empresa)
    argumentos = {
        'sigla': valores['sigla'], 'nome': valores['nome'], 'geometrias': valores['geometrias'],
        'obrigatoriedade': valores['obrigatoriedade'], 'ordem_cadastro': valores['ordem_cadastro'],
        'ordem_desenho': valores['ordem_desenho'], 'descricao': valores['descricao'],
    }
    try:
        if esperada is None:
            estudos.criar_camada_esperada(requisicao.user, tipo, **argumentos)
        else:
            estudos.alterar_camada_esperada(requisicao.user, esperada, **argumentos)
    except PermissionDenied:
        raise Http404 from None
    except ValidationError as erro:
        _marcar_erro_da_camada(campos, erro)
        return formulario(requisicao, titulo, campos, botao, cancelar, subtitulo=tipo.nome, empresa=empresa, codigo_http=400)
    feito = 'camada_esperada_alterada' if esperada is not None else 'camada_esperada_criada'
    return redirect(_caminho_tipo(empresa, tipo) + f'?feito={feito}')


_CAMPO_DO_ERRO = {
    'sigla_invalida': 'sigla', 'sigla_duplicada': 'sigla', 'nome_invalido': 'nome', 'descricao_invalida': 'descricao',
    'geometria_invalida': 'geometrias', 'obrigatoriedade_invalida': 'obrigatoriedade',
    'ordem_cadastro_invalida': 'ordem_cadastro', 'ordem_desenho_invalida': 'ordem_desenho',
}


def _marcar_erro_da_camada(campos, erro):
    alvo = _CAMPO_DO_ERRO.get(erro.code or '', 'sigla')
    next(c for c in campos if c['nome'] == alvo)['erro'] = texto_do_erro(erro)


@pagina(ACAO)
def camada_esperada_nova(requisicao, empresa_id, tema_id):
    empresa = _empresa(requisicao, empresa_id)
    return _formulario_camada(requisicao, empresa, _tipo(requisicao, empresa, tema_id))


@pagina(ACAO)
def camada_esperada_editar(requisicao, empresa_id, tema_id, camada_esperada_id):
    empresa = _empresa(requisicao, empresa_id)
    tipo = _tipo(requisicao, empresa, tema_id)
    return _formulario_camada(requisicao, empresa, tipo, _camada(requisicao, tipo, camada_esperada_id))


# --- arquivar e restaurar a camada esperada ---


@pagina(ACAO)
def camada_esperada_arquivar(requisicao, empresa_id, tema_id, camada_esperada_id):
    empresa = _empresa(requisicao, empresa_id)
    tipo = _tipo(requisicao, empresa, tema_id)
    esperada = _camada(requisicao, tipo, camada_esperada_id)
    if requisicao.method == 'POST':
        try:
            estudos.arquivar_camada_esperada(requisicao.user, esperada)
        except PermissionDenied:
            raise Http404 from None
        except ValidationError as erro:
            return _recusa_camada(requisicao, empresa, tipo, esperada, erro, restaurar=False)
        return redirect(_caminho_tipo(empresa, tipo))
    return confirmacao(
        requisicao, _caminho_tipo(empresa, tipo), titulo=f'Arquivar {esperada.sigla} · {esperada.nome}?',
        texto='Ela sai do checklist dos estudos; a camada já publicada nela continua listada, marcada como item arquivado. Nada é apagado.',
        efeitos=[], botao='Arquivar', perigo=True, empresa=empresa,
    )


@pagina(ACAO)
def camada_esperada_desarquivar(requisicao, empresa_id, tema_id, camada_esperada_id):
    empresa = _empresa(requisicao, empresa_id)
    tipo = _tipo(requisicao, empresa, tema_id)
    esperada = _camada(requisicao, tipo, camada_esperada_id)
    if requisicao.method == 'POST':
        try:
            estudos.desarquivar_camada_esperada(requisicao.user, esperada)
        except PermissionDenied:
            raise Http404 from None
        except ValidationError as erro:
            return _recusa_camada(requisicao, empresa, tipo, esperada, erro, restaurar=True)
        return redirect(_caminho_tipo(empresa, tipo))
    return confirmacao(
        requisicao, _caminho_tipo(empresa, tipo), titulo=f'Restaurar {esperada.sigla} · {esperada.nome}?',
        texto='Ela volta ao checklist dos estudos do tipo. A sigla precisa estar livre entre as camadas ativas.',
        efeitos=[], botao='Restaurar', empresa=empresa,
    )


def _recusa_camada(requisicao, empresa, tipo, esperada, erro, *, restaurar):
    titulo = f'Restaurar {esperada.sigla} · {esperada.nome}?' if restaurar else f'Arquivar {esperada.sigla} · {esperada.nome}?'
    resposta = confirmacao(
        requisicao, _caminho_tipo(empresa, tipo), titulo=titulo, texto='', erro=texto_do_erro(erro),
        efeitos=[], botao='Tentar de novo', empresa=empresa,
    )
    resposta.status_code = 400
    return resposta
