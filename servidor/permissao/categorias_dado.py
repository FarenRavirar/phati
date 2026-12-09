"""Categorias de dado da empresa (spec 016, decisão de 2026-12-08: "Tela + uma de fábrica").

Toda empresa nasce com a categoria de fábrica `Geral` (`carregar_categorias_de_fabrica`, chamada por `territorio.cadastro`
e pela migração 0016 para as empresas que já existem). O Administrador cria, renomeia e arquiva as outras. Cada ação
passa por `pode_gerenciar_categoria_dado` antes de qualquer SQL de escrita (`_acesso_travado`); negado ou de outra
empresa vira `PermissionDenied`, que a rota responde com 404. A empresa é travada antes da checagem, como em
`criar_fazenda` e `gerenciar_cargo`: a checagem lê o arquivamento que terminou durante a espera (D180, E).

Arquivar tira a categoria só das opções novas (envio e concessão). Concessão e documento que já a usam seguem como estão.
Não se arquiva a última categoria ativa da empresa: decisão do mantenedor, 2026-12-08 (D180).
"""

import uuid
from contextlib import contextmanager

from django.core.exceptions import PermissionDenied
from django.db import DEFAULT_DB_ALIAS, IntegrityError, connections, transaction
from django.utils import timezone

from comum.auditoria import auditar
from permissao.contexto import fixar_categoria, ler_categoria, restaurar_categoria
from permissao.models import CategoriaDado
from permissao.pode import ACAO_GERENCIAR_CATEGORIA_DADO, com_permissao, com_permissao_categoria_dado, pode_gerenciar_categoria_dado
from territorio.models import Empresa

# Spec 017, decisão 28 (T05.12): "Dado pessoal" é a categoria de fábrica dos padrões pessoais (catalogo/padroes_pessoais.py).
# O nome é editável; a leitura acha a categoria pela chave estável (PR 149, P2), nunca pelo nome.
NOME_CATEGORIA_PESSOAL = 'Dado pessoal'
CHAVE_CATEGORIA_PESSOAL = 'pessoal'
CATEGORIAS_DE_FABRICA = (('Geral', None), (NOME_CATEGORIA_PESSOAL, CHAVE_CATEGORIA_PESSOAL))
NOME_MAXIMO = 100
MENSAGEM_NOME_INVALIDO = 'Nome de categoria de dado inválido.'
MENSAGEM_NOME_DUPLICADO = 'Já existe uma categoria de dado com este nome nesta empresa.'
MENSAGEM_JA_ARQUIVADA = 'Esta categoria de dado já está arquivada.'
MENSAGEM_JA_ATIVA = 'Esta categoria de dado já está ativa.'
MENSAGEM_ULTIMA_ATIVA = 'Mantenha ao menos uma categoria de dado ativa na empresa.'
MENSAGEM_DESATUALIZADA = 'Esta categoria mudou enquanto você olhava. Recarregue a página e confira antes de salvar.'
# Chave do advisory lock das categorias de dado da empresa: `(prefixo << 32) | empresa_id`. Prefixo próprio, distinto
# das travas de cota (0xC07A), de categoria de documento (0xCA7E) e de cargo (0xC0C0).
PREFIXO_TRAVA_CATEGORIA_DADO = 0xCDA7


class CategoriaDadoRecusada(Exception):
    """Recusa de regra (nome inválido, duplicado, última ativa): a mensagem é constante e pode ir à tela."""


class CategoriaDadoDesatualizada(Exception):
    """A categoria mudou desde que a pessoa a viu: a edição não grava (a rota responde 409)."""


