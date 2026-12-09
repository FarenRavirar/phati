from django.db import models
from django.db.models import Q
from django.utils import timezone

MODELO_EMPRESA = 'territorio.Empresa'
MODELO_PESSOA = 'identidade.Pessoa'


class Permissao(models.Model):
    """Ação do catálogo fixo (R8). Cresce só por migração (risco R-7 da spec)."""

    codigo = models.CharField(max_length=64, primary_key=True)
    descricao = models.CharField(max_length=200)
    delegavel = models.BooleanField()

    class Meta:
        db_table = 'permissao'


# Nível hierárquico do cargo (R8, R10): quem convida só alcança cargo de nível estritamente abaixo do seu.
NIVEL_DA_BASE = {'usuario': 1, 'tecnico': 2, 'curador': 3, 'administrador': 4}
# Só estes dois níveis têm categoria de dado na concessão (D035).
BASES_COM_CATEGORIA = ('tecnico', 'usuario')


class Cargo(models.Model):
    """Conjunto de permissões, por empresa (R8). `base` e `empresa` não mudam depois de criados (gatilho na migração
    0002): trocar a base sob concessões já feitas mudaria a hierarquia de convite e as categorias em silêncio."""

    empresa = models.ForeignKey(MODELO_EMPRESA, on_delete=models.PROTECT)
    nome = models.CharField(max_length=100)
    base = models.CharField(max_length=20, choices=[(base, base) for base in NIVEL_DA_BASE])
    # Cargo-base de fábrica (`criar_cargos_base`, migração 0012): só ele leva a carga de `exportar_dados` (Q20). Nunca
    # marcado por `gerenciar_cargo`, então um personalizado de mesma base não herda o que é do cargo-base.
    de_base = models.BooleanField(default=False, db_default=False)
    empresa_id: int  # anotação só para o pyright
    # Bloqueio otimista: quem edita devolve a versão que leu, e a edição velha é recusada em vez de sobrescrever a outra
    # (padrão de ETag e If-Match; pesquisa de 2026-10-29). Começa em 1 e sobe a cada edição.
    versao = models.PositiveIntegerField(default=1)
    permissoes = models.ManyToManyField(Permissao, through='CargoPermissao')

    def __str__(self):
        return self.nome

    class Meta:
        db_table = 'cargo'
        constraints = [
            models.CheckConstraint(condition=Q(base__in=list(NIVEL_DA_BASE)), name='cargo_base_valida'),
            models.UniqueConstraint(fields=['empresa', 'nome'], name='cargo_nome_unico_por_empresa'),
            # Alvo da chave estrangeira composta de concessao (migração 0002): o cargo é da empresa da concessão.
            models.UniqueConstraint(fields=['id', 'empresa'], name='cargo_id_empresa_unico'),
            # Um cargo-base de cada base por empresa (migração 0012): a carga de `exportar_dados` acha o cargo por essa marca.
            models.UniqueConstraint(fields=['empresa', 'base'], condition=Q(de_base=True), name='cargo_base_unica_por_empresa'),
        ]


class CargoPermissao(models.Model):
    cargo = models.ForeignKey(Cargo, on_delete=models.CASCADE)
    permissao = models.ForeignKey(Permissao, on_delete=models.PROTECT)

    class Meta:
        db_table = 'cargo_permissao'
        constraints = [models.UniqueConstraint(fields=['cargo', 'permissao'], name='cargo_permissao_unico')]


