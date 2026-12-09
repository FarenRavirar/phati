"""Rotas de backend dos anexos de documento (016 R2, R7, R8, R9, R10, R13, R14, R15, R21, R23, R24, R25, R26; T4.1).

As telas estão no inventário `specs/016-anexos-cloudinary/telas.md` (Fase 6). A view pede o alvo e o serviço de
`catalogo/documentos.py` decide a permissão e o estado; alvo fora do escopo ou negado vira 404, igual à de alvo inexistente.
Erros de ação e de download voltam na casca (`renderizar_na_casca`), nunca como texto puro. Nenhuma resposta carrega URL da
Cloudinary; o download é `302` para a rota local, e a URL assinada só existe no
cabeçalho `Location`, sem log do app. Texto de exceção nunca vai à resposta: só constantes fixas (CodeQL).

Envio aceita o campo `chave_envio` (UUID, opcional) no POST: com a mesma chave na mesma fazenda, o reenvio devolve o
mesmo anexo sem linha nova, sem upload e sem cota nova (achado 11). Chave inválida é 400; repetido com o primeiro ainda
`pendente` é 409. O formulário de envio (`anexos_envio.html`) envia `chave_envio` em campo oculto, gerado no servidor a cada
renderização (`_chave_para_formulario`); o botão ocupado de `anexos.js` segue como segunda barreira contra duplo clique."""

import re
import uuid
from datetime import date

from django.conf import settings
from django.core.exceptions import PermissionDenied
from django.http import Http404, HttpResponse
from django.shortcuts import redirect
from django.urls import reverse
from django.utils import timezone

from catalogo import documentos
from catalogo.armazenamento import (
    MENSAGEM_ANEXOS_DESLIGADOS, AnexosDesligados, ArquivoRecusadoPeloArmazenamento, FalhaDeArmazenamento,
)
from catalogo.documentos import CategoriaDesatualizada, CotaExcedida, DocumentoRecusado
from catalogo.link_drive import MENSAGEM_LINK_VAZIO, MENSAGENS_DE_LINK
from catalogo.models import ESTADO_EM_ANALISE, ESTADO_VIGENTE, CategoriaDocumento
from identidade.models import Pessoa
from permissao.pode import com_permissao, pode_gerenciar_categoria, pode_gerenciar_categoria_dado
from projeto.paginas_autenticadas import campo, confirmacao, formulario, pagina, renderizar_na_casca
from territorio.models import Empresa, Fazenda

MB = 1_000_000  # MB decimal (016 R24); o armazenamento e a auditoria são em bytes
_COTA_MB_MAXIMA = 9_223_372_036_854_775_807 // MB  # `cota_bytes` é BigInteger: acima disto não cabe no campo
# Dígitos com teto de tamanho: número grande demais vira entrada inválida, nunca `int()` gigante (500).
_DIGITOS = re.compile(r'\d{1,18}', re.ASCII)  # ASCII: `\d` sem a flag aceitaria dígitos de outros alfabetos
_MENSAGEM_COTA_INVALIDA = 'Informe um inteiro positivo em MB, ou deixe vazio para sem limite.'
_MENSAGEM_INDISPONIVEL = 'Não foi possível concluir a operação de anexo agora. Tente de novo.'
_MENSAGEM_SEM_CATEGORIA = 'Escolha a categoria de documento e a categoria de dado.'
_MENSAGEM_RECUSA_GENERICA = 'Operação recusada. Confira os dados e tente de novo.'
# Só estes textos chegam à resposta: a exceção nunca é repassada (o que não estiver aqui vira o genérico).
_MENSAGEM_CHAVE_INVALIDA = 'Chave de envio inválida.'
_SALVAR_CATEGORIA = 'Salvar categoria'  # rótulo do botão da edição (repetido 3x: Sonar)
_ENVIAR_ANEXO = 'Enviar anexo'  # título e rótulo do envio, em três pontos (repetido 3x: Sonar)
_TEXTOS_DE_RECUSA = {texto: texto for texto in (*documentos.MENSAGENS_DE_RECUSA, _MENSAGEM_COTA_INVALIDA,
                                                _MENSAGEM_CHAVE_INVALIDA)}


def _texto_recusado(erro):
    return _TEXTOS_DE_RECUSA.get(str(erro), _MENSAGEM_RECUSA_GENERICA)


def _codigo_da_recusa(erro):
    """Código HTTP de toda `DocumentoRecusado` deste módulo: 409 para trava ocupada ou envio em andamento (em andamento,
    repetível); 400 só para entrada inválida e as demais recusas. Único ponto de decisão, usado por todos os handlers."""
    texto = str(erro)
    if texto in documentos.MENSAGENS_DE_TRAVA_OCUPADA or texto == documentos.MENSAGEM_ENVIO_EM_ANDAMENTO:
        return 409
    return 400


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
    if not _DIGITOS.fullmatch(valor):
        raise DocumentoRecusado('Validade usual deve ser inteiro positivo em dias, ou vazia.')
    dias = int(valor)
    if dias < 1:
        raise DocumentoRecusado('Validade usual deve ser inteiro positivo em dias, ou vazia.')
    return dias


def _chave_do_post(requisicao):
    """UUID da chave de envio; vazio = sem idempotência. Texto que não é UUID é 400 com mensagem fixa."""
    valor = requisicao.POST.get('chave_envio', '').strip()
    if not valor:
        return None
    try:
        return uuid.UUID(valor)
    except ValueError:
        raise DocumentoRecusado(_MENSAGEM_CHAVE_INVALIDA) from None


def _chave_para_formulario(requisicao):
    """Chave do campo oculto: a do POST se for UUID válido (o erro de validação mantém a mesma chave); senão uma nova.
    Gerada no servidor a cada renderização do formulário (plan §Idempotência; Stripe, Idempotency-Key)."""
    try:
        return str(uuid.UUID(requisicao.POST.get('chave_envio', '').strip()))
    except ValueError:
        return str(uuid.uuid4())


def _inteiro_do_post(requisicao, nome):
    valor = requisicao.POST.get(nome, '').strip()
    if not _DIGITOS.fullmatch(valor):
        return None
    return int(valor)


def _cota_do_post(requisicao):
    """MB decimal inteiro positivo; vazio = sem limite (nulo). Zero, negativo, fracionário, texto ou grande demais: 400."""
    valor = requisicao.POST.get('cota_mb', '').strip()
    if not valor:
        return None
    if not _DIGITOS.fullmatch(valor):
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


def _alvos_ou_404(requisicao, empresa_id, fazenda_id, estudo_id, revisao_id, **categorias):
    """Alvos do envio sob `subir_documento`; qualquer negado ou inválido vira 404 (016 R7), nunca 405 nem 400."""
    try:
        return documentos.alvos_do_envio(
            requisicao.user, empresa_id, fazenda_id, estudo_id=estudo_id, revisao_id=revisao_id, **categorias)
    except PermissionDenied:
        raise Http404 from None