def carregar_categorias_de_fabrica(empresa):
    """Cria as categorias de fábrica que a empresa ainda não tem. Idempotente: nome já existente (ativo ou arquivado) fica
    como está. Grava com a variável assinada da própria empresa (`fixar_categoria`), porque a política restritiva de
    escrita (migração 0016) só deixa passar essa escrita. Quem chama, `territorio.cadastro.criar_empresa`, já checou
    `criar_empresa` na mesma transação; por isso não há checagem de `gerenciar_categoria_dado` aqui."""
    with transaction.atomic(), connections[DEFAULT_DB_ALIAS].cursor() as consulta:
        anteriores = ler_categoria(consulta)
        fixar_categoria(consulta, str(empresa.pk))
        for nome, chave in CATEGORIAS_DE_FABRICA:
            _garantir_categoria_de_fabrica(empresa, nome, chave)
        restaurar_categoria(consulta, anteriores)


def _garantir_categoria_de_fabrica(empresa, nome, chave):
    """Cria a categoria de fábrica se a empresa não tem a chave (ela pode ter sido renomeada). Sem chave, o nome decide.
    Quem já tem o nome e não tem a chave ganha a chave, para a leitura achá-la depois de qualquer renomeação."""
    if chave is not None and CategoriaDado.objects.filter(empresa=empresa, chave=chave).exists():
        return
    categoria, _criada = CategoriaDado.objects.get_or_create(empresa=empresa, nome=nome, defaults={'chave': chave})
    if chave is not None and categoria.chave is None:
        CategoriaDado.objects.filter(pk=categoria.pk).update(chave=chave)


def travar_categorias_dado(empresa_id):
    """Trava de transação das categorias de dado da empresa. Arquivar e as escritas que leem o estado arquivado (envio e
    concessão nova) disputam esta chave, então quem chega depois espera e lê o estado gravado. Chamar dentro de
    `transaction.atomic()`; libera no fim da transação."""
    with connections[DEFAULT_DB_ALIAS].cursor() as consulta:
        consulta.execute('SELECT pg_advisory_xact_lock(%s)', [(PREFIXO_TRAVA_CATEGORIA_DADO << 32) | (empresa_id & 0xFFFFFFFF)])


def _travar_empresa(empresa_id):
    """Trava a linha da empresa (`FOR NO KEY UPDATE`), a mesma de `criar_fazenda` e `gerenciar_cargo`: espera um arquivamento
    em curso e depois a checagem lê o estado gravado. Fora do alcance a RLS esconde a linha: negado."""
    if not list(Empresa.objects.select_for_update(no_key=True).filter(pk=empresa_id).values_list('pk', flat=True)):
        raise PermissionDenied


@contextmanager
def _acesso_travado(pessoa, empresa_id):
    """Escrita de categoria de dado: transação, empresa travada e só então `pode_gerenciar_categoria_dado` (com a variável
    assinada, como `com_permissao_categoria_dado`). Assim a checagem não usa um estado anterior ao arquivamento que a
    espera acabou de ver terminar."""
    with transaction.atomic(), com_permissao(pessoa, 'ver', ACAO_GERENCIAR_CATEGORIA_DADO):
        _travar_empresa(empresa_id)
        with com_permissao_categoria_dado(pessoa, empresa_id):
            yield


def _validar_nome(nome):
    if not isinstance(nome, str) or not nome.strip() or len(nome.strip()) > NOME_MAXIMO or '\x00' in nome:
        raise CategoriaDadoRecusada(MENSAGEM_NOME_INVALIDO)
    return nome.strip()


def criar_categoria_dado(pessoa, empresa, nome):
    nome = _validar_nome(nome)
    with _acesso_travado(pessoa, empresa.pk):
        try:
            with transaction.atomic():
                categoria = CategoriaDado.objects.create(empresa=empresa, nome=nome)
        except IntegrityError:
            raise CategoriaDadoRecusada(MENSAGEM_NOME_DUPLICADO) from None
        auditar('categoria_dado_criada', pessoa, categoria, empresa_id=empresa.pk,
                detalhes={'categoria_dado_id': categoria.pk})
    return categoria


