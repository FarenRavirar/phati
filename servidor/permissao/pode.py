"""Decisão de acesso (R11; plan.md §Permissão — função pode()).

Nega por padrão. A permissão sai das concessões ativas da pessoa, lidas uma vez e guardadas no próprio objeto da
pessoa: o objeto vive o tempo de uma requisição (o Django carrega a pessoa de novo a cada uma), então revogação e
vencimento valem na requisição seguinte. Nada vai para a sessão. Quem mantém o mesmo objeto por mais tempo (teste,
comando) chama `esquecer()` depois de mudar concessões.
"""

from contextlib import contextmanager
from dataclasses import dataclass, field
from functools import wraps

from django.core.exceptions import PermissionDenied
from django.db import DEFAULT_DB_ALIAS, connection, connections, transaction
from django.db.models import Q
from django.utils import timezone

from permissao.contexto import (
    fixar_categoria, fixar_contexto, fixar_identidade, ler_categoria, ler_contexto, limpar_identidade,
    restaurar_categoria, restaurar_contexto,
)
from permissao.models import BASES_COM_CATEGORIA, Concessao, Permissao
from territorio.models import Empresa, Fazenda, SubArea

# Ações que só o Administrador da plataforma exerce; nenhum cargo as concede, mesmo que `cargo_permissao` as traga.
# `ver_armazenamento_plataforma` (016 R26): tela global de armazenamento, só leitura, sem alvo.
ACOES_DA_PLATAFORMA = frozenset({'criar_empresa', 'ver_monitor_google', 'ver_armazenamento_plataforma'})
ACAO_GERENCIAR_CATEGORIA_DOCUMENTO = 'gerenciar_categoria_documento'
# Categoria de dado (spec 016, decisão de 2026-12-08): criar, renomear e arquivar. Ação de escrita, então em escopo
# arquivado `pode()` nega, como a de documento.
ACAO_GERENCIAR_CATEGORIA_DADO = 'gerenciar_categoria_dado'
# O Administrador conta como quem tem estas, mesmo que o cargo personalizado não as liste (D043); o escopo de RLS
# delas segue a mesma regra, senão o papel `app` barraria o que `pode_conceder` autoriza.
ACOES_DE_DELEGACAO = frozenset({'convidar_pessoa', 'revogar_acesso'})
# Idem para o nível Administrador, só ele (cargo é da empresa, D043): o Curador não ganha estas.
ACOES_DO_ADMINISTRADOR = frozenset({'gerenciar_cargo'})
_CONTA_PELO_NIVEL = ACOES_DE_DELEGACAO | ACOES_DO_ADMINISTRADOR
# Em escopo arquivado (alvo ou ancestral) `pode()` nega toda ação fora destas duas listas (003 R11). Ação nova do
# catálogo conta como escrita até entrar aqui: o lado seguro. `desarquivar`, `revogar_acesso` e `redefinir_senha`
# valem em arquivado para desfazer o ato e desligar quem saiu da empresa (inferência a confirmar).
ACOES_DE_LEITURA = frozenset({
    'ver', 'baixar_pacote_offline', 'baixar_documento', 'ver_auditoria', 'exportar_dados', 'ver_atividade',
    'ver_revisao_em_analise',
    # 017 R52 (decisão do mantenedor, 2026-12-08, relatada pelo coordenador): resultado de conferência vale em escopo arquivado.
    'ver_resultado_conferencia',
})
ACOES_VALIDAS_ARQUIVADO = frozenset({'desarquivar', 'revogar_acesso', 'redefinir_senha'})
_ATRIBUTO_MEMORIA = '_memoria_do_pode'


@dataclass(frozen=True)
class Alvo:
    """Onde a ação acontece: a empresa, a fazenda (se houver) e a sub-área (se houver) com o caminho dos ancestrais."""

    empresa_id: int
    fazenda_id: int | None = None
    sub_area_id: int | None = None
    caminho: str = '/'


