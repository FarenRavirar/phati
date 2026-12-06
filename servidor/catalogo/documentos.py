"""Serviço de anexos de fazenda (016 R3, R7, R8, R9, R10, R11, R15, R16, R21, R23, R24, R25, R26; T3.2).

Toda ação chama `pode()` no servidor e a checagem de cota usa a mesma trava por fazenda. O envio grava a linha
`pendente` (reserva a cota) em transação própria, faz o upload fora de qualquer transação e só então marca `ativo`.
Atualizações usam `queryset.update` com as colunas que o papel `app` pode alterar (migração 0007): nunca `save()`.
"""

import uuid
from datetime import date, timedelta

from django.conf import settings
from django.core.exceptions import PermissionDenied
from django.db import DEFAULT_DB_ALIAS, IntegrityError, connections, transaction
from django.db.models import Count, Q, Sum
from django.utils import timezone

from catalogo.alcance import revisoes_atuais, revisoes_consultaveis
from catalogo.armazenamento import (
    MENSAGEM_ANEXOS_DESLIGADOS, PREFIXO_ANEXOS, TAG_ANEXO, AnexosDesligados, FalhaDeArmazenamento, armazenamento_atual,
)
from catalogo.conteudo_documento import ConteudoRecusado, RECURSO_BRUTO, validar
from catalogo.models import CategoriaDocumento, CotaArmazenamento, Documento, Estudo, RevisaoEstudo
from comum.auditoria import auditar
from permissao.models import CategoriaDado
from permissao.pode import com_permissao, com_permissao_categoria, escopo_arquivado, pode, pode_gerenciar_categoria
from territorio.models import Empresa, Fazenda

# Estados que reservam cota (R24/R25): `falhou` e `eliminado` não somam. Download nunca consulta a cota.
ESTADOS_QUE_RESERVAM = ('pendente', 'ativo', 'arquivado')
# shortcut: prefixo da trava de cota por fazenda, distinto do de cargo (0xC0C0). Valor técnico, não medido.
_PREFIXO_TRAVA_COTA = 0xC07A
_NOME_CATEGORIA_MAXIMO = 200
_ACOES_DE_LISTA = ('subir_documento', 'baixar_documento', 'gerenciar_categoria_documento')
MENSAGEM_CATEGORIA_DESATUALIZADA = 'A categoria mudou desde que você abriu o formulário. Recarregue.'
MENSAGEM_ENVIO_EM_ANDAMENTO = 'Envio já em andamento.'
# Literais repetidos no módulo (Sonar): um nome só, para a recusa e para o conjunto `MENSAGENS_DE_RECUSA`.
MENSAGEM_VALIDADE_INVALIDA = 'Validade inválida.'
MENSAGEM_CATEGORIA_INVALIDA = 'Categoria de documento inválida.'
MENSAGEM_CATEGORIA_DUPLICADA = 'Já existe categoria ativa com esse nome.'
# Textos fixos que a rota pode devolver ao usuário (016 R3, R21; CodeQL: a resposta não repassa texto de exceção). Os
# literais de `DocumentoRecusado` e de `ConteudoRecusado` (`conteudo_documento.py`) entram aqui; teste confere o conjunto.
MENSAGENS_DE_RECUSA = frozenset({
    MENSAGEM_VALIDADE_INVALIDA, 'Validade usual deve ser inteiro positivo em dias, ou vazia.',
    'Validade usual da categoria não cabe em uma data.', 'Validade usual não cabe em uma data.',
    'Justificativa obrigatória para eliminar.', MENSAGEM_CATEGORIA_INVALIDA, 'Nome de categoria inválido.',
    MENSAGEM_CATEGORIA_DUPLICADA, 'Informe um inteiro positivo em bytes, ou deixe vazio para sem limite.',
    'Só documento ativo pode ser arquivado.', 'Validade só muda em documento ativo ou arquivado.',
    'Envio em andamento: não é possível eliminar agora.', 'Arquivo vazio.', 'Arquivo acima do limite de anexo.',
    'HTML e SVG não são aceitos como anexo.', 'Arquivo com entradas demais.',
    'Arquivo com macro, objeto incorporado ou embeddings.', 'Arquivo com macro habilitada.',
    'Arquivo com construção perigosa.', 'Arquivo com DTD ou entidade não aceito.', 'Arquivo com relação externa.',
    'Arquivo com nome de entrada duplicado.', 'Método de compressão não aceito.',
    'Arquivo descompactado grande demais.', 'Extensão não corresponde ao conteúdo do arquivo.',
    'Formato de arquivo não aceito.', MENSAGEM_ENVIO_EM_ANDAMENTO,
})


class CotaExcedida(Exception):
    """Envio recusado pela cota da fazenda (409). Nada foi criado nem enviado ao provedor (R24)."""


class CategoriaDesatualizada(Exception):
    """Edição de categoria com valores vistos diferentes dos atuais (409): outra edição ganhou a corrida (R21)."""


class DocumentoRecusado(ValueError):
    """Entrada inválida (400): conteúdo, validade, justificativa, cota ou nome. A mensagem não traz conteúdo do arquivo."""


def _travar_cota(fazenda_id):
    """Trava consultiva da cota da fazenda até o fim da transação atual (R24). Chamar dentro de `transaction.atomic()`."""
    chave = (_PREFIXO_TRAVA_COTA << 32) | (fazenda_id & 0xFFFFFFFF)
    with connections[DEFAULT_DB_ALIAS].cursor() as consulta:
        consulta.execute('SELECT pg_advisory_xact_lock(%s)', [chave])


def uso_bytes(fazenda):
    """Bytes que a fazenda consome: `pendente`, `ativo` e `arquivado` (R25). `falhou` e `eliminado` não entram."""
    return Documento.objects.filter(fazenda=fazenda, estado__in=ESTADOS_QUE_RESERVAM).aggregate(
        total=Sum('tamanho_bytes'))['total'] or 0


