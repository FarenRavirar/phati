"""Telas do histórico e da revisão do estudo (spec 015, R11, R23, R25, R27; T5.1).

O histórico e a página da revisão leem a classe consultável de `catalogo/alcance.py`: sem `ver_revisao_em_analise`, a
revisão em análise não existe para a pessoa e a rota responde 404 por URL direta, igual à de alvo inexistente. As
transições chamam `catalogo/revisao.py` (a única regra de escrita); a tela não duplica permissão nem regra de estado.
"""

from django.core.exceptions import PermissionDenied
from django.db.models import Count
from django.http import Http404
from django.shortcuts import redirect
from django.urls import reverse

from catalogo import historico as historico_do_estudo
from catalogo.alcance import alcance_de_feicoes, filtro_de_alcance, revisoes_consultaveis
from catalogo.atributos import atributos_visiveis, marcas_lidas
from catalogo.models import (ESTADO_ARQUIVADA, ESTADO_EM_ANALISE, ESTADO_SUBSTITUIDA, ESTADO_VIGENTE,
                             CamadaEsperada, Estudo, Feicao, ItemRevisao)
from catalogo.regras import hash_da_entrada_atual
from catalogo.revisao import AUSENTE, RecusaRevisao
from catalogo.revisao import conferir as conferir_revisao
from catalogo.revisao import editar as editar_revisao
from catalogo.revisao import editar_item, nova_a_partir_de, recusar as recusar_revisao, retirar_item
from catalogo.revisao import tornar_vigente
from permissao.pode import com_permissao, permissoes_efetivas
from projeto.documentos_paginas import aviso_do_feito, contexto_dos_anexos
from projeto.escopo import resolver_escopo
from projeto.paginas_autenticadas import campo, confirmacao, exigir, formulario, pagina, renderizar_na_casca


def _texto_da_recusa(erro):
    return ' '.join(erro.erros)


SITUACOES = {
    ESTADO_VIGENTE: ('sucesso', 'Vigente'),
    ESTADO_EM_ANALISE: ('aviso', 'Em análise'),
    ESTADO_SUBSTITUIDA: ('info', 'Substituída'),
    ESTADO_ARQUIVADA: ('neutro', 'Arquivada'),
}
ESTADOS_DECIDIDOS = (ESTADO_VIGENTE, ESTADO_SUBSTITUIDA, ESTADO_ARQUIVADA)
BOTAO_SALVAR_ITEM = 'Salvar item'
SEM_CULTURA = 'nenhuma'
PREFIXO_ATRIBUTO_CULTURA = 'coluna:'


def _empresa_e_fazenda(requisicao, empresa_id, fazenda_id):
    empresa, fazenda = resolver_escopo(requisicao.user, empresa_id, fazenda_id)
    assert fazenda is not None  # a URL traz a fazenda: `resolver_escopo` devolve ou levanta 404
    return empresa, fazenda


def _estudo(requisicao, fazenda, estudo_id):
    with com_permissao(requisicao.user, 'ver'):
        estudo = Estudo.objects.filter(pk=estudo_id, fazenda_id=fazenda.pk).select_related('tema').first()
    if estudo is None:
        raise Http404
    return estudo


def _revisao_consultavel(requisicao, estudo, numero):
    """Revisão pelo número dentro da classe consultável (R9): em análise ou arquivada sem a ação é 404."""
    with com_permissao(requisicao.user, 'ver'):
        revisao = revisoes_consultaveis(requisicao.user, estudo.fazenda).filter(estudo=estudo, numero=numero).first()
    if revisao is None:
        raise Http404
    return revisao


def _item_da_revisao(revisao, item_id):
    item = ItemRevisao.objects.filter(pk=item_id, revisao=revisao).select_related('camada', 'versao', 'camada_esperada').first()
    if item is None:
        raise Http404
    return item


def _url_historico(empresa, fazenda, estudo):
    return reverse('estudo_historico', kwargs={'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': estudo.pk})


