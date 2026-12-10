"""Serviço de anexos de fazenda (016 R3, R7, R8, R9, R10, R11, R15, R16, R21, R23, R24, R25, R26; T3.2).

Toda ação chama `pode()` no servidor e a checagem de cota usa a mesma trava por fazenda. O envio grava a linha
`pendente` (reserva a cota) em transação própria, faz o upload fora de qualquer transação e só então marca `ativo`.
Atualizações usam `queryset.update` com as colunas que o papel `app` pode alterar (migração 0007): nunca `save()`.
"""

import uuid
from datetime import date, timedelta

from django.conf import settings
from django.core.exceptions import PermissionDenied
from django.db import DEFAULT_DB_ALIAS, DatabaseError, IntegrityError, connections, transaction
from django.db.models import Count, Q, Sum
from django.db.models.functions import Coalesce
from django.utils import timezone

from catalogo.alcance import revisoes_atuais, revisoes_consultaveis, revisoes_consultaveis_em_lote
from catalogo.armazenamento import (
    MENSAGEM_ANEXOS_DESLIGADOS, PREFIXO_ANEXOS, TAG_ANEXO, AnexosDesligados, ArmazenamentoDesligado,
    FalhaDeArmazenamento, armazenamento_atual,
)
from catalogo.conteudo_documento import ConteudoRecusado, RECURSO_BRUTO, nome_sanitizado, validar
from catalogo.link_drive import MENSAGENS_DE_LINK, LinkDriveInvalido, validar_link_drive
from catalogo.models import (
    CategoriaDocumento, CotaArmazenamento, Documento, Estudo, RevisaoEstudo, VinculoDocumentoFeicao,
)
from comum.auditoria import auditar
from comum.models import EventoAuditoria
from permissao.categorias_dado import PREFIXO_TRAVA_CATEGORIA_DADO
from permissao.models import CategoriaDado
from permissao.pode import com_permissao, com_permissao_categoria, escopo_arquivado, pode, pode_gerenciar_categoria
from territorio.models import Empresa, Fazenda

# Estados que reservam cota (R24/R25): `falhou` e `eliminado` não somam. Download nunca consulta a cota.
ESTADOS_QUE_RESERVAM = ('pendente', 'ativo', 'arquivado')
# shortcut: prefixo da trava de cota por fazenda, distinto do de cargo (0xC0C0). Valor técnico, não medido.
_PREFIXO_TRAVA_COTA = 0xC07A
# shortcut: prefixo da trava por categoria, distinto do de cota e do de cargo. Valor técnico, não medido.
_PREFIXO_TRAVA_CATEGORIA = 0xCA7E
# Mesma chave da trava de `permissao.categorias_dado.travar_categorias_dado` (arquivar, convite e concessão): o envio espera com teto.
_NOME_CATEGORIA_MAXIMO = 200
_ACOES_DE_LISTA = ('subir_documento', 'baixar_documento', 'gerenciar_categoria_documento')
MENSAGEM_CATEGORIA_DESATUALIZADA = 'A categoria mudou desde que você abriu o formulário. Recarregue.'
MENSAGEM_ENVIO_EM_ANDAMENTO = 'Envio já em andamento.'
MENSAGEM_TRAVA_OCUPADA = 'Outra operação na fazenda está em andamento. Tente de novo em instantes.'  # 409 na casca
MENSAGEM_TRAVA_CATEGORIA_OCUPADA = 'Outra operação na categoria está em andamento. Tente de novo em instantes.'  # 409 na casca
MENSAGEM_TRAVA_CATEGORIA_DADO_OCUPADA = 'Outra operação na categoria de dado está em andamento. Tente de novo em instantes.'  # 409 na casca
MENSAGENS_DE_TRAVA_OCUPADA = frozenset({MENSAGEM_TRAVA_OCUPADA, MENSAGEM_TRAVA_CATEGORIA_OCUPADA, MENSAGEM_TRAVA_CATEGORIA_DADO_OCUPADA})  # recusa "em andamento" (409)
_SQLSTATE_TRAVA_INDISPONIVEL = '55P03'  # lock_not_available: estouro de `lock_timeout` no PostgreSQL
# Literais repetidos no módulo (Sonar): um nome só, para a recusa e para o conjunto `MENSAGENS_DE_RECUSA`.
MENSAGEM_VALIDADE_INVALIDA = 'Validade inválida.'
MENSAGEM_CATEGORIA_INVALIDA = 'Categoria de documento inválida.'
MENSAGEM_CATEGORIA_DUPLICADA = 'Já existe categoria ativa com esse nome.'
MENSAGEM_CATEGORIA_JA_ATIVA = 'Esta categoria já está ativa.'
MENSAGEM_ESTADO_NAO_ARQUIVADO = 'Só documento arquivado pode ser desarquivado.'
MENSAGEM_LINK_NOME = 'Informe o nome de exibição do link.'  # R29: o nome digitado é o rótulo da linha
MENSAGEM_COTA_EXCEDIDA = 'Cota de armazenamento da fazenda excedida. Novos envios bloqueados.'
# Textos fixos que a rota pode devolver ao usuário (016 R3, R21; CodeQL: a resposta não repassa texto de exceção). Os
# literais de `DocumentoRecusado` e de `ConteudoRecusado` (`conteudo_documento.py`) entram aqui; teste confere o conjunto.
MENSAGENS_DE_RECUSA = frozenset({
    MENSAGEM_VALIDADE_INVALIDA, 'Validade usual deve ser inteiro positivo em dias, ou vazia.',
    'Validade usual da categoria não cabe em uma data.', 'Validade usual não cabe em uma data.',
    'Justificativa obrigatória para eliminar.', MENSAGEM_CATEGORIA_INVALIDA, 'Nome de categoria inválido.',
    MENSAGEM_CATEGORIA_DUPLICADA, MENSAGEM_CATEGORIA_JA_ATIVA, 'Informe um inteiro positivo em bytes, ou deixe vazio para sem limite.',
    'Só documento ativo pode ser arquivado.', MENSAGEM_ESTADO_NAO_ARQUIVADO, 'Validade só muda em documento ativo ou arquivado.',
    'Envio em andamento: não é possível eliminar agora.', 'Arquivo vazio.', 'Arquivo acima do limite de anexo.',
    'HTML e SVG não são aceitos como anexo.', 'Arquivo com entradas demais.',
    'Arquivo com macro, objeto incorporado ou embeddings.', 'Arquivo com macro habilitada.',
    'Arquivo com construção perigosa.', 'Arquivo com DTD ou entidade não aceito.', 'Arquivo com relação externa.',
    'Arquivo com nome de entrada duplicado.', 'Método de compressão não aceito.',
    'Arquivo descompactado grande demais.', 'Extensão não corresponde ao conteúdo do arquivo.',
    'Formato de arquivo não aceito.', MENSAGEM_ENVIO_EM_ANDAMENTO,
}) | MENSAGENS_DE_TRAVA_OCUPADA | MENSAGENS_DE_LINK | {MENSAGEM_LINK_NOME}