# Recusas do próprio arquivo (conteúdo, formato, tamanho descompactado): vão no campo do arquivo, não no aviso geral.
_RECUSAS_DO_ARQUIVO = frozenset({
    'Arquivo vazio.', 'HTML e SVG não são aceitos como anexo.', 'Arquivo com entradas demais.',
    'Arquivo com macro, objeto incorporado ou embeddings.', 'Arquivo com macro habilitada.',
    'Arquivo com construção perigosa.', 'Arquivo com DTD ou entidade não aceito.', 'Arquivo com relação externa.',
    'Arquivo com nome de entrada duplicado.', 'Método de compressão não aceito.',
    'Arquivo descompactado grande demais.', 'Extensão não corresponde ao conteúdo do arquivo.',
    'Formato de arquivo não aceito.',
})
_MENSAGEM_FORMATO = 'Formato ou conteúdo não aceito. Envie PDF, JPG, PNG, DOCX ou XLSX.'  # proposta do agente (telas §3)
_MENSAGEM_SEM_ARQUIVO = 'Escolha um arquivo para enviar.'
_MENSAGEM_ACIMA_DO_LIMITE = 'Arquivo acima do limite de anexo.'  # texto já no código (R3)
_MENSAGEM_ARQUIVO_E_LINK = 'Envie um arquivo ou um link do Google Drive, não os dois.'  # proposta do agente (R29, telas §3)


def _recusa_de_documento(erro):
    """Recusa de regra (`DocumentoRecusado`) para o formulário: `(código, texto, onde)` como em `_gravar_envio`."""
    texto = str(erro)
    if _codigo_da_recusa(erro) == 409:
        return 409, _texto_recusado(erro), None
    if texto == documentos.MENSAGEM_VALIDADE_INVALIDA:
        return 400, _texto_recusado(erro), 'validade'
    if texto in MENSAGENS_DE_LINK:  # R30: o erro do link fica no campo do link, não no aviso geral
        return 400, _texto_recusado(erro), 'link'
    if texto == documentos.MENSAGEM_LINK_NOME:
        return 400, _texto_recusado(erro), 'nome'
    if texto in _RECUSAS_DO_ARQUIVO:
        return 400, _MENSAGEM_FORMATO, 'arquivo'
    return 400, _texto_recusado(erro), None


def _gravar_envio(requisicao, fazenda, arquivo, categoria, categoria_dado, estudo, revisao, link=None, nome_link=None):
    """Grava o envio: arquivo (`arquivo`) ou link do Drive (`link` e `nome_link`, R29). Devolve `None` quando gravou, ou
    `(código HTTP, texto, onde)` da recusa; `onde` é `arquivo`, `validade`, `link` e `nome` (vão ao campo do formulário),
    `desligado` (vai à página de erro da casca, telas §1) ou `None` (aviso da casca)."""
    try:
        validade = _data_do_post(requisicao, 'validade_em')
        chave = _chave_do_post(requisicao)
        if link is None:
            documentos.enviar_documento(
                requisicao.user, fazenda, arquivo.read(), arquivo.name, categoria, categoria_dado,
                validade_em=validade, estudo=estudo, revisao=revisao, chave_envio=chave)
        else:  # link não usa o armazenamento: não há `AnexosDesligados` nesse ramo
            documentos.enviar_link(
                requisicao.user, fazenda, link, nome_link, categoria, categoria_dado,
                validade_em=validade, estudo=estudo, revisao=revisao, chave_envio=chave)
    except PermissionDenied:
        raise Http404 from None
    except AnexosDesligados:
        return 503, MENSAGEM_ANEXOS_DESLIGADOS, 'desligado'
    except CotaExcedida as erro:
        return 409, erro.mensagem, None  # texto de R25 montado pelo serviço, com uso e cota
    except DocumentoRecusado as erro:
        return _recusa_de_documento(erro)
    except ArquivoRecusadoPeloArmazenamento:  # provedor recusou o conteúdo: 400 no campo do arquivo, não 503
        return 400, _MENSAGEM_FORMATO, 'arquivo'
    except FalhaDeArmazenamento:
        return 503, _MENSAGEM_INDISPONIVEL, None
    return None


def _destino_do_envio(empresa_id, fazenda, estudo, revisao=None):
    """Volta à página de onde veio o envio: a revisão, o estudo ou a fazenda."""
    if revisao is not None:
        return reverse('estudo_revisao', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda.pk,
                                                 'estudo_id': estudo.pk, 'numero': revisao.numero})
    if estudo is not None:
        return reverse('estudo', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda.pk, 'estudo_id': estudo.pk})
    return reverse('fazenda', kwargs={'empresa_id': empresa_id, 'fazenda_id': fazenda.pk})


def _sugerida(categoria):
    """Validade usual do envio em ISO, a mesma conta que o servidor impõe (`validade_sugerida`); '' quando não há."""
    try:
        valor = documentos.validade_sugerida(categoria)
    except DocumentoRecusado:
        return ''
    return valor.isoformat() if valor else ''


def _validade_do_post(requisicao):
    """Validade digitada no POST para reapresentar o erro: ISO válido, vazio ou '' (inválido não volta ao campo)."""
    try:
        valor = _data_do_post(requisicao, 'validade_em')
    except DocumentoRecusado:
        return ''
    return valor.isoformat() if valor else ''


def _opcoes(itens, atributos=None):
    """Opções do select. `atributos(item)` põe `data-*` na `<option>` (o JS só reflete o que o servidor calculou)."""
    return [{'valor': item.pk, 'rotulo': item.nome, 'data': atributos(item) if atributos else {}} for item in itens]


def _pagina_do_envio(requisicao, fazenda, estudo, revisao=None, *, categoria=None, categoria_dado=None, erro=None,
                     erro_arquivo=None, erro_validade=None, erro_link=None, erro_nome=None, codigo_http=200):
    """Formulário de envio na casca (telas §3). Erro volta aqui, com o código HTTP da recusa, nunca como texto puro.
    Reapresentação (POST) mantém as categorias escolhidas e a validade digitada; o GET traz os defaults."""
    pessoa = requisicao.user
    documentos_ativas, dados = documentos.categorias_para_envio(pessoa, fazenda)
    # shortcut: no GET nenhuma categoria de dado está escolhida, então a trava segue a primeira opção; o JS corrige ao trocar
    # o select, e o envio recalcula com a categoria escolhida (`_validade_do_envio`). Sem categoria de dado, não há envio.
    referencia = categoria_dado or (dados[0] if dados else None)
    pode_definir = documentos.pode_definir_validade(pessoa, fazenda, referencia)
    documento_atual = categoria or (documentos_ativas[0] if documentos_ativas else None)
    sugerida = _sugerida(documento_atual) if documento_atual is not None else ''
    valor_validade = _validade_do_post(requisicao) if requisicao.method == 'POST' and pode_definir else sugerida
    contexto = {
        'titulo': _ENVIAR_ANEXO, 'subtitulo': fazenda.nome, 'desligado': not documentos.anexos_ligados(),
        'erro': erro, 'erro_arquivo': erro_arquivo, 'erro_validade': erro_validade,
        'erro_link': erro_link, 'erro_nome': erro_nome,
        # Reapresentação do link e do nome digitados (o arquivo não volta: o navegador não reenvia arquivo sozinho).
        'valor_link': requisicao.POST.get('link', ''), 'valor_nome': requisicao.POST.get('nome_exibicao', ''),
        'cancelar': _destino_do_envio(fazenda.empresa_id, fazenda, estudo, revisao),
        'chave_envio': _chave_para_formulario(requisicao),
        'opcoes_documento': _opcoes(documentos_ativas, lambda item: {'validade-sugerida': _sugerida(item)}),
        'opcoes_dado': _opcoes(dados, lambda item: {
            'pode-definir-validade': '1' if documentos.pode_definir_validade(pessoa, fazenda, item) else ''}),
        'valor_categoria_documento': categoria.pk if categoria is not None else '',
        'valor_categoria_dado': categoria_dado.pk if categoria_dado is not None else '',
        'pode_definir_validade': pode_definir, 'validade_travada': not pode_definir, 'validade_valor': valor_validade,
        'ajuda_validade': ('Vazio = não informado.' if pode_definir
                           else 'Definida pela categoria. Só quem define a validade pode mudar.'),  # proposta do agente
    }
    resposta = renderizar_na_casca(requisicao, 'anexos_envio.html', contexto, empresa=fazenda.empresa, fazenda=fazenda,
                                   estudo=estudo)
    resposta.status_code = codigo_http
    return resposta