class CategoriaDado(models.Model):
    """Categoria de dado, eixo da concessão de Técnico e Usuário (D035). Nasce com a empresa (`Geral`, `permissao/categorias_dado.py`).

    Arquivar (spec 016 R21, decisão de 2026-12-08) tira a categoria só das opções de envio e de concessão nova: concessão e
    documento que já a usam seguem como estão. Nome único na empresa inclui as arquivadas (migração 0016 não estreita a
    restrição antiga), então um nome arquivado não volta a ser usado."""

    empresa = models.ForeignKey(MODELO_EMPRESA, on_delete=models.PROTECT)
    nome = models.CharField(max_length=100)
    # Identidade estável de categoria de fábrica (spec 017, PR 149 P2): o nome é editável, então a leitura de atributo
    # pessoal acha a categoria por esta chave, nunca pelo nome. Nula nas categorias criadas pelo Administrador.
    chave = models.CharField(max_length=40, null=True, blank=True)
    # Mesmas três colunas de `territorio.models.Arquivavel`, repetidas aqui para não importar o territorio neste módulo.
    arquivada_em = models.DateTimeField(null=True, blank=True)
    # Sem FK nem índice de propósito: a migração 0016 leva a carga de `Geral` na mesma transação, e a FK criaria
    # constraint e índice diferidos depois dos INSERTs ("pending trigger events"). Guarda só o id da pessoa que arquivou.
    arquivada_por_id = models.PositiveBigIntegerField(null=True, blank=True)
    arquivamento = models.UUIDField(null=True, blank=True)
    empresa_id: int  # anotação só para o pyright

    class Meta:
        db_table = 'categoria_dado'
        constraints = [
            models.UniqueConstraint(fields=['empresa', 'nome'], name='categoria_dado_nome_unico_por_empresa'),
            models.UniqueConstraint(fields=['empresa', 'chave'], condition=Q(chave__isnull=False),
                                    name='categoria_dado_chave_unica_por_empresa'),
            # Coerência das três colunas de arquivamento (mesma regra de `_arquivamento_coerente`, sem importar o territorio).
            models.CheckConstraint(
                condition=(Q(arquivada_em__isnull=True, arquivada_por_id__isnull=True, arquivamento__isnull=True)
                           | Q(arquivada_em__isnull=False, arquivada_por_id__isnull=False, arquivamento__isnull=False)),
                name='categoria_dado_arquivamento_coerente',
            ),
        ]