def alvo_de(objeto):
    """Empresa, Fazenda ou SubArea já salva → Alvo. Outra coisa (ou objeto sem `pk`) → None, e `pode()` nega.

    Passe a sub-área lida do banco: o `caminho` de uma instância recém-criada só chega depois de `refresh_from_db()`.
    """
    if getattr(objeto, 'pk', None) is None:
        return None
    if isinstance(objeto, Empresa):
        return Alvo(objeto.pk)
    if isinstance(objeto, Fazenda):
        return Alvo(objeto.empresa_id, objeto.pk)
    if isinstance(objeto, SubArea):
        return Alvo(objeto.empresa_id, objeto.fazenda_id, objeto.pk, objeto.caminho)
    return None


@dataclass(frozen=True)
class Vinculo:
    """Uma concessão ativa com o que o cargo dela permite."""

    concessao: Concessao
    base: str
    permissoes: frozenset[str]
    categorias: frozenset[int]

    def tem(self, acao):
        """O Administrador conta como quem tem todo o catálogo no escopo (D043); o Curador, que administra a fazenda,
        convida e revoga sempre (D073); os demais, só o que o cargo lista."""
        if self.base == 'administrador' or acao in self.permissoes:
            return True
        return self.base == 'curador' and acao in ACOES_DE_DELEGACAO

    def cobre(self, alvo):
        """Empresa cobre tudo dela; fazenda cobre as sub-áreas; sub-área cobre os descendentes pelo `caminho`."""
        concessao = self.concessao
        if concessao.empresa_id != alvo.empresa_id:
            return False
        if concessao.fazenda_id is None:
            return True
        if concessao.fazenda_id != alvo.fazenda_id:
            return False
        if concessao.sub_area_id is None:
            return True
        return alvo.sub_area_id is not None and (
            alvo.sub_area_id == concessao.sub_area_id or f'/{concessao.sub_area_id}/' in alvo.caminho
        )

    def permite(self, acao, alvo, categoria):
        possui = self.tem(acao) if acao in _CONTA_PELO_NIVEL else acao in self.permissoes
        if not possui or not self.cobre(alvo):
            return False
        if categoria is not None and self.base in BASES_COM_CATEGORIA:
            # Lista vazia nega: nega por padrão (inferência a confirmar, T3.1: ver tasks.md).
            return categoria.pk in self.categorias
        return True


@dataclass(frozen=True)
class Memoria:
    catalogo: dict[str, bool]  # código da ação → delegável
    vinculos: tuple[Vinculo, ...]
    memo: dict = field(default_factory=dict)  # resultados da requisição que dependem só das concessões (ver `memo_da_requisicao`)


def memoria_de(pessoa):
    memoria = getattr(pessoa, _ATRIBUTO_MEMORIA, None)
    if memoria is None:
        with transaction.atomic(), connection.cursor() as consulta:
            # Função do banco (migração 0003): lê as concessões da própria pessoa sem depender das variáveis de RLS
            # que `com_permissao` ainda vai calcular a partir delas. O filtro de "ativa" repete `concessoes_ativas`;
            # test_rls confere os dois nas bordas. A identidade assinada (migração 0004) vale só nesta consulta: a
            # transação do chamador pode seguir adiante, então a assinatura sai antes (achado do Sourcery, PR #15).
            # Com erro, `atomic()` desfaz a transação (ou o ponto de salvamento) e a assinatura vai junto; limpar no
            # `finally` rodaria SQL em transação abortada e esconderia o erro real (achado do Greptile, PR #15).
            fixar_identidade(consulta, pessoa.pk)
            consulta.execute('SELECT * FROM vinculos_da_pessoa(%s, %s)', [pessoa.pk, timezone.now()])
            linhas = consulta.fetchall()
            limpar_identidade(consulta)
        vinculos = tuple(
            Vinculo(
                Concessao(id=cid, empresa_id=empresa, fazenda_id=fazenda, sub_area_id=sub_area, fim=fim),
                base,
                frozenset(permissoes),
                frozenset(categorias),
            )
            for cid, empresa, fazenda, sub_area, fim, base, permissoes, categorias in linhas
        )
        memoria = Memoria(dict(Permissao.objects.values_list('codigo', 'delegavel')), vinculos)
        setattr(pessoa, _ATRIBUTO_MEMORIA, memoria)
    return memoria