def _erro_no_envio(requisicao, fazenda, mensagem, codigo_http):
    """Envio recusado com armazenamento desligado: 503 na casca, na página de erro de anexo (telas §1), com o link de volta à
    fazenda. Nada é gravado; o formulário não volta, para não sugerir um envio que não acontece."""
    contexto = {'titulo': _ENVIAR_ANEXO, 'subtitulo': fazenda.nome, 'erro': mensagem,
                'cancelar': reverse('fazenda', kwargs={'empresa_id': fazenda.empresa_id, 'fazenda_id': fazenda.pk})}
    resposta = renderizar_na_casca(requisicao, 'anexos_erro.html', contexto, empresa=fazenda.empresa, fazenda=fazenda)
    resposta.status_code = codigo_http
    return resposta


def _campo_da_fonte_recusada(arquivo, link, ligado=True):
    """Arquivo ou link, exatamente um (R29). Devolve o campo do formulário com o texto da recusa, ou None se está certo.
    Com o armazenamento desligado o campo do arquivo não aparece (telas §3): o erro vai ao campo do link, que pede o link."""
    if arquivo is not None and link != '':
        return {'erro': _MENSAGEM_ARQUIVO_E_LINK}
    if arquivo is None and link == '':
        if not ligado:
            return {'erro_link': MENSAGEM_LINK_VAZIO}
        return {'erro_arquivo': _MENSAGEM_SEM_ARQUIVO}
    return None


def _resposta_da_recusa(requisicao, fazenda, estudo, revisao, escolhas, recusa):
    """Recusa de `_gravar_envio` na tela: página de erro da casca (armazenamento desligado) ou o formulário com o texto no campo."""
    codigo, texto, onde = recusa
    if onde == 'desligado':
        return _erro_no_envio(requisicao, fazenda, texto, codigo)
    return _pagina_do_envio(
        requisicao, fazenda, estudo, revisao, **escolhas,
        erro=texto if onde is None else None,
        erro_arquivo=texto if onde == 'arquivo' else None,
        erro_validade=texto if onde == 'validade' else None,
        erro_link=texto if onde == 'link' else None,
        erro_nome=texto if onde == 'nome' else None,
        codigo_http=codigo)


def _enviar(requisicao, empresa_id, fazenda_id, estudo_id=None, revisao_id=None):
    # Alvo e categorias vêm antes de campo, arquivo, tamanho e armazenamento (016 R7): sem acesso, 404 sempre. O GET
    # confere o alvo inteiro (fazenda, estudo e revisão) antes de mostrar o formulário.
    if requisicao.method != 'POST':
        fazenda, estudo, revisao, _, _ = _alvos_ou_404(requisicao, empresa_id, fazenda_id, estudo_id, revisao_id)
        return _pagina_do_envio(requisicao, fazenda, estudo, revisao)
    fazenda, estudo, revisao, categoria, categoria_dado = _alvos_ou_404(
        requisicao, empresa_id, fazenda_id, estudo_id, revisao_id,
        categoria_documento_id=_inteiro_do_post(requisicao, 'categoria_documento_id'),
        categoria_dado_id=_inteiro_do_post(requisicao, 'categoria_dado_id'))
    escolhas = {'categoria': categoria, 'categoria_dado': categoria_dado}  # reapresentação mantém o que a pessoa escolheu
    if categoria is None or categoria_dado is None:
        return _pagina_do_envio(requisicao, fazenda, estudo, revisao, **escolhas, erro=_MENSAGEM_SEM_CATEGORIA, codigo_http=400)
    arquivo = requisicao.FILES.get('arquivo')
    # Link do Drive é alternativa ao arquivo (R29): exatamente um dos dois. Valor vazio = campo não enviado; espaço não é
    # vazio, então `   ` chega ao validador de link e é recusado (R30, sem `strip`).
    link = requisicao.POST.get('link', '')
    campo_da_fonte = _campo_da_fonte_recusada(arquivo, link, documentos.anexos_ligados())
    if campo_da_fonte is not None:
        return _pagina_do_envio(requisicao, fazenda, estudo, revisao, **escolhas, codigo_http=400, **campo_da_fonte)
    if arquivo is None:
        recusa = _gravar_envio(requisicao, fazenda, None, categoria, categoria_dado, estudo, revisao, link=link,
                               nome_link=requisicao.POST.get('nome_exibicao', ''))
    else:
        if arquivo.size > settings.ANEXO_TAMANHO_MAXIMO_BYTES:
            return _pagina_do_envio(requisicao, fazenda, estudo, revisao, **escolhas, erro=_MENSAGEM_ACIMA_DO_LIMITE,
                                    codigo_http=413)
        recusa = _gravar_envio(requisicao, fazenda, arquivo, categoria, categoria_dado, estudo, revisao)
    if recusa is not None:
        return _resposta_da_recusa(requisicao, fazenda, estudo, revisao, escolhas, recusa)
    return redirect(_destino_do_envio(empresa_id, fazenda, estudo, revisao) + '?feito=documento_enviado')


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
    except AnexosDesligados:
        return _erro_no_download(requisicao, publico_id, MENSAGEM_ANEXOS_DESLIGADOS)
    except FalhaDeArmazenamento:
        return _erro_no_download(requisicao, publico_id, _MENSAGEM_INDISPONIVEL)
    resposta = HttpResponse(status=302)
    resposta['Location'] = url  # bearer-secret: não é logada pelo app nem guardada
    return resposta


def _erro_no_download(requisicao, publico_id, mensagem):
    """503 do download renderizado na casca (telas §7 e §0), com o texto fixo e o link de volta à fazenda. A permissão já passou
    em `baixar_documento`; a leitura aqui só traz a fazenda para a casca."""
    try:
        documento = documentos.documento_para_leitura(requisicao.user, publico_id)
    except PermissionDenied:  # a 2ª leitura pode negar (permissão revogada entre as duas): 404, como a 1ª
        raise Http404 from None
    contexto = {'titulo': 'Baixar anexo', 'subtitulo': documento.fazenda.nome, 'erro': mensagem,
                'cancelar': _destino_da_fazenda(documento)}
    resposta = renderizar_na_casca(requisicao, 'anexos_erro.html', contexto, empresa=documento.empresa, fazenda=documento.fazenda)
    resposta.status_code = 503
    return resposta