class Concessao(models.Model):
    """Pessoa + cargo + escopo (empresa, fazenda ou sub-área) + categorias + período (R9).

    Coerência de empresa/fazenda/sub-área/cargo (chaves compostas) e imutabilidade fora de `fim` e da revogação
    (gatilho) são garantidas no banco (migração 0002), não só por esta classe.
    """

    pessoa = models.ForeignKey(MODELO_PESSOA, on_delete=models.PROTECT)
    cargo = models.ForeignKey(Cargo, on_delete=models.PROTECT)
    empresa = models.ForeignKey(MODELO_EMPRESA, on_delete=models.PROTECT)
    fazenda = models.ForeignKey('territorio.Fazenda', null=True, blank=True, on_delete=models.PROTECT)
    sub_area = models.ForeignKey('territorio.SubArea', null=True, blank=True, on_delete=models.PROTECT)
    inicio = models.DateTimeField(default=timezone.now)
    fim = models.DateTimeField(null=True, blank=True)
    revogada_em = models.DateTimeField(null=True, blank=True)
    concedida_por = models.ForeignKey(MODELO_PESSOA, on_delete=models.PROTECT, related_name='+')
    revogada_por = models.ForeignKey(MODELO_PESSOA, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    categorias = models.ManyToManyField(CategoriaDado, through='ConcessaoCategoria')

    # Anotações só para o pyright: o Django cria as colunas `<campo>_id`, que o verificador de tipos não enxerga.
    pessoa_id: int
    cargo_id: int
    empresa_id: int
    fazenda_id: int | None
    sub_area_id: int | None

    class Meta:
        db_table = 'concessao'
        constraints = [
            models.CheckConstraint(condition=Q(sub_area__isnull=True) | Q(fazenda__isnull=False), name='concessao_sub_area_exige_fazenda'),
            models.CheckConstraint(condition=Q(fim__isnull=True) | Q(fim__gt=models.F('inicio')), name='concessao_periodo_valido'),
            models.CheckConstraint(
                condition=Q(revogada_em__isnull=True, revogada_por__isnull=True) | Q(revogada_em__isnull=False, revogada_por__isnull=False),
                name='concessao_revogacao_completa',
            ),
        ]


def concessoes_ativas(agora=None):
    """Início já chegou, fim não chegou (ou não há), não revogada (R9, R11)."""
    agora = agora or timezone.now()
    return Concessao.objects.filter(revogada_em__isnull=True, inicio__lte=agora).filter(Q(fim__isnull=True) | Q(fim__gt=agora))


def concessoes_vigentes_ou_futuras(agora=None):
    """Não revogadas e sem fim no passado: as ativas e as que ainda vão começar. A lista de pessoas mostra as duas, para
    o Administrador poder revogar um acesso antes de ele começar (Greptile, PR #30)."""
    agora = agora or timezone.now()
    return Concessao.objects.filter(revogada_em__isnull=True).filter(Q(fim__isnull=True) | Q(fim__gt=agora))


class ConcessaoCategoria(models.Model):
    concessao = models.ForeignKey(Concessao, on_delete=models.CASCADE)
    categoria = models.ForeignKey(CategoriaDado, on_delete=models.PROTECT)

    class Meta:
        db_table = 'concessao_categoria'
        constraints = [models.UniqueConstraint(fields=['concessao', 'categoria'], name='concessao_categoria_unico')]


class Convite(models.Model):
    """Convite de CPF que já existe (R24): a concessão proposta fica aqui e só vira `Concessao` no aceite da pessoa.

    Guarda o nome da empresa e do cargo: quem recebe o convite ainda não tem escopo para ler `empresa` e `cargo`
    sob a RLS. A coerência de empresa, fazenda, sub-área e cargo é conferida no aceite, pelas regras e pelos gatilhos
    de `concessao`, que é quem grava.
    """

    pessoa = models.ForeignKey(MODELO_PESSOA, on_delete=models.PROTECT, related_name='+')
    convidado_por = models.ForeignKey(MODELO_PESSOA, on_delete=models.PROTECT, related_name='+')
    cargo = models.ForeignKey(Cargo, on_delete=models.PROTECT, related_name='+')
    empresa = models.ForeignKey(MODELO_EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey('territorio.Fazenda', null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    sub_area = models.ForeignKey('territorio.SubArea', null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    inicio = models.DateTimeField(null=True, blank=True)
    fim = models.DateTimeField(null=True, blank=True)
    empresa_nome = models.CharField(max_length=200)
    cargo_nome = models.CharField(max_length=100)
    categorias = models.ManyToManyField(CategoriaDado, through='ConviteCategoria')
    criado_em = models.DateTimeField(auto_now_add=True)
    expira_em = models.DateTimeField()
    aceito_em = models.DateTimeField(null=True, blank=True)
    recusado_em = models.DateTimeField(null=True, blank=True)
    cancelado_em = models.DateTimeField(null=True, blank=True)  # quem convidou retirou o convite antes da resposta
    enviado_em = models.DateTimeField(default=timezone.now)  # último e-mail de aviso: base do intervalo entre reenvios
    envios = models.PositiveSmallIntegerField(default=1)  # e-mails de aviso enviados (o primeiro e os reenvios)

    pessoa_id: int
    convidado_por_id: int
    cargo_id: int
    empresa_id: int
    fazenda_id: int | None
    sub_area_id: int | None

    class Meta:
        db_table = 'convite'
        constraints = [
            models.CheckConstraint(condition=Q(aceito_em__isnull=True) | Q(recusado_em__isnull=True), name='convite_aceito_ou_recusado'),
            models.CheckConstraint(condition=Q(sub_area__isnull=True) | Q(fazenda__isnull=False), name='convite_sub_area_exige_fazenda'),
        ]


class ConviteCategoria(models.Model):
    convite = models.ForeignKey(Convite, on_delete=models.CASCADE)
    categoria = models.ForeignKey(CategoriaDado, on_delete=models.PROTECT)

    class Meta:
        db_table = 'convite_categoria'
        constraints = [models.UniqueConstraint(fields=['convite', 'categoria'], name='convite_categoria_unico')]


class UsoAcao(models.Model):
    """Contador de uso de atalho por pessoa (003 R26, D083): só a ação e a contagem, nunca o alvo (qual fazenda, qual
    pessoa). `fixado` e `oculto` guardam a escolha da própria pessoa sobre o atalho. A RLS (migração 0009) deixa só
    a própria pessoa ler e gravar; ler e gravar passam por `permissao.uso`, que assina a identidade."""

    # Apagar a pessoa apaga as linhas por `ON DELETE CASCADE` que a migração 0009 põe no banco: a cascata do ORM rodaria
    # sob a RLS e não apagaria nada. O Django 6.1 não mistura `DB_CASCADE` com `Pessoa` em cascata de Python (E323).
    pessoa = models.ForeignKey(MODELO_PESSOA, on_delete=models.DO_NOTHING, db_constraint=False, related_name='+')
    acao = models.CharField(max_length=64)
    contagem = models.PositiveIntegerField(default=0)
    ultimo_uso = models.DateTimeField(null=True, blank=True)
    fixado = models.BooleanField(default=False)
    oculto = models.BooleanField(default=False)

    class Meta:
        db_table = 'uso_acao'
        constraints = [
            models.UniqueConstraint(fields=['pessoa', 'acao'], name='uso_acao_unico'),
            # Quem ordena por recência lê `ultimo_uso` de toda linha com contagem: sem a data o Início daria 500.
            models.CheckConstraint(condition=models.Q(contagem=0) | models.Q(ultimo_uso__isnull=False), name='uso_acao_contagem_com_data'),
        ]