def uso_por_fazenda(empresa_id):
    """Bytes por fazenda da empresa numa consulta, com o mesmo filtro de `uso_bytes`. Fazenda sem linha não aparece."""
    linhas = (Documento.objects.filter(empresa_id=empresa_id, estado__in=ESTADOS_QUE_RESERVAM)
              .order_by().values('fazenda_id').annotate(total=Sum('tamanho_bytes')))
    return {linha['fazenda_id']: linha['total'] for linha in linhas}


def cotas_por_fazenda(fazendas):
    """Cota em bytes por fazenda, numa consulta. Fazenda sem linha não aparece: sem limite, nunca zero."""
    consulta = CotaArmazenamento.objects.filter(fazenda_id__in=[fazenda.pk for fazenda in fazendas])
    return dict(consulta.values_list('fazenda_id', 'cota_bytes'))


def _cota_da_fazenda(fazenda):
    """Cota em bytes; None quando não há linha ou a linha é nula (sem limite, nunca zero)."""
    cota = CotaArmazenamento.objects.filter(fazenda=fazenda).first()
    return cota.cota_bytes if cota is not None else None


def _estudo_para_escrita(estudo, fazenda):
    """Estudo aceito na escrita: da própria fazenda e não arquivado (`plan` §Visibilidade). Uma só regra para envio,
    arquivamento e validade; documento sem estudo passa."""
    return estudo is None or (estudo.fazenda_id == fazenda.pk and estudo.arquivada_em is None)


def _revisao_visivel(pessoa, fazenda, revisao_id, *, para_escrita):
    """Revisão de documento: escrita exige a revisão atual (vigente, ou em análise com `ver_revisao_em_analise`);
    leitura aceita também a substituída e a arquivada (015 R9, `revisoes_consultaveis`)."""
    if revisao_id is None:
        return True
    conjunto = revisoes_atuais(pessoa, fazenda) if para_escrita else revisoes_consultaveis(pessoa, fazenda)
    return conjunto.filter(pk=revisao_id).exists()


def _validade_do_envio(pessoa, fazenda, categoria_dado, categoria, validade_em, hoje):
    """Quem tem `definir_validade_documento` escolhe a validade (inclusive nula); os demais recebem a usual da categoria,
    imposta pelo servidor (R10). Validade enviada fora de data é recusada. Categoria persistida com valor que não cabe em
    data (criada antes da validação ou gravada direto no banco) vira recusa, não estouro de `timedelta`."""
    if pode(pessoa, 'definir_validade_documento', fazenda, categoria=categoria_dado):
        if validade_em is not None and not isinstance(validade_em, date):
            raise DocumentoRecusado(MENSAGEM_VALIDADE_INVALIDA)
        return validade_em
    usual = categoria.validade_usual_dias
    if not usual:
        return None
    try:
        return hoje + timedelta(days=usual)
    except (OverflowError, ValueError):
        raise DocumentoRecusado('Validade usual da categoria não cabe em uma data.') from None


def _conteudo_validado(dados, nome):
    """Tipo, tamanho e conteúdo conferidos antes de criar linha e de chamar o provedor (R3, R4)."""
    if not isinstance(dados, (bytes, bytearray)):
        raise DocumentoRecusado('Arquivo vazio.')
    if len(dados) > settings.ANEXO_TAMANHO_MAXIMO_BYTES:
        raise DocumentoRecusado('Arquivo acima do limite de anexo.')
    try:
        return validar(dados, nome)
    except ConteudoRecusado as erro:
        raise DocumentoRecusado(str(erro)) from None


def _exigir_pode_subir(pessoa, fazenda, categoria_dado):
    """`subir_documento` na categoria de dado (016 R7). Uma só regra: `alvos_do_envio` e `_exigir_pode_envio` usam esta."""
    if not pode(pessoa, 'subir_documento', fazenda, categoria=categoria_dado):
        raise PermissionDenied


def _exigir_revisao_gravavel(pessoa, fazenda, revisao):
    """Revisão aceita escrita (vigente, ou em análise com `ver_revisao_em_analise`); sem revisão informada passa."""
    if revisao is not None and not _revisao_visivel(pessoa, fazenda, revisao.pk, para_escrita=True):
        raise PermissionDenied


def _exigir_pode_envio(pessoa, fazenda, categoria, categoria_dado, revisao):
    """Permissão antes do conteúdo (016 R7): sem `subir_documento` a recusa é 404 mesmo com conteúdo inválido."""
    _exigir_pode_subir(pessoa, fazenda, categoria_dado)
    _exigir_revisao_gravavel(pessoa, fazenda, revisao)
    if categoria.empresa_id != fazenda.empresa_id or categoria.arquivada_em is not None:
        raise DocumentoRecusado(MENSAGEM_CATEGORIA_INVALIDA)
    if categoria_dado.empresa_id != fazenda.empresa_id:
        raise PermissionDenied


def _documento_da_chave(fazenda, chave_envio):
    """Documento já criado com esta chave de envio na fazenda, fora de `falhou`/`eliminado`; None se não há.
    Chamar com a trava da fazenda (`_travar_cota`) já tomada, para que o lookup e a reserva sejam uma seção."""
    if chave_envio is None:
        return None
    return Documento.objects.filter(fazenda=fazenda, chave_envio=chave_envio).exclude(
        estado__in=('falhou', 'eliminado')).first()


def _repetido(documento):
    """Envio repetido com a mesma chave devolve o mesmo documento, sem linha nova, sem provedor e sem cota nova. Enquanto
    o primeiro envio ainda está `pendente`, o repetido é recusado (409 na rota)."""
    if documento.estado == 'pendente':
        raise DocumentoRecusado(MENSAGEM_ENVIO_EM_ANDAMENTO)
    return documento