# `?feito=<chave>` lido na página de destino (telas §0): chave desconhecida não mostra aviso.
_FEITOS = {
    'documento_enviado': 'Anexo enviado.',
    'anexo_arquivado': 'Anexo arquivado.',
    'anexo_desarquivado': 'Anexo desarquivado.',
    'validade_salva': 'Validade salva.',
    'documento_eliminado': 'Anexo eliminado.',
    'cota_atualizada': 'Cota de armazenamento atualizada.',  # R25
    # Categorias: textos propostos pelo agente (telas §8), a aprovar com os demais textos de sucesso (Pendências 1).
    'categoria_criada': 'Categoria criada.',
    'categoria_alterada': 'Categoria salva.',
    'categoria_arquivada': 'Categoria arquivada.',
    'categoria_desarquivada': 'Categoria desarquivada.',
}
_TEXTO_JUSTIFICATIVA = 'Informe a justificativa para eliminar.'  # proposta do agente (telas §6)
_TEXTO_ELIMINAR = ('Eliminar é definitivo: o arquivo sai do armazenamento e não volta. '
                   'A linha fica como eliminada, sem nome nem link.')  # proposta do agente (telas §6)
# Link (R32, E30): não há arquivo no phati; o Drive não é tocado. Texto proposto do agente (telas §6, Pendências 7).
_TEXTO_ELIMINAR_LINK = ('Eliminar o registro do link: o arquivo no Google Drive não é apagado pelo phati. '
                        'A linha fica como eliminada, sem nome nem link.')


def aviso_do_feito(requisicao):
    """Texto do `?feito=` da página de destino, ou `None` quando a chave não é conhecida."""
    return _FEITOS.get(requisicao.GET.get('feito', ''))


def _destino_da_fazenda(documento):
    return reverse('fazenda', kwargs={'empresa_id': documento.empresa_id, 'fazenda_id': documento.fazenda_id})


def _confirmacao_da_acao(requisicao, documento, *, titulo, texto, botao, perigo, erro=None, codigo_http=200):
    """Confirmação GET de uma ação de documento (telas §5), também usada para o erro do POST, na casca."""
    return confirmacao(requisicao, _destino_da_fazenda(documento), titulo=titulo, texto=texto, efeitos=[], botao=botao,
                       perigo=perigo, erro=erro, codigo_http=codigo_http,
                       empresa=documento.empresa, fazenda=documento.fazenda)


def _executar_acao(documento, executar, *, feito, falha):
    """POST de uma ação de documento: sucesso volta à fazenda com `?feito=`; erro vai a `falha(texto, código)`, na casca."""
    try:
        executar(documento)
    except PermissionDenied:
        raise Http404 from None
    except AnexosDesligados:
        return falha(MENSAGEM_ANEXOS_DESLIGADOS, 503)
    except CotaExcedida as erro:
        return falha(erro.mensagem, 409)  # texto montado pelo serviço (R25), sem exceção externa
    except DocumentoRecusado as erro:
        return falha(_texto_recusado(erro), _codigo_da_recusa(erro))
    except FalhaDeArmazenamento:
        return falha(_MENSAGEM_INDISPONIVEL, 503)
    return redirect(_destino_da_fazenda(documento) + f'?feito={feito}')


def _documento_da_acao(requisicao, publico_id, acao):
    try:
        return documentos.documento_para_acao(requisicao.user, publico_id, acao)
    except PermissionDenied:
        raise Http404 from None


@pagina('subir_documento')
def arquivar(requisicao, publico_id):
    documento = _documento_da_acao(requisicao, publico_id, 'subir_documento')
    textos = {'titulo': 'Arquivar anexo?', 'perigo': True, 'botao': 'Arquivar',
              'texto': ("O arquivo continua guardado e segue baixável. O anexo continua na lista, com selo 'Arquivado', "
                        "e deixa de contar como ativo.")}
    if requisicao.method != 'POST':
        return _confirmacao_da_acao(requisicao, documento, **textos)

    def falha(texto, codigo):
        return _confirmacao_da_acao(requisicao, documento, erro=texto, codigo_http=codigo, **textos)

    return _executar_acao(documento, lambda alvo: documentos.arquivar_documento(requisicao.user, alvo),
                          feito='anexo_arquivado', falha=falha)


@pagina('subir_documento')
def desarquivar(requisicao, publico_id):
    """Desarquiva (R27): GET mostra a confirmação; POST chama o serviço, que reconfere a permissão e a cota (409)."""
    documento = _documento_da_acao(requisicao, publico_id, 'subir_documento')
    # Link não consome cota (E24): o aviso de cota só vale para arquivo.
    aviso_de_cota = '' if documento.origem == 'link_drive' else ' A cota é conferida antes.'
    textos = {'titulo': 'Desarquivar anexo?', 'perigo': False, 'botao': 'Desarquivar',
              'texto': f'O anexo volta a ativo e conta como ativo.{aviso_de_cota}'}
    if requisicao.method != 'POST':
        return _confirmacao_da_acao(requisicao, documento, **textos)

    def falha(texto, codigo):
        return _confirmacao_da_acao(requisicao, documento, erro=texto, codigo_http=codigo, **textos)

    return _executar_acao(documento, lambda alvo: documentos.desarquivar_documento(requisicao.user, alvo),
                          feito='anexo_desarquivado', falha=falha)


def _pagina_da_validade(requisicao, documento, *, valor, erro=None, codigo_http=200):
    """Formulário da validade (telas §4), na casca. O erro vai no campo, com o código HTTP."""
    contexto = {
        'titulo': 'Validade do anexo', 'subtitulo': documento.fazenda.nome, 'nome': documento.nome_exibicao,
        'valor': valor, 'erro': erro, 'cancelar': _destino_da_fazenda(documento),
    }
    resposta = renderizar_na_casca(requisicao, 'anexos_validade.html', contexto, empresa=documento.empresa,
                                   fazenda=documento.fazenda)
    resposta.status_code = codigo_http
    return resposta


@pagina('definir_validade_documento')
def validade(requisicao, publico_id):
    documento = _documento_da_acao(requisicao, publico_id, 'definir_validade_documento')
    if requisicao.method != 'POST':
        return _pagina_da_validade(requisicao, documento, valor=documento.validade_em.isoformat() if documento.validade_em else '')
    try:
        valor = _data_do_post(requisicao, 'validade_em')
    except DocumentoRecusado as erro:
        return _pagina_da_validade(requisicao, documento, valor=requisicao.POST.get('validade_em', ''),
                                   erro=_texto_recusado(erro), codigo_http=_codigo_da_recusa(erro))

    def falha(texto, codigo):
        return _pagina_da_validade(requisicao, documento, valor=requisicao.POST.get('validade_em', ''), erro=texto,
                                   codigo_http=codigo)

    return _executar_acao(documento, lambda alvo: documentos.alterar_validade(requisicao.user, alvo, valor),
                          feito='validade_salva', falha=falha)