def esquecer(pessoa):
    if hasattr(pessoa, _ATRIBUTO_MEMORIA):
        delattr(pessoa, _ATRIBUTO_MEMORIA)


def memo_da_requisicao(pessoa):
    """Dicionário de resultados que dependem só das concessões (alcance de nó, `catalogo/alcance.py`). Vive na memória
    de `pode`: `esquecer` o descarta junto, então não há segunda invalidação. Exige pessoa identificada."""
    return memoria_de(pessoa).memo


def _identificada(pessoa):
    return pessoa is not None and pessoa.is_authenticated


def escopo_arquivado(alvo):
    """O alvo (Empresa, Fazenda ou SubArea salva) ou algum ancestral está arquivado. Lê o banco a cada chamada:
    arquivar e criar concorrentes precisam ver o estado já gravado (003 R11)."""
    resolvido = alvo_de(alvo)
    if resolvido is None:
        return False
    ids_sub_areas = [int(i) for i in resolvido.caminho.split('/') if i]
    if resolvido.sub_area_id is not None:
        ids_sub_areas.append(resolvido.sub_area_id)
    return (
        Empresa.objects.filter(pk=resolvido.empresa_id, arquivada_em__isnull=False).exists()
        or (resolvido.fazenda_id is not None and Fazenda.objects.filter(pk=resolvido.fazenda_id, arquivada_em__isnull=False).exists())
        or (bool(ids_sub_areas) and SubArea.objects.filter(pk__in=ids_sub_areas, arquivada_em__isnull=False).exists())
    )


def pode(pessoa, acao, alvo=None, categoria=None, arquivado=None):
    """Decide se `pessoa` exerce `acao` sobre `alvo` (Empresa, Fazenda ou SubArea), na `categoria` do dado se houver.

    Sem `alvo` só decide o Administrador da plataforma: ação sem lugar para cobrir não é concedida por escopo.
    A categoria só restringe cargo de Técnico e Usuário; Curador e Administrador não têm limite por categoria.
    Em escopo arquivado só passam `ACOES_DE_LEITURA` e `ACOES_VALIDAS_ARQUIVADO`, até a plataforma (R11, o único
    ponto dessa regra). `arquivado` (resultado de `escopo_arquivado`) evita repetir a consulta em laço.
    """
    if not _identificada(pessoa):
        return False
    memoria = memoria_de(pessoa)
    if acao not in memoria.catalogo:
        return False
    if pessoa.administrador_plataforma:
        permitido = True
    elif acao in ACOES_DA_PLATAFORMA or alvo is None:
        return False
    else:
        alvo_resolvido = alvo_de(alvo)
        permitido = alvo_resolvido is not None and any(
            vinculo.permite(acao, alvo_resolvido, categoria) for vinculo in memoria.vinculos
        )
    if not permitido or alvo is None or acao in ACOES_DE_LEITURA | ACOES_VALIDAS_ARQUIVADO:
        return permitido
    # O arquivamento só se consulta quando o resto já deixaria passar: negado não custa consulta (R11).
    return not (escopo_arquivado(alvo) if arquivado is None else arquivado)


def administrador_da_empresa(pessoa, empresa_id):
    """Administrador da empresa inteira (nível base administrador, escopo de empresa) com `redefinir_senha` (R5)."""
    return _identificada(pessoa) and any(
        vinculo.base == 'administrador'
        and vinculo.concessao.fazenda_id is None
        and vinculo.concessao.empresa_id == empresa_id
        and 'redefinir_senha' in vinculo.permissoes
        for vinculo in memoria_de(pessoa).vinculos
    )