def _reservar_documento(pessoa, fazenda, conteudo, categoria, categoria_dado, estudo, revisao, validade_em, agora,
                        chave_envio=None):
    """Cria a linha `pendente` (reserva a cota) na transação de `com_permissao`: o commit vem antes do upload (R24)."""
    publico_id = uuid.uuid4()
    cloud_public_id = f'{PREFIXO_ANEXOS}{publico_id}'  # `anexos/<uuid>` (016 A5): sem fazenda, sem nome
    if conteudo.recurso == RECURSO_BRUTO:
        cloud_public_id += f'.{conteudo.extensao}'  # em `raw` a extensão faz parte do public_id (R5)
    # Relida na transação da reserva: arquivada depois de `alvos_do_envio` vira recusa (R21). Sem `select_for_update`: sob o
    # papel que envia a RLS esconde a linha travada (medido: os dois testes RLS de envio caem com `select_for_update`).
    # shortcut: há janela entre esta leitura e o commit da reserva; trava compartilhada com `arquivar_categoria` se exigida.
    if not CategoriaDocumento.objects.filter(pk=categoria.pk, empresa_id=fazenda.empresa_id, arquivada_em__isnull=True).exists():
        raise DocumentoRecusado(MENSAGEM_CATEGORIA_INVALIDA)
    validade = _validade_do_envio(pessoa, fazenda, categoria_dado, categoria, validade_em, agora.date())
    _travar_cota(fazenda.pk)
    cota = _cota_da_fazenda(fazenda)
    if cota is not None and uso_bytes(fazenda) + conteudo.tamanho_bytes > cota:
        raise CotaExcedida('Cota de armazenamento da fazenda excedida. Novos envios bloqueados.')
    # Savepoint: a UNIQUE da chave (`documento_chave_envio_unica`) pode recusar a linha numa corrida; a transação segue usável.
    with transaction.atomic():
        documento = Documento.objects.create(
            publico_id=publico_id, empresa=fazenda.empresa, fazenda=fazenda, estudo=estudo, revisao=revisao,
            categoria_documento=categoria, categoria_dado=categoria_dado, nome_exibicao=conteudo.nome_exibicao,
            extensao=conteudo.extensao, mime=conteudo.mime, tamanho_bytes=conteudo.tamanho_bytes,
            sha256=conteudo.sha256, cloud_public_id=cloud_public_id, cloud_resource_type=conteudo.recurso,
            cloud_type='authenticated', cloud_format=conteudo.tipo, cloud_tag=TAG_ANEXO, validade_em=validade,
            estado='pendente', criado_por=pessoa, chave_envio=chave_envio,
        )
    return documento, cloud_public_id


def _compensar_envio(arm, pessoa, documento, public_id, recurso):
    """Falha antes do `ativo`: marca `falhou` em transação nova (sem sobrescrever estado já confirmado) e apaga o asset."""
    with com_permissao(pessoa, 'subir_documento'), transaction.atomic():
        Documento.objects.filter(pk=documento.pk, estado='pendente').update(estado='falhou')
    try:
        arm.apagar(public_id, recurso)  # idempotente; se falhar, a limpeza resolve pelo public_id
    except FalhaDeArmazenamento:
        pass


def _ativar_documento(pessoa, arm, documento, public_id, recurso, fazenda, estudo, revisao, categoria, categoria_dado,
                      tamanho_bytes, formato):
    """CAS para `ativo` e auditoria na mesma transação; falha nela usa a mesma compensação do upload (R11)."""
    try:
        with com_permissao(pessoa, 'subir_documento'), transaction.atomic():
            # A ativação serializa com o arquivamento do estudo: a mesma linha é travada e a regra é reread sob a trava,
            # então um estudo arquivado durante o upload não recebe o documento como `ativo`.
            if estudo is not None:
                estudo_travado = Estudo.objects.select_for_update().filter(pk=estudo.pk).first()
                if estudo_travado is None or not _estudo_para_escrita(estudo_travado, fazenda):
                    raise PermissionDenied
            # A revisão também é travada e reavaliada: se deixou de aceitar escrita (arquivada, ou em análise sem
            # `ver_revisao_em_analise`) durante o upload, o envio não ativa e a compensação apaga o asset (R8, R11).
            if revisao is not None:
                revisao_travada = RevisaoEstudo.objects.select_for_update().filter(pk=revisao.pk).first()
                if revisao_travada is None or not _revisao_visivel(pessoa, fazenda, revisao.pk, para_escrita=True):
                    raise PermissionDenied
            # CAS: a limpeza pode ter marcado `falhou` enquanto o upload corria; então o envio não ativa e apaga o asset.
            if Documento.objects.filter(pk=documento.pk, estado='pendente').update(estado='ativo') != 1:
                raise FalhaDeArmazenamento('Envio cancelado: a linha saiu de pendente durante o upload.')
            documento.refresh_from_db()
            auditar('documento_enviado', pessoa, documento, empresa_id=fazenda.empresa_id, detalhes={
                'documento_id': documento.pk, 'fazenda_id': fazenda.pk,
                'estudo_id': estudo.pk if estudo else None, 'revisao_id': revisao.pk if revisao else None,
                'categoria_documento_id': categoria.pk, 'categoria_dado_id': categoria_dado.pk,
                'tamanho_bytes': tamanho_bytes, 'formato': formato,
            })
    except BaseException:
        _compensar_envio(arm, pessoa, documento, public_id, recurso)
        raise