def _pagina_da_eliminacao(requisicao, documento, *, valor='', erro=None, codigo_http=200):
    """Formulário da eliminação (telas §6): justificativa obrigatória no campo, na casca. `valor` é o que a pessoa enviou
    (volta ao campo na recusa); no GET vem vazio. Link tem o texto próprio: o arquivo no Drive não é apagado (R32)."""
    campos = [campo('justificativa', 'Justificativa', valor, erro=erro, tipo='textarea', obrigatorio=True)]
    texto = _TEXTO_ELIMINAR_LINK if documento.origem == 'link_drive' else _TEXTO_ELIMINAR
    return formulario(requisicao, 'Eliminar anexo?', campos, 'Eliminar', _destino_da_fazenda(documento),
                      subtitulo=texto, codigo_http=codigo_http, empresa=documento.empresa, fazenda=documento.fazenda)


@pagina('eliminar_documento')
def eliminar(requisicao, publico_id):
    try:
        documento = documentos.documento_para_eliminar(requisicao.user, publico_id)
    except PermissionDenied:
        raise Http404 from None
    if requisicao.method != 'POST':
        return _pagina_da_eliminacao(requisicao, documento)
    enviada = requisicao.POST.get('justificativa', '')
    justificativa = enviada.strip()
    if not justificativa:
        return _pagina_da_eliminacao(requisicao, documento, valor=enviada, erro=_TEXTO_JUSTIFICATIVA, codigo_http=400)

    def falha(texto, codigo):
        return _pagina_da_eliminacao(requisicao, documento, valor=enviada, erro=texto, codigo_http=codigo)

    return _executar_acao(documento,
                          lambda alvo: documentos.eliminar_documento(requisicao.user, alvo, justificativa),
                          feito='documento_eliminado', falha=falha)


# --- Ficha do anexo e histórico (telas §1A, R28, decisão 23) ------------------------------------------------------------

_ROTULOS_DO_HISTORICO = {
    'documento_enviado': 'Enviado', 'documento_arquivado': 'Arquivado', 'documento_desarquivado': 'Desarquivado',
    'documento_validade_alterada': 'Validade alterada', 'documento_eliminado': 'Eliminado',
}
_SELO_DO_ESTADO = {'arquivado': ('neutro', 'Arquivado'), 'eliminado': ('erro', 'Eliminado')}


def _permissoes_da_lista(pessoa, fazenda, categorias):
    """Decisões das ações de linha, uma vez por lista (não por anexo): revisões graváveis, eliminar (da empresa), armazenamento
    ligado (R2: sem ele, arquivo não tem ação) e, por categoria de dado, validade e subir. Cada `pode_*` abre o próprio
    contexto de ação (016 achado 1). Só UI."""
    return {
        'ligados': documentos.anexos_ligados(),
        'gravaveis': documentos.revisoes_gravaveis(pessoa, fazenda),
        'eliminar': documentos.pode_eliminar_anexo(pessoa, fazenda),
        'validade': {categoria.pk: documentos.pode_definir_validade(pessoa, fazenda, categoria) for categoria in categorias},
        'subir': {categoria.pk: documentos.pode_subir(pessoa, fazenda, categoria) for categoria in categorias},
    }


def _acoes_da_linha(documento, permissoes):
    """Ações que a permissão libera na linha (telas §1). Eliminado não tem ação nenhuma (telas §6). `permissoes` vem de
    `_permissoes_da_lista`, calculada uma vez. Só UI: cada rota decide de novo no servidor."""
    if documento.estado == 'eliminado':
        return []
    # R2 (decisão do mantenedor, 2026-12-07, P12): sem `CLOUDINARY_URL` o arquivo não tem ação (download, validade, arquivar,
    # eliminar); o link segue com as suas. A rota de arquivo também recusa com 503 (`anexo_baixar`), mas a tela não oferece.
    if documento.origem != 'link_drive' and not permissoes['ligados']:
        return []
    categoria = documento.categoria_dado
    destino = reverse('anexo_baixar', kwargs={'publico_id': documento.publico_id})
    # `download` marca o link de baixar (telas §7, R14): o template põe o atributo e `rel="noopener"`. Link do Drive abre a
    # rota local (302 ao Drive, R31) sem `download`: não é arquivo baixado (telas §7, proposta do agente).
    if documento.origem == 'link_drive':
        acoes = [{'rotulo': 'Abrir no Drive', 'destino': destino}]
    else:
        acoes = [{'rotulo': 'Baixar', 'destino': destino, 'download': True}]
    # Editar validade, arquivar e desarquivar exigem revisão gravável (a mesma checagem da rota); Baixar e Eliminar não.
    gravavel = documento.revisao_id is None or documento.revisao_id in permissoes['gravaveis']
    if gravavel and permissoes['validade'][categoria.pk]:
        acoes.append({'rotulo': 'Editar validade', 'destino': reverse('anexo_validade', kwargs={'publico_id': documento.publico_id})})
    if gravavel and permissoes['subir'][categoria.pk]:
        nome = 'anexo_desarquivar' if documento.estado == 'arquivado' else 'anexo_arquivar'
        acoes.append({'rotulo': 'Desarquivar' if documento.estado == 'arquivado' else 'Arquivar',
                      'destino': reverse(nome, kwargs={'publico_id': documento.publico_id})})
    if permissoes['eliminar']:
        acoes.append({'rotulo': 'Eliminar', 'destino': reverse('anexo_eliminar', kwargs={'publico_id': documento.publico_id})})
    return acoes


def _selos_da_linha(documento, hoje):
    selos = []
    if documento.estado in _SELO_DO_ESTADO:
        tom, texto = _SELO_DO_ESTADO[documento.estado]
        selos.append({'tom': tom, 'texto': texto})
    if documento.origem == 'link_drive' and documento.estado != 'eliminado':  # R33: só o selo, sem aviso (decisão 26)
        selos.append({'tom': 'marca', 'texto': 'Google Drive'})
    if documento.revisao_id is not None and documento.revisao.estado == ESTADO_EM_ANALISE:
        selos.append({'tom': 'aviso', 'texto': 'em análise'})  # R8: só chega aqui quem tem `ver_revisao_em_analise`
    if documentos.documento_vencido(documento, hoje):
        selos.append({'tom': 'aviso', 'texto': 'Vencido'})
    return selos


def _linha_da_lista(documento, hoje, permissoes):
    """Uma linha da lista. Eliminado sai sem nome (registro-sombra, R23) e sem link para a ficha (telas §6)."""
    validade = documento.validade_em
    eliminado = documento.estado == 'eliminado'
    return {
        'nome': 'Anexo eliminado' if eliminado else documento.nome_exibicao,
        'tipo': documento.extensao.upper() if documento.extensao else '',
        'categoria': documento.categoria_documento.nome, 'validade': validade.strftime('%d/%m/%Y') if validade else None,
        'selos': _selos_da_linha(documento, hoje), 'acoes': _acoes_da_linha(documento, permissoes),
        'ficha': None if eliminado else reverse('anexo_ficha', kwargs={'publico_id': documento.publico_id}),
    }