@dataclass(frozen=True)
class Escopos:
    """Onde `pessoa` exerce uma ação: base da listagem de fazendas (R14) e das variáveis de RLS (Fase 4)."""

    plataforma: bool = False
    empresas: frozenset[int] = frozenset()
    fazendas: frozenset[int] = frozenset()
    sub_areas: frozenset[int] = frozenset()
    fazendas_das_sub_areas: frozenset[int] = frozenset()
    empresas_das_fazendas: frozenset[int] = frozenset()  # empresa de cada fazenda ou sub-área do escopo (só leitura)


def escopos_da_acao(pessoa, acao):
    if not _identificada(pessoa):
        return Escopos()
    memoria = memoria_de(pessoa)
    if acao not in memoria.catalogo:
        return Escopos()
    if pessoa.administrador_plataforma:
        return Escopos(plataforma=True)
    if acao in ACOES_DA_PLATAFORMA:
        return Escopos()
    concessoes = [
        vinculo.concessao
        for vinculo in memoria.vinculos
        if (vinculo.tem(acao) if acao in _CONTA_PELO_NIVEL else acao in vinculo.permissoes)
    ]
    return Escopos(
        empresas=frozenset(c.empresa_id for c in concessoes if c.fazenda_id is None),
        fazendas=frozenset(c.fazenda_id for c in concessoes if c.fazenda_id is not None and c.sub_area_id is None),
        sub_areas=frozenset(c.sub_area_id for c in concessoes if c.sub_area_id is not None),
        fazendas_das_sub_areas=frozenset(
            c.fazenda_id for c in concessoes if c.sub_area_id is not None and c.fazenda_id is not None
        ),
        empresas_das_fazendas=frozenset(c.empresa_id for c in concessoes if c.fazenda_id is not None),
    )


def unir_escopos(pessoa, *acoes):
    """União dos escopos de várias ações: telas que servem a mais de uma operação (convidar, revogar, redefinir)."""
    todos = [escopos_da_acao(pessoa, acao) for acao in acoes]
    uniao = lambda campo: frozenset().union(*(getattr(e, campo) for e in todos))
    return Escopos(
        plataforma=any(e.plataforma for e in todos),
        empresas=uniao('empresas'), fazendas=uniao('fazendas'), sub_areas=uniao('sub_areas'),
        fazendas_das_sub_areas=uniao('fazendas_das_sub_areas'), empresas_das_fazendas=uniao('empresas_das_fazendas'),
    )


def escopo_de(linha):
    """Sub-área, fazenda ou empresa de uma linha com `sub_area_id`, `fazenda_id` e `empresa_id` (concessão, convite,
    escopo da entrada da API), o mais específico primeiro."""
    if linha.sub_area_id is not None:
        return SubArea.objects.get(pk=linha.sub_area_id)
    if linha.fazenda_id is not None:
        return Fazenda.objects.get(pk=linha.fazenda_id)
    return Empresa.objects.get(pk=linha.empresa_id)


def filtro_do_escopo(escopos):
    """`Q` das linhas com colunas `empresa_id`, `fazenda_id` e `sub_area` (concessão, convite) que `escopos` alcança.

    Fazenda inteira cobre as sub-áreas dela; quem tem só uma sub-área alcança ela e as descendentes (o `caminho` guarda
    os ancestrais). Um filtro só, sem `pode()` por linha. Plataforma: o chamador não filtra.
    """
    filtro = Q(empresa_id__in=escopos.empresas) | Q(fazenda_id__in=escopos.fazendas) | Q(sub_area_id__in=escopos.sub_areas)
    for sub_area_id in escopos.sub_areas:
        filtro |= Q(sub_area__caminho__contains=f'/{sub_area_id}/')
    return filtro