def _url_revisao(empresa, fazenda, estudo, revisao):
    return reverse('estudo_revisao', kwargs={
        'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': estudo.pk, 'numero': revisao.numero,
    })


def _url_acao(empresa, fazenda, estudo, revisao, sufixo, **extras):
    kwargs = {'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': estudo.pk, 'numero': revisao.numero, **extras}
    return reverse(f'estudo_revisao_{sufixo}', kwargs=kwargs)


def _resposta_de_releitura(empresa, fazenda, estudo, revisao, erro, edicao_vista):
    """Recusa por `edicao` vista: leva à página da revisão com o mesmo `?edicao=` do GET, que mostra "A revisão mudou"
    (R8, R25), reutilizando o aviso existente. As demais recusas seguem no formulário, com 400."""
    if erro.codigo != 'edicao':
        return None
    return redirect(_url_revisao(empresa, fazenda, estudo, revisao) + f'?edicao={edicao_vista}')


def _conferencia_do_formulario(revisao):
    """Conferência do Curador no formulário sem JS de decisão (A24, R25): pessoa, data, observação e, quando o conteúdo
    mudou depois, "Conferência desatualizada". A conferência não bloqueia a aprovação."""
    if revisao.conferida_em is None:
        return {'titulo': 'Conferência do Curador', 'linhas': [], 'vazio': 'Sem conferência registrada.'}
    linhas = [
        f'Conferida por {revisao.conferida_por.nome} em {revisao.conferida_em:%d/%m/%Y %H:%M}.',
        f'Observação: {revisao.observacao_conferencia or "Sem informação"}.',
    ]
    if revisao.edicao_conferida != revisao.edicao:
        linhas.append('Conferência desatualizada: o conteúdo mudou depois da conferência.')
    return {'titulo': 'Conferência do Curador', 'linhas': linhas, 'vazio': None}


def _contagem_de_feicoes(itens, alcance):
    """{id da versão: feições que a pessoa lê} em uma consulta, com a mesma regra de alcance da lista."""
    versao_ids = [item.versao_id for item in itens]
    if not versao_ids:
        return {}
    consulta = Feicao.objects.filter(versao_id__in=versao_ids).filter(filtro_de_alcance(alcance))
    return dict(consulta.order_by().values('versao_id').annotate(n=Count('pk')).values_list('versao_id', 'n'))


def _itens_visiveis(revisao, alcance):
    consulta = ItemRevisao.objects.filter(revisao=revisao).select_related('camada', 'versao', 'camada_esperada')
    if alcance is not None:
        consulta = consulta.filter(versao__feicoes__sub_area_id__in=alcance).distinct()
    return list(consulta.order_by('camada__nome', 'pk'))


def _marcas_do_item(pessoa, item):
    """Marcas do item na tela. Nome de coluna que `pessoa` não lê não sai (017 R34): a marca fica, sem o nome. O item gravado não muda."""
    divisao, cultura = marcas_lidas(pessoa, item)
    marcas = []
    if item.coluna_no:
        marcas.append(f'Divisão: {divisao}' if divisao else 'Divisão por coluna')
    if item.limite:
        marcas.append('Limite da fazenda')
    if item.coluna_cultura:
        marcas.append(f'Cultura: {cultura}' if cultura else 'Cultura por coluna')
    return marcas