def _texto_da_contagem(total):
    """"1 anexo" e "N anexos" (zero é plural), o texto do cabeçalho da seção e da lista de fazendas."""
    return f'{total} anexo' if total == 1 else f'{total} anexos'


def _linhas_da_secao(pessoa, fazenda, estudo, revisao):
    """Linhas da lista de anexos do escopo (fazenda, estudo ou revisão), já filtradas pelo escopo."""
    hoje = timezone.localdate()
    listados = documentos.listar_documentos(pessoa, fazenda)
    permissoes = _permissoes_da_lista(pessoa, fazenda, {d.categoria_dado_id: d.categoria_dado for d in listados}.values())
    if revisao is not None:
        listados = [documento for documento in listados if documento.revisao_id == revisao.pk]
    elif estudo is not None:
        listados = [documento for documento in listados if documento.estudo_id == estudo.pk]
    return [_linha_da_lista(documento, hoje, permissoes) for documento in listados]


def _rota_de_envio(fazenda, estudo, revisao):
    """Rota do formulário de envio do escopo: a da revisão, a do estudo ou a da fazenda (não é a volta do envio, `_destino_do_envio`)."""
    chaves = {'empresa_id': fazenda.empresa_id, 'fazenda_id': fazenda.pk}
    if revisao is not None:
        return reverse('documentos_revisao', kwargs=chaves | {'estudo_id': revisao.estudo_id, 'revisao_id': revisao.pk})
    if estudo is not None:
        return reverse('documentos_estudo', kwargs=chaves | {'estudo_id': estudo.pk})
    return reverse('documentos_fazenda', kwargs=chaves)


def contexto_dos_anexos(requisicao, fazenda, estudo=None, revisao=None):
    """Seção "Anexos" da fazenda, do estudo e da revisão (telas §1, §2). `None` sem nenhuma permissão de leitura de anexo.

    `secao` pede `baixar_documento` numa categoria de dado; sem categoria na empresa a seção não aparece, mas o aviso de
    desligado (R2) sai assim mesmo para quem tem `baixar_documento` na fazenda. Com `revisao`, a lista é a dela (R8).
    Sem `CLOUDINARY_URL` (decisão 2026-12-07, P12) a lista, a contagem e o envio de link seguem; o aviso vale para o arquivo.
    """
    pessoa = requisicao.user
    ligados = documentos.anexos_ligados()
    if not documentos.secao_de_anexos_visivel(pessoa, fazenda):
        if documentos.pode_baixar_na_fazenda(pessoa, fazenda) and not ligados:
            return {'secao': False, 'desligado': True, 'linhas': [], 'acoes': []}
        return None
    linhas = _linhas_da_secao(pessoa, fazenda, estudo, revisao)
    acoes = []
    # Envio na revisão só com a revisão gravável (vigente ou em análise, como em `revisoes_atuais`); arquivada não recebe.
    gravavel = revisao is None or revisao.estado in (ESTADO_VIGENTE, ESTADO_EM_ANALISE)
    if gravavel and documentos.pode_subir(pessoa, fazenda):
        acoes.append({'rotulo': _ENVIAR_ANEXO, 'destino': _rota_de_envio(fazenda, estudo, revisao), 'icone': 'upload'})
    # Contagem só na ficha da fazenda (decisão do mantenedor, 2026-12-06) e só com a seção visível, que já passou acima.
    subtitulo = None
    if estudo is None and revisao is None:
        subtitulo = _texto_da_contagem(documentos.contar_documentos(pessoa, fazenda))
    return {'secao': True, 'desligado': not ligados, 'linhas': linhas, 'acoes': acoes, 'subtitulo': subtitulo}


@pagina('baixar_documento')
def ficha(requisicao, publico_id):
    """Ficha do anexo (telas §1A): dados e histórico (R28). Sem `baixar_documento` e categoria, 404."""
    try:
        documento = documentos.documento_para_leitura(requisicao.user, publico_id)
        eventos = documentos.historico_do_documento(requisicao.user, documento)
    except PermissionDenied:
        raise Http404 from None
    nomes = dict(Pessoa.objects.filter(pk__in={evento['pessoa_id'] for evento in eventos}).values_list('pk', 'nome'))
    # Hora do servidor (UTC no banco) mostrada no fuso local, como em `auditoria_paginas`: sem isso a data sai um dia antes à noite.
    historico = [{'data': timezone.localtime(evento['hora_servidor']).strftime('%d/%m/%Y %H:%M'),
                  'pessoa': nomes.get(evento['pessoa_id'], ''),
                  'acao': _ROTULOS_DO_HISTORICO.get(evento['acao'], evento['acao'])} for evento in eventos]
    validade = documento.validade_em
    contexto = {
        'titulo': 'Anexo eliminado' if documento.estado == 'eliminado' else documento.nome_exibicao,
        'subtitulo': documento.fazenda.nome,
        'categoria': documento.categoria_documento.nome, 'categoria_dado': documento.categoria_dado.nome,
        'validade': validade.strftime('%d/%m/%Y') if validade else 'não informado',
        'selos': _selos_da_linha(documento, timezone.localdate()),
        'acoes': _acoes_da_linha(documento, _permissoes_da_lista(requisicao.user, documento.fazenda, [documento.categoria_dado])),
        'historico': historico, 'cancelar': _destino_da_fazenda(documento),
    }
    return renderizar_na_casca(requisicao, 'anexos_ficha.html', contexto, empresa=documento.empresa, fazenda=documento.fazenda)


# --- Categorias de documento (R21) -------------------------------------------------------------------------------------


def _contexto_categorias(requisicao, empresa, *, erro=None, nome='', dias=''):
    """Ativas e arquivadas numa consulta só (`listar_categorias`); `nome` e `dias` voltam ao formulário quando recusa."""
    todas = documentos.listar_categorias(requisicao.user, empresa, incluir_arquivadas=True)
    return {
        'titulo': 'Categorias de documento', 'subtitulo': empresa.nome, 'erro': erro, 'aviso_feito': aviso_do_feito(requisicao),
        'categorias': [categoria for categoria in todas if categoria.arquivada_em is None],
        'arquivadas': [categoria for categoria in todas if categoria.arquivada_em is not None],
        'nome_novo': nome, 'dias_novo': dias,
    }


@pagina('gerenciar_categoria_documento')
def categorias(requisicao, empresa_id):
    empresa = _empresa_gerenciavel(requisicao, empresa_id)
    if requisicao.method == 'POST':
        nome = requisicao.POST.get('nome', '')
        dias = requisicao.POST.get('validade_usual_dias', '')
        try:
            documentos.criar_categoria(requisicao.user, empresa, nome, _dias_do_post(dias))
        except PermissionDenied:
            raise Http404 from None
        except DocumentoRecusado as erro:
            resposta = renderizar_na_casca(
                requisicao, 'documentos_categorias.html',
                _contexto_categorias(requisicao, empresa, erro=_texto_recusado(erro), nome=nome, dias=dias), empresa=empresa)
            resposta.status_code = _codigo_da_recusa(erro)
            return resposta
        return redirect(reverse('documentos_categorias', kwargs={'empresa_id': empresa.pk}) + '?feito=categoria_criada')
    return renderizar_na_casca(
        requisicao, 'documentos_categorias.html', _contexto_categorias(requisicao, empresa), empresa=empresa)