def age_em_algum_escopo(pessoa, *acoes):
    """A pessoa exerce alguma das `acoes` em ao menos um lugar (plataforma, empresa, fazenda ou sub-área)."""
    for acao in acoes:
        escopos = escopos_da_acao(pessoa, acao)
        if escopos.plataforma or escopos.empresas or escopos.fazendas or escopos.sub_areas:
            return True
    return False


def age_na_plataforma_ou_em_empresa(pessoa, *acoes):
    """A pessoa exerce alguma das `acoes` na plataforma ou em alguma empresa inteira. Fazenda e sub-área não contam
    (005 Q1: a auditoria é do Administrador da plataforma e do de empresa); cada item de menu que exige isso usa esta função."""
    escopos = unir_escopos(pessoa, *acoes)
    return escopos.plataforma or bool(escopos.empresas)


def permissoes_efetivas(pessoa, escopo=None):
    """Códigos de ação que a pessoa exerce em `escopo` (Empresa, Fazenda ou SubArea): o que o menu pode mostrar (R2).

    Delega a `pode()`, a única decisão de acesso. Sem `escopo` só a plataforma tem ação; fora do escopo, vazio.
    """
    if not _identificada(pessoa):
        return frozenset()
    with com_permissao(pessoa):
        arquivado = escopo_arquivado(escopo)
        efetivas = {codigo for codigo in memoria_de(pessoa).catalogo if pode(pessoa, codigo, escopo, arquivado=arquivado)}
        alvo = alvo_de(escopo)
        if alvo is not None:
            # Cargo é da empresa, não da fazenda: `gerenciar_cargo` vale só com vínculo na empresa inteira (D043), e
            # `pode()` aplica o nível do Administrador (ACOES_DE_DELEGACAO) e o arquivamento. O menu espelha o portão
            # real (CodeRabbit, PR #18).
            efetivas.discard('gerenciar_cargo')
            if pode(pessoa, 'gerenciar_cargo', Empresa(pk=alvo.empresa_id)):
                efetivas.add('gerenciar_cargo')
        # `redefinir_senha` só vale a quem a rota aceita: a plataforma ou o Administrador da empresa (R5); cargo
        # personalizado de Curador ou Técnico com a ação passa em `pode()` e a rota recusa (Sourcery, PR #18).
        if 'redefinir_senha' in efetivas and not (pessoa.administrador_plataforma or (alvo is not None and administrador_da_empresa(pessoa, alvo.empresa_id))):
            efetivas.discard('redefinir_senha')
        return frozenset(efetivas)


@contextmanager
def com_permissao(pessoa, *acoes, usando=DEFAULT_DB_ALIAS):
    """Abre a transação com as variáveis de RLS da `pessoa` (R12): a união dos escopos das `acoes` (padrão `ver`).

    Sem este bloco o papel `app` não vê linha alguma das tabelas com RLS. Ao sair sem erro devolve os valores que já
    estavam (bloco dentro de bloco, ou dentro da transação do chamador); com erro a transação ou o ponto de
    salvamento desfaz tudo, as variáveis inclusive. Granularidade de sub-área e de categoria continua em `pode()`.
    """
    escopos = [escopos_da_acao(pessoa, acao) for acao in (acoes or ('ver',))]
    def lista(*conjuntos):
        return ','.join(str(pk) for pk in sorted(set().union(*conjuntos)))

    novos = (
        '1' if any(escopo.plataforma for escopo in escopos) else '',
        lista(*(e.empresas for e in escopos)),
        lista(*(e.empresas_das_fazendas for e in escopos)),
        lista(*(e.fazendas | e.fazendas_das_sub_areas for e in escopos)),
    )
    with transaction.atomic(using=usando), connections[usando].cursor() as consulta:
        anteriores = ler_contexto(consulta)
        fixar_contexto(consulta, *novos)
        yield
        restaurar_contexto(consulta, anteriores)