def enviar_documento(pessoa, fazenda, dados, nome, categoria, categoria_dado, *, validade_em=None, estudo=None,
                     revisao=None, agora=None, chave_envio=None):
    """Envia um anexo e devolve o `Documento` `ativo`. Ordem: permissão, armazenamento disponível, conteúdo, cota, linha
    `pendente`, upload, `ativo`. Quem não tem a permissão recebe `PermissionDenied` antes de qualquer outra checagem.

    Recusa de permissão levanta `PermissionDenied` (404); conteúdo ou cota inválidos levantam `DocumentoRecusado` ou
    `CotaExcedida` antes de criar linha e antes de chamar o provedor. Falha do provedor marca `falhou`."""
    agora = agora or timezone.now()
    arm = armazenamento_atual()
    if revisao is not None and estudo is None:
        estudo = revisao.estudo
    if not _estudo_para_escrita(estudo, fazenda):
        raise PermissionDenied  # estudo de outra fazenda ou arquivado: escrita negada (plan §Visibilidade)
    with com_permissao(pessoa, 'subir_documento'):
        _exigir_pode_envio(pessoa, fazenda, categoria, categoria_dado, revisao)
        if chave_envio is not None:
            _travar_cota(fazenda.pk)  # trava da fazenda: lookup da chave e reserva formam uma seção
            repetido = _documento_da_chave(fazenda, chave_envio)
            if repetido is not None:
                return _repetido(repetido)
        # Depois da permissão (016 R7): quem não tem acesso recebe 404 mesmo com o armazenamento desligado.
        if not arm.disponivel():
            raise AnexosDesligados(MENSAGEM_ANEXOS_DESLIGADOS)
        conteudo = _conteudo_validado(dados, nome)
        try:
            documento, cloud_public_id = _reservar_documento(
                pessoa, fazenda, conteudo, categoria, categoria_dado, estudo, revisao, validade_em, agora, chave_envio)
        except IntegrityError:
            # Corrida pela UNIQUE da chave: a outra requisição venceu, então este envio é o repetido.
            repetido = _documento_da_chave(fazenda, chave_envio)
            if repetido is None:
                raise
            return _repetido(repetido)
    try:
        resultado = arm.enviar(dados, public_id=cloud_public_id, resource_type=conteudo.recurso, tags=(TAG_ANEXO,))
        if resultado.tamanho_bytes != conteudo.tamanho_bytes:
            raise FalhaDeArmazenamento('Armazenamento devolveu tamanho diferente do enviado.')
        if resultado.formato != conteudo.tipo:  # o provedor tem de devolver o tipo que a validação aceitou (016 R4)
            raise FalhaDeArmazenamento('Armazenamento devolveu formato diferente do enviado.')
    except BaseException:  # qualquer falha do upload marca `falhou` e tenta apagar o asset que pode ter subido
        _compensar_envio(arm, pessoa, documento, cloud_public_id, conteudo.recurso)
        raise
    _ativar_documento(pessoa, arm, documento, cloud_public_id, conteudo.recurso, fazenda, estudo, revisao, categoria,
                      categoria_dado, conteudo.tamanho_bytes, conteudo.tipo)
    return documento


def _listavel(pessoa, fazenda, documento):
    """Lista e contagem: `baixar_documento` na categoria do dado e visibilidade da revisão (R10, plan §Visibilidade)."""
    return (pode(pessoa, 'baixar_documento', fazenda, categoria=documento.categoria_dado)
            and _revisao_visivel(pessoa, fazenda, documento.revisao_id, para_escrita=False))


def listar_documentos(pessoa, fazenda):
    """Anexos `ativo` que a pessoa pode ver. Sem `baixar_documento` a lista sai vazia; `arquivado` não entra (R9)."""
    with com_permissao(pessoa, 'baixar_documento'):
        candidatos = Documento.objects.filter(fazenda=fazenda, estado='ativo').select_related('categoria_dado', 'categoria_documento')
        return [documento for documento in candidatos if _listavel(pessoa, fazenda, documento)]


def contar_documentos(pessoa, fazenda):
    return len(listar_documentos(pessoa, fazenda))


def _documento_de_leitura(pessoa, publico_id):
    """Documento pelo `publico_id` dentro do escopo de leitura. Eliminado e fora do escopo somem (404)."""
    with com_permissao(pessoa, 'baixar_documento'):
        documento = (Documento.objects.select_related('fazenda', 'categoria_dado')
                     .filter(publico_id=publico_id).exclude(estado='eliminado').first())
        if documento is None or documento.estado in ('pendente', 'falhou'):
            raise PermissionDenied
        if not pode(pessoa, 'baixar_documento', documento.fazenda, categoria=documento.categoria_dado):
            raise PermissionDenied
        if not _revisao_visivel(pessoa, documento.fazenda, documento.revisao_id, para_escrita=False):
            raise PermissionDenied
        return documento


def visivel(pessoa, publico_id):
    """True se a pessoa pode ler o anexo (abrir a tela dele). Não audita e não gera link."""
    try:
        _documento_de_leitura(pessoa, publico_id)
    except PermissionDenied:
        return False
    return True


def baixar_documento(pessoa, publico_id, agora=None):
    """URL assinada de download (R9). Arquivado baixa (memória técnica); a cota nunca bloqueia download. Não guarda a URL."""
    agora = agora or timezone.now()
    documento = _documento_de_leitura(pessoa, publico_id)
    # URL antes da auditoria (R9): com o armazenamento desligado não fica evento `documento_baixado`; o link só sai
    # depois de o evento ser gravado.
    url = armazenamento_atual().url_de_download(
        documento.cloud_public_id, documento.cloud_resource_type, documento.cloud_format,
        expires_em=int(agora.timestamp()) + settings.ANEXO_LINK_SEGUNDOS,
    )
    with com_permissao(pessoa, 'baixar_documento'), transaction.atomic():
        auditar('documento_baixado', pessoa, documento, empresa_id=documento.empresa_id,
                detalhes={'documento_id': documento.pk, 'tamanho_bytes': documento.tamanho_bytes})
    return url


