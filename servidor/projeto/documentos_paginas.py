"""Rotas de backend dos anexos de documento (016 R2, R7, R8, R9, R10, R13, R14, R15, R21, R23, R24, R25, R26; T4.1).

Só o backend: as telas e o JS completos ficam na Fase 6. A view pede o alvo e o serviço de `catalogo/documentos.py`
decide a permissão e o estado; alvo fora do escopo ou negado vira 404, igual à de alvo inexistente. As três telas de
leitura (categorias, armazenamento por empresa e tela global da plataforma) usam um molde mínimo, provisório até a
Fase 6. Nenhuma resposta carrega URL da Cloudinary; o download é `302` para a rota local, e a URL assinada só existe no
cabeçalho `Location`, sem log do app."""

import re
from datetime import date

from django.conf import settings
from django.core.exceptions import PermissionDenied
from django.http import Http404, HttpResponse, HttpResponseNotAllowed
from django.shortcuts import redirect
from django.urls import reverse

from catalogo import documentos
from catalogo.armazenamento import AnexosDesligados, FalhaDeArmazenamento
from catalogo.documentos import CotaExcedida, DocumentoRecusado
from catalogo.models import CategoriaDocumento, CotaArmazenamento
from permissao.pode import com_permissao, pode_gerenciar_categoria
from projeto.paginas_autenticadas import campo, confirmacao, formulario, pagina, renderizar_na_casca
from territorio.models import Empresa, Fazenda

MB = 1_000_000  # MB decimal (016 R24); o armazenamento e a auditoria são em bytes
_COTA_MB_MAXIMA = 9_223_372_036_854_775_807 // MB  # `cota_bytes` é BigInteger: acima disto não cabe no campo
_MENSAGEM_COTA_INVALIDA = 'Informe um inteiro positivo em MB, ou deixe vazio para sem limite.'
_MENSAGEM_INDISPONIVEL = 'Não foi possível concluir a operação de anexo agora. Tente de novo.'
_MENSAGEM_SEM_CATEGORIA = 'Escolha a categoria de documento e a categoria de dado.'


def _data_do_post(requisicao, nome):
    valor = requisicao.POST.get(nome, '').strip()
    if not valor:
        return None
    try:
        return date.fromisoformat(valor)
    except ValueError:
        raise DocumentoRecusado('Validade inválida.') from None


def _dias_do_post(valor):
    valor = (valor or '').strip()
    if not valor:
        return None
    if not re.fullmatch(r'[0-9]+', valor):
        raise DocumentoRecusado('Validade usual deve ser inteiro positivo em dias, ou vazia.')
    dias = int(valor)
    if dias < 1:
        raise DocumentoRecusado('Validade usual deve ser inteiro positivo em dias, ou vazia.')
    return dias


def _inteiro_do_post(requisicao, nome):
    valor = requisicao.POST.get(nome, '').strip()
    if not re.fullmatch(r'[0-9]+', valor):
        return None
    return int(valor)


def _cota_do_post(requisicao):
    """MB decimal inteiro positivo; vazio = sem limite (nulo). Zero, negativo, fracionário, texto ou grande demais: 400."""
    valor = requisicao.POST.get('cota_mb', '').strip()
    if not valor:
        return None
    if not re.fullmatch(r'[0-9]+', valor):
        raise DocumentoRecusado(_MENSAGEM_COTA_INVALIDA)
    mb = int(valor)
    if mb < 1 or mb > _COTA_MB_MAXIMA:
        raise DocumentoRecusado(_MENSAGEM_COTA_INVALIDA)
    return mb * MB


def _empresa_gerenciavel(requisicao, empresa_id):
    """Categoria da empresa: só com a função única `pode_gerenciar_categoria` (016 R21); sem ela, 404."""
    with com_permissao(requisicao.user, 'ver', 'gerenciar_categoria_documento'):
        empresa = Empresa.objects.filter(pk=empresa_id).first()
        if empresa is None or not pode_gerenciar_categoria(requisicao.user, empresa_id):
            raise Http404
    return empresa


def _categoria_da_empresa(requisicao, empresa, categoria_id):
    with com_permissao(requisicao.user, 'ver', 'gerenciar_categoria_documento'):
        categoria = CategoriaDocumento.objects.filter(pk=categoria_id, empresa_id=empresa.pk).first()
    if categoria is None:
        raise Http404
    return categoria


# --- Envio (R2, R7, R8, R13, R15) --------------------------------------------------------------------------------------