def _concessao_arquivada(concessao):
    """A concessão está em escopo arquivado (sub-área, fazenda ou empresa, com ancestrais). Usa a mesma regra de `pode()`."""
    if concessao.sub_area_id is not None:
        return escopo_arquivado(SubArea.objects.get(pk=concessao.sub_area_id))
    if concessao.fazenda_id is not None:
        return escopo_arquivado(Fazenda.objects.get(pk=concessao.fazenda_id))
    return escopo_arquivado(Empresa.objects.get(pk=concessao.empresa_id))


def pode_gerenciar_categoria(pessoa, empresa_id):
    """Criar, editar e arquivar categoria de documento da empresa (016 R21, decisão 9): passa quem tem
    `gerenciar_categoria_documento` em qualquer concessão ativa dentro da empresa (empresa inteira, fazenda ou sub-área),
    inclusive o Curador com concessão só de uma fazenda. Concessão em escopo arquivado não conta. Empresa arquivada ou
    inexistente nega a todos, inclusive a plataforma (003 R11, mesma regra de `pode()`). A decisão lê a permissão
    do cargo, nunca o nome do cargo nem a base: é a única checagem desta ação (a RLS da categoria usa a mesma)."""
    if not _identificada(pessoa):
        return False
    empresa = Empresa.objects.filter(pk=empresa_id).first()
    if empresa is None or escopo_arquivado(empresa):
        return False
    if pessoa.administrador_plataforma:
        return True
    if ACAO_GERENCIAR_CATEGORIA_DOCUMENTO not in memoria_de(pessoa).catalogo:
        return False
    return any(
        vinculo.concessao.empresa_id == empresa_id
        and ACAO_GERENCIAR_CATEGORIA_DOCUMENTO in vinculo.permissoes
        and not _concessao_arquivada(vinculo.concessao)
        for vinculo in memoria_de(pessoa).vinculos
    )


def concede_gerenciar_categoria_dado(vinculo, empresa_id):
    """Um vínculo dá `gerenciar_categoria_dado` na empresa: concessão da empresa inteira (sem fazenda nem sub-área), ativa e
    com a ação. Regra única de `pode_gerenciar_categoria_dado` e da visibilidade do evento de categoria de dado na atividade
    (D180: a atividade não tem regra própria)."""
    # Alcance do pedido (2026-12-08): só concessão da empresa inteira, não de uma fazenda ou sub-área.
    return (
        vinculo.concessao.empresa_id == empresa_id
        and vinculo.concessao.fazenda_id is None
        and ACAO_GERENCIAR_CATEGORIA_DADO in vinculo.permissoes
        and not _concessao_arquivada(vinculo.concessao)
    )


def pode_gerenciar_categoria_dado(pessoa, empresa_id):
    """Criar, renomear e arquivar categoria de dado da empresa (spec 016, decisão de 2026-12-08). Mesma regra de
    `pode_gerenciar_categoria`, sobre `gerenciar_categoria_dado`: a permissão do cargo decide, nunca o nome ou a base.
    Passa quem a tem em qualquer concessão ativa da empresa; empresa arquivada ou inexistente nega a todos."""
    if not _identificada(pessoa):
        return False
    empresa = Empresa.objects.filter(pk=empresa_id).first()
    if empresa is None or escopo_arquivado(empresa):
        return False
    if pessoa.administrador_plataforma:
        return True
    if ACAO_GERENCIAR_CATEGORIA_DADO not in memoria_de(pessoa).catalogo:
        return False
    return any(concede_gerenciar_categoria_dado(vinculo, empresa_id) for vinculo in memoria_de(pessoa).vinculos)


@contextmanager
def com_permissao_categoria_dado(pessoa, empresa_id, *, usando=DEFAULT_DB_ALIAS):
    """Mesma abertura de `com_permissao_categoria`, para a escrita de categoria de dado: a variável assinada
    `app.empresas_categoria` vale só depois de `pode_gerenciar_categoria_dado`, e o contexto de leitura une `ver`."""
    with com_permissao(pessoa, 'ver', ACAO_GERENCIAR_CATEGORIA_DADO, usando=usando):
        if not pode_gerenciar_categoria_dado(pessoa, empresa_id):
            raise PermissionDenied
        with transaction.atomic(using=usando), connections[usando].cursor() as consulta:
            anteriores = ler_categoria(consulta)
            fixar_categoria(consulta, str(empresa_id))
            yield
            restaurar_categoria(consulta, anteriores)