def arquivar_documento(pessoa, documento, agora=None):
    """Arquiva um anexo `ativo` com `subir_documento` no mesmo alvo (R8). Não apaga e não libera cota."""
    agora = agora or timezone.now()
    with com_permissao(pessoa, 'subir_documento'), transaction.atomic():
        atual = (Documento.objects.select_for_update(of=('self',))
                 .select_related('fazenda', 'estudo', 'categoria_dado').get(pk=documento.pk))
        if not pode(pessoa, 'subir_documento', atual.fazenda, categoria=atual.categoria_dado):
            raise PermissionDenied
        if not _revisao_visivel(pessoa, atual.fazenda, atual.revisao_id, para_escrita=True):
            raise PermissionDenied
        if not _estudo_para_escrita(atual.estudo, atual.fazenda):
            raise PermissionDenied  # estudo arquivado: mesma regra do envio, mesmo com `revisao_id` nulo
        if atual.estado != 'ativo':
            raise DocumentoRecusado('Só documento ativo pode ser arquivado.')
        Documento.objects.filter(pk=atual.pk).update(estado='arquivado', arquivado_por=pessoa, arquivado_em=agora)
        atual.refresh_from_db()  # o `update` não mexe no objeto lido: devolve o estado gravado
        auditar('documento_arquivado', pessoa, atual, empresa_id=atual.empresa_id,
                detalhes={'documento_id': atual.pk, 'categoria_documento_id': atual.categoria_documento_id})
    return atual


def alterar_validade(pessoa, documento, validade_em):
    """Altera a validade com `definir_validade_documento` (R10). Nula = sem validade, nunca zero."""
    if validade_em is not None and not isinstance(validade_em, date):
        raise DocumentoRecusado(MENSAGEM_VALIDADE_INVALIDA)
    with com_permissao(pessoa, 'definir_validade_documento'), transaction.atomic():
        atual = (Documento.objects.select_for_update(of=('self',))
                 .select_related('fazenda', 'estudo', 'categoria_dado').get(pk=documento.pk))
        if not pode(pessoa, 'definir_validade_documento', atual.fazenda, categoria=atual.categoria_dado):
            raise PermissionDenied
        if not _revisao_visivel(pessoa, atual.fazenda, atual.revisao_id, para_escrita=True):
            raise PermissionDenied  # revisão em análise/arquivada: escrita exige `ver_revisao_em_analise` (R8)
        if not _estudo_para_escrita(atual.estudo, atual.fazenda):
            raise PermissionDenied  # estudo arquivado: mesma regra do envio, mesmo com `revisao_id` nulo
        if atual.estado not in ('ativo', 'arquivado'):
            raise DocumentoRecusado('Validade só muda em documento ativo ou arquivado.')
        Documento.objects.filter(pk=atual.pk).update(validade_em=validade_em)
        atual.refresh_from_db()  # devolve a validade gravada, não a lida antes do update
        auditar('documento_validade_alterada', pessoa, atual, empresa_id=atual.empresa_id, detalhes={'documento_id': atual.pk})
    return atual


def _pode_eliminar(pessoa, fazenda):
    """Eliminação exige empresa ou plataforma, como a função `documento_eliminar` e a RLS. O Administrador só de
    fazenda tem a ação no alvo fazenda, mas não passa aqui: a mesma checagem de escopo, sobre `Empresa`, sem segundo
    mecanismo. Empresa ou fazenda arquivada nega (a ação é escrita), antes de qualquer chamada ao provedor."""
    empresa = Empresa.objects.filter(pk=fazenda.empresa_id).first()
    return empresa is not None and pode(pessoa, 'eliminar_documento', empresa) and not escopo_arquivado(fazenda)


def eliminar_documento(pessoa, documento, justificativa):
    """Elimina definitivamente (R23): só com `eliminar_documento` na empresa e justificativa. Numa só transação, roda a
    função de banco e a auditoria; o asset no provedor é apagado depois do commit. Falha de SQL ou da auditoria não
    apaga nada. Falha do provedor depois do commit não reverte a eliminação: o asset sem linha vira órfão e
    `limpar_anexos_orfaos` o remove pela listagem (tag `phati-anexo`, idade mínima). Deixa só o registro-sombra."""
    if not isinstance(justificativa, str) or '\x00' in justificativa or not justificativa.strip():
        raise DocumentoRecusado('Justificativa obrigatória para eliminar.')
    with com_permissao(pessoa, 'eliminar_documento'):
        atual = Documento.objects.select_related('fazenda').filter(pk=documento.pk).exclude(estado='eliminado').first()
        if atual is None:
            raise PermissionDenied
        if not _pode_eliminar(pessoa, atual.fazenda):
            raise PermissionDenied  # negado antes de qualquer chamada ao provedor
        if atual.estado == 'pendente':  # envio em curso: eliminar agora apagaria um asset que pode estar subindo
            raise DocumentoRecusado('Envio em andamento: não é possível eliminar agora.')
        public_id, recurso = atual.cloud_public_id, atual.cloud_resource_type
        arm = armazenamento_atual() if public_id else None
        if arm is not None and not arm.disponivel():
            # `ArmazenamentoDesligado.apagar` é no-op: interromper antes de zerar a linha, senão a sombra perde o asset.
            raise AnexosDesligados(MENSAGEM_ANEXOS_DESLIGADOS)
        with transaction.atomic(), connections[DEFAULT_DB_ALIAS].cursor() as consulta:
            consulta.execute('SELECT documento_eliminar(%s, %s, %s)', [atual.pk, pessoa.pk, justificativa.strip()])
            if not consulta.fetchone()[0]:
                raise PermissionDenied
            auditar('documento_eliminado', pessoa, atual, empresa_id=atual.empresa_id,
                    detalhes={'documento_id': atual.pk, 'justificativa': justificativa.strip()})
            # dentro do contexto: sob o papel `app` a linha-sombra só é lida com a RLS da pessoa (achado A)
            atual.refresh_from_db()
    # Fora da transação: a linha já está eliminada (`cloud_public_id` zerado pela função). `public_id` foi lido antes.
    if arm is not None:
        try:
            arm.apagar(public_id, recurso)
        except FalhaDeArmazenamento:
            pass  # shortcut: asset órfão sem linha; `limpar_anexos_orfaos` apaga pela listagem após a idade mínima
    return atual