class CotaExcedida(Exception):
    """Recusa pela cota da fazenda (409): envio ou desarquivar. Nada é criado nem enviado ao provedor (R24, R27).
    `mensagem` é o texto que a rota devolve; sempre montado aqui, nunca vindo de exceção externa."""

    def __init__(self, mensagem=MENSAGEM_COTA_EXCEDIDA):
        super().__init__(mensagem)
        self.mensagem = mensagem


def texto_mb(valor_bytes):
    """MB decimal (1 MB = 1.000.000 bytes) sem zeros à direita, com vírgula. Uma só formatação para a casca e a auditoria."""
    # 6 casas: 1 MB = 1.000.000 bytes, então 6 casas são exatas. Com 2, 1 byte de cota saía "0 MB" (016 T7.1, fazenda.spec.js).
    return f'{valor_bytes / 1_000_000:.6f}'.rstrip('0').rstrip('.').replace('.', ',')


def mensagem_de_cota(uso, cota):
    """Texto de R25 com uso e cota, o mesmo no envio (409) e no desarquivar (409): montado aqui, nunca de exceção externa."""
    return (f'Cota de armazenamento da fazenda excedida (uso {texto_mb(uso)} MB de {texto_mb(cota)} MB). '
            'Novos envios bloqueados; baixe, elimine ou ajuste a cota.')


class CategoriaDesatualizada(Exception):
    """Edição de categoria com valores vistos diferentes dos atuais (409): outra edição ganhou a corrida (R21)."""


class DocumentoRecusado(ValueError):
    """Entrada inválida (400): conteúdo, validade, justificativa, cota ou nome. A mensagem não traz conteúdo do arquivo."""


def _travar_consultiva(prefixo, identificador, mensagem=MENSAGEM_TRAVA_OCUPADA):
    """Trava consultiva transacional: libera no fim da transação atual. Chamar dentro de `transaction.atomic()`.

    A espera tem teto (`settings.ANEXO_ESPERA_TRAVA_MS`, PR 138 G3): trava ocupada além dele vira recusa com `mensagem`, não
    fila sem fim. O teto vale só para a aquisição: o savepoint desfaz o `set_config` no estouro, e o `lock_timeout` anterior
    volta depois de travar (um `set_config(..., true)` solto valeria para a transação inteira e estouraria as travas seguintes)."""
    chave = (prefixo << 32) | (identificador & 0xFFFFFFFF)
    espera = f'{settings.ANEXO_ESPERA_TRAVA_MS}ms'
    with connections[DEFAULT_DB_ALIAS].cursor() as consulta:
        consulta.execute("SELECT current_setting('lock_timeout')")
        anterior = consulta.fetchone()[0]
        try:
            with transaction.atomic(using=DEFAULT_DB_ALIAS):  # savepoint: o estouro desfaz o teto e a transação segue usável
                consulta.execute("SELECT set_config('lock_timeout', %s, true)", [espera])
                consulta.execute('SELECT pg_advisory_xact_lock(%s)', [chave])
        except DatabaseError as erro:
            if getattr(erro.__cause__, 'sqlstate', None) == _SQLSTATE_TRAVA_INDISPONIVEL:
                raise DocumentoRecusado(mensagem) from None
            raise
        consulta.execute("SELECT set_config('lock_timeout', %s, true)", [anterior])


def _travar_cota(fazenda_id):
    """Trava consultiva da cota da fazenda até o fim da transação atual (R24). Chamar dentro de `transaction.atomic()`."""
    _travar_consultiva(_PREFIXO_TRAVA_COTA, fazenda_id)


def _travar_categoria(categoria_id):
    """Trava da categoria até o fim da transação (R21): o envio e `arquivar_categoria` disputam a mesma trava, então a
    checagem de categoria ativa e a gravação não cruzam uma arquivação. Sempre antes da trava de cota (mesma ordem)."""
    _travar_consultiva(_PREFIXO_TRAVA_CATEGORIA, categoria_id, MENSAGEM_TRAVA_CATEGORIA_OCUPADA)


def uso_bytes(fazenda):
    """Bytes que a fazenda consome: `pendente`, `ativo` e `arquivado` (R25). `falhou` e `eliminado` não entram."""
    return Documento.objects.filter(fazenda=fazenda, estado__in=ESTADOS_QUE_RESERVAM).aggregate(
        total=Sum('tamanho_bytes'))['total'] or 0