@contextmanager
def com_permissao_categoria(pessoa, empresa_id, *, usando=DEFAULT_DB_ALIAS):
    """Abre a transação com `app.empresas_categoria` assinado para a escrita de categoria da `empresa_id`, e com o
    contexto comum da pessoa (`com_permissao`) para ler a empresa e devolver a linha no INSERT/UPDATE (RETURNING usa a
    política de SELECT). O contexto de leitura une `ver` e `gerenciar_categoria_documento`: cargo com a ação e sem `ver`
    não pode ser negado pela RLS. Sem `pode_gerenciar_categoria` levanta `PermissionDenied` antes de qualquer SQL de
    escrita: a variável só existe depois da checagem."""
    with com_permissao(pessoa, 'ver', ACAO_GERENCIAR_CATEGORIA_DOCUMENTO, usando=usando):
        if not pode_gerenciar_categoria(pessoa, empresa_id):
            raise PermissionDenied
        with transaction.atomic(using=usando), connections[usando].cursor() as consulta:
            anteriores = ler_categoria(consulta)
            fixar_categoria(consulta, str(empresa_id))
            yield
            restaurar_categoria(consulta, anteriores)


def exige_permissao(acao, obter_alvo=None, obter_categoria=None, listagem=False, multialvo=False):
    """Decorador de rota: nega com `PermissionDenied` (403) antes de a rota rodar, dentro de `com_permissao`.

    `obter_alvo(requisicao, *args, **kwargs)` devolve o alvo da ação e `obter_categoria(...)`, a categoria do dado, se
    a rota trata dado categorizado: sem ela, Técnico e Usuário com categoria passariam por qualquer categoria
    (achado do Sourcery, PR #11). A rota decorada leva `acao_exigida`, que a varredura de rotas da Fase 5 confere.

    `listagem=True` é para rota que devolve vários itens e não tem um alvo só: abre o bloco da ação (a RLS vale) e
    não chama `pode()`, porque `pode()` sem alvo só passa a plataforma. A rota filtra por `escopos_da_acao` (ou por
    serviço que o faz) e materializa a lista antes de sair do bloco; a varredura lê `listagem` e o teste negativo
    de cada listagem prova que pessoa sem concessão recebe lista vazia.

    `multialvo=True` é para rota de escrita que toca várias feições (lote): mesmo bloco da ação, sem `pode()` no decorador,
    porque o serviço checa cada alvo no nó dele e responde como inexistente quando não pode. É marca separada de `listagem`
    (que vale só para leitura de lista, GET), para a varredura de rotas manter a regra de listagem.
    """

    def decorar(funcao):
        @wraps(funcao)
        def interna(requisicao, *args, **kwargs):
            # O escopo vem antes de `obter_alvo`: na produção o papel `app` só carrega o alvo (Fazenda, SubArea,
            # CategoriaDado) que a RLS deixa ver; alvo fora do escopo some e a rota responde como não encontrado.
            with com_permissao(requisicao.user, acao):
                alvo = obter_alvo(requisicao, *args, **kwargs) if obter_alvo else None
                categoria = obter_categoria(requisicao, *args, **kwargs) if obter_categoria else None
                if not (listagem or multialvo) and not pode(requisicao.user, acao, alvo, categoria):
                    raise PermissionDenied
                return funcao(requisicao, *args, **kwargs)

        setattr(interna, 'acao_exigida', acao)
        setattr(interna, 'listagem', listagem)
        setattr(interna, 'multialvo', multialvo)
        return interna

    return decorar