def criar_categoria(pessoa, empresa, nome, validade_usual_dias):
    """Cria categoria da empresa com `pode_gerenciar_categoria` (R21). Validade nula = sem validade usual."""
    nome, validade_usual_dias = _validar_categoria(nome, validade_usual_dias)
    with com_permissao_categoria(pessoa, empresa.pk):
        try:
            with transaction.atomic():
                categoria = CategoriaDocumento.objects.create(empresa=empresa, nome=nome, validade_usual_dias=validade_usual_dias)
        except IntegrityError:
            raise DocumentoRecusado(MENSAGEM_CATEGORIA_DUPLICADA) from None
        auditar('documento_categoria_criada', pessoa, categoria, empresa_id=empresa.pk,
                detalhes={'categoria_documento_id': categoria.pk})
    return categoria


def editar_categoria(pessoa, categoria, nome, validade_usual_dias, *, nome_visto, validade_vista):
    """Edita a categoria só se ela ainda está como a pessoa a viu (`nome_visto`, `validade_vista`). A linha é travada:
    edição concorrente que já gravou vira 409 (`CategoriaDesatualizada`), sem sobrescrever em silêncio (R21)."""
    nome, validade_usual_dias = _validar_categoria(nome, validade_usual_dias)
    with com_permissao_categoria(pessoa, categoria.empresa_id):
        try:
            with transaction.atomic():
                atual = CategoriaDocumento.objects.select_for_update().filter(pk=categoria.pk).first()
                if atual is None:
                    raise PermissionDenied
                if (atual.nome, atual.validade_usual_dias) != (nome_visto, validade_vista):
                    raise CategoriaDesatualizada(MENSAGEM_CATEGORIA_DESATUALIZADA)
                CategoriaDocumento.objects.filter(pk=categoria.pk).update(nome=nome, validade_usual_dias=validade_usual_dias)
        except IntegrityError:
            raise DocumentoRecusado(MENSAGEM_CATEGORIA_DUPLICADA) from None
        auditar('documento_categoria_alterada', pessoa, categoria, empresa_id=categoria.empresa_id,
                detalhes={'categoria_documento_id': categoria.pk})
        categoria.refresh_from_db()  # dentro do contexto: sob o papel `app` a linha só é lida com a RLS da pessoa
    return categoria


def arquivar_categoria(pessoa, categoria, agora=None):
    agora = agora or timezone.now()
    with com_permissao_categoria(pessoa, categoria.empresa_id), transaction.atomic():
        CategoriaDocumento.objects.filter(pk=categoria.pk).update(
            arquivada_em=agora, arquivada_por=pessoa, arquivamento=uuid.uuid4())
        auditar('documento_categoria_arquivada', pessoa, categoria, empresa_id=categoria.empresa_id,
                detalhes={'categoria_documento_id': categoria.pk})
        categoria.refresh_from_db()  # dentro do contexto (RLS da pessoa), devolve o estado gravado
    return categoria


def listar_categorias(pessoa, empresa, *, incluir_arquivadas=False):
    """Categorias da empresa para quem usa ou gere documento. Sem nenhuma dessas ações a lista sai vazia."""
    with com_permissao(pessoa, *_ACOES_DE_LISTA):
        consulta = CategoriaDocumento.objects.filter(empresa=empresa)
        return list(consulta if incluir_arquivadas else consulta.filter(arquivada_em__isnull=True))


def _validar_categoria(nome, validade_usual_dias):
    if not isinstance(nome, str) or not nome.strip() or len(nome.strip()) > _NOME_CATEGORIA_MAXIMO or '\x00' in nome:
        raise DocumentoRecusado('Nome de categoria inválido.')
    if validade_usual_dias is not None and (isinstance(validade_usual_dias, bool)
                                            or not isinstance(validade_usual_dias, int) or validade_usual_dias < 1):
        raise DocumentoRecusado('Validade usual deve ser inteiro positivo em dias, ou vazia.')
    if validade_usual_dias is not None:
        try:
            _ = date.today() + timedelta(days=validade_usual_dias)
        except (OverflowError, ValueError):
            raise DocumentoRecusado('Validade usual não cabe em uma data.') from None
    return nome.strip(), validade_usual_dias


def ajustar_cota(pessoa, fazenda, cota_bytes):
    """Define, altera ou limpa (nulo = sem limite) a cota da fazenda (R24, R25). Só Administrador da empresa inteira
    ou da plataforma (`pode` sobre `Empresa`). Trava por fazenda; audita os valores anterior e novo em bytes."""
    if cota_bytes is not None and (isinstance(cota_bytes, bool) or not isinstance(cota_bytes, int) or cota_bytes < 1):
        raise DocumentoRecusado('Informe um inteiro positivo em bytes, ou deixe vazio para sem limite.')
    # A empresa é lida dentro do contexto de RLS da ação: sob o papel `app`, fora dele a linha some (achado do teste RLS).
    with com_permissao(pessoa, 'ajustar_cota_armazenamento'):
        empresa = Empresa.objects.filter(pk=fazenda.empresa_id).first()
        if empresa is None or escopo_arquivado(fazenda) or not pode(pessoa, 'ajustar_cota_armazenamento', empresa):
            raise PermissionDenied
        with transaction.atomic():
            _travar_cota(fazenda.pk)
            cota = CotaArmazenamento.objects.select_for_update().filter(fazenda=fazenda).first()
            anterior = cota.cota_bytes if cota is not None else None
            if cota is None:
                cota = CotaArmazenamento.objects.create(fazenda=fazenda, empresa=empresa, cota_bytes=cota_bytes, ajustado_por=pessoa)
            else:
                CotaArmazenamento.objects.filter(pk=cota.pk).update(cota_bytes=cota_bytes, ajustado_por=pessoa, ajustado_em=timezone.now())
            auditar('cota_armazenamento_alterada', pessoa, cota, empresa_id=empresa.pk, detalhes={
                'fazenda_id': fazenda.pk, 'cota_anterior_bytes': anterior, 'cota_nova_bytes': cota_bytes,
            })
    return cota_bytes