def _enviar(requisicao, empresa_id, fazenda_id, estudo_id=None, revisao_id=None):
    if requisicao.method != 'POST':
        # O formulário de envio é da Fase 6; a rota é de escrita. O serviço confere o alvo para negar com 404, não 405.
        try:
            documentos.fazenda_com_acao(requisicao.user, empresa_id, fazenda_id, 'subir_documento')
        except PermissionDenied:
            raise Http404 from None
        return HttpResponseNotAllowed(['POST'])
    if not requisicao.POST.get('categoria_documento_id') or not requisicao.POST.get('categoria_dado_id'):
        return HttpResponse(_MENSAGEM_SEM_CATEGORIA, status=400)
    arquivo = requisicao.FILES.get('arquivo')
    if arquivo is None:
        return HttpResponse('Escolha um arquivo para enviar.', status=400)
    if arquivo.size > settings.ANEXO_TAMANHO_MAXIMO_BYTES:
        return HttpResponse('Arquivo acima do limite de anexo.', status=413)
    try:
        fazenda, estudo, revisao, categoria, categoria_dado = documentos.alvos_do_envio(
            requisicao.user, empresa_id, fazenda_id, estudo_id=estudo_id, revisao_id=revisao_id,
            categoria_documento_id=_inteiro_do_post(requisicao, 'categoria_documento_id'),
            categoria_dado_id=_inteiro_do_post(requisicao, 'categoria_dado_id'))
        validade = _data_do_post(requisicao, 'validade_em')
        documentos.enviar_documento(
            requisicao.user, fazenda, arquivo.read(), arquivo.name, categoria, categoria_dado,
            validade_em=validade, estudo=estudo, revisao=revisao)
    except PermissionDenied:
        raise Http404 from None
    except AnexosDesligados as erro:
        return HttpResponse(str(erro), status=503)
    except CotaExcedida as erro:
        return HttpResponse(str(erro), status=409)
    except DocumentoRecusado as erro:
        return HttpResponse(str(erro), status=400)
    except FalhaDeArmazenamento:
        return HttpResponse(_MENSAGEM_INDISPONIVEL, status=503)
    if estudo is not None:
        destino = reverse('estudo', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda.pk, 'estudo_id': estudo.pk})
    else:
        destino = reverse('fazenda', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda.pk})
    return redirect(destino + '?feito=documento_enviado')


@pagina('subir_documento')
def documentos_fazenda(requisicao, empresa_id, fazenda_id):
    return _enviar(requisicao, empresa_id, fazenda_id)


@pagina('subir_documento')
def documentos_estudo(requisicao, empresa_id, fazenda_id, estudo_id):
    return _enviar(requisicao, empresa_id, fazenda_id, estudo_id=estudo_id)


@pagina('subir_documento')
def documentos_revisao(requisicao, empresa_id, fazenda_id, estudo_id, revisao_id):
    return _enviar(requisicao, empresa_id, fazenda_id, estudo_id=estudo_id, revisao_id=revisao_id)


# --- Download, arquivamento, validade e eliminação (R8, R9, R10, R14, R15, R23) ------------------------------------------


@pagina('baixar_documento')
def baixar(requisicao, publico_id):
    try:
        url = documentos.baixar_documento(requisicao.user, publico_id)
    except PermissionDenied:
        raise Http404 from None
    except AnexosDesligados as erro:
        return HttpResponse(str(erro), status=503)
    except FalhaDeArmazenamento:
        return HttpResponse(_MENSAGEM_INDISPONIVEL, status=503)
    resposta = HttpResponse(status=302)
    resposta['Location'] = url  # bearer-secret: não é logada pelo app nem guardada
    return resposta


def _escrita(requisicao, documento, executar):
    """POST com CSRF das ações de documento; GET já passou pela permissão e responde 405 (diálogo é da Fase 6)."""
    if requisicao.method != 'POST':
        return HttpResponseNotAllowed(['POST'])
    try:
        executar(documento)
    except PermissionDenied:
        raise Http404 from None
    except AnexosDesligados as erro:
        return HttpResponse(str(erro), status=503)
    except DocumentoRecusado as erro:
        return HttpResponse(str(erro), status=400)
    except FalhaDeArmazenamento:
        return HttpResponse(_MENSAGEM_INDISPONIVEL, status=503)
    return redirect(reverse('fazenda', kwargs={
        'empresa_id': documento.empresa_id, 'fazenda_id': documento.fazenda_id}) + '?feito=anexo_alterado')


@pagina('subir_documento')
def arquivar(requisicao, publico_id):
    try:
        documento = documentos.documento_para_acao(requisicao.user, publico_id, 'subir_documento')
    except PermissionDenied:
        raise Http404 from None
    return _escrita(requisicao, documento, lambda alvo: documentos.arquivar_documento(requisicao.user, alvo))