def uso_por_fazenda(empresa_id):
    """Bytes por fazenda da empresa numa consulta, com o mesmo filtro de `uso_bytes`. Fazenda sem linha não aparece."""
    # Coalesce: fazenda só com links tem soma nula (link não tem tamanho); o total agregado é zero, o individual segue nulo.
    linhas = (Documento.objects.filter(empresa_id=empresa_id, estado__in=ESTADOS_QUE_RESERVAM)
              .order_by().values('fazenda_id').annotate(total=Coalesce(Sum('tamanho_bytes'), 0)))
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
    """Estudo aceito na escrita: da própria fazenda. Estudo arquivado segue editável nos anexos (decisão do mantenedor,
    2026-12-06: arquivar estudo não muda a vigência da revisão). Documento sem estudo passa."""
    return estudo is None or estudo.fazenda_id == fazenda.pk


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
    return _validade_usual(categoria, hoje)


def _validade_usual(categoria, hoje):
    """Data do envio mais a validade usual da categoria; sem validade usual, nula (não informado, nunca zero)."""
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
    if categoria is None:  # sem categoria não há anexo (R7): recusa de negócio, não AttributeError
        raise DocumentoRecusado(MENSAGEM_CATEGORIA_INVALIDA)
    if categoria.empresa_id != fazenda.empresa_id:  # arquivada não recusa aqui: a chave repetida ainda devolve o documento
        raise DocumentoRecusado(MENSAGEM_CATEGORIA_INVALIDA)
    if categoria_dado.empresa_id != fazenda.empresa_id:
        raise PermissionDenied


def _travar_categoria_dado(empresa_id):
    """Trava de categoria de dado do envio: a mesma chave de `travar_categorias_dado` (arquivar, convite e concessão), com
    teto de espera e recusa controlada (409) como as outras travas do envio (D180)."""
    _travar_consultiva(PREFIXO_TRAVA_CATEGORIA_DADO, empresa_id, MENSAGEM_TRAVA_CATEGORIA_DADO_OCUPADA)


def _travar_categorias_do_envio(categoria, fazenda):
    """Trava as duas categorias do envio, na ordem de sempre (documento, depois dado) e antes da cota (R21, D180). Só trava:
    se as duas estão ativas é `_exigir_categorias_ativas_do_envio`, depois da busca da chave. A trava segura o estado até o
    commit, então a checagem e a gravação não cruzam uma arquivação. A busca da chave vem antes da checagem para que o
    repetido devolva o documento mesmo com a categoria arquivada depois do primeiro envio (CodeRabbit, PR 141)."""
    _travar_categoria(categoria.pk)
    _travar_categoria_dado(fazenda.empresa_id)


def _exigir_categorias_ativas_do_envio(categoria, categoria_dado, fazenda):
    """Categorias da empresa da fazenda ainda ativas, relidas sob as travas de `_travar_categorias_do_envio`. Só chave nova
    chega aqui: chave já usada devolve o documento antes."""
    if not CategoriaDocumento.objects.filter(pk=categoria.pk, empresa_id=fazenda.empresa_id, arquivada_em__isnull=True).exists():
        raise DocumentoRecusado(MENSAGEM_CATEGORIA_INVALIDA)
    if not CategoriaDado.objects.filter(pk=categoria_dado.pk, empresa_id=fazenda.empresa_id, arquivada_em__isnull=True).exists():
        raise DocumentoRecusado(MENSAGEM_CATEGORIA_INVALIDA)