def _vistos_do_formulario(requisicao, categoria):
    """Nome e validade que a pessoa viu (campos ocultos). No GET são os atuais; no POST, o que veio do formulário.
    Campo ausente no POST não vira valor atual: fica vazio e a edição recusa (409), sem sobrescrever às cegas."""
    if requisicao.method != 'POST':
        return {'nome_visto': categoria.nome, 'validade_vista': categoria.validade_usual_dias or ''}
    return {'nome_visto': requisicao.POST.get('nome_visto', ''), 'validade_vista': requisicao.POST.get('validade_vista', '')}


@pagina('gerenciar_categoria_documento')
def categoria_editar(requisicao, empresa_id, categoria_id):
    empresa = _empresa_gerenciavel(requisicao, empresa_id)
    categoria = _categoria_da_empresa(requisicao, empresa, categoria_id)
    dados = requisicao.POST if requisicao.method == 'POST' else {}
    vistos = _vistos_do_formulario(requisicao, categoria)
    campos = [
        campo('nome', 'Nome da categoria', dados.get('nome', categoria.nome), obrigatorio=True),
        campo('validade_usual_dias', 'Validade usual em dias', dados.get('validade_usual_dias', categoria.validade_usual_dias or ''),
              ajuda='Vazio = sem validade usual. O documento começa com a data do envio mais estes dias.'),
    ]
    cancelar = reverse('documentos_categorias', kwargs={'empresa_id': empresa.pk})
    titulo = f'Editar {categoria.nome}'
    if requisicao.method != 'POST':
        return formulario(requisicao, titulo, campos, _SALVAR_CATEGORIA, cancelar,
                          subtitulo=empresa.nome, empresa=empresa, escondidos=vistos)
    try:
        documentos.editar_categoria(
            requisicao.user, categoria, requisicao.POST.get('nome', ''),
            _dias_do_post(requisicao.POST.get('validade_usual_dias')),
            nome_visto=vistos['nome_visto'], validade_vista=_dias_do_post(vistos['validade_vista']))
    except PermissionDenied:
        raise Http404 from None
    except CategoriaDesatualizada:
        return formulario(requisicao, titulo, campos, _SALVAR_CATEGORIA, cancelar,
                          erro=documentos.MENSAGEM_CATEGORIA_DESATUALIZADA, subtitulo=empresa.nome, empresa=empresa,
                          codigo_http=409, escondidos=vistos)
    except DocumentoRecusado as erro:
        return formulario(requisicao, titulo, campos, _SALVAR_CATEGORIA, cancelar,
                          erro=_texto_recusado(erro), subtitulo=empresa.nome, empresa=empresa,
                          codigo_http=_codigo_da_recusa(erro),
                          escondidos=vistos)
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
        resposta = confirmacao(requisicao, cancelar, titulo=titulo, texto='', erro=_texto_recusado(erro), efeitos=[],
                               botao='Tentar de novo', perigo=True, empresa=empresa)
        resposta.status_code = _codigo_da_recusa(erro)
        return resposta
    return redirect(cancelar + '?feito=categoria_arquivada')


@pagina('gerenciar_categoria_documento')
def categoria_desarquivar(requisicao, empresa_id, categoria_id):
    """Desarquiva a categoria (R27): a view só pede o alvo; o serviço decide `pode_gerenciar_categoria` (404 se negado)."""
    empresa = _empresa_gerenciavel(requisicao, empresa_id)
    categoria = _categoria_da_empresa(requisicao, empresa, categoria_id)
    cancelar = reverse('documentos_categorias', kwargs={'empresa_id': empresa.pk})
    titulo = f'Desarquivar {categoria.nome}?'
    if requisicao.method != 'POST':
        return confirmacao(requisicao, cancelar, titulo=titulo, texto='A categoria volta às opções de envio novo.',
                           efeitos=[], botao='Desarquivar categoria', empresa=empresa)
    try:
        documentos.desarquivar_categoria(requisicao.user, categoria)
    except PermissionDenied:
        raise Http404 from None
    except DocumentoRecusado as erro:
        resposta = confirmacao(requisicao, cancelar, titulo=titulo, texto='', erro=_texto_recusado(erro), efeitos=[],
                               botao='Tentar de novo', perigo=False, empresa=empresa)
        resposta.status_code = _codigo_da_recusa(erro)
        return resposta
    return redirect(cancelar + '?feito=categoria_desarquivada')


# --- Cota de armazenamento e tela global (R24, R25, R26) ------------------------------------------------------------------


def _empresa_para_cota(requisicao, empresa_id):
    """Cota: só Administrador da empresa inteira ou da plataforma, no alvo `Empresa` (R24, decisão 18)."""
    return documentos.empresa_para_cota(requisicao.user, empresa_id)


def _mb_texto(valor_bytes):
    """MB decimal com até 6 casas: 1 MB = 1.000.000 bytes, então 6 casas são exatas. Com 2, 1 byte saía "0" (016 T7.1)."""
    if valor_bytes is None:
        return None
    return f'{valor_bytes / MB:.6f}'.rstrip('0').rstrip('.').replace('.', ',')


def _texto_da_situacao(situacao, uso_mb, cota_mb):
    """Texto de R25 por situação da cota (telas §9). `ok` e `sem_limite` não têm aviso: a tela mostra o selo."""
    if situacao == 'abaixo':
        return (f'Cota ({cota_mb} MB) abaixo do uso atual ({uso_mb} MB). Nada foi apagado; '
                'novos envios ficam bloqueados até o uso caber ou a cota subir.')
    if situacao == 'no_limite':
        # Uso igual à cota: o envio de qualquer byte passa de R25 ("uso + novo > cota"), então só bloqueia (proposta do agente).
        return (f'No limite (uso {uso_mb} MB de {cota_mb} MB). Novos envios que excedam a cota são bloqueados.')
    return None


def _linhas_de_armazenamento(pessoa, empresa):
    """Uma linha por fazenda, com uso e cota em lote: três consultas (fazendas, uso, cotas) quaisquer que sejam as fazendas.
    Uso maior que a cota = `abaixo` (R25); uso igual = `no_limite` (telas §9); sem cota = `sem_limite`.
    `pode_ajustar` é a mesma decisão da rota de ajuste: fazenda arquivada não recebe formulário (só leitura)."""
    fazendas = list(Fazenda.objects.filter(empresa_id=empresa.pk).order_by('nome', 'pk'))
    usos = documentos.uso_por_fazenda(empresa.pk)
    cotas = documentos.cotas_por_fazenda(fazendas)
    # Uma decisão de empresa para a tela (não uma por linha): a rota nega fazenda arquivada, que é a única coisa por linha.
    pode_ajustar_empresa = documentos.pode_ajustar_cota_da_empresa(pessoa, empresa)
    linhas = []
    for fazenda in fazendas:
        uso = usos.get(fazenda.pk, 0)
        cota_bytes = cotas.get(fazenda.pk)
        if cota_bytes is None:
            situacao = 'sem_limite'
        elif uso > cota_bytes:
            situacao = 'abaixo'
        elif uso == cota_bytes:
            situacao = 'no_limite'
        else:
            situacao = 'ok'
        uso_mb, cota_mb = _mb_texto(uso), _mb_texto(cota_bytes)
        linhas.append({
            'fazenda': fazenda, 'uso_bytes': uso, 'uso_mb': uso_mb,
            'cota_bytes': cota_bytes, 'cota_mb': cota_mb, 'situacao': situacao,
            'texto_situacao': _texto_da_situacao(situacao, uso_mb, cota_mb),
            'campo': f'cota_{fazenda.pk}',  # id do campo de ajuste desta fazenda (um formulário por linha)
            'pode_ajustar': pode_ajustar_empresa and fazenda.arquivada_em is None,
        })
    return linhas