@pagina('definir_validade_documento')
def validade(requisicao, publico_id):
    try:
        documento = documentos.documento_para_acao(requisicao.user, publico_id, 'definir_validade_documento')
    except PermissionDenied:
        raise Http404 from None
    if requisicao.method != 'POST':
        return HttpResponseNotAllowed(['POST'])
    try:
        valor = _data_do_post(requisicao, 'validade_em')
    except DocumentoRecusado as erro:
        return HttpResponse(str(erro), status=400)
    return _escrita(requisicao, documento, lambda alvo: documentos.alterar_validade(requisicao.user, alvo, valor))


@pagina('eliminar_documento')
def eliminar(requisicao, publico_id):
    try:
        documento = documentos.documento_para_eliminar(requisicao.user, publico_id)
    except PermissionDenied:
        raise Http404 from None
    if requisicao.method != 'POST':
        return HttpResponseNotAllowed(['POST'])
    justificativa = requisicao.POST.get('justificativa', '')
    try:
        documentos.eliminar_documento(requisicao.user, documento, justificativa)
    except PermissionDenied:
        raise Http404 from None
    except AnexosDesligados as erro:
        return HttpResponse(str(erro), status=503)
    except DocumentoRecusado as erro:
        return HttpResponse(str(erro), status=400)
    except FalhaDeArmazenamento:
        return HttpResponse(_MENSAGEM_INDISPONIVEL, status=503)
    return redirect(reverse('fazenda', kwargs={
        'empresa_id': documento.empresa_id, 'fazenda_id': documento.fazenda_id}) + '?feito=documento_eliminado')


# --- Categorias de documento (R21) -------------------------------------------------------------------------------------


def _contexto_categorias(requisicao, empresa, *, erro=None):
    return {
        'titulo': 'Categorias de documento', 'subtitulo': empresa.nome, 'erro': erro,
        'categorias': documentos.listar_categorias(requisicao.user, empresa),
    }


@pagina('gerenciar_categoria_documento')
def categorias(requisicao, empresa_id):
    empresa = _empresa_gerenciavel(requisicao, empresa_id)
    if requisicao.method == 'POST':
        try:
            documentos.criar_categoria(
                requisicao.user, empresa, requisicao.POST.get('nome', ''),
                _dias_do_post(requisicao.POST.get('validade_usual_dias')))
        except PermissionDenied:
            raise Http404 from None
        except DocumentoRecusado as erro:
            resposta = renderizar_na_casca(
                requisicao, 'documentos_categorias.html', _contexto_categorias(requisicao, empresa, erro=str(erro)),
                empresa=empresa)
            resposta.status_code = 400
            return resposta
        return redirect(reverse('documentos_categorias', kwargs={'empresa_id': empresa.pk}) + '?feito=categoria_criada')
    return renderizar_na_casca(
        requisicao, 'documentos_categorias.html', _contexto_categorias(requisicao, empresa), empresa=empresa)


@pagina('gerenciar_categoria_documento')
def categoria_editar(requisicao, empresa_id, categoria_id):
    empresa = _empresa_gerenciavel(requisicao, empresa_id)
    categoria = _categoria_da_empresa(requisicao, empresa, categoria_id)
    dados = requisicao.POST if requisicao.method == 'POST' else {}
    campos = [
        campo('nome', 'Nome da categoria', dados.get('nome', categoria.nome), obrigatorio=True),
        campo('validade_usual_dias', 'Validade usual em dias', dados.get('validade_usual_dias', categoria.validade_usual_dias or ''),
              ajuda='Vazio = sem validade usual. O documento começa com a data do envio mais estes dias.'),
    ]
    cancelar = reverse('documentos_categorias', kwargs={'empresa_id': empresa.pk})
    titulo = f'Editar {categoria.nome}'
    if requisicao.method != 'POST':
        return formulario(requisicao, titulo, campos, 'Salvar categoria', cancelar,
                          subtitulo=empresa.nome, empresa=empresa)
    try:
        documentos.editar_categoria(
            requisicao.user, categoria, requisicao.POST.get('nome', ''),
            _dias_do_post(requisicao.POST.get('validade_usual_dias')))
    except PermissionDenied:
        raise Http404 from None
    except DocumentoRecusado as erro:
        return formulario(requisicao, titulo, campos, 'Salvar categoria', cancelar,
                          erro=str(erro), subtitulo=empresa.nome, empresa=empresa, codigo_http=400)
    return redirect(cancelar + '?feito=categoria_alterada')