def renomear_categoria_dado(pessoa, categoria, nome, *, nome_visto):
    """Renomeia só se o nome ainda é o que a pessoa viu (`nome_visto`); linha travada, então edição concorrente vira 409."""
    nome = _validar_nome(nome)
    with _acesso_travado(pessoa, categoria.empresa_id):
        try:
            with transaction.atomic():
                atual = CategoriaDado.objects.select_for_update().filter(pk=categoria.pk).first()
                if atual is None:
                    raise PermissionDenied
                if atual.nome != nome_visto:
                    raise CategoriaDadoDesatualizada(MENSAGEM_DESATUALIZADA)
                CategoriaDado.objects.filter(pk=categoria.pk).update(nome=nome)
        except IntegrityError:
            raise CategoriaDadoRecusada(MENSAGEM_NOME_DUPLICADO) from None
        auditar('categoria_dado_alterada', pessoa, categoria, empresa_id=categoria.empresa_id,
                detalhes={'categoria_dado_id': categoria.pk})
        categoria.refresh_from_db()  # dentro do contexto: sob o papel `app` a linha só é lida com a RLS da pessoa
    return categoria


def arquivar_categoria_dado(pessoa, categoria, agora=None):
    """Arquiva a categoria. A empresa é travada antes da checagem e a contagem vem sob a trava de categoria de dado, que o
    envio e a concessão nova também usam: uma arquivação não cruza uma checagem que ainda não gravou, e duas arquivações
    simultâneas não deixam a empresa sem nenhuma ativa. Não mexe em concessão nem em documento."""
    agora = agora or timezone.now()
    with _acesso_travado(pessoa, categoria.empresa_id):
        travar_categorias_dado(categoria.empresa_id)
        irmas = list(CategoriaDado.objects.select_for_update().filter(empresa_id=categoria.empresa_id))
        atual = next((item for item in irmas if item.pk == categoria.pk), None)
        if atual is None:
            raise PermissionDenied
        if atual.arquivada_em is not None:
            raise CategoriaDadoRecusada(MENSAGEM_JA_ARQUIVADA)
        if sum(1 for item in irmas if item.arquivada_em is None) <= 1:
            raise CategoriaDadoRecusada(MENSAGEM_ULTIMA_ATIVA)
        CategoriaDado.objects.filter(pk=atual.pk).update(arquivada_em=agora, arquivada_por_id=pessoa.pk, arquivamento=uuid.uuid4())
        auditar('categoria_dado_arquivada', pessoa, atual, empresa_id=atual.empresa_id,
                detalhes={'categoria_dado_id': atual.pk})
        atual.refresh_from_db()
    return atual


def desarquivar_categoria_dado(pessoa, categoria):
    with _acesso_travado(pessoa, categoria.empresa_id):
        atual = CategoriaDado.objects.select_for_update().filter(pk=categoria.pk).first()
        if atual is None:
            raise PermissionDenied
        if atual.arquivada_em is None:
            raise CategoriaDadoRecusada(MENSAGEM_JA_ATIVA)
        CategoriaDado.objects.filter(pk=atual.pk).update(arquivada_em=None, arquivada_por_id=None, arquivamento=None)
        auditar('categoria_dado_desarquivada', pessoa, atual, empresa_id=atual.empresa_id,
                detalhes={'categoria_dado_id': atual.pk})
        atual.refresh_from_db()
    return atual


def listar_categorias_dado(pessoa, empresa, *, incluir_arquivadas=False):
    """Para a tela de gestão: só com `gerenciar_categoria_dado` (sem ela, lista vazia, como a de documento)."""
    with com_permissao(pessoa, 'ver', ACAO_GERENCIAR_CATEGORIA_DADO):
        if not pode_gerenciar_categoria_dado(pessoa, empresa.pk):
            return []
        consulta = CategoriaDado.objects.filter(empresa=empresa)
        return list(consulta if incluir_arquivadas else consulta.filter(arquivada_em__isnull=True))


def ativas_para_nova_opcao(empresa):
    """Categorias de dado ativas: as opções de envio e de concessão nova. Arquivada sai daqui, não de quem já a usa."""
    return list(CategoriaDado.objects.filter(empresa=empresa, arquivada_em__isnull=True).order_by('nome'))