def _travar_revisao_gravavel(pessoa, fazenda, revisao):
    """Revisão travada e reavaliada na transação do envio (R8, R11): se deixou de aceitar escrita durante o envio, recusa.
    `no_key=True` (FOR NO KEY UPDATE): o INSERT de documento que referencia a revisão pede KEY SHARE, e o FOR UPDATE pleno
    dessa trava daria deadlock com ele (mesmo molde de `catalogo/revisao.py`)."""
    travada = RevisaoEstudo.objects.select_for_update(no_key=True).filter(pk=revisao.pk).first()
    if travada is None or not _revisao_visivel(pessoa, fazenda, revisao.pk, para_escrita=True):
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
    # As categorias já foram checadas sob as travas em `enviar_documento` (`_exigir_categorias_ativas_do_envio`), na mesma transação.
    # Data-base local (America/Sao_Paulo), a mesma de `validade_sugerida`: envio às 22h locais não vira o dia seguinte.
    validade = _validade_do_envio(pessoa, fazenda, categoria_dado, categoria, validade_em, timezone.localtime(agora).date())
    _travar_cota(fazenda.pk)
    cota = _cota_da_fazenda(fazenda)
    if cota is not None and uso_bytes(fazenda) + conteudo.tamanho_bytes > cota:
        raise CotaExcedida(mensagem_de_cota(uso_bytes(fazenda), cota))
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
            # Estudo travado e relido sob a trava: se sumiu ou saiu da fazenda durante o upload, o envio não ativa.
            if estudo is not None:
                estudo_travado = Estudo.objects.select_for_update().filter(pk=estudo.pk).first()
                if estudo_travado is None or not _estudo_para_escrita(estudo_travado, fazenda):
                    raise PermissionDenied
            # A revisão também é travada e reavaliada: se deixou de aceitar escrita (arquivada, ou em análise sem
            # `ver_revisao_em_analise`) durante o upload, o envio não ativa e a compensação apaga o asset (R8, R11).
            if revisao is not None:
                _travar_revisao_gravavel(pessoa, fazenda, revisao)
            # CAS: a limpeza pode ter marcado `falhou` enquanto o upload corria; então o envio não ativa e apaga o asset.
            if Documento.objects.filter(pk=documento.pk, estado='pendente').update(estado='ativo') != 1:
                raise FalhaDeArmazenamento('Envio cancelado: a linha saiu de pendente durante o upload.')
            documento.refresh_from_db()
            auditar('documento_enviado', pessoa, documento, empresa_id=fazenda.empresa_id, detalhes={
                'documento_id': documento.pk, 'fazenda_id': fazenda.pk,
                'estudo_id': estudo.pk if estudo else None, 'revisao_id': revisao.pk if revisao else None,
                'categoria_documento_id': categoria.pk, 'categoria_dado_id': categoria_dado.pk,
                'origem': 'arquivo', 'tamanho_bytes': tamanho_bytes, 'formato': formato,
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
        raise PermissionDenied  # estudo de outra fazenda: escrita negada (estudo arquivado segue aceito)
    with com_permissao(pessoa, 'subir_documento'):
        _exigir_pode_envio(pessoa, fazenda, categoria, categoria_dado, revisao)
        _travar_categorias_do_envio(categoria, fazenda)  # categorias antes da cota: a mesma ordem de trava em todo envio
        if chave_envio is not None:
            _travar_cota(fazenda.pk)  # trava da fazenda: lookup da chave e reserva formam uma seção
            repetido = _documento_da_chave(fazenda, chave_envio)
            if repetido is not None:
                return _repetido(repetido)
        _exigir_categorias_ativas_do_envio(categoria, categoria_dado, fazenda)  # arquivada não entra em envio novo (D180)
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


def _link_validado(link):
    """Link do Drive (R30): recusa vira `DocumentoRecusado` com a mensagem fixa de `link_drive` (400), sem o valor digitado."""
    try:
        return validar_link_drive(link)
    except LinkDriveInvalido as erro:
        raise DocumentoRecusado(str(erro)) from None


def _nome_do_link(nome):
    """Nome de exibição digitado (R29): o mesmo sanitizador do arquivo (sem caminho, controle nem `<>`, até 255). Vazio é 400."""
    limpo = nome_sanitizado(nome)
    if limpo is None:
        raise DocumentoRecusado(MENSAGEM_LINK_NOME)
    return limpo


def enviar_link(pessoa, fazenda, link, nome, categoria, categoria_dado, *, validade_em=None, estudo=None, revisao=None,
                agora=None, chave_envio=None):
    """Anexo por link do Google Drive (016 R29, decisão 25): cria `ativo` direto, sem upload, sem `pendente`, sem compensação
    e sem cota (`tamanho_bytes` nulo: ausente, nunca zero). Permissão, categoria, validade e vínculo seguem o arquivo, e
    nada chama o armazenamento, então o link funciona sem `CLOUDINARY_URL`. Permissão antes do texto: 404 antes de 400."""
    agora = agora or timezone.now()
    if revisao is not None and estudo is None:
        estudo = revisao.estudo
    if not _estudo_para_escrita(estudo, fazenda):
        raise PermissionDenied
    with com_permissao(pessoa, 'subir_documento'):
        _exigir_pode_envio(pessoa, fazenda, categoria, categoria_dado, revisao)
        _travar_categorias_do_envio(categoria, fazenda)  # mesma ordem de trava do arquivo: categorias, depois cota
        link = _link_validado(link)
        nome_exibicao = _nome_do_link(nome)
        validade = _validade_do_envio(pessoa, fazenda, categoria_dado, categoria, validade_em,
                                      timezone.localtime(agora).date())
        if revisao is not None:  # antes da cota: a ordem de `desarquivar_documento` (revisão, depois cota), sem deadlock
            _travar_revisao_gravavel(pessoa, fazenda, revisao)
        if chave_envio is not None:
            _travar_cota(fazenda.pk)  # mesma trava da fazenda do arquivo: lookup da chave e criação formam uma seção
            repetido = _documento_da_chave(fazenda, chave_envio)
            if repetido is not None:
                return _repetido(repetido)
        _exigir_categorias_ativas_do_envio(categoria, categoria_dado, fazenda)  # arquivada não entra em envio novo (D180)
        try:
            with transaction.atomic():
                documento = Documento.objects.create(
                    empresa=fazenda.empresa, fazenda=fazenda, estudo=estudo, revisao=revisao,
                    categoria_documento=categoria, categoria_dado=categoria_dado, origem='link_drive', link_url=link,
                    nome_exibicao=nome_exibicao, tamanho_bytes=None, cloud_tag='', validade_em=validade, estado='ativo',
                    criado_por=pessoa, chave_envio=chave_envio,
                )
                auditar('documento_enviado', pessoa, documento, empresa_id=fazenda.empresa_id, detalhes={
                    'documento_id': documento.pk, 'fazenda_id': fazenda.pk,
                    'estudo_id': estudo.pk if estudo else None, 'revisao_id': revisao.pk if revisao else None,
                    'categoria_documento_id': categoria.pk, 'categoria_dado_id': categoria_dado.pk, 'origem': 'link_drive',
                })
        except IntegrityError:
            # Corrida pela UNIQUE da chave: a outra requisição venceu, então este envio é o repetido (como em `enviar_documento`).
            repetido = _documento_da_chave(fazenda, chave_envio)
            if repetido is None:
                raise
            return _repetido(repetido)
    return documento


def _listavel(pessoa, fazenda, documento, revisoes_visiveis):
    """Lista e contagem: `baixar_documento` na categoria do dado e visibilidade da revisão (R10, plan §Visibilidade).
    `revisoes_visiveis` (pks de `revisoes_consultaveis`) vem de uma consulta só, não uma por documento."""
    return (pode(pessoa, 'baixar_documento', fazenda, categoria=documento.categoria_dado)
            and (documento.revisao_id is None or documento.revisao_id in revisoes_visiveis))


def listar_documentos(pessoa, fazenda):
    """Anexos `ativo`, `arquivado` e `eliminado` que a pessoa pode ver, na mesma lista (decisões 3 e 20; o estado vem em `estado`).
    Sem `baixar_documento` a lista sai vazia."""
    with com_permissao(pessoa, 'baixar_documento'):
        # Eliminado entra como linha de registro-sombra (telas §6, decisão 3); sem download, o `baixar` recusa.
        # `fazenda` entra no select: a linha lê `fazenda` em `_acoes_da_linha`, e fora da RLS a relação some (500).
        candidatos = Documento.objects.filter(fazenda=fazenda, estado__in=('ativo', 'arquivado', 'eliminado')).select_related(
            'fazenda', 'categoria_dado', 'categoria_documento', 'revisao')
        revisoes_visiveis = set(revisoes_consultaveis(pessoa, fazenda).values_list('pk', flat=True))
        return [documento for documento in candidatos if _listavel(pessoa, fazenda, documento, revisoes_visiveis)]


def documentos_da_feicao(pessoa, fazenda, feicao_id):
    """Anexos vinculados à feição que a pessoa pode ler (spec 017, R21). O vínculo herda a permissão do documento:
    `baixar_documento` na categoria do dado e a visibilidade da revisão do anexo (016 R7, R8, `_listavel`). Sem ela, o
    anexo some da feição (404 por URL direta, na rota que vier). Só ativo e arquivado: pendente, falhou e eliminado não."""
    vinculos = VinculoDocumentoFeicao.objects.filter(fazenda=fazenda, feicao_id=feicao_id).select_related(
        'documento__categoria_dado', 'documento__revisao')
    with com_permissao(pessoa, 'baixar_documento'):
        # Dentro do bloco: sob o papel `app` a RLS das revisões só enxerga com o contexto de permissão (como em `listar_documentos`).
        revisoes_visiveis = set(revisoes_consultaveis(pessoa, fazenda).values_list('pk', flat=True))
        return [v.documento for v in vinculos if v.documento.estado in ('ativo', 'arquivado')
                and _listavel(pessoa, fazenda, v.documento, revisoes_visiveis)]


def contar_documentos_em_lote(pessoa, fazendas):
    """Anexos `ativo` visíveis por fazenda, em consultas fixas (a lista de fazendas paga por página, não por linha).
    Devolve `{fazenda_id: n}` só para as fazendas com a seção de anexos visível (`secoes_de_anexos_em_lote`): fora dela
    não há número nenhum no dicionário (ausente ≠ zero)."""
    com_secao = secoes_de_anexos_em_lote(pessoa, fazendas)
    if not com_secao:
        return {}
    contagem = dict.fromkeys(com_secao, 0)
    fazendas_com_secao = [f for f in fazendas if f.pk in com_secao]
    with com_permissao(pessoa, 'baixar_documento'):
        visiveis = set(revisoes_consultaveis_em_lote(pessoa, fazendas_com_secao).values_list('pk', flat=True))
        ativos = Documento.objects.filter(fazenda_id__in=contagem, estado='ativo').select_related('fazenda', 'categoria_dado')
        for documento in ativos:
            if _listavel(pessoa, documento.fazenda, documento, visiveis):
                contagem[documento.fazenda_id] += 1
    return contagem


def contar_documentos(pessoa, fazenda):
    """Só `ativo` conta como ativo: arquivado fica na lista e fora da contagem (R10, decisão 20). Mesma regra do lote.
    Sem `baixar_documento` numa categoria da empresa devolve 0 (contrato antigo, testado em test_documentos): quem mostra
    o número na tela checa `secao_de_anexos_visivel` antes, e a lista de fazendas usa o lote, que não devolve a fazenda."""
    return contar_documentos_em_lote(pessoa, [fazenda]).get(fazenda.pk, 0)


def documento_vencido(documento, hoje):
    """Vencido (decisão 22): `validade_em` anterior a hoje. Só marca o selo; nunca bloqueia download nem envio."""
    return documento.validade_em is not None and documento.validade_em < hoje


def _documento_de_leitura(pessoa, publico_id, *, incluir_eliminado=False):
    """Documento pelo `publico_id` dentro do escopo de leitura. Eliminado some (404) do download; a ficha (`incluir_eliminado`)
    o lê só para o histórico. Fora do escopo, sempre 404."""
    with com_permissao(pessoa, 'baixar_documento'):
        # `empresa` e `revisao` vêm no select: a ficha e o erro de download leem as duas fora deste bloco (sob a RLS somem).
        consulta = Documento.objects.select_related('empresa', 'fazenda', 'categoria_dado', 'categoria_documento', 'revisao')
        if not incluir_eliminado:
            consulta = consulta.exclude(estado='eliminado')
        documento = consulta.filter(publico_id=publico_id).first()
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


def documento_para_leitura(pessoa, publico_id):
    """Documento da ficha (telas §1A): a mesma leitura da lista, com eliminado (registro-sombra, decisão 3). Sem regra nova."""
    return _documento_de_leitura(pessoa, publico_id, incluir_eliminado=True)


def anexos_ligados():
    """Armazenamento configurado (R2). Sem `CLOUDINARY_URL` a tela explica o desligamento e some as ações."""
    return not isinstance(armazenamento_atual(), ArmazenamentoDesligado)


def secoes_de_anexos_em_lote(pessoa, fazendas):
    """pks das fazendas em que a seção "Anexos" existe (telas §1): `baixar_documento` numa categoria de dado da empresa.
    Uma consulta de categorias para todas as empresas das fazendas dadas."""
    fazendas = list(fazendas)
    if not fazendas:
        return set()
    with com_permissao(pessoa, 'baixar_documento'):
        categorias = {}  # `empresa` no select: agrupar sem uma consulta por categoria
        for categoria in CategoriaDado.objects.filter(empresa_id__in={f.empresa_id for f in fazendas}).select_related('empresa'):
            categorias.setdefault(categoria.empresa.pk, []).append(categoria)
        return {
            f.pk for f in fazendas
            if any(pode(pessoa, 'baixar_documento', f, categoria=c) for c in categorias.get(f.empresa_id, ()))
        }


def secao_de_anexos_visivel(pessoa, fazenda):
    """Seção "Anexos" (telas §1): só com `baixar_documento` numa categoria de dado da empresa. Sem isso, a seção não existe."""
    return fazenda.pk in secoes_de_anexos_em_lote(pessoa, [fazenda])


def pode_baixar_na_fazenda(pessoa, fazenda):
    """`baixar_documento` na fazenda, sem categoria de dado: mostra o aviso de desligado mesmo sem categoria (telas §1)."""
    with com_permissao(pessoa, 'baixar_documento'):
        return pode(pessoa, 'baixar_documento', fazenda)


def categorias_para_envio(pessoa, fazenda):
    """Opções do envio (telas §3): categorias de documento ativas e as categorias de dado em que a pessoa pode subir."""
    documentos_ativas = listar_categorias(pessoa, fazenda.empresa)
    with com_permissao(pessoa, 'subir_documento'):
        # Arquivada sai só das opções de envio novo (decisão de 2026-12-08); documento que já a usa segue como está.
        dados = [categoria for categoria in CategoriaDado.objects.filter(
            empresa_id=fazenda.empresa_id, arquivada_em__isnull=True).order_by('nome')
                 if pode(pessoa, 'subir_documento', fazenda, categoria=categoria)]
    return documentos_ativas, dados


def validade_sugerida(categoria):
    """Validade pré-preenchida do envio (telas §3, R15): hoje mais a validade usual, para quem define e para quem não define.
    É a mesma conta que `_validade_do_envio` impõe a quem não define (`_validade_usual`)."""
    return _validade_usual(categoria, timezone.localdate())


def pode_eliminar_anexo(pessoa, fazenda):
    """Mostra a ação de eliminar (telas §6): a mesma checagem do serviço, sobre o alvo `Empresa`, no contexto de
    `eliminar_documento` (sob o papel `app` a RLS da empresa só aparece ali). Só a UI: cada rota decide de novo."""
    return _pode_eliminar(pessoa, fazenda)


def pode_definir_validade(pessoa, fazenda, categoria=None):
    """Mostra o campo de validade editável e a ação "Editar validade" (telas §1 e §3), no contexto de
    `definir_validade_documento`. Só a UI: cada rota decide de novo."""
    with com_permissao(pessoa, 'definir_validade_documento'):
        return pode(pessoa, 'definir_validade_documento', fazenda, categoria=categoria)


def pode_subir(pessoa, fazenda, categoria=None):
    """Mostra o envio e as ações de arquivar e desarquivar (telas §1), no contexto de `subir_documento`. Só a UI: cada rota
    decide de novo."""
    with com_permissao(pessoa, 'subir_documento'):
        return pode(pessoa, 'subir_documento', fazenda, categoria=categoria)


def revisoes_gravaveis(pessoa, fazenda):
    """Pks das revisões da fazenda que aceitam escrita de anexo (R7, R8): a mesma regra de `_revisao_visivel(para_escrita=True)`,
    em uma consulta só. A lista decide cada linha contra este conjunto, sem uma consulta por anexo. Só a UI: cada rota decide de novo."""
    with com_permissao(pessoa, 'baixar_documento'):
        return set(revisoes_atuais(pessoa, fazenda).values_list('pk', flat=True))


def empresa_com_ajuste_de_cota(pessoa, empresa_id):
    """Link "Ver armazenamento da empresa" da tela global (R26): o mesmo `empresa_para_cota` que a rota usa. Sem ele, False."""
    try:
        empresa_para_cota(pessoa, empresa_id)
    except PermissionDenied:
        return False
    return True


# Eventos do histórico da ficha (R28, decisão 23): `documento_baixado` fica de fora de propósito (download é leitura).
HISTORICO_ACOES = ('documento_enviado', 'documento_arquivado', 'documento_desarquivado', 'documento_validade_alterada',
                   'documento_eliminado')


def historico_do_documento(pessoa, documento):
    """Histórico do anexo (R28): pessoa, data e ação de envio, arquivamento, desarquivamento, validade e eliminação, em
    ordem. Exige `baixar_documento` na categoria do dado e a visibilidade da revisão; sem isso, `PermissionDenied`
    (404 na rota). Documento eliminado mantém o histórico (sem nome, hash ou URL, que o evento não leva)."""
    with com_permissao(pessoa, 'baixar_documento'):
        atual = Documento.objects.select_related('fazenda', 'categoria_dado').filter(pk=documento.pk).first()
        if atual is None or not pode(pessoa, 'baixar_documento', atual.fazenda, categoria=atual.categoria_dado):
            raise PermissionDenied
        if not _revisao_visivel(pessoa, atual.fazenda, atual.revisao_id, para_escrita=False):
            raise PermissionDenied
        eventos = EventoAuditoria.objects.filter(
            alvo_tipo='Documento', alvo_id=atual.pk, acao__in=HISTORICO_ACOES).order_by('pk')
        return [{'acao': evento.acao, 'pessoa_id': evento.pessoa_id, 'hora_servidor': evento.hora_servidor}
                for evento in eventos]


def baixar_documento(pessoa, publico_id, agora=None):
    """URL assinada de download (R9) ou, para link do Drive, o `link_url` gravado (R31): sem provedor e sem URL nova.
    Arquivado baixa (memória técnica); a cota nunca bloqueia download. Não guarda a URL."""
    agora = agora or timezone.now()
    documento = _documento_de_leitura(pessoa, publico_id)
    eh_link = documento.origem == 'link_drive'
    # URL antes da auditoria (R9): com o armazenamento desligado não fica evento `documento_baixado`; o link só sai
    # depois de o evento ser gravado. Link não toca o armazenamento, então funciona sem `CLOUDINARY_URL`.
    url = documento.link_url if eh_link else armazenamento_atual().url_de_download(
        documento.cloud_public_id, documento.cloud_resource_type, documento.cloud_format,
        expires_em=int(agora.timestamp()) + settings.ANEXO_LINK_SEGUNDOS,
    )
    detalhes = {'documento_id': documento.pk, 'origem': documento.origem}
    if not eh_link:  # ausente ≠ zero: link não tem tamanho, então o evento não traz `tamanho_bytes`
        detalhes['tamanho_bytes'] = documento.tamanho_bytes
    with com_permissao(pessoa, 'baixar_documento'), transaction.atomic():
        auditar('documento_baixado', pessoa, documento, empresa_id=documento.empresa_id, detalhes=detalhes)
    return url


def _exigir_armazenamento_do_arquivo(documento):
    """R2: sem `CLOUDINARY_URL`, arquivar, desarquivar e validade de arquivo recusam com `AnexosDesligados` (503 na rota).
    Link não usa o provedor (D142), então passa. Chamada depois da permissão: sem acesso segue `PermissionDenied` (404)."""
    if documento.origem != 'link_drive' and not armazenamento_atual().disponivel():
        raise AnexosDesligados(MENSAGEM_ANEXOS_DESLIGADOS)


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
        _exigir_armazenamento_do_arquivo(atual)
        if atual.estado != 'ativo':
            raise DocumentoRecusado('Só documento ativo pode ser arquivado.')
        Documento.objects.filter(pk=atual.pk).update(estado='arquivado', arquivado_por=pessoa, arquivado_em=agora)
        atual.refresh_from_db()  # o `update` não mexe no objeto lido: devolve o estado gravado
        auditar('documento_arquivado', pessoa, atual, empresa_id=atual.empresa_id,
                detalhes={'documento_id': atual.pk, 'categoria_documento_id': atual.categoria_documento_id})
    return atual


def desarquivar_documento(pessoa, documento):
    """Volta um anexo `arquivado` a `ativo` com `subir_documento` no alvo da fazenda (R27, decisão 21). Negado (PermissionDenied,
    404): sem a ação, outra empresa, escopo da fazenda arquivado, revisão arquivada ou eliminado. Estudo arquivado segue aceito.
    Arquivo reconfere a cota na mesma trava por fazenda do envio: se o uso passa da cota definida, recusa com 409 e a mensagem
    de R25, sem mudar `estado` e sem evento. Link não consome cota (E24), então desarquiva mesmo acima dela. Limpa `arquivado_em` e `arquivado_por` (decisão 2026-12-06, CHECK
    `documento_arquivamento_coerente` da 0007 exige data só com `arquivado`); o último arquivamento fica no evento."""
    with com_permissao(pessoa, 'subir_documento'), transaction.atomic():
        atual = (Documento.objects.select_for_update(of=('self',))
                 .select_related('fazenda', 'estudo', 'revisao', 'categoria_dado')
                 .filter(pk=documento.pk).exclude(estado='eliminado').first())  # eliminado: 404 (A24)
        if atual is None or escopo_arquivado(atual.fazenda):
            raise PermissionDenied
        if not pode(pessoa, 'subir_documento', atual.fazenda, categoria=atual.categoria_dado):
            raise PermissionDenied
        if atual.revisao_id is not None:
            # Trava da revisão antes de checar a visibilidade, como em `_ativar_documento`: a revisão não muda sob a checagem.
            # `no_key=True` (FOR NO KEY UPDATE) pelo mesmo motivo de lá: o FOR UPDATE pleno daria deadlock com o INSERT de documento.
            if RevisaoEstudo.objects.select_for_update(no_key=True).filter(pk=atual.revisao_id).first() is None:
                raise PermissionDenied
        if not _revisao_visivel(pessoa, atual.fazenda, atual.revisao_id, para_escrita=True):
            raise PermissionDenied
        _exigir_armazenamento_do_arquivo(atual)
        if atual.estado != 'arquivado':
            raise DocumentoRecusado(MENSAGEM_ESTADO_NAO_ARQUIVADO)
        if atual.origem != 'link_drive':  # link não consome cota (E24): só arquivo passa pela conferência
            _travar_cota(atual.fazenda_id)
            cota = _cota_da_fazenda(atual.fazenda)
            uso = uso_bytes(atual.fazenda)
            if cota is not None and uso > cota:
                raise CotaExcedida(mensagem_de_cota(uso, cota))
        Documento.objects.filter(pk=atual.pk).update(estado='ativo', arquivado_por=None, arquivado_em=None)
        atual.refresh_from_db()  # o `update` não mexe no objeto lido: devolve o estado gravado
        auditar('documento_desarquivado', pessoa, atual, empresa_id=atual.empresa_id,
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
        _exigir_armazenamento_do_arquivo(atual)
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
    # Dentro do contexto da ação: sob o papel `app` a RLS só mostra a empresa com `eliminar_documento` aberto.
    with com_permissao(pessoa, 'eliminar_documento'):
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
        atual = Documento.objects.select_related('fazenda').filter(pk=documento.pk).first()
        if atual is None or not _pode_eliminar(pessoa, atual.fazenda):
            raise PermissionDenied  # negado antes de qualquer chamada ao provedor e antes de revelar o estado
        if atual.estado == 'eliminado':
            return atual  # segunda eliminação: sem evento novo, sem provedor, sem gravação (A20, A29)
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
                # Eliminação concorrente venceu a leitura: se o banco já diz `eliminado`, é sucesso idempotente, sem evento novo.
                atual.refresh_from_db()
                if atual.estado == 'eliminado':
                    return atual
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
        _travar_categoria(categoria.pk)  # serializa com o envio: quem já checou a categoria ativa termina antes deste update
        CategoriaDocumento.objects.filter(pk=categoria.pk).update(
            arquivada_em=agora, arquivada_por=pessoa, arquivamento=uuid.uuid4())
        auditar('documento_categoria_arquivada', pessoa, categoria, empresa_id=categoria.empresa_id,
                detalhes={'categoria_documento_id': categoria.pk})
        categoria.refresh_from_db()  # dentro do contexto (RLS da pessoa), devolve o estado gravado
    return categoria


def desarquivar_categoria(pessoa, categoria):
    """Volta a categoria a ativa com `pode_gerenciar_categoria` (R27, mesma checagem de R21). Sem a ação, de outra
    empresa ou fora do escopo, `PermissionDenied` (404). Nome ocupado por outra ativa é recusa (UNIQUE de nome ativo).
    Grava `documento_categoria_desarquivada` na mesma transação. Não mexe nos documentos da categoria."""
    with com_permissao_categoria(pessoa, categoria.empresa_id), transaction.atomic():
        atual = CategoriaDocumento.objects.select_for_update().filter(pk=categoria.pk).first()
        if atual is None:
            raise PermissionDenied
        if atual.arquivada_em is None:
            raise DocumentoRecusado(MENSAGEM_CATEGORIA_JA_ATIVA)
        try:
            with transaction.atomic():
                CategoriaDocumento.objects.filter(pk=atual.pk).update(arquivada_em=None, arquivada_por=None, arquivamento=None)
        except IntegrityError:
            raise DocumentoRecusado(MENSAGEM_CATEGORIA_DUPLICADA) from None
        auditar('documento_categoria_desarquivada', pessoa, atual, empresa_id=atual.empresa_id,
                detalhes={'categoria_documento_id': atual.pk})
        atual.refresh_from_db()  # dentro do contexto (RLS da pessoa), devolve o estado gravado
    return atual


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
        # Coalesce pelo mesmo motivo de `uso_por_fazenda`: empresa só com links soma zero, nunca None.
        usos = {linha['empresa_id']: linha['total'] for linha in Documento.objects.filter(
            estado__in=ESTADOS_QUE_RESERVAM).values('empresa_id').annotate(total=Coalesce(Sum('tamanho_bytes'), 0))}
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


def pode_ajustar_cota_da_empresa(pessoa, empresa):
    """Entrada "Armazenamento" do menu (R24): só quem passa em `ajustar_cota_armazenamento` no alvo `Empresa`. Só leitura de
    permissão para mostrar o link; a rota decide de novo (`empresa_para_cota`)."""
    with com_permissao(pessoa, 'ajustar_cota_armazenamento'):
        return pode(pessoa, 'ajustar_cota_armazenamento', empresa)


def pode_ver_armazenamento_plataforma(pessoa):
    """Entrada da tela global no menu (R26): só o Administrador da plataforma. A rota decide de novo (`resumo_da_plataforma`)."""
    return pode(pessoa, 'ver_armazenamento_plataforma')


def fazenda_com_acao(pessoa, empresa_id, fazenda_id, acao):
    """Fazenda da URL com a `acao` exercida nela; fora do escopo ou sem a ação, `PermissionDenied` (404 na rota).
    A empresa vem no mesmo select, dentro do contexto: a página lê `fazenda.empresa` depois de sair dele (RLS)."""
    with com_permissao(pessoa, acao):
        fazenda = Fazenda.objects.select_related('empresa').filter(pk=fazenda_id, empresa_id=empresa_id).first()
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
        # `empresa` no select: as confirmações e os formulários de erro leem `documento.empresa` fora deste bloco.
        documento = (Documento.objects.select_related('empresa', 'fazenda', 'estudo', 'revisao', 'categoria_dado')
                     .filter(publico_id=publico_id).exclude(estado='eliminado').first())
        if documento is None:
            raise PermissionDenied
        if not pode(pessoa, acao, documento.fazenda, categoria=documento.categoria_dado):
            raise PermissionDenied
        if not _revisao_visivel(pessoa, documento.fazenda, documento.revisao_id, para_escrita=True):
            raise PermissionDenied
    return documento


def documento_para_eliminar(pessoa, publico_id):
    """Documento pelo `publico_id` para a eliminação definitiva: a mesma decisão de `_pode_eliminar` (R23). Inclui o já
    eliminado: a segunda eliminação é idempotente (A20, A29), não 404 para quem tem a ação."""
    with com_permissao(pessoa, 'eliminar_documento'):
        documento = Documento.objects.select_related('empresa', 'fazenda').filter(publico_id=publico_id).first()
        if documento is None or not _pode_eliminar(pessoa, documento.fazenda):
            raise PermissionDenied
    return documento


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


def limpar_anexos_orfaos(pessoa, agora=None, idade_minima_segundos=None):
    """Apaga o que sobrou de envio interrompido (016 T3.3, R1, R11, R12). Devolve (por linha, sem linha, ignorados).

    1. Linhas `pendente`/`falhou` mais velhas que a idade efetiva: marca `falhou` (CAS só de `pendente`) e, depois do
       commit, apaga o asset pelo `public_id` (cobre a resposta perdida no upload).
    2. Asset com a tag `phati-anexo`, sob `anexos/`, sem linha em nenhum estado e com idade maior que a mínima: apaga.
       Asset sem `criado_em` na listagem não é apagado (sem idade não há como provar que é órfão).
    A idade efetiva nunca é menor que `ANEXO_PRAZO_SEGUNDOS`: um upload ainda em curso não é cancelado. Idempotente:
    apagar asset inexistente é sucesso no adaptador. Falha de um asset conta em `ignorados` e não para a limpeza."""
    agora = agora or timezone.now()
    if idade_minima_segundos is None:  # padrão vem do ambiente (`PHATI_ANEXO_IDADE_MINIMA_SEGUNDOS`, R11)
        idade_minima_segundos = settings.ANEXO_IDADE_MINIMA_SEGUNDOS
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