@pagina('gerenciar_categoria_documento')
def categoria_arquivar(requisicao, empresa_id, categoria_id):
    empresa = _empresa_gerenciavel(requisicao, empresa_id)
    categoria = _categoria_da_empresa(requisicao, empresa, categoria_id)
    cancelar = reverse('documentos_categorias', kwargs={'empresa_id': empresa.pk})
    titulo = f'Arquivar {categoria.nome}?'
    if requisicao.method != 'POST':
        return confirmacao(requisicao, cancelar, titulo=titulo, perigo=True,
                           texto='A categoria sai das opções de envio novo. Os documentos antigos continuam lendo a categoria.',
                           efeitos=[], botao='Arquivar categoria', empresa=empresa)
    try:
        documentos.arquivar_categoria(requisicao.user, categoria)
    except PermissionDenied:
        raise Http404 from None
    except DocumentoRecusado as erro:
        resposta = confirmacao(requisicao, cancelar, titulo=titulo, texto='', erro=str(erro), efeitos=[],
                               botao='Tentar de novo', perigo=True, empresa=empresa)
        resposta.status_code = 400
        return resposta
    return redirect(cancelar + '?feito=categoria_arquivada')


# --- Cota de armazenamento e tela global (R24, R25, R26) ------------------------------------------------------------------


def _empresa_para_cota(requisicao, empresa_id):
    """Cota: só Administrador da empresa inteira ou da plataforma, no alvo `Empresa` (R24, decisão 18)."""
    return documentos.empresa_para_cota(requisicao.user, empresa_id)


def _mb_texto(valor_bytes):
    if valor_bytes is None:
        return None
    return f'{valor_bytes / MB:.2f}'.rstrip('0').rstrip('.').replace('.', ',')


def _linhas_de_armazenamento(requisicao, empresa):
    linhas = []
    for fazenda in Fazenda.objects.filter(empresa_id=empresa.pk).order_by('nome', 'pk'):
        uso = documentos.uso_bytes(fazenda)
        cota = CotaArmazenamento.objects.filter(fazenda=fazenda).first()
        cota_bytes = cota.cota_bytes if cota is not None else None
        if cota_bytes is None:
            situacao = 'sem_limite'
        elif uso > cota_bytes:
            situacao = 'acima'
        else:
            situacao = 'ok'
        linhas.append({
            'fazenda': fazenda, 'uso_bytes': uso, 'uso_mb': _mb_texto(uso),
            'cota_bytes': cota_bytes, 'cota_mb': _mb_texto(cota_bytes), 'situacao': situacao,
        })
    return linhas


@pagina('ajustar_cota_armazenamento')
def armazenamento(requisicao, empresa_id):
    try:
        empresa = _empresa_para_cota(requisicao, empresa_id)
    except PermissionDenied:
        raise Http404 from None
    with com_permissao(requisicao.user, 'ajustar_cota_armazenamento'):
        linhas = _linhas_de_armazenamento(requisicao, empresa)
    contexto = {'titulo': 'Armazenamento', 'subtitulo': empresa.nome, 'linhas': linhas}
    return renderizar_na_casca(requisicao, 'armazenamento.html', contexto, empresa=empresa)


@pagina('ajustar_cota_armazenamento')
def armazenamento_fazenda(requisicao, empresa_id, fazenda_id):
    try:
        empresa = _empresa_para_cota(requisicao, empresa_id)
        fazenda = documentos.fazenda_com_acao(
            requisicao.user, empresa_id, fazenda_id, 'ajustar_cota_armazenamento')
    except PermissionDenied:
        raise Http404 from None
    if requisicao.method != 'POST':
        return HttpResponseNotAllowed(['POST'])
    try:
        cota_bytes = _cota_do_post(requisicao)
    except DocumentoRecusado as erro:
        return HttpResponse(str(erro), status=400)
    try:
        documentos.ajustar_cota(requisicao.user, fazenda, cota_bytes)
    except PermissionDenied:
        raise Http404 from None
    except DocumentoRecusado as erro:
        return HttpResponse(str(erro), status=400)
    return redirect(reverse('empresa_armazenamento', kwargs={'empresa_id': empresa.pk}) + '?feito=cota_atualizada')


@pagina('ver_armazenamento_plataforma')
def armazenamento_plataforma(requisicao):
    try:
        resumo = documentos.resumo_da_plataforma(requisicao.user)
    except PermissionDenied:
        raise Http404 from None
    contexto = {'titulo': 'Armazenamento da plataforma', 'resumo': resumo}
    return renderizar_na_casca(requisicao, 'armazenamento_plataforma.html', contexto)