def uso_por_empresa(pessoa):
    """Uso e cota de cada empresa, só para o Administrador da plataforma (R26). Fazenda sem cota não conta como zero."""
    if not pode(pessoa, 'ver_armazenamento_plataforma'):
        raise PermissionDenied
    with com_permissao(pessoa, 'ver_armazenamento_plataforma'):
        usos = {linha['empresa_id']: linha['total'] for linha in Documento.objects.filter(
            estado__in=ESTADOS_QUE_RESERVAM).values('empresa_id').annotate(total=Sum('tamanho_bytes'))}
        # Fazendas, fazendas com cota e soma das cotas numa só consulta (snapshot consistente); a contagem de fazenda sem
        # limite deriva das duas, sem consulta por empresa que possa ver estados diferentes.
        empresas = Empresa.objects.order_by('nome').annotate(
            total_fazendas=Count('fazenda', distinct=True),
            fazendas_com_cota=Count('fazenda', distinct=True,
                                    filter=Q(fazenda__cota_armazenamento__cota_bytes__isnull=False)),
            soma_cotas_bytes=Sum('fazenda__cota_armazenamento__cota_bytes'),
        ).values('id', 'nome', 'total_fazendas', 'fazendas_com_cota', 'soma_cotas_bytes')
        return [{
            'empresa_id': linha['id'], 'nome': linha['nome'], 'uso_bytes': usos.get(linha['id'], 0),
            'fazendas': linha['total_fazendas'], 'fazendas_com_cota': linha['fazendas_com_cota'],
            'fazendas_sem_limite': linha['total_fazendas'] - linha['fazendas_com_cota'],
            'soma_cotas_bytes': linha['soma_cotas_bytes'] or 0,
        } for linha in empresas]


def resumo_da_plataforma(pessoa):
    """Total da conta e uso por empresa (R26). O total é a soma do mesmo `SUM` da lista; nunca soma cota."""
    empresas = uso_por_empresa(pessoa)
    return {'uso_total_bytes': sum(empresa['uso_bytes'] for empresa in empresas), 'empresas': empresas}


# --- Apoio às rotas de página (016 T4.1): a view pede o alvo e o serviço decide a permissão -------------------------------


def empresa_para_cota(pessoa, empresa_id):
    """Empresa da tela de cota: só Administrador da empresa inteira ou da plataforma (R24). `PermissionDenied` = 404."""
    with com_permissao(pessoa, 'ajustar_cota_armazenamento'):
        empresa = Empresa.objects.filter(pk=empresa_id).first()
        if empresa is None or not pode(pessoa, 'ajustar_cota_armazenamento', empresa):
            raise PermissionDenied
    return empresa


def fazenda_com_acao(pessoa, empresa_id, fazenda_id, acao):
    """Fazenda da URL com a `acao` exercida nela; fora do escopo ou sem a ação, `PermissionDenied` (404 na rota)."""
    with com_permissao(pessoa, acao):
        fazenda = Fazenda.objects.filter(pk=fazenda_id, empresa_id=empresa_id).first()
        if fazenda is None or not pode(pessoa, acao, fazenda):
            raise PermissionDenied
    return fazenda


def alvos_do_envio(pessoa, empresa_id, fazenda_id, *, estudo_id=None, revisao_id=None,
                   categoria_documento_id=None, categoria_dado_id=None):
    """(fazenda, estudo, revisao, categoria, categoria_dado) do POST de envio, lidos sob `subir_documento`.

    Negam (`PermissionDenied`) antes de qualquer arquivo ser lido: alvo fora do escopo, categoria informada inexistente ou
    de outra empresa, revisão incoerente ou que não aceita escrita, e `subir_documento` negado na categoria de dado
    informada (016 R7). Categoria não informada volta `None`: é campo ausente, recusado com 400 pela rota, e só depois de
    o alvo passar. `enviar_documento` confere de novo (a camada de serviço não depende da rota)."""
    fazenda = fazenda_com_acao(pessoa, empresa_id, fazenda_id, 'subir_documento')
    with com_permissao(pessoa, 'subir_documento'):
        estudo = revisao = None
        if estudo_id is not None:
            estudo = Estudo.objects.filter(pk=estudo_id, fazenda_id=fazenda.pk).first()
            if estudo is None:
                raise PermissionDenied
        if revisao_id is not None:
            if estudo is None:
                raise PermissionDenied
            revisao = RevisaoEstudo.objects.filter(
                pk=revisao_id, estudo_id=estudo.pk, fazenda_id=fazenda.pk).first()
            if revisao is None:
                raise PermissionDenied
        categoria = (CategoriaDocumento.objects.filter(
            pk=categoria_documento_id, empresa_id=fazenda.empresa_id).first()
            if categoria_documento_id is not None else None)
        categoria_dado = (CategoriaDado.objects.filter(
            pk=categoria_dado_id, empresa_id=fazenda.empresa_id).first()
            if categoria_dado_id is not None else None)
        if categoria_dado is not None:
            _exigir_pode_subir(pessoa, fazenda, categoria_dado)
        _exigir_revisao_gravavel(pessoa, fazenda, revisao)
    if (categoria_documento_id is not None and categoria is None) or (categoria_dado_id is not None and categoria_dado is None):
        raise PermissionDenied
    return fazenda, estudo, revisao, categoria, categoria_dado


