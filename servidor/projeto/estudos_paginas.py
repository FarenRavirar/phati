"""Telas de estudo da fazenda (spec 014, R5, R6, R10; T3.2 e T3.3).

A aba Estudos e a janela do estudo leem com `ver` na fazenda; criar, arquivar e restaurar exigem `criar_estudo` na fazenda e
respondem 404 sem ela, inclusive por URL direta (D063). O estado do checklist vem de `catalogo.estudos.checklist_do_estudo`,
a mesma função que o teste lê.
"""

from django.core.exceptions import PermissionDenied, ValidationError
from django.http import Http404
from django.shortcuts import redirect
from django.urls import reverse

from catalogo import estudos
from catalogo.models import ESTADO_EM_ANALISE, Estudo, Tema
from catalogo.revisao import revisao_de_trabalho
from permissao.pode import com_permissao, permissoes_efetivas
from projeto.documentos_paginas import aviso_do_feito, contexto_dos_anexos
from projeto.escopo import resolver_escopo
from projeto.paginas_autenticadas import campo, confirmacao, exigir, formulario, pagina, renderizar_na_casca, texto_do_erro
from projeto.pessoas_paginas import _aviso_do_endereco
from projeto.tipos_estudo_paginas import ROTULOS_DA_GEOMETRIA
from territorio.models import Empresa, Fazenda

ACAO = 'criar_estudo'
ROTULO_NOVO = 'Novo estudo'
ROTULO_CRIAR = 'Criar estudo'


def _fazenda(empresa_id, fazenda_id):
    empresa = Empresa.objects.filter(pk=empresa_id).first()
    if empresa is None:
        raise Http404
    fazenda = Fazenda.objects.filter(pk=fazenda_id, empresa_id=empresa_id).first()
    if fazenda is None:
        raise Http404
    return empresa, fazenda


def _fazenda_que_cria(requisicao, empresa_id, fazenda_id):
    """Empresa e fazenda da URL lidas dentro da RLS da ação; sem ela, 404 igual ao de alvo inexistente (D063)."""
    with com_permissao(requisicao.user, ACAO, 'ver'):
        empresa, fazenda = _fazenda(empresa_id, fazenda_id)
        exigir(requisicao, ACAO, fazenda, nao_encontrado=True)
    return empresa, fazenda


def _estudo(requisicao, fazenda, estudo_id):
    with com_permissao(requisicao.user, 'ver'):
        estudo = Estudo.objects.filter(pk=estudo_id, fazenda_id=fazenda.pk).select_related('tema').first()
    if estudo is None:
        raise Http404
    return estudo


def _caminho_fazenda(empresa, fazenda):
    return f"{reverse('fazenda', kwargs={'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk})}?aba=estudos"


def _caminho_estudo(empresa, fazenda, estudo):
    return reverse('estudo', kwargs={'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': estudo.pk})


def _tipos_ativos(requisicao, empresa):
    with com_permissao(requisicao.user, ACAO, 'ver'):
        return list(Tema.objects.filter(empresa_id=empresa.pk, arquivada_em__isnull=True).order_by('nome', 'pk'))


@pagina(ACAO)
def estudo_novo(requisicao, empresa_id, fazenda_id):
    empresa, fazenda = _fazenda_que_cria(requisicao, empresa_id, fazenda_id)
    tipos = _tipos_ativos(requisicao, empresa)
    cancelar = _caminho_fazenda(empresa, fazenda)
    if not tipos:
        # L7: "Tipos de estudo" só para quem tem a ação; quem não tem recebe o 404 da rota, então não vê link.
        gerencia_tipos = 'gerenciar_tipo_estudo' in permissoes_efetivas(requisicao.user, empresa)
        contexto = {
            'cancelar': cancelar,
            'tipos_de_estudo': reverse('tipos_de_estudo', kwargs={'empresa_id': empresa.pk}) if gerencia_tipos else None,
        }
        return renderizar_na_casca(requisicao, 'estudo_sem_tipo.html', contexto, empresa=empresa, fazenda=fazenda)
    dados = requisicao.POST if requisicao.method == 'POST' else {}
    nome = dados.get('nome', '')
    tema_id = dados.get('tema_id', '')
    campos = [
        campo('nome', 'Nome do estudo', nome, obrigatorio=True),
        campo('tema_id', 'Tipo de estudo', tema_id, tipo='select', obrigatorio=True,
              opcoes=[{'valor': '', 'rotulo': 'Escolha o tipo'}, *({'valor': t.pk, 'rotulo': t.nome} for t in tipos)]),
    ]
    titulo = 'Novo estudo'
    if requisicao.method == 'GET':
        return formulario(requisicao, titulo, campos, ROTULO_CRIAR, cancelar, subtitulo=fazenda.nome, empresa=empresa, fazenda=fazenda)
    tipo = next((t for t in tipos if str(t.pk) == tema_id), None)
    if tipo is None:
        next(c for c in campos if c['nome'] == 'tema_id')['erro'] = 'Escolha um tipo de estudo ativo.'
        return formulario(requisicao, titulo, campos, ROTULO_CRIAR, cancelar, subtitulo=fazenda.nome, empresa=empresa, fazenda=fazenda, codigo_http=400)
    try:
        estudo = estudos.criar_estudo(requisicao.user, fazenda, tipo, nome)
    except PermissionDenied:
        raise Http404 from None
    except ValidationError as erro:
        alvo = 'tema_id' if erro.code in ('tema_arquivado', 'tema_de_outra_empresa') else 'nome'
        next(c for c in campos if c['nome'] == alvo)['erro'] = texto_do_erro(erro)
        return formulario(requisicao, titulo, campos, ROTULO_CRIAR, cancelar, subtitulo=fazenda.nome, empresa=empresa, fazenda=fazenda, codigo_http=400)
    return redirect(_caminho_estudo(empresa, fazenda, estudo) + '?feito=estudo_criado')