@pagina('ver')
def historico(requisicao, empresa_id, fazenda_id, estudo_id):
    empresa, fazenda = _empresa_e_fazenda(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    pagina_de_revisoes = historico_do_estudo.revisoes_do_estudo(requisicao.user, estudo, requisicao.GET.get('pagina'))
    linhas = [
        {'revisao': revisao, 'tom': SITUACOES[revisao.estado][0], 'rotulo': SITUACOES[revisao.estado][1]}
        for revisao in pagina_de_revisoes.object_list
    ]
    contexto = {
        'titulo': 'Histórico do estudo', 'subtitulo': f'{estudo.nome} · {fazenda.nome}', 'estudo': estudo,
        'linhas': linhas, 'pagina_de_revisoes': pagina_de_revisoes, 'acoes': [
            {'rotulo': 'Voltar à janela do estudo', 'destino': reverse(
                'estudo', kwargs={'empresa_id': empresa.pk, 'fazenda_id': fazenda.pk, 'estudo_id': estudo.pk})},
        ],
    }
    return renderizar_na_casca(requisicao, 'historico.html', contexto, empresa=empresa, fazenda=fazenda, estudo=estudo,
                               etapa='Histórico')


def _renderizar_revisao(requisicao, empresa, fazenda, estudo, revisao, *, erro=None, codigo_http=200):
    """Monta a página da revisão sob a RLS da leitura (R9): o papel `app` do produção só lê `ItemRevisao`, `Feicao` e as
    revisões `base`/`precedente` com o contexto fixado, e as FKs preguiçosas do template também consultam o banco."""
    with com_permissao(requisicao.user, 'ver'):
        return _montar_revisao(requisicao, empresa, fazenda, estudo, revisao, erro=erro, codigo_http=codigo_http)


def _montar_revisao(requisicao, empresa, fazenda, estudo, revisao, *, erro=None, codigo_http=200):
    alcance = alcance_de_feicoes(requisicao.user, fazenda)
    itens = _itens_visiveis(revisao, alcance)
    contagem = _contagem_de_feicoes(itens, alcance)
    linhas = [
        {
            'item': item, 'marcas': _marcas_do_item(requisicao.user, item), 'feicoes': contagem.get(item.versao_id, 0),
            'url_editar': _url_acao(empresa, fazenda, estudo, revisao, 'item_editar', item_id=item.pk),
            'url_retirar': _url_acao(empresa, fazenda, estudo, revisao, 'item_retirar', item_id=item.pk),
        }
        for item in itens
    ]
    try:
        mudancas = historico_do_estudo.o_que_mudou(revisao, revisao.precedente, requisicao.user)
        erro_mudancas = None
    except PermissionDenied:
        mudancas = []
        erro_mudancas = 'A revisão anterior não está disponível para comparação.'

    ativo = estudo.arquivada_em is None
    em_analise = revisao.estado == ESTADO_EM_ANALISE
    efetivas = permissoes_efetivas(requisicao.user, fazenda)
    pode_editar = ativo and em_analise and 'publicar_camada' in efetivas
    pode_aprovar = ativo and em_analise and 'tornar_revisao_vigente' in efetivas
    # Mesmo hash da tela de decisão (`_decisao`, ALTO-2): o diálogo com JS também o envia, senão a aprovação recusa.
    entrada_hash = ''
    if pode_aprovar:
        with com_permissao(requisicao.user, 'ver'):
            entrada_hash = hash_da_entrada_atual(requisicao.user, revisao) or ''
    pode_conferir = ativo and em_analise and 'conferir_revisao_enviada' in efetivas
    pode_nova = ativo and revisao.estado in ESTADOS_DECIDIDOS and 'publicar_camada' in efetivas
    tem_itens = ItemRevisao.objects.filter(revisao=revisao).exists()
    resumo_preenchido = bool((revisao.resumo_mudanca or '').strip())
    conferencia_desatualizada = (revisao.conferida_em is not None and revisao.edicao_conferida != revisao.edicao)
    edicao_mudou = bool(requisicao.GET.get('edicao')) and requisicao.GET.get('edicao') != str(revisao.edicao)
    contexto = {
        'titulo': f'Revisão {revisao.numero}', 'subtitulo': f'{estudo.nome} · {fazenda.nome}', 'revisao': revisao,
        'estudo': estudo, 'tom': SITUACOES[revisao.estado][0], 'rotulo': SITUACOES[revisao.estado][1],
        'linhas': linhas, 'mudancas': mudancas, 'erro_mudancas': erro_mudancas, 'erro': erro,
        'estudo_arquivado': estudo.arquivada_em is not None, 'em_analise': em_analise,
        'conferencia_desatualizada': conferencia_desatualizada, 'edicao_mudou': edicao_mudou,
        'pode_editar': pode_editar, 'pode_aprovar': pode_aprovar, 'pode_conferir': pode_conferir, 'pode_nova': pode_nova,
        'entrada_hash': entrada_hash,
        'tem_itens': tem_itens, 'resumo_preenchido': resumo_preenchido,
        'url_historico': _url_historico(empresa, fazenda, estudo),
        'url_tornar': _url_acao(empresa, fazenda, estudo, revisao, 'tornar'),
        'url_recusar': _url_acao(empresa, fazenda, estudo, revisao, 'recusar'),
        'url_conferir': _url_acao(empresa, fazenda, estudo, revisao, 'conferir'),
        'url_editar': _url_acao(empresa, fazenda, estudo, revisao, 'editar'),
        'url_nova': _url_acao(empresa, fazenda, estudo, revisao, 'nova'),
        'acoes': [{'rotulo': 'Histórico do estudo', 'destino': _url_historico(empresa, fazenda, estudo)}],
        'anexos': contexto_dos_anexos(requisicao, fazenda, estudo=estudo, revisao=revisao),
        'aviso_feito': aviso_do_feito(requisicao),
    }
    resposta = renderizar_na_casca(requisicao, 'revisao.html', contexto, empresa=empresa, fazenda=fazenda, estudo=estudo,
                                   etapa=f'Revisão {revisao.numero}')
    resposta.status_code = codigo_http
    return resposta


@pagina('ver')
def revisao(requisicao, empresa_id, fazenda_id, estudo_id, numero):
    empresa, fazenda = _empresa_e_fazenda(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    alvo = _revisao_consultavel(requisicao, estudo, numero)
    return _renderizar_revisao(requisicao, empresa, fazenda, estudo, alvo)


def _edicao_vista(requisicao):
    try:
        return int(requisicao.POST.get('edicao', ''))
    except (TypeError, ValueError):
        return 0


def _decisao(requisicao, empresa_id, fazenda_id, estudo_id, numero, *, recusar):
    empresa, fazenda = _empresa_e_fazenda(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    alvo = _revisao_consultavel(requisicao, estudo, numero)
    exigir(requisicao, 'tornar_revisao_vigente', fazenda, nao_encontrado=True)
    titulo = f'Recusar a revisão {alvo.numero}?' if recusar else f'Tornar a revisão {alvo.numero} vigente?'
    botao = 'Recusar' if recusar else 'Tornar vigente'
    ajuda = ('O motivo da recusa fica registrado com a pessoa e a data.' if recusar
             else 'A pessoa, a data e a justificativa ficam registradas na revisão.')
    campos = [campo('justificativa', 'Justificativa', requisicao.POST.get('justificativa', '') if requisicao.method == 'POST' else '',
                    tipo='textarea', obrigatorio=True, ajuda=ajuda)]
    cancelar = _url_revisao(empresa, fazenda, estudo, alvo)
    with com_permissao(requisicao.user, 'ver'):
        conferencia = _conferencia_do_formulario(alvo)
        # Hash das regras que o formulário mostra (ALTO-2): a aprovação só passa se a entrada ainda for esta no POST.
        entrada_atual = hash_da_entrada_atual(requisicao.user, alvo) or ''
    if requisicao.method == 'GET':
        return formulario(requisicao, titulo, campos, botao, cancelar, escondidos=_escondidos(alvo.edicao, entrada_atual),
                          subtitulo=f'{estudo.nome} · {fazenda.nome}', empresa=empresa, fazenda=fazenda,
                          historico=conferencia)
    justificativa = requisicao.POST.get('justificativa', '')
    edicao_vista = _edicao_vista(requisicao)
    entrada_vista = requisicao.POST.get('entrada_hash', '')  # ausente vira '': a aprovação exige a entrada vista (fail-closed)
    try:
        if recusar:
            recusar_revisao(requisicao.user, alvo, justificativa, edicao_vista)
        else:
            tornar_vigente(requisicao.user, alvo, justificativa, edicao_vista, entrada_hash_vista=entrada_vista)
    except PermissionDenied:
        raise Http404 from None
    except RecusaRevisao as erro:
        releitura = _resposta_de_releitura(empresa, fazenda, estudo, alvo, erro, edicao_vista)
        if releitura is not None:
            return releitura
        return formulario(requisicao, titulo, campos, botao, cancelar, erro=_texto_da_recusa(erro),
                          escondidos=_escondidos(edicao_vista, entrada_vista), subtitulo=f'{estudo.nome} · {fazenda.nome}',
                          empresa=empresa, fazenda=fazenda, codigo_http=400, historico=conferencia)
    return redirect(cancelar + '?feito=revisao_decidida')


def _escondidos(edicao, entrada_hash):
    """Campos ocultos da decisão: a edição vista e o hash das regras vistas (`entrada_hash_vista` de `tornar_vigente`)."""
    return {'edicao': edicao, 'entrada_hash': entrada_hash}


@pagina('tornar_revisao_vigente')
def tornar_vigente_pagina(requisicao, empresa_id, fazenda_id, estudo_id, numero):
    return _decisao(requisicao, empresa_id, fazenda_id, estudo_id, numero, recusar=False)


@pagina('tornar_revisao_vigente')
def recusar_pagina(requisicao, empresa_id, fazenda_id, estudo_id, numero):
    return _decisao(requisicao, empresa_id, fazenda_id, estudo_id, numero, recusar=True)


@pagina('conferir_revisao_enviada')
def conferir(requisicao, empresa_id, fazenda_id, estudo_id, numero):
    empresa, fazenda = _empresa_e_fazenda(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    alvo = _revisao_consultavel(requisicao, estudo, numero)
    exigir(requisicao, 'conferir_revisao_enviada', fazenda, nao_encontrado=True)
    titulo = f'Conferir a revisão {alvo.numero}?'
    campos = [campo('observacao', 'Observação da conferência', requisicao.POST.get('observacao', '') if requisicao.method == 'POST' else '',
                    tipo='textarea', ajuda='Opcional. A conferência não bloqueia a aprovação.')]
    cancelar = _url_revisao(empresa, fazenda, estudo, alvo)
    if requisicao.method == 'GET':
        return formulario(requisicao, titulo, campos, 'Conferir', cancelar, escondidos={'edicao': alvo.edicao},
                          subtitulo=f'{estudo.nome} · {fazenda.nome}', empresa=empresa, fazenda=fazenda)
    edicao_vista = _edicao_vista(requisicao)
    try:
        conferir_revisao(requisicao.user, alvo, requisicao.POST.get('observacao', ''), edicao_vista)
    except PermissionDenied:
        raise Http404 from None
    except RecusaRevisao as erro:
        releitura = _resposta_de_releitura(empresa, fazenda, estudo, alvo, erro, edicao_vista)
        if releitura is not None:
            return releitura
        return formulario(requisicao, titulo, campos, 'Conferir', cancelar, erro=_texto_da_recusa(erro),
                          escondidos={'edicao': edicao_vista}, subtitulo=f'{estudo.nome} · {fazenda.nome}',
                          empresa=empresa, fazenda=fazenda, codigo_http=400)
    return redirect(cancelar + '?feito=revisao_conferida')


@pagina('publicar_camada')
def editar(requisicao, empresa_id, fazenda_id, estudo_id, numero):
    empresa, fazenda = _empresa_e_fazenda(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    alvo = _revisao_consultavel(requisicao, estudo, numero)
    exigir(requisicao, 'publicar_camada', fazenda, nao_encontrado=True)
    campos = [
        campo('resumo', 'Resumo da mudança', requisicao.POST.get('resumo', alvo.resumo_mudanca) if requisicao.method == 'POST' else alvo.resumo_mudanca, tipo='textarea'),
        campo('motivacao', 'Motivação', requisicao.POST.get('motivacao', alvo.motivacao) if requisicao.method == 'POST' else alvo.motivacao, tipo='textarea'),
        campo('referencia', 'Referência da autorização', requisicao.POST.get('referencia', alvo.referencia_autorizacao) if requisicao.method == 'POST' else alvo.referencia_autorizacao, tipo='textarea'),
    ]
    cancelar = _url_revisao(empresa, fazenda, estudo, alvo)
    titulo = f'Editar a revisão {alvo.numero}'
    if requisicao.method == 'GET':
        return formulario(requisicao, titulo, campos, 'Salvar revisão', cancelar, escondidos={'edicao': alvo.edicao},
                          subtitulo=f'{estudo.nome} · {fazenda.nome}', empresa=empresa, fazenda=fazenda)
    edicao_vista = _edicao_vista(requisicao)
    try:
        editar_revisao(requisicao.user, alvo, requisicao.POST.get('resumo', ''), requisicao.POST.get('motivacao', ''),
                       requisicao.POST.get('referencia', ''), edicao_vista)
    except PermissionDenied:
        raise Http404 from None
    except RecusaRevisao as erro:
        releitura = _resposta_de_releitura(empresa, fazenda, estudo, alvo, erro, edicao_vista)
        if releitura is not None:
            return releitura
        return formulario(requisicao, titulo, campos, 'Salvar revisão', cancelar, erro=_texto_da_recusa(erro),
                          escondidos={'edicao': edicao_vista}, subtitulo=f'{estudo.nome} · {fazenda.nome}',
                          empresa=empresa, fazenda=fazenda, codigo_http=400)
    return redirect(cancelar + '?feito=revisao_editada')


@pagina('publicar_camada')
def nova(requisicao, empresa_id, fazenda_id, estudo_id, numero):
    empresa, fazenda = _empresa_e_fazenda(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    alvo = _revisao_consultavel(requisicao, estudo, numero)
    exigir(requisicao, 'publicar_camada', fazenda, nao_encontrado=True)
    cancelar = _url_revisao(empresa, fazenda, estudo, alvo)
    titulo = f'Nova revisão a partir da revisão {alvo.numero}?'
    if requisicao.method == 'GET':
        return confirmacao(requisicao, cancelar, titulo=titulo,
                           texto='Os itens desta revisão são copiados para uma revisão em análise. Nada é reescrito.',
                           efeitos=[], botao='Abrir nova revisão', empresa=empresa, fazenda=fazenda)
    try:
        nova = nova_a_partir_de(requisicao.user, alvo)
    except PermissionDenied:
        raise Http404 from None
    except RecusaRevisao as erro:
        resposta = confirmacao(requisicao, cancelar, titulo=titulo, texto='', erro=_texto_da_recusa(erro), efeitos=[],
                               botao='Tentar de novo', empresa=empresa, fazenda=fazenda)
        resposta.status_code = 400
        return resposta
    return redirect(_url_revisao(empresa, fazenda, estudo, nova) + '?feito=revisao_aberta')


def _opcoes_de_vinculo(estudo):
    esperadas = CamadaEsperada.objects.filter(
        empresa_id=estudo.empresa_id, tema=estudo.tema, arquivada_em__isnull=True,
    ).order_by('ordem_cadastro', 'pk')
    return [{'valor': '', 'rotulo': 'Manter camada esperada'}, {'valor': 'nenhuma', 'rotulo': 'Não prevista'},
            *({'valor': esperada.pk, 'rotulo': f'{esperada.sigla} · {esperada.nome}'} for esperada in esperadas)]


def _opcoes_de_cultura(pessoa, item):
    # 017 R34: coluna restrita que a pessoa não lê não entra como opção de cultura.
    atributos = sorted(atributos_visiveis(pessoa, item.versao), key=lambda atributo: atributo.nome)
    return [{'valor': '', 'rotulo': 'Manter coluna de cultura'}, {'valor': SEM_CULTURA, 'rotulo': 'Sem coluna de cultura'},
            *({'valor': f'{PREFIXO_ATRIBUTO_CULTURA}{atributo.nome}', 'rotulo': atributo.nome} for atributo in atributos)]


@pagina('publicar_camada')
def item_editar(requisicao, empresa_id, fazenda_id, estudo_id, numero, item_id):
    empresa, fazenda = _empresa_e_fazenda(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    alvo = _revisao_consultavel(requisicao, estudo, numero)
    exigir(requisicao, 'publicar_camada', fazenda, nao_encontrado=True)
    # A leitura do item, das camadas esperadas e dos atributos passa pela RLS com a ação da escrita: no papel `app` do
    # produção, sem o contexto, o item sumiria (404) e os selects nasceriam vazios.
    with com_permissao(requisicao.user, 'publicar_camada'):
        return _montar_item_editar(requisicao, empresa, fazenda, estudo, alvo, item_id)


def _valor_enviado(requisicao, chave):
    return requisicao.POST.get(chave, '') if requisicao.method == 'POST' else ''


def _campos_do_item_editar(requisicao, estudo, item):
    campos = [
        campo('camada_esperada_id', 'Camada esperada', _valor_enviado(requisicao, 'camada_esperada_id'),
              tipo='select', opcoes=_opcoes_de_vinculo(estudo)),
        campo('limite', 'Limite da fazenda', _valor_enviado(requisicao, 'limite'),
              tipo='select', opcoes=[
                  {'valor': '', 'rotulo': 'Manter limite'}, {'valor': 'nao', 'rotulo': 'Sem limite'},
                  {'valor': 'sim', 'rotulo': 'Marcar como limite'},
              ], ajuda='Só vale para camada de polígono.'),
        campo('coluna_cultura', 'Coluna de cultura', _valor_enviado(requisicao, 'coluna_cultura'),
              tipo='select', opcoes=_opcoes_de_cultura(requisicao.user, item), ajuda='Só vale no item que é a divisão.'),
    ]
    if item.coluna_no:
        campos.append(campo(
            'retirar_divisao', 'Divisão da fazenda', _valor_enviado(requisicao, 'retirar_divisao'),
            tipo='select', opcoes=[{'valor': '', 'rotulo': 'Manter divisão'}, {'valor': 'sim', 'rotulo': 'Retirar divisão'}],
            ajuda='A divisão entra só pelo envio; aqui ela só pode ser retirada.',
        ))
    return campos


def _vinculo_marca(requisicao, estudo):
    vinculo = requisicao.POST.get('camada_esperada_id', '')
    if vinculo == '':
        return AUSENTE, False
    if vinculo == 'nenhuma':
        return None, False
    try:
        vinculo_id = int(vinculo)
    except (TypeError, ValueError):
        vinculo_id = None
    marca = (CamadaEsperada.objects.filter(pk=vinculo_id, empresa_id=estudo.empresa_id).first()
             if vinculo_id is not None else None)
    return marca, marca is None


def _marca_de_limite(requisicao):
    limite = requisicao.POST.get('limite', '')
    return AUSENTE if limite == '' else limite == 'sim'


def _marca_de_cultura(requisicao):
    cultura = requisicao.POST.get('coluna_cultura', '')
    if cultura == '':
        return AUSENTE
    if cultura == SEM_CULTURA:
        return None
    if cultura.startswith(PREFIXO_ATRIBUTO_CULTURA):
        return cultura[len(PREFIXO_ATRIBUTO_CULTURA):]
    return cultura


def _montar_item_editar(requisicao, empresa, fazenda, estudo, alvo, item_id):
    item = _item_da_revisao(alvo, item_id)
    campos = _campos_do_item_editar(requisicao, estudo, item)
    cancelar = _url_revisao(empresa, fazenda, estudo, alvo)
    titulo = f'Editar {item.camada.nome} na revisão {alvo.numero}'
    if requisicao.method == 'GET':
        return formulario(requisicao, titulo, campos, BOTAO_SALVAR_ITEM, cancelar, escondidos={'edicao': alvo.edicao},
                          subtitulo=f'{estudo.nome} · {fazenda.nome}', empresa=empresa, fazenda=fazenda)
    edicao_vista = _edicao_vista(requisicao)
    vinculo_marca, vinculo_invalido = _vinculo_marca(requisicao, estudo)
    if vinculo_invalido:
        return formulario(requisicao, titulo, campos, BOTAO_SALVAR_ITEM, cancelar,
                          erro='Camada esperada não encontrada.', escondidos={'edicao': edicao_vista},
                          subtitulo=f'{estudo.nome} · {fazenda.nome}', empresa=empresa, fazenda=fazenda, codigo_http=400)
    try:
        editar_item(requisicao.user, alvo, item, edicao_vista, vinculo=vinculo_marca, limite=_marca_de_limite(requisicao),
                    coluna_cultura=_marca_de_cultura(requisicao),
                    retirar_divisao=requisicao.POST.get('retirar_divisao', '') == 'sim')
    except PermissionDenied:
        raise Http404 from None
    except RecusaRevisao as erro:
        releitura = _resposta_de_releitura(empresa, fazenda, estudo, alvo, erro, edicao_vista)
        if releitura is not None:
            return releitura
        return formulario(requisicao, titulo, campos, BOTAO_SALVAR_ITEM, cancelar, erro=_texto_da_recusa(erro),
                          escondidos={'edicao': edicao_vista}, subtitulo=f'{estudo.nome} · {fazenda.nome}',
                          empresa=empresa, fazenda=fazenda, codigo_http=400)
    return redirect(cancelar + '?feito=item_editado')


@pagina('publicar_camada')
def item_retirar(requisicao, empresa_id, fazenda_id, estudo_id, numero, item_id):
    empresa, fazenda = _empresa_e_fazenda(requisicao, empresa_id, fazenda_id)
    estudo = _estudo(requisicao, fazenda, estudo_id)
    alvo = _revisao_consultavel(requisicao, estudo, numero)
    exigir(requisicao, 'publicar_camada', fazenda, nao_encontrado=True)
    # Mesma RLS da edição do item: sem o contexto, o papel `app` não acha o item e a rota cairia em 404.
    with com_permissao(requisicao.user, 'publicar_camada'):
        return _montar_item_retirar(requisicao, empresa, fazenda, estudo, alvo, item_id)


def _montar_item_retirar(requisicao, empresa, fazenda, estudo, alvo, item_id):
    item = _item_da_revisao(alvo, item_id)
    cancelar = _url_revisao(empresa, fazenda, estudo, alvo)
    titulo = f'Retirar a camada {item.camada.nome}?'
    if requisicao.method == 'GET':
        return confirmacao(requisicao, cancelar, titulo=titulo,
                           texto='A camada sai desta revisão em análise; a versão e o arquivo continuam guardados.',
                           efeitos=[], botao='Retirar camada', perigo=True, escondidos={'edicao': alvo.edicao},
                           empresa=empresa, fazenda=fazenda)
    edicao_vista = _edicao_vista(requisicao)
    try:
        retirar_item(requisicao.user, alvo, item, edicao_vista)
    except PermissionDenied:
        raise Http404 from None
    except RecusaRevisao as erro:
        releitura = _resposta_de_releitura(empresa, fazenda, estudo, alvo, erro, edicao_vista)
        if releitura is not None:
            return releitura
        resposta = confirmacao(requisicao, cancelar, titulo=titulo, texto='', erro=_texto_da_recusa(erro), efeitos=[],
                               botao='Tentar de novo', perigo=True, escondidos={'edicao': alvo.edicao},
                               empresa=empresa, fazenda=fazenda)
        resposta.status_code = 400
        return resposta
    return redirect(cancelar + '?feito=item_retirado')
