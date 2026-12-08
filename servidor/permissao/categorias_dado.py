"""Categorias de dado da empresa (spec 016, decisão de 2026-12-08: "Tela + uma de fábrica").

Toda empresa nasce com a categoria de fábrica `Geral` (`carregar_categorias_de_fabrica`, chamada por `territorio.cadastro`
e pela migração 0016 para as empresas que já existem). O Administrador cria, renomeia e arquiva as outras. Cada ação
passa por `pode_gerenciar_categoria_dado` antes de qualquer SQL de escrita (`com_permissao_categoria_dado`); negado ou de
outra empresa vira `PermissionDenied`, que a rota responde com 404.

Arquivar tira a categoria só das opções novas (envio e concessão). Concessão e documento que já a usam seguem como estão.
Não se arquiva a última categoria ativa da empresa: decisão do mantenedor, 2026-12-08 (D180).
"""

import uuid

from django.core.exceptions import PermissionDenied
from django.db import DEFAULT_DB_ALIAS, IntegrityError, connections, transaction
from django.utils import timezone

from comum.auditoria import auditar
from permissao.contexto import fixar_categoria, ler_categoria, restaurar_categoria
from permissao.models import CategoriaDado
from permissao.pode import ACAO_GERENCIAR_CATEGORIA_DADO, com_permissao, com_permissao_categoria_dado, pode_gerenciar_categoria_dado

CATEGORIAS_DE_FABRICA = ('Geral',)  # a 017 acrescenta "Dado pessoal" aqui, sem mudar o mecanismo
NOME_MAXIMO = 100
MENSAGEM_NOME_INVALIDO = 'Nome de categoria de dado inválido.'
MENSAGEM_NOME_DUPLICADO = 'Já existe uma categoria de dado com este nome nesta empresa.'
MENSAGEM_JA_ARQUIVADA = 'Esta categoria de dado já está arquivada.'
MENSAGEM_JA_ATIVA = 'Esta categoria de dado já está ativa.'
MENSAGEM_ULTIMA_ATIVA = 'Mantenha ao menos uma categoria de dado ativa na empresa.'
MENSAGEM_DESATUALIZADA = 'Esta categoria mudou enquanto você olhava. Recarregue a página e confira antes de salvar.'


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
        for nome in CATEGORIAS_DE_FABRICA:
            CategoriaDado.objects.get_or_create(empresa=empresa, nome=nome)
        restaurar_categoria(consulta, anteriores)


def _validar_nome(nome):
    if not isinstance(nome, str) or not nome.strip() or len(nome.strip()) > NOME_MAXIMO or '\x00' in nome:
        raise CategoriaDadoRecusada(MENSAGEM_NOME_INVALIDO)
    return nome.strip()


def criar_categoria_dado(pessoa, empresa, nome):
    nome = _validar_nome(nome)
    with com_permissao_categoria_dado(pessoa, empresa.pk):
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
    with com_permissao_categoria_dado(pessoa, categoria.empresa_id):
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
    """Arquiva a categoria. A linha da empresa é travada antes da contagem, para que duas arquivações simultâneas não
    deixem a empresa sem nenhuma ativa. Não mexe em concessão nem em documento."""
    agora = agora or timezone.now()
    with com_permissao_categoria_dado(pessoa, categoria.empresa_id), transaction.atomic():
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
    with com_permissao_categoria_dado(pessoa, categoria.empresa_id), transaction.atomic():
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