@pagina(ACAO)
def estudo_editar(requisicao, empresa_id, fazenda_id, estudo_id):
    """Edita só o nome do estudo (R5); o tipo não muda. Sem `criar_estudo`, 404 por URL direta."""
    empresa, fazenda = _fazenda_que_cria(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    dados = requisicao.POST if requisicao.method == 'POST' else {}
    campos = [campo('nome', 'Nome do estudo', dados.get('nome', estudo.nome), obrigatorio=True)]
    titulo = f'Editar {estudo.nome}'
    cancelar = _caminho_estudo(empresa, fazenda, estudo)
    if requisicao.method == 'GET':
        return formulario(requisicao, titulo, campos, 'Salvar estudo', cancelar, subtitulo=fazenda.nome, empresa=empresa, fazenda=fazenda)
    try:
        estudos.alterar_estudo(requisicao.user, estudo, dados.get('nome', ''))
    except PermissionDenied:
        raise Http404 from None
    except ValidationError as erro:
        next(c for c in campos if c['nome'] == 'nome')['erro'] = texto_do_erro(erro)
        return formulario(requisicao, titulo, campos, 'Salvar estudo', cancelar, subtitulo=fazenda.nome, empresa=empresa, fazenda=fazenda, codigo_http=400)
    return redirect(_caminho_estudo(empresa, fazenda, estudo) + '?feito=estudo_alterado')


@pagina(ACAO)
def estudo_arquivar(requisicao, empresa_id, fazenda_id, estudo_id):
    empresa, fazenda = _fazenda_que_cria(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    if requisicao.method == 'POST':
        try:
            estudos.arquivar_estudo(requisicao.user, estudo)
        except PermissionDenied:
            raise Http404 from None
        except ValidationError as erro:
            return _recusa(requisicao, empresa, fazenda, estudo, erro, restaurar=False)
        return redirect(_caminho_fazenda(empresa, fazenda))
    return confirmacao(
        requisicao, _caminho_estudo(empresa, fazenda, estudo), titulo=f'Arquivar {estudo.nome}?',
        texto='O estudo sai das listas de trabalho; as camadas dele continuam guardadas. Nada é apagado.',
        efeitos=[], botao='Arquivar', perigo=True, empresa=empresa, fazenda=fazenda,
    )


@pagina(ACAO)
def estudo_desarquivar(requisicao, empresa_id, fazenda_id, estudo_id):
    empresa, fazenda = _fazenda_que_cria(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    if requisicao.method == 'POST':
        try:
            estudos.desarquivar_estudo(requisicao.user, estudo)
        except PermissionDenied:
            raise Http404 from None
        except ValidationError as erro:
            return _recusa(requisicao, empresa, fazenda, estudo, erro, restaurar=True)
        return redirect(_caminho_fazenda(empresa, fazenda))
    return confirmacao(
        requisicao, _caminho_fazenda(empresa, fazenda), titulo=f'Restaurar {estudo.nome}?',
        texto='O estudo volta às listas de trabalho. O nome precisa estar livre entre os estudos ativos da fazenda.',
        efeitos=[], botao='Restaurar', empresa=empresa, fazenda=fazenda,
    )


def _recusa(requisicao, empresa, fazenda, estudo, erro, *, restaurar):
    cancelar = _caminho_fazenda(empresa, fazenda) if restaurar else _caminho_estudo(empresa, fazenda, estudo)
    titulo = f'Restaurar {estudo.nome}?' if restaurar else f'Arquivar {estudo.nome}?'
    resposta = confirmacao(
        requisicao, cancelar, titulo=titulo, texto='', erro=texto_do_erro(erro), efeitos=[], botao='Tentar de novo',
        empresa=empresa, fazenda=fazenda,
    )
    resposta.status_code = 400
    return resposta


def _url_de_envio(empresa, fazenda, estudo, linha):
    """Link de envio por linha do checklist: leva estudo, camada esperada e, na linha publicada, a identidade pública da
    camada (`publico_id`), sem rota nova. A camada volta a ser conferida na criação do envio e na confirmação."""
    base = reverse('camadas_novo', kwargs={'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk})
    if linha['camada_esperada_id'] is None:
        return None
    url = f'{base}?estudo={estudo.pk}&camada_esperada={linha["camada_esperada_id"]}'
    if linha.get('camada_publica_id'):
        url += f'&camada={linha["camada_publica_id"]}'
    return url


@pagina('ver')
def estudo(requisicao, empresa_id, fazenda_id, estudo_id):
    empresa, fazenda = resolver_escopo(requisicao.user, empresa_id, fazenda_id)
    assert fazenda is not None  # a URL traz a fazenda: `resolver_escopo` devolve ou levanta 404
    alvo = _estudo(requisicao, fazenda, estudo_id)
    with com_permissao(requisicao.user, 'ver'):
        linhas = estudos.checklist_do_estudo(requisicao.user, alvo)
        tipo = alvo.tema
        revisao_trabalho = revisao_de_trabalho(alvo, requisicao.user)
        sem_revisao_vigente = estudos.aviso_do_checklist(requisicao.user, alvo)
    publica = 'publicar_camada' in permissoes_efetivas(requisicao.user, fazenda) and alvo.arquivada_em is None
    for linha in linhas:
        linha['geometrias_rotulo'] = ', '.join(ROTULOS_DA_GEOMETRIA[g] for g in linha['geometrias'])
        linha['enviar'] = (
            _url_de_envio(empresa, fazenda, alvo, linha)
            if publica and not linha['apenas_raster'] and linha['estado'] in ('publicada', 'faltando', 'opcional', 'quando_aplicavel')
            else None
        )
    # Revisão de trabalho (R10, R12): selo da situação, atalhos e aviso "Sem revisão vigente"; a marca "em análise" vem
    # do próprio checklist.
    em_analise = revisao_trabalho is not None and revisao_trabalho.estado == ESTADO_EM_ANALISE
    pode_aprovar = em_analise and alvo.arquivada_em is None and 'tornar_revisao_vigente' in permissoes_efetivas(requisicao.user, fazenda)
    kwargs_revisao = {'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': alvo.pk,
                      'numero': revisao_trabalho.numero} if revisao_trabalho is not None else None
    url_revisao_trabalho = reverse('estudo_revisao', kwargs=kwargs_revisao) if kwargs_revisao else None
    url_aprovar = reverse('estudo_revisao_tornar', kwargs=kwargs_revisao) if pode_aprovar else None
    url_historico = reverse('estudo_historico', kwargs={'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': alvo.pk})
    # Ações de cabeçalho (R5, R10): editar e arquivar com `criar_estudo`; arquivado só restaura; fazenda arquivada nenhuma.
    pode_criar = ACAO in permissoes_efetivas(requisicao.user, fazenda) and fazenda.arquivada_em is None
    if pode_criar and alvo.arquivada_em is not None:
        acoes_estudo = [{'rotulo': 'Restaurar estudo', 'destino': reverse(
            'estudo_desarquivar', kwargs={'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': alvo.pk})}]
    elif pode_criar:
        acoes_estudo = [
            {'rotulo': 'Editar estudo', 'destino': reverse(
                'estudo_editar', kwargs={'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': alvo.pk})},
            {'rotulo': 'Arquivar estudo', 'destino': reverse(
                'estudo_arquivar', kwargs={'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': alvo.pk})},
        ]
    else:
        acoes_estudo = []
    acoes_estudo.append({'rotulo': 'Histórico', 'destino': url_historico})
    contexto = {'estudo': alvo, 'tipo': tipo, 'linhas': linhas, 'publica': publica, 'arquivado': alvo.arquivada_em is not None,
                'acoes_estudo': acoes_estudo, 'aviso': _aviso_do_endereco(requisicao),
                'revisao_trabalho': revisao_trabalho, 'em_analise': em_analise,
                'sem_revisao_vigente': sem_revisao_vigente, 'url_revisao_trabalho': url_revisao_trabalho,
                'url_aprovar': url_aprovar, 'url_historico': url_historico,
                'subtitulo': f'{fazenda.nome} · {tipo.nome}',
                'anexos': contexto_dos_anexos(requisicao, fazenda, estudo=alvo), 'aviso_feito': aviso_do_feito(requisicao)}
    return renderizar_na_casca(requisicao, 'estudo.html', contexto, empresa=empresa, fazenda=fazenda, estudo=alvo)