def _pagina_armazenamento(requisicao, empresa, *, erro=None, erro_fazenda=None, valor_fazenda='', codigo_http=200):
    """Tela de armazenamento da empresa (telas §9). Erro de ajuste volta na linha da fazenda, no campo, na casca, com o valor
    que a pessoa enviou (`valor_fazenda`); nas outras linhas e no GET o campo sai vazio."""
    with com_permissao(requisicao.user, 'ajustar_cota_armazenamento'):
        linhas = _linhas_de_armazenamento(requisicao.user, empresa)
    for linha in linhas:
        linha['erro'] = erro if linha['fazenda'].pk == erro_fazenda else None
        linha['valor'] = valor_fazenda if linha['fazenda'].pk == erro_fazenda else ''
    contexto = {'titulo': 'Armazenamento', 'subtitulo': empresa.nome, 'linhas': linhas, 'aviso_feito': aviso_do_feito(requisicao)}
    resposta = renderizar_na_casca(requisicao, 'armazenamento.html', contexto, empresa=empresa)
    resposta.status_code = codigo_http
    return resposta


def acoes_de_armazenamento(pessoa, empresa):
    """"Mais ações" da ficha da fazenda e da empresa (telas §9): o link só aparece com `ajustar_cota_armazenamento` no alvo
    `Empresa`. A rota decide de novo; a lista vazia some o menu sem controle morto."""
    if not documentos.pode_ajustar_cota_da_empresa(pessoa, empresa):
        return []
    return [{'rotulo': 'Armazenamento', 'destino': reverse('empresa_armazenamento', kwargs={'empresa_id': empresa.pk})}]


def acoes_de_categorias(pessoa, empresa):
    """"Mais ações" da ficha da fazenda e da lista de empresas (telas §8): só com `gerenciar_categoria_documento` em algum
    escopo da empresa, pela mesma `pode_gerenciar_categoria` que decide a tela (R21). Sem a ação, a lista vazia some o menu."""
    # Sob o papel `app` a RLS só mostra a empresa dentro do contexto da ação (achado 11): a checagem roda ali.
    # Categoria de dado (spec 016, decisão de 2026-12-08) entra no mesmo menu, com a checagem da sua própria ação.
    with com_permissao(pessoa, 'ver', 'gerenciar_categoria_documento', 'gerenciar_categoria_dado'):
        acoes = []
        if pode_gerenciar_categoria(pessoa, empresa.pk):
            acoes.append({'rotulo': 'Categorias de documento', 'destino': reverse('documentos_categorias', kwargs={'empresa_id': empresa.pk})})
        if pode_gerenciar_categoria_dado(pessoa, empresa.pk):
            acoes.append({'rotulo': 'Categorias de dado', 'destino': reverse('categorias_dado', kwargs={'empresa_id': empresa.pk})})
    return acoes


def acao_armazenamento_plataforma(pessoa):
    """"Mais ações" da lista global de fazendas (telas §10): só o Administrador da plataforma."""
    if not documentos.pode_ver_armazenamento_plataforma(pessoa):
        return []
    return [{'rotulo': 'Armazenamento da plataforma', 'destino': reverse('armazenamento_plataforma')}]


@pagina('ajustar_cota_armazenamento')
def armazenamento(requisicao, empresa_id):
    try:
        empresa = _empresa_para_cota(requisicao, empresa_id)
    except PermissionDenied:
        raise Http404 from None
    return _pagina_armazenamento(requisicao, empresa)


@pagina('ajustar_cota_armazenamento')
def armazenamento_fazenda(requisicao, empresa_id, fazenda_id):
    """Ajuste da cota de uma fazenda. GET mostra a tela com o formulário; POST grava ou recusa na linha, na casca (400)."""
    try:
        empresa = _empresa_para_cota(requisicao, empresa_id)
        fazenda = documentos.fazenda_com_acao(requisicao.user, empresa_id, fazenda_id, 'ajustar_cota_armazenamento')
    except PermissionDenied:
        raise Http404 from None
    if requisicao.method != 'POST':
        return _pagina_armazenamento(requisicao, empresa)
    try:
        cota_bytes = _cota_do_post(requisicao)
        documentos.ajustar_cota(requisicao.user, fazenda, cota_bytes)
    except PermissionDenied:
        raise Http404 from None
    except DocumentoRecusado as erro:
        return _pagina_armazenamento(requisicao, empresa, erro=_texto_recusado(erro), erro_fazenda=fazenda.pk,
                                     valor_fazenda=requisicao.POST.get('cota_mb', ''), codigo_http=_codigo_da_recusa(erro))
    return redirect(reverse('empresa_armazenamento', kwargs={'empresa_id': empresa.pk}) + '?feito=cota_atualizada')


@pagina('ver_armazenamento_plataforma')
def armazenamento_plataforma(requisicao):
    """Tela global (R26): só leitura. Total da conta e uso/cota por empresa, com o mesmo `resumo_da_plataforma`."""
    try:
        resumo = documentos.resumo_da_plataforma(requisicao.user)
    except PermissionDenied:
        raise Http404 from None
    linhas = [{
        'nome': empresa['nome'], 'uso_mb': _mb_texto(empresa['uso_bytes']), 'uso_bytes': empresa['uso_bytes'],
        'fazendas': empresa['fazendas'], 'fazendas_com_cota': empresa['fazendas_com_cota'],
        'fazendas_sem_limite': empresa['fazendas_sem_limite'],
        # Sem cota definida a soma não é zero: a célula diz que não há cota (R26, fazenda sem cota não vira zero).
        'soma_mb': _mb_texto(empresa['soma_cotas_bytes']) if empresa['fazendas_com_cota'] else None,
        # Link só quando a rota de cota aceita a empresa (arquivada nega): sem permissão, a linha e os valores ficam.
        'destino': (reverse('empresa_armazenamento', kwargs={'empresa_id': empresa['empresa_id']})
                    if documentos.empresa_com_ajuste_de_cota(requisicao.user, empresa['empresa_id']) else None),
    } for empresa in resumo['empresas']]
    contexto = {'titulo': 'Armazenamento da plataforma', 'resumo': resumo, 'linhas': linhas,
                'total_mb': _mb_texto(resumo['uso_total_bytes'])}
    return renderizar_na_casca(requisicao, 'armazenamento_plataforma.html', contexto)