def documento_para_acao(pessoa, publico_id, acao):
    """Documento pelo `publico_id` para arquivar ou alterar a validade: `acao` na fazenda, a categoria do dado e a
    visibilidade de escrita da revisão/estudo (R7, R8). Fora do escopo ou negado, `PermissionDenied`."""
    with com_permissao(pessoa, acao):
        documento = (Documento.objects.select_related('fazenda', 'estudo', 'revisao', 'categoria_dado')
                     .filter(publico_id=publico_id).exclude(estado='eliminado').first())
        if documento is None:
            raise PermissionDenied
        if not pode(pessoa, acao, documento.fazenda, categoria=documento.categoria_dado):
            raise PermissionDenied
        if not _revisao_visivel(pessoa, documento.fazenda, documento.revisao_id, para_escrita=True):
            raise PermissionDenied
        if not _estudo_para_escrita(documento.estudo, documento.fazenda):
            raise PermissionDenied
    return documento


def documento_para_eliminar(pessoa, publico_id):
    """Documento pelo `publico_id` para a eliminação definitiva: a mesma decisão de `_pode_eliminar` (R23)."""
    with com_permissao(pessoa, 'eliminar_documento'):
        documento = (Documento.objects.select_related('fazenda').filter(publico_id=publico_id)
                     .exclude(estado='eliminado').first())
        if documento is None or not _pode_eliminar(pessoa, documento.fazenda):
            raise PermissionDenied
    return documento


# shortcut: idade mínima técnica para a limpeza tocar em asset ou linha pendente/falhou, valor inicial não medido;
# suba só com medição do upload real. Configurável pelo comando (`--idade-minima-segundos`).
IDADE_MINIMA_ORFAO_SEGUNDOS = 3600


def _idade_minima_efetiva(idade_minima_segundos):
    """Nunca menor que o prazo máximo de uma tentativa de upload: um `pendente` ainda em curso não é cancelado."""
    return max(idade_minima_segundos, settings.ANEXO_PRAZO_SEGUNDOS)


def _linhas_interrompidas(limite):
    return list(Documento.objects.filter(estado__in=('pendente', 'falhou'), criado_em__lt=limite)
                .exclude(cloud_public_id=None).values_list('pk', 'cloud_public_id', 'cloud_resource_type'))


def _apagar_linha_interrompida(arm, pessoa, pk, public_id, recurso):
    """(apagados, ignorados). Só apaga se a transição `pendente`→`falhou` venceu ou a linha já era `falhou`: um envio
    que venceu a corrida virou `ativo` e o asset é preservado. A transição commita antes do `apagar`, então falha do
    provedor (ou da listagem depois) não a desfaz."""
    with com_permissao(pessoa, 'ver_armazenamento_plataforma'), transaction.atomic():
        transicao = Documento.objects.filter(pk=pk, estado='pendente').update(estado='falhou')
        if not transicao and not Documento.objects.filter(pk=pk, estado='falhou').exists():
            return 0, 0
    try:
        arm.apagar(public_id, recurso)
        return 1, 0
    except FalhaDeArmazenamento:
        return 0, 1


def _apagar_asset_sem_linha(arm, pessoa, item, limite):
    """(apagados, ignorados). Só asset com a tag, sob o prefixo, sem linha em nenhum estado e com idade conferida."""
    if TAG_ANEXO not in item.tags:
        return 0, 0
    with com_permissao(pessoa, 'ver_armazenamento_plataforma'):
        if Documento.objects.filter(cloud_public_id=item.public_id).exists():
            return 0, 0  # tem linha (inclusive recente ou sem data): não é órfão, não conta em ignorados
    if item.criado_em is None or item.criado_em >= limite:
        return 0, 1  # sem linha, sem idade ou recente: não há como provar que é órfão
    try:
        arm.apagar(item.public_id, item.resource_type)
        return 1, 0
    except FalhaDeArmazenamento:
        return 0, 1


def limpar_anexos_orfaos(pessoa, agora=None, idade_minima_segundos=IDADE_MINIMA_ORFAO_SEGUNDOS):
    """Apaga o que sobrou de envio interrompido (016 T3.3, R1, R11, R12). Devolve (por linha, sem linha, ignorados).

    1. Linhas `pendente`/`falhou` mais velhas que a idade efetiva: marca `falhou` (CAS só de `pendente`) e, depois do
       commit, apaga o asset pelo `public_id` (cobre a resposta perdida no upload).
    2. Asset com a tag `phati-anexo`, sob `anexos/`, sem linha em nenhum estado e com idade maior que a mínima: apaga.
       Asset sem `criado_em` na listagem não é apagado (sem idade não há como provar que é órfão).
    A idade efetiva nunca é menor que `ANEXO_PRAZO_SEGUNDOS`: um upload ainda em curso não é cancelado. Idempotente:
    apagar asset inexistente é sucesso no adaptador. Falha de um asset conta em `ignorados` e não para a limpeza."""
    agora = agora or timezone.now()
    limite = agora - timedelta(seconds=_idade_minima_efetiva(idade_minima_segundos))
    arm = armazenamento_atual()
    if not arm.disponivel():
        raise AnexosDesligados(MENSAGEM_ANEXOS_DESLIGADOS)
    por_linha = sem_linha = ignorados = 0
    with com_permissao(pessoa, 'ver_armazenamento_plataforma'):
        if not pode(pessoa, 'ver_armazenamento_plataforma'):
            raise PermissionDenied
        velhas = _linhas_interrompidas(limite)
    for pk, public_id, recurso in velhas:
        apagados, falhas = _apagar_linha_interrompida(arm, pessoa, pk, public_id, recurso)
        por_linha += apagados
        ignorados += falhas
    for item in arm.listar(PREFIXO_ANEXOS):
        apagados, falhas = _apagar_asset_sem_linha(arm, pessoa, item, limite)
        sem_linha += apagados
        ignorados += falhas
    return por_linha, sem_linha, ignorados
