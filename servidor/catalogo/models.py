"""Catálogo de camadas (spec 008, §Modelo; R1, R2, R10). Cada tabela tem RLS na migração 0001 (T1.3).

Tema → Estudo → Camada → VersaoCamada → Feição, com atributos da versão. Esta spec só cria versão "em análise":
a CHECK abaixo impede qualquer outro estado; tornar vigente é da spec de revisão e vigência (R2)."""

import uuid

from django.contrib.gis.db import models as gis
from django.contrib.postgres.fields import ArrayField
from django.db import models
from django.db.models import F, Q
from django.db.models.functions import Lower
from django.utils import timezone

from catalogo.link_drive import REGEX_LINK_HOST
from territorio.models import Arquivavel, _arquivamento_coerente, _nome_ativo_unico

ESTADO_EM_ANALISE = 'em_analise'
ESTADO_VIGENTE = 'vigente'
ESTADO_SUBSTITUIDA = 'substituida'
ESTADO_ARQUIVADA = 'arquivada'
ESTADOS_DA_REVISAO = (ESTADO_EM_ANALISE, ESTADO_VIGENTE, ESTADO_SUBSTITUIDA, ESTADO_ARQUIVADA)
# Texto com pelo menos um caractere que não é espaço (regex do PostgreSQL): vazio e só espaço são recusados pelo CHECK.
REGEX_NAO_VAZIO = r'[^[:space:]]'
REGEX_SHA256 = r'^[0-9a-f]{64}$'  # hash em hexadecimal minúsculo (envio, execução); constante para o Sonar S1192
SRID_GUARDA = 4674  # SIRGAS 2000 geográfico (D114 / plan §Propostas)
EMPRESA = 'territorio.Empresa'
FAZENDA = 'territorio.Fazenda'
PESSOA = 'identidade.Pessoa'
# Geometrias aceitas por camada esperada (spec 014, R2). O CHECK do banco usa a mesma lista (migração 0003 copia os valores).
GEOMETRIAS = ('ponto', 'linha', 'poligono', 'raster')
OBRIGATORIEDADES = ('obrigatoria', 'opcional', 'quando_aplicavel')


class Tema(Arquivavel):
    """Tipo de estudo, dentro de uma empresa (spec 014, R1): nome e descrição editáveis, arquivado e nunca apagado."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    nome = models.CharField(max_length=200)
    descricao = models.TextField(blank=True, default='', db_default='')  # db_default: a versão anterior insere sem a coluna
    empresa_id: int  # anotação para o pyright: o Django cria `empresa_id`

    class Meta(Arquivavel.Meta):
        db_table = 'catalogo_tema'
        constraints = [
            _arquivamento_coerente('catalogo_tema'),
            _nome_ativo_unico('catalogo_tema', 'empresa'),
            # Chave que o estudo referencia (FK composta, migração 0001): tema e empresa não andam separados.
            models.UniqueConstraint(fields=['id', 'empresa'], name='tema_chave_composta'),
        ]


class CamadaEsperada(Arquivavel):
    """Camada que um tipo de estudo prevê (spec 014, R2). Arquivada, nunca apagada; a empresa é a do tema (FK composta, migração 0003)."""
    tema = models.ForeignKey(Tema, on_delete=models.PROTECT, related_name='camadas_esperadas')
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    sigla = models.CharField(max_length=30)
    nome = models.CharField(max_length=200)
    descricao = models.TextField(blank=True, default='')
    geometrias = ArrayField(models.CharField(max_length=10))
    obrigatoriedade = models.CharField(max_length=20, choices=[(valor, valor) for valor in OBRIGATORIEDADES])
    ordem_cadastro = models.PositiveIntegerField()
    ordem_desenho = models.PositiveIntegerField()
    tema_id: int
    empresa_id: int

    class Meta(Arquivavel.Meta):
        db_table = 'catalogo_camada_esperada'
        constraints = [
            _arquivamento_coerente('catalogo_camada_esperada'),
            # Sigla única no tipo entre as ativas (R2); arquivada libera a sigla.
            models.UniqueConstraint(Lower('sigla'), 'tema', condition=Q(arquivada_em__isnull=True),
                                    name='camada_esperada_sigla_ativa_unica'),
            models.CheckConstraint(condition=Q(geometrias__len__gte=1), name='camada_esperada_geometria_nao_vazia'),
            models.CheckConstraint(condition=Q(geometrias__contained_by=list(GEOMETRIAS)),
                                   name='camada_esperada_geometria_conhecida'),
            models.CheckConstraint(condition=Q(obrigatoriedade__in=list(OBRIGATORIEDADES)),
                                   name='camada_esperada_obrigatoriedade_valida'),
            models.CheckConstraint(condition=Q(ordem_cadastro__gte=1), name='camada_esperada_ordem_cadastro_positiva'),
            models.CheckConstraint(condition=Q(ordem_desenho__gte=1), name='camada_esperada_ordem_desenho_positiva'),
            # Chave que a camada referencia (FK composta, migração 0003): a camada não aponta camada esperada de outra empresa.
            models.UniqueConstraint(fields=['id', 'empresa'], name='camada_esperada_chave_composta'),
        ]


class Estudo(Arquivavel):
    """Estudo de uma fazenda, com identificador público opaco (R1)."""
    publico_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    tema = models.ForeignKey(Tema, on_delete=models.PROTECT, related_name='estudos')
    nome = models.CharField(max_length=200)
    empresa_id: int
    fazenda_id: int
    tema_id: int

    class Meta(Arquivavel.Meta):
        db_table = 'catalogo_estudo'
        constraints = [
            _arquivamento_coerente('catalogo_estudo'),
            # Nome único entre os ativos da fazenda (spec 014, R5); vários estudos do mesmo tema são permitidos.
            _nome_ativo_unico('catalogo_estudo', 'fazenda'),
            # Chave que os filhos referenciam (FK composta, migração 0001): empresa e fazenda não andam separadas.
            models.UniqueConstraint(fields=['id', 'empresa', 'fazenda'], name='estudo_chave_composta'),
        ]


class RevisaoEstudo(models.Model):
    """Revisão numerada de um estudo (spec 015, R1, R2). A situação é da revisão, nunca da versão; revisão nunca é apagada."""
    publico_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    estudo = models.ForeignKey(Estudo, on_delete=models.PROTECT, related_name='revisoes')
    numero = models.PositiveIntegerField()
    estado = models.CharField(max_length=20, choices=[(valor, valor) for valor in ESTADOS_DA_REVISAO], default=ESTADO_EM_ANALISE)
    # `base` e `precedente` são gravadas na abertura e imutáveis por privilégio de coluna (R26); nulas só quando a origem não existe.
    base = models.ForeignKey('self', null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    precedente = models.ForeignKey('self', null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    resumo_mudanca = models.TextField(blank=True, default='', db_default='')
    motivacao = models.TextField(blank=True, default='', db_default='')
    referencia_autorizacao = models.TextField(blank=True, default='', db_default='')
    criada_por = models.ForeignKey(PESSOA, on_delete=models.PROTECT, related_name='+')
    criada_em = models.DateTimeField(auto_now_add=True)
    decidida_por = models.ForeignKey(PESSOA, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    decidida_em = models.DateTimeField(null=True, blank=True)
    justificativa = models.TextField(blank=True, default='', db_default='')
    substituida_em = models.DateTimeField(null=True, blank=True)
    edicao = models.PositiveIntegerField(default=1)
    # Conferência do Curador (R25): quatro colunas da própria revisão, sem tabela nova.
    conferida_por = models.ForeignKey(PESSOA, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    conferida_em = models.DateTimeField(null=True, blank=True)
    edicao_conferida = models.PositiveIntegerField(null=True, blank=True)
    observacao_conferencia = models.TextField(blank=True, default='', db_default='')
    # Data de referência da AEF, por revisão (spec 017, R22, decisões 20 e 23). Nula = não informada, nunca zero.
    data_referencia = models.DateField(null=True, blank=True)
    estudo_id: int
    empresa_id: int
    fazenda_id: int
    base_id: int | None  # anotação para o pyright: FK nulável
    precedente_id: int | None
    criada_por_id: int
    decidida_por_id: int | None
    conferida_por_id: int | None

    class Meta:
        db_table = 'catalogo_revisao_estudo'
        constraints = [
            models.UniqueConstraint(fields=['estudo', 'numero'], name='revisao_numero_unico_no_estudo'),
            # Chave que `base` e `precedente` referenciam (FK composta, migração 0007): mesma empresa, fazenda e estudo.
            models.UniqueConstraint(fields=['id', 'estudo', 'empresa', 'fazenda'], name='revisao_chave_composta'),
            # Chave que os itens e a versão de entrada referenciam: revisão da mesma empresa e fazenda.
            models.UniqueConstraint(fields=['id', 'empresa', 'fazenda'], name='revisao_estudo_chave_composta'),
            # Uma vigente e uma em análise por estudo, garantidas pelo banco (R1, R8).
            models.UniqueConstraint(fields=['estudo'], condition=Q(estado=ESTADO_VIGENTE), name='revisao_uma_vigente_por_estudo'),
            models.UniqueConstraint(fields=['estudo'], condition=Q(estado=ESTADO_EM_ANALISE), name='revisao_uma_em_analise_por_estudo'),
            models.CheckConstraint(condition=Q(numero__gte=1), name='revisao_numero_positivo'),
            models.CheckConstraint(condition=Q(edicao__gte=1), name='revisao_edicao_positiva'),
            # O estado só assume os quatro valores conhecidos (choices não valem no banco).
            models.CheckConstraint(condition=Q(estado__in=list(ESTADOS_DA_REVISAO)), name='revisao_estado_conhecido'),
            # Vigente e substituída exigem decisão completa e resumo não vazio; arquivada, decisão completa (R1, R5, R6).
            # Texto ausente é '' (não NULL): o regex recusa '' e só espaço, então a decisão exige texto de verdade (R1).
            models.CheckConstraint(
                condition=~Q(estado__in=[ESTADO_VIGENTE, ESTADO_SUBSTITUIDA])
                | Q(decidida_por__isnull=False, decidida_em__isnull=False,
                    justificativa__regex=REGEX_NAO_VAZIO,
                    resumo_mudanca__regex=REGEX_NAO_VAZIO),
                name='revisao_vigente_e_substituida_decididas',
            ),
            models.CheckConstraint(
                condition=~Q(estado=ESTADO_ARQUIVADA)
                | Q(decidida_por__isnull=False, decidida_em__isnull=False,
                    justificativa__regex=REGEX_NAO_VAZIO),
                name='revisao_arquivada_decidida',
            ),
            models.CheckConstraint(
                condition=~Q(estado=ESTADO_SUBSTITUIDA) | Q(substituida_em__isnull=False),
                name='revisao_substituida_com_data',
            ),
            models.CheckConstraint(
                condition=~Q(estado=ESTADO_EM_ANALISE)
                | Q(decidida_por__isnull=True, decidida_em__isnull=True, justificativa='', substituida_em__isnull=True),
                name='revisao_em_analise_sem_decisao',
            ),
            # Texto opcional é vazio ou não vazio ('' é "não informado"; nunca só espaço).
            *(
                models.CheckConstraint(
                    condition=Q(**{campo: ''}) | Q(**{f'{campo}__regex': REGEX_NAO_VAZIO}),
                    name=f'revisao_{campo}_nao_vazio',
                )
                for campo in ('resumo_mudanca', 'motivacao', 'referencia_autorizacao', 'justificativa', 'observacao_conferencia')
            ),
            # As três colunas da conferência são todas nulas ou todas preenchidas (R25).
            models.CheckConstraint(
                condition=(
                    Q(conferida_por__isnull=True, conferida_em__isnull=True, edicao_conferida__isnull=True)
                    | Q(conferida_por__isnull=False, conferida_em__isnull=False, edicao_conferida__isnull=False)
                ),
                name='revisao_conferencia_coerente',
            ),
        ]


class Camada(models.Model):
    """Camada de um estudo, com identificador público opaco (R1)."""
    publico_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    estudo = models.ForeignKey(Estudo, on_delete=models.PROTECT, related_name='camadas')
    empresa = models.ForeignKey(EMPRESA,on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA,on_delete=models.PROTECT, related_name='+')
    nome = models.CharField(max_length=200)
    coluna_no = models.TextField(null=True, blank=True)  # D119: coluna do arquivo com o nome do nó; marca a divisão da fazenda
    # Nula = "não prevista" no tipo (spec 014, R7).
    camada_esperada = models.ForeignKey(CamadaEsperada, null=True, blank=True, on_delete=models.PROTECT, related_name='camadas')
    estudo_id: int
    empresa_id: int
    fazenda_id: int
    camada_esperada_id: int | None  # anotação para o pyright: FK nulável

    class Meta:
        db_table = 'catalogo_camada'
        constraints = [
            models.UniqueConstraint(fields=['estudo', 'nome'], name='camada_nome_unico_no_estudo'),
            models.UniqueConstraint(fields=['id', 'empresa', 'fazenda'], name='camada_chave_composta'),
            # Chave que item e versão referenciam (FK composta, migração 0007): o estudo acompanha a camada.
            models.UniqueConstraint(fields=['id', 'estudo', 'empresa', 'fazenda'], name='camada_estudo_chave_composta'),
            # Índice único parcial (PostgreSQL: CREATE UNIQUE INDEX ... WHERE): uma divisão por fazenda.
            models.UniqueConstraint(fields=['fazenda'], condition=Q(coluna_no__isnull=False), name='camada_divisao_unica_por_fazenda'),
        ]


class VersaoCamada(models.Model):
    """Versão de uma camada. Nasce e fica "em análise" nesta spec (R2); o original fica em disco privado (R15)."""
    camada = models.ForeignKey(Camada, on_delete=models.PROTECT, related_name='versoes')
    empresa = models.ForeignKey(EMPRESA,on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA,on_delete=models.PROTECT, related_name='+')
    numero = models.PositiveIntegerField()
    estado = models.CharField(max_length=20, default=ESTADO_EM_ANALISE)
    sistema_original = models.TextField()
    origem = models.TextField()  # obrigatório (R8, DEFINICAO §6.2): origem e arquivos de base; a CHECK recusa vazio
    metodo = models.TextField(null=True, blank=True)  # opcionais: NULL é "Sem dados", nunca zero (R8, R10)
    escala_resolucao = models.TextField(null=True, blank=True)
    unidades = models.TextField(null=True, blank=True)
    limitacoes = models.TextField(null=True, blank=True)
    ressalvas = models.TextField(null=True, blank=True)
    notas_tecnicas = models.TextField(null=True, blank=True)
    validade_vigencia = models.TextField(null=True, blank=True)  # texto: validade e vigência não se presumem iguais
    elaborador = models.TextField(null=True, blank=True)
    revisor = models.TextField(null=True, blank=True)
    data_coleta = models.DateField(null=True, blank=True)
    data_referencia = models.DateField(null=True, blank=True)
    data_elaboracao = models.DateField(null=True, blank=True)
    data_documento = models.DateField(null=True, blank=True)
    data_publicacao = models.DateField(null=True, blank=True)
    hash_original = models.CharField(max_length=64)
    caminho_original = models.CharField(max_length=300)  # interno, nunca servido por rota (R15)
    enviada_por = models.ForeignKey(PESSOA, on_delete=models.PROTECT, related_name='+')
    criada_em = models.DateTimeField(auto_now_add=True)
    # Revisão para a qual a versão foi enviada (spec 015, R2): gravada pelo código novo e pela migração de dados.
    # Sem índice próprio: a FK composta da migração 0007 já referencia a revisão, e criar índice depois de um AddField
    # de FK na mesma transação falha no PostgreSQL (gatilho de FK pendente).
    revisao_de_entrada = models.ForeignKey('RevisaoEstudo', null=True, blank=True, on_delete=models.PROTECT, related_name='versoes_de_entrada', db_index=False)
    # Estudo da camada, preenchido junto com `revisao_de_entrada`; a FK composta da migração 0007 confere que a
    # revisão de entrada é do mesmo estudo (NULL enquanto a versão não foi ligada a uma revisão).
    estudo = models.ForeignKey(Estudo, null=True, blank=True, on_delete=models.PROTECT, related_name='+', db_index=False)
    # Esquema da camada usado na publicação (spec 017, R2); nulo em versão anterior à fase 1 (sem esquema).
    esquema = models.ForeignKey('EsquemaCamada', null=True, blank=True, on_delete=models.PROTECT, related_name='+', db_index=False)
    camada_id: int
    empresa_id: int
    fazenda_id: int
    enviada_por_id: int
    revisao_de_entrada_id: int | None
    estudo_id: int | None

    class Meta:
        db_table = 'catalogo_versao_camada'
        constraints = [
            models.UniqueConstraint(fields=['camada', 'numero'], name='versao_camada_numero_unico'),
            models.CheckConstraint(condition=Q(numero__gte=1), name='versao_camada_numero_positivo'),
            models.CheckConstraint(condition=Q(estado=ESTADO_EM_ANALISE), name='versao_camada_so_em_analise'),
            # `origem` não pode ser vazia nem só espaço: pelo menos um caractere que não seja espaço.
            models.CheckConstraint(condition=Q(origem__regex=REGEX_NAO_VAZIO), name='versao_camada_origem_nao_vazia'),
            models.UniqueConstraint(fields=['id', 'empresa', 'fazenda'], name='versao_camada_chave_composta'),
            # Chave que o item referencia (FK composta, migração 0007): versão e camada não andam separadas.
            models.UniqueConstraint(fields=['id', 'camada'], name='versao_da_camada_chave_composta'),
            # A revisão de entrada e o estudo andam juntos; a FK composta confere que a revisão é do estudo da camada.
            models.CheckConstraint(condition=Q(revisao_de_entrada__isnull=True) | Q(estudo__isnull=False),
                                   name='versao_camada_estudo_da_entrada'),
        ]


class ItemRevisao(models.Model):
    """Item de uma revisão: a versão publicada de uma camada (spec 015, R2, R3). Sem UPDATE: trocar é remover e inserir."""
    revisao = models.ForeignKey(RevisaoEstudo, on_delete=models.PROTECT, related_name='itens')
    camada = models.ForeignKey(Camada, on_delete=models.PROTECT, related_name='+')
    versao = models.ForeignKey(VersaoCamada, on_delete=models.PROTECT, related_name='+')
    # Estudo comum à revisão e à camada (FK compostas da migração 0007): item, camada e revisão no mesmo estudo.
    estudo = models.ForeignKey(Estudo, on_delete=models.PROTECT, related_name='+')
    # Nula = "não prevista" no tipo (R3, spec 014 R7).
    camada_esperada = models.ForeignKey(CamadaEsperada, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    # Marcas da revisão (R15): divisão, coluna de cultura (só com divisão) e limite, por item.
    coluna_no = models.TextField(blank=True, default='', db_default='')
    coluna_cultura = models.TextField(blank=True, default='', db_default='')
    limite = models.BooleanField(default=False)
    revisao_id: int
    camada_id: int
    versao_id: int
    estudo_id: int
    camada_esperada_id: int | None
    empresa_id: int
    fazenda_id: int

    class Meta:
        db_table = 'catalogo_item_revisao'
        constraints = [
            # Uma camada e uma camada esperada por item na revisão; uma divisão e um limite por revisão (R3, R15).
            models.UniqueConstraint(fields=['revisao', 'camada'], name='item_uma_camada_na_revisao'),
            models.UniqueConstraint(fields=['revisao', 'camada_esperada'], condition=Q(camada_esperada__isnull=False),
                                    name='item_uma_camada_esperada'),
            models.UniqueConstraint(fields=['revisao'], condition=~Q(coluna_no=''),
                                    name='item_uma_divisao_por_revisao'),
            models.UniqueConstraint(fields=['revisao'], condition=Q(limite=True), name='item_um_limite_por_revisao'),
            # Chaves compostas (FKs da migração 0007) vivem no banco, não como unicidade aqui: o item repete revisão,
            # camada e versão entre revisões (R2, R7), então unicidade nesses campos barraria a própria carga de dados.
            # Cultura só existe no item que é divisão (R14, R15); texto opcional é vazio ou não vazio.
            models.CheckConstraint(condition=Q(coluna_cultura='') | ~Q(coluna_no=''),
                                   name='item_cultura_so_com_divisao'),
            models.CheckConstraint(condition=Q(coluna_no='') | Q(coluna_no__regex=REGEX_NAO_VAZIO),
                                   name='item_coluna_no_nao_vazia'),
            models.CheckConstraint(condition=Q(coluna_cultura='') | Q(coluna_cultura__regex=REGEX_NAO_VAZIO),
                                   name='item_coluna_cultura_nao_vazia'),
        ]


class AtributoVersao(models.Model):
    """Coluna do arquivo como atributo consultável da versão (R9). Ocultar é ação auditada (T1.4)."""
    versao = models.ForeignKey(VersaoCamada, on_delete=models.CASCADE, related_name='atributos')
    empresa = models.ForeignKey(EMPRESA,on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA,on_delete=models.PROTECT, related_name='+')
    nome = models.CharField(max_length=100)
    rotulo = models.CharField(max_length=200, blank=True)
    unidade = models.CharField(max_length=50, blank=True)
    visivel = models.BooleanField(default=True)
    # Spec 017, fase 1 (R1, R40): tipo, obrigatoriedade e marca de estimativa do atributo na publicação; vazio ou falso
    # em versão anterior (ausente nunca vira zero). Texto vazio é a ausência do tipo, não nulo.
    tipo = models.CharField(max_length=20, blank=True, default='', db_default='')
    obrigatorio = models.BooleanField(default=False, db_default=False)
    derivado = models.BooleanField(default=False, db_default=False)
    esquema_atributo = models.ForeignKey('AtributoEsperado', null=True, blank=True, on_delete=models.PROTECT,
                                         related_name='+', db_index=False)
    versao_id: int
    empresa_id: int
    fazenda_id: int

    class Meta:
        db_table = 'catalogo_atributo_versao'
        constraints = [
            models.UniqueConstraint(fields=['versao', 'nome'], name='atributo_nome_unico_na_versao'),
        ]


class Feicao(models.Model):
    """Feição de uma versão, em SIRGAS 2000 (R5). `sub_area` nulo = fazenda inteira. Ausente fica ausente no jsonb (R10)."""
    versao = models.ForeignKey(VersaoCamada, on_delete=models.CASCADE, related_name='feicoes')
    empresa = models.ForeignKey(EMPRESA,on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA,on_delete=models.PROTECT, related_name='+')
    geometria = gis.GeometryField(srid=SRID_GUARDA)
    sub_area = models.ForeignKey('territorio.SubArea', null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    valores = models.JSONField(default=dict)
    versao_id: int
    empresa_id: int
    fazenda_id: int
    sub_area_id: int | None  # anotação para o pyright: o Django cria `sub_area_id` (FK nulável)

    class Meta:
        # Sem `db_table`: o nome padrão já é `catalogo_feicao` e o estado das migrações não fixa a opção (medido: o
        # autodetector gera `AlterModelTable feicao` se o modelo a traz; test_chave_composta_da_sub_area_esta_no_modelo_e_as_migracoes_em_dia).
        # Chave que o vínculo de documento referencia (FK composta, spec 017 T3.1): a feição é da mesma fazenda do vínculo.
        constraints = [
            models.UniqueConstraint(fields=['id', 'empresa', 'fazenda'], name='feicao_chave_composta'),
        ]


class EnvioCamada(models.Model):
    """Envio em prévia: linha temporária com expiração, não versão (R12). O arquivo temporário expira com ela.
    `publico_id` é o identificador da URL (opaco, R11); o nome interno do arquivo nunca sai pela API (R15)."""
    publico_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    criado_por = models.ForeignKey(PESSOA, on_delete=models.PROTECT, related_name='+')
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    # Contexto da janela do estudo (spec 014, R7): nulos no envio solto; a publicação confere estudo e camada esperada (R8).
    estudo = models.ForeignKey(Estudo, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    camada_esperada = models.ForeignKey(CamadaEsperada, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    # Camada que a linha "Publicada" levou no link (spec 014, R7): identidade conferida de novo na confirmação.
    camada = models.ForeignKey(Camada, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    arquivo_temporario = models.CharField(max_length=300)
    hash_original = models.CharField(max_length=64)  # sha256 do original em CAMADAS_DIR (R15): a confirmação confere sem reler o envio
    expira_em = models.DateTimeField()
    criado_em = models.DateTimeField(auto_now_add=True)
    # Spec 012 R24/Q22, nulos: envio antigo fica sem estes campos e a tela mostra "Sem informação".
    nome_original = models.CharField(max_length=255, null=True)  # nome do arquivo sanitizado por `envios.criar_envio`
    nome_camada = models.CharField(max_length=200, null=True)
    criado_por_id: int
    empresa_id: int
    fazenda_id: int
    estudo_id: int | None  # anotação para o pyright: FK nulável
    camada_esperada_id: int | None
    camada_id: int | None

    class Meta:
        db_table = 'catalogo_envio_camada'
        constraints = [
            models.CheckConstraint(condition=Q(hash_original__regex=REGEX_SHA256), name='envio_camada_hash_valido'),
            # Vazio vira NULL, nunca string vazia nem só espaço (mesmo critério de `versao_camada_origem_nao_vazia`).
            models.CheckConstraint(condition=Q(nome_original__isnull=True) | Q(nome_original__regex=REGEX_NAO_VAZIO),
                                   name='envio_camada_nome_original_nao_vazio'),
            models.CheckConstraint(condition=Q(nome_camada__isnull=True) | Q(nome_camada__regex=REGEX_NAO_VAZIO),
                                   name='envio_camada_nome_camada_nao_vazio'),
        ]


ESTADOS_DOCUMENTO = ('pendente', 'ativo', 'arquivado', 'falhou', 'eliminado')
ORIGENS_DOCUMENTO = ('arquivo', 'link_drive')  # 016 R29: anexo enviado ou link do Google Drive (sem upload, sem cota)
LINK_HTTPS = 'https://'
CLOUD_TYPE_DOCUMENTO = 'authenticated'  # 016 R5: original e derivados protegidos; nunca `private` nem `upload`
RECURSOS_CLOUD = ('image', 'raw')


class CategoriaDocumento(Arquivavel):
    """Categoria de documento da empresa (016 R6, R15, R21): nome e validade usual em dias; arquivada, nunca apagada."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    nome = models.CharField(max_length=200)
    # Nulo = sem validade usual ("não informado"), nunca zero (A14).
    validade_usual_dias = models.PositiveIntegerField(null=True, blank=True)
    criada_em = models.DateTimeField(auto_now_add=True)
    empresa_id: int

    class Meta(Arquivavel.Meta):
        db_table = 'catalogo_categoria_documento'
        constraints = [
            _arquivamento_coerente('catalogo_categoria_documento'),
            _nome_ativo_unico('catalogo_categoria_documento', 'empresa'),
            # Chave que o documento referencia (FK composta, migração 0007): a categoria é da mesma empresa do anexo.
            models.UniqueConstraint(fields=['id', 'empresa'], name='categoria_documento_chave_composta'),
            models.CheckConstraint(condition=Q(nome__regex=REGEX_NAO_VAZIO), name='categoria_documento_nome_nao_vazio'),
            models.CheckConstraint(condition=Q(validade_usual_dias__isnull=True) | Q(validade_usual_dias__gte=1),
                                   name='categoria_documento_validade_positiva'),
        ]


class Documento(models.Model):
    """Anexo de fazenda, estudo ou revisão (016 R6): metadado no banco; o arquivo fica no Cloudinary (`cloud_*`).

    Eliminado (R23) zera os campos de identidade e pessoais e mantém só o registro-sombra. Os CHECKs são condicionais:
    fora de `eliminado` os campos de identidade são obrigatórios; em `eliminado` viram '' (vazio = "não informado", mesmo
    padrão de RevisaoEstudo), `cloud_public_id` fica nulo e `tamanho_bytes` é zero.

    Anexo de link (016 R29, decisão 25): `origem='link_drive'` não tem arquivo nem upload. `tamanho_bytes` é nulo (ausente
    ≠ zero, fora da soma de R25), `sha256` e `cloud_*` ficam vazios e `link_url` guarda o link https validado (R30).
    Eliminado, o link vira '' e o tamanho segue nulo."""
    publico_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    estudo = models.ForeignKey(Estudo, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    revisao = models.ForeignKey(RevisaoEstudo, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    categoria_documento = models.ForeignKey(CategoriaDocumento, on_delete=models.PROTECT, related_name='documentos')
    categoria_dado = models.ForeignKey('permissao.CategoriaDado', on_delete=models.PROTECT, related_name='+')
    origem = models.CharField(max_length=20, choices=[(valor, valor) for valor in ORIGENS_DOCUMENTO], default='arquivo')
    link_url = models.CharField(max_length=2048, blank=True)
    nome_exibicao = models.CharField(max_length=255, blank=True)
    extensao = models.CharField(max_length=10, blank=True)
    mime = models.CharField(max_length=100, blank=True)
    tamanho_bytes = models.BigIntegerField(null=True, blank=True)
    sha256 = models.CharField(max_length=64, blank=True)
    cloud_public_id = models.CharField(max_length=200, unique=True, null=True, blank=True)
    cloud_resource_type = models.CharField(max_length=10, blank=True)
    cloud_type = models.CharField(max_length=20, blank=True)
    cloud_format = models.CharField(max_length=20, blank=True)
    cloud_tag = models.CharField(max_length=50, default='phati-anexo')
    validade_em = models.DateField(null=True, blank=True)
    estado = models.CharField(max_length=20, choices=[(valor, valor) for valor in ESTADOS_DOCUMENTO], default='pendente')
    criado_por = models.ForeignKey(PESSOA, on_delete=models.PROTECT, related_name='+')
    criado_em = models.DateTimeField(auto_now_add=True)
    arquivado_por = models.ForeignKey(PESSOA, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    arquivado_em = models.DateTimeField(null=True, blank=True)
    eliminado_por = models.ForeignKey(PESSOA, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    eliminado_em = models.DateTimeField(null=True, blank=True)
    justificativa_eliminacao = models.TextField(blank=True)
    # Chave de idempotência do envio (016): o cliente manda um UUID por envio; nula = sem idempotência. Imutável para o app.
    chave_envio = models.UUIDField(null=True, blank=True, editable=False)
    empresa_id: int
    fazenda_id: int
    estudo_id: int | None  # anotação para o pyright: FK nulável
    revisao_id: int | None
    categoria_documento_id: int
    categoria_dado_id: int
    criado_por_id: int
    arquivado_por_id: int | None
    eliminado_por_id: int | None

    class Meta:
        db_table = 'catalogo_documento'
        indexes = [
            models.Index(fields=['fazenda', 'estado'], name='documento_fazenda_estado'),
            models.Index(fields=['estudo', 'estado'], name='documento_estudo_estado'),
            models.Index(fields=['revisao', 'estado'], name='documento_revisao_estado'),
        ]
        constraints = [
            # Chave composta com a fazenda, o estudo e a revisão (FKs compostas, migração 0007): um anexo não aponta outra empresa.
            models.UniqueConstraint(fields=['id', 'empresa', 'fazenda'], name='documento_chave_composta'),
            # Reenvio com a mesma chave na mesma fazenda é o mesmo anexo: a segunda linha não entra (corrida, achado 11).
            # `falhou` e `eliminado` saem do índice: um envio novo com a chave pode nascer depois deles (sem 500).
            models.UniqueConstraint(fields=['fazenda', 'chave_envio'],
                                    condition=Q(chave_envio__isnull=False) & ~Q(estado__in=['falhou', 'eliminado']),
                                    name='documento_chave_envio_unica'),
            models.CheckConstraint(condition=Q(estado__in=list(ESTADOS_DOCUMENTO)), name='documento_estado_conhecido'),
            models.CheckConstraint(condition=Q(origem__in=list(ORIGENS_DOCUMENTO)), name='documento_origem_conhecida'),
            models.CheckConstraint(condition=Q(revisao__isnull=True) | Q(estudo__isnull=False), name='documento_revisao_exige_estudo'),
            # Link não tem tipo de nuvem; arquivo segue o padrão `authenticated` (ou vazio só na sombra eliminada).
            models.CheckConstraint(
                condition=Q(origem='link_drive', cloud_type='')
                | (Q(origem='arquivo') & (Q(estado='eliminado', cloud_type='') | Q(cloud_type=CLOUD_TYPE_DOCUMENTO))),
                name='documento_cloud_type_authenticated',
            ),
            models.CheckConstraint(
                condition=Q(origem='link_drive', cloud_resource_type='')
                | (Q(origem='arquivo') & (Q(estado='eliminado', cloud_resource_type='') | Q(cloud_resource_type__in=list(RECURSOS_CLOUD)))),
                name='documento_cloud_resource_conhecido',
            ),
            models.CheckConstraint(
                condition=Q(origem='link_drive', sha256='')
                | (Q(origem='arquivo') & (Q(estado='eliminado', sha256='') | Q(sha256__regex=REGEX_SHA256))),
                name='documento_sha256_valido',
            ),
            models.CheckConstraint(condition=Q(estado='eliminado', nome_exibicao='') | Q(nome_exibicao__regex=REGEX_NAO_VAZIO),
                                   name='documento_nome_exibicao_nao_vazio'),
            # `eliminado` tem tamanho zero (fora da soma de R25); os demais estados têm tamanho positivo. Link não tem
            # tamanho: o nulo é "não informado", nunca zero (A26). Arquivo exige valor não nulo (`NULL > 0` passaria na CHECK).
            models.CheckConstraint(
                condition=Q(origem='link_drive', tamanho_bytes__isnull=True)
                | (Q(origem='arquivo', tamanho_bytes__isnull=False)
                   & (Q(estado='eliminado', tamanho_bytes=0) | (~Q(estado='eliminado') & Q(tamanho_bytes__gt=0)))),
                name='documento_tamanho_por_estado',
            ),
            # Link: `https://` obrigatório, sem tamanho; a sombra eliminada volta a '' (R32). Arquivo: link_url vazio.
            models.CheckConstraint(
                condition=(Q(origem='link_drive', tamanho_bytes__isnull=True)
                           & (Q(link_url__startswith=LINK_HTTPS) | Q(estado='eliminado', link_url='')))
                | Q(origem='arquivo', link_url=''),
                name='documento_link_coerente',
            ),
            # Host do link: só os de `HOSTS_PERMITIDOS` (lista única em `link_drive.py`). Sem link (arquivo, sombra), passa.
            models.CheckConstraint(condition=Q(link_url='') | Q(link_url__regex=REGEX_LINK_HOST), name='documento_link_host'),
            # Arquivamento: a data e quem arquivou andam juntos e só existem em `arquivado` ou depois dele (`eliminado`
            # de um documento que antes foi arquivado); em `pendente`/`ativo`/`falhou` os dois são nulos (016 R6).
            models.CheckConstraint(
                condition=Q(arquivado_em__isnull=True, arquivado_por__isnull=True)
                | Q(arquivado_em__isnull=False, arquivado_por__isnull=False, estado__in=['arquivado', 'eliminado']),
                name='documento_arquivamento_coerente',
            ),
            models.CheckConstraint(condition=~Q(estado='arquivado') | Q(arquivado_em__isnull=False),
                                   name='documento_arquivado_com_data'),
            # Eliminação: só `eliminado` tem a data, quem eliminou e a justificativa; a sombra não guarda identidade
            # (texto vira '', `cloud_public_id` fica nulo). Fora de `eliminado` a justificativa é '' (não informado).
            models.CheckConstraint(
                condition=Q(estado='eliminado', eliminado_em__isnull=False, eliminado_por__isnull=False,
                            justificativa_eliminacao__regex=REGEX_NAO_VAZIO, nome_exibicao='', mime='', extensao='',
                            sha256='', cloud_public_id__isnull=True, cloud_resource_type='', cloud_format='',
                            cloud_type='', link_url='')
                | Q(estado__in=[e for e in ESTADOS_DOCUMENTO if e != 'eliminado'], eliminado_em__isnull=True,
                    eliminado_por__isnull=True, justificativa_eliminacao=''),
                name='documento_eliminacao_coerente',
            ),
            # Fora de `eliminado` o arquivo existe por inteiro: identidade e tipo presentes e não vazios (A4, A5). Link tem
            # o nome digitado e o `https://` validado; não tem arquivo, mime, extensão, hash nem `cloud_*` (A30).
            models.CheckConstraint(
                condition=Q(estado='eliminado')
                | (Q(origem='arquivo')
                   & Q(nome_exibicao__regex=REGEX_NAO_VAZIO, mime__regex=REGEX_NAO_VAZIO, extensao__regex=REGEX_NAO_VAZIO,
                       sha256__regex=REGEX_SHA256, cloud_public_id__isnull=False,
                       cloud_resource_type__in=list(RECURSOS_CLOUD), cloud_format__regex=REGEX_NAO_VAZIO,
                       cloud_type=CLOUD_TYPE_DOCUMENTO))
                | (Q(origem='link_drive', mime='', extensao='', sha256='', cloud_public_id__isnull=True,
                     cloud_resource_type='', cloud_format='', cloud_type='')
                   & Q(nome_exibicao__regex=REGEX_NAO_VAZIO, link_url__startswith=LINK_HTTPS)),
                name='documento_identidade_obrigatoria',
            ),
        ]


class CotaArmazenamento(models.Model):
    """Cota de armazenamento de uma fazenda (016 R24, R25). Uma linha por fazenda, sem default: `cota_bytes` nulo = sem limite.

    A linha nasce no primeiro ajuste; ausência de linha também é sem limite. Escrita só por `app.plataforma`/`app.empresas`."""
    fazenda = models.OneToOneField(FAZENDA, on_delete=models.PROTECT, related_name='cota_armazenamento')
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    cota_bytes = models.BigIntegerField(null=True, blank=True)
    ajustado_por = models.ForeignKey(PESSOA, on_delete=models.PROTECT, related_name='+')
    ajustado_em = models.DateTimeField(default=timezone.now)
    criado_em = models.DateTimeField(auto_now_add=True)
    fazenda_id: int
    empresa_id: int
    ajustado_por_id: int

    class Meta:
        db_table = 'catalogo_cota_armazenamento'
        constraints = [
            models.CheckConstraint(condition=Q(cota_bytes__isnull=True) | Q(cota_bytes__gt=0), name='cota_armazenamento_positiva'),
        ]


# Spec 017 (fase 0.5; R5, R33, decisão 28). Padrão pessoal é regra `classificacao` do catálogo da empresa; a restrição
# e o rótulo de um atributo vivem na marca, por camada esperada e nome, e não na versão (C3).
REGRA_TIPOS = ('atributo', 'fechamento', 'cobertura', 'fundiaria', 'validade', 'classificacao', 'quadro', 'unicidade', 'presenca')
REGRA_SEVERIDADES = ('erro_grave', 'alerta_de_regra', 'informacao')
TIPO_CLASSIFICACAO = 'classificacao'


class Regra(models.Model):
    """Regra do catálogo da empresa (spec 017, R9, R43). Nesta fase só o padrão pessoal (`classificacao`, com
    `parametros={'padrao': ...}`) tem uso; os demais tipos entram com o motor de regras."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    codigo = models.CharField(max_length=80)
    versao = models.PositiveIntegerField(default=1)
    tipo = models.CharField(max_length=20)
    parametros = models.JSONField(default=dict)
    severidade = models.CharField(max_length=20, null=True, blank=True)  # nula para `classificacao`
    mensagem = models.TextField(blank=True, default='')
    # Sem FK de propósito: a carga de fábrica e o backfill não têm pessoa (guarda só o id de quem criou).
    criado_por_id = models.BigIntegerField(null=True, blank=True)
    criado_em = models.DateTimeField(auto_now_add=True)
    arquivada_em = models.DateTimeField(null=True, blank=True)

    empresa_id: int

    class Meta:
        db_table = 'catalogo_regra'
        constraints = [
            models.UniqueConstraint(fields=['empresa', 'codigo', 'versao'], name='regra_versao_unica_na_empresa'),
            # Chave que `catalogo_resultado_regra` referencia (FK composta na migração 0009): regra da mesma empresa.
            models.UniqueConstraint(fields=['id', 'empresa'], name='regra_chave_composta'),
            models.CheckConstraint(condition=Q(tipo__in=list(REGRA_TIPOS)), name='regra_tipo_conhecido'),
            models.CheckConstraint(
                condition=Q(severidade__isnull=True) | Q(severidade__in=list(REGRA_SEVERIDADES)),
                name='regra_severidade_conhecida',
            ),
        ]


class MarcaAtributo(models.Model):
    """Restrição (categoria de dado) e rótulo do mapa de um atributo, por camada esperada e nome (spec 017, R33, R51).
    Vale para toda versão da camada: a versão não copia a restrição (C3). Categoria nula não restringe."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    camada_esperada = models.ForeignKey(CamadaEsperada, on_delete=models.PROTECT, related_name='marcas_de_atributo')
    nome = models.CharField(max_length=100)
    categoria_dado = models.ForeignKey('permissao.CategoriaDado', on_delete=models.PROTECT, null=True, blank=True, related_name='+')
    rotulo_do_mapa = models.BooleanField(default=False)
    # Sem FK: o backfill da carga de fábrica grava a marca sem pessoa (nula = sistema).
    definida_por_id = models.BigIntegerField(null=True, blank=True)
    definida_em = models.DateTimeField(default=timezone.now)

    camada_esperada_id: int
    empresa_id: int

    class Meta:
        db_table = 'catalogo_marca_atributo'
        constraints = [
            models.UniqueConstraint(fields=['camada_esperada', 'nome'], name='marca_atributo_unica_por_camada'),
            models.UniqueConstraint(
                fields=['camada_esperada'], condition=Q(rotulo_do_mapa=True), name='marca_rotulo_unico_por_camada',
            ),
        ]


# Spec 017, fase 1 (R1, R2, R3, R5, R40, R44). Esquema versionado por camada esperada: alterar cria nova `EsquemaCamada`.
TIPOS_DE_ATRIBUTO = ('texto', 'numero', 'data', 'booleano', 'escolha')
DEPENDENCIA_TIPOS = ('obrigatorio_quando', 'valores_permitidos_quando')


class EsquemaCamada(models.Model):
    """Versão do esquema de uma camada esperada (R2). Versão publicada aponta para a sua; nunca muda depois."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    camada_esperada = models.ForeignKey(CamadaEsperada, on_delete=models.PROTECT, related_name='esquemas')
    versao = models.PositiveIntegerField()
    criado_por_id = models.BigIntegerField(null=True, blank=True)  # sem FK: carga de fábrica não tem pessoa
    criado_em = models.DateTimeField(auto_now_add=True)

    camada_esperada_id: int
    empresa_id: int

    class Meta:
        db_table = 'catalogo_esquema_camada'
        constraints = [
            models.UniqueConstraint(fields=['camada_esperada', 'versao'], name='esquema_versao_unica_na_camada'),
            models.CheckConstraint(condition=Q(versao__gte=1), name='esquema_versao_positiva'),
            models.UniqueConstraint(fields=['id', 'empresa'], name='esquema_chave_composta'),
        ]


class AtributoEsperado(models.Model):
    """Atributo de uma versão do esquema (R1). Restrição e rótulo do mapa não ficam aqui: vivem em `MarcaAtributo`."""
    esquema = models.ForeignKey(EsquemaCamada, on_delete=models.PROTECT, related_name='atributos')
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    nome = models.CharField(max_length=100)
    rotulo = models.CharField(max_length=200)
    tipo = models.CharField(max_length=20)
    unidade = models.CharField(max_length=50, blank=True, default='')
    obrigatoriedade = models.CharField(max_length=20, default='opcional')
    dominio = models.JSONField(null=True, blank=True)
    faixa_minima = models.DecimalField(max_digits=20, decimal_places=6, null=True, blank=True)
    faixa_maxima = models.DecimalField(max_digits=20, decimal_places=6, null=True, blank=True)
    formato = models.CharField(max_length=100, blank=True, default='')  # máscara de alfabeto fechado (plan, T0.4d)
    dependencias = models.JSONField(default=list)
    valor_padrao = models.JSONField(null=True, blank=True)
    somente_leitura = models.BooleanField(default=False)
    mensagem_erro = models.CharField(max_length=300, blank=True, default='')
    fonte = models.CharField(max_length=300, blank=True, default='')
    metodo = models.CharField(max_length=300, blank=True, default='')
    derivado = models.BooleanField(default=False)  # estimativa, nunca medição de campo (R40)
    ordem = models.PositiveIntegerField(default=1)
    arquivado_em = models.DateTimeField(null=True, blank=True)

    esquema_id: int
    empresa_id: int

    class Meta:
        db_table = 'catalogo_atributo_esperado'
        constraints = [
            models.UniqueConstraint(fields=['esquema', 'nome'], name='atributo_esperado_nome_unico'),
            models.CheckConstraint(condition=Q(tipo__in=list(TIPOS_DE_ATRIBUTO)), name='atributo_esperado_tipo_conhecido'),
            models.CheckConstraint(condition=Q(obrigatoriedade__in=list(OBRIGATORIEDADES)),
                                   name='atributo_esperado_obrigatoriedade_conhecida'),
            models.CheckConstraint(condition=Q(faixa_minima__isnull=True) | Q(faixa_maxima__isnull=True)
                                   | Q(faixa_minima__lte=F('faixa_maxima')), name='atributo_esperado_faixa_coerente'),
            models.CheckConstraint(condition=Q(faixa_minima__isnull=True) | Q(tipo='numero'),
                                   name='atributo_esperado_faixa_so_numero'),
            models.CheckConstraint(condition=Q(ordem__gte=1), name='atributo_esperado_ordem_positiva'),
            models.UniqueConstraint(fields=['id', 'empresa'], name='atributo_esperado_chave_composta'),
            # Chave composta: o atributo é da mesma empresa do esquema (FK composta na migração 0009).
        ]


class MapeamentoColuna(models.Model):
    """Coluna do arquivo confirmada para um atributo esperado, lembrada por camada esperada (R5, R6)."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    camada_esperada = models.ForeignKey(CamadaEsperada, on_delete=models.PROTECT, related_name='mapeamentos_de_coluna')
    coluna_normalizada = models.CharField(max_length=100)
    atributo = models.ForeignKey(AtributoEsperado, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    atualizado_por_id = models.BigIntegerField(null=True, blank=True)
    atualizado_em = models.DateTimeField(default=timezone.now)

    camada_esperada_id: int
    empresa_id: int

    class Meta:
        db_table = 'catalogo_mapeamento_coluna'
        constraints = [
            models.UniqueConstraint(fields=['camada_esperada', 'coluna_normalizada'], name='mapeamento_coluna_unico'),
        ]


# Spec 017, fase 2a (R9, R13, R17, R22, R44; decisões 20, 23). Histórico append-only: o papel app só tem SELECT e INSERT
# (C6), e a constraint de estado e severidade é do banco. Severidade usa REGRA_SEVERIDADES (cópia da regra no momento).
RESULTADO_ESTADOS = ('atendido', 'nao_atendido', 'nao_verificado')


class ParSobreposicao(models.Model):
    """Par de camadas esperadas cuja sobreposição é permitida no tema (R17, resposta 14). Sem par, sobreposição gera alerta."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    tema = models.ForeignKey(Tema, on_delete=models.PROTECT, related_name='+')
    camada_a = models.ForeignKey(CamadaEsperada, on_delete=models.PROTECT, related_name='+')
    camada_b = models.ForeignKey(CamadaEsperada, on_delete=models.PROTECT, related_name='+')
    # Sem FK: o id de quem criou o par segue a convenção do catálogo (nulo = sistema).
    criado_por_id = models.BigIntegerField(null=True, blank=True)
    criado_em = models.DateTimeField(auto_now_add=True)

    empresa_id: int
    camada_a_id: int
    camada_b_id: int

    class Meta:
        db_table = 'catalogo_par_sobreposicao'
        constraints = [
            # Ordem canônica (a < b): o mesmo par não entra duas vezes, em ordem trocada.
            models.CheckConstraint(condition=Q(camada_a__lt=F('camada_b')), name='par_sobreposicao_ordenado'),
            models.UniqueConstraint(fields=['empresa', 'camada_a', 'camada_b'], name='par_sobreposicao_unico'),
        ]


class ExecucaoValidacao(models.Model):
    """Uma execução do motor de regras sobre uma versão ou uma revisão (spec 017, R9, R13, R22). Append-only."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    # Alvo: exatamente um, a versão da camada ou a revisão do estudo (CHECK abaixo).
    alvo_versao = models.ForeignKey('VersaoCamada', null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    alvo_revisao = models.ForeignKey(RevisaoEstudo, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    esquema = models.ForeignKey(EsquemaCamada, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    # Data de referência usada na execução, copiada da revisão (decisões 20 e 23). Nula = não informada.
    data_referencia = models.DateField(null=True, blank=True)
    # Sem FK: o id de quem executou segue a convenção do catálogo (nulo = sistema).
    executada_por_id = models.BigIntegerField(null=True, blank=True)
    executada_em = models.DateTimeField(auto_now_add=True)
    # SHA-256 da entrada avaliada (valores, esquema e mapeamento), em hexadecimal minúsculo.
    entrada_hash = models.CharField(max_length=64)
    versao_regras = models.PositiveIntegerField()

    empresa_id: int
    fazenda_id: int
    alvo_versao_id: int | None
    alvo_revisao_id: int | None
    esquema_id: int | None

    class Meta:
        db_table = 'catalogo_execucao_validacao'
        constraints = [
            models.UniqueConstraint(fields=['id', 'empresa'], name='execucao_chave_composta'),
            models.CheckConstraint(
                condition=(Q(alvo_versao__isnull=False, alvo_revisao__isnull=True)
                           | Q(alvo_versao__isnull=True, alvo_revisao__isnull=False)),
                name='execucao_um_alvo',
            ),
            models.CheckConstraint(condition=Q(entrada_hash__regex=REGEX_SHA256), name='execucao_entrada_sha256'),
            models.CheckConstraint(condition=Q(versao_regras__gte=1), name='execucao_versao_regras_positiva'),
        ]


class ResultadoRegra(models.Model):
    """Resultado de uma regra em uma execução: estado, severidade no momento e motivo quando não verificado (R9, R13)."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    execucao = models.ForeignKey(ExecucaoValidacao, on_delete=models.PROTECT, related_name='resultados')
    regra = models.ForeignKey(Regra, on_delete=models.PROTECT, related_name='+')
    # Revisão da execução, copiada (R3): nula só quando a execução é de versão.
    alvo_revisao = models.ForeignKey(RevisaoEstudo, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    severidade = models.CharField(max_length=20)
    estado = models.CharField(max_length=20)
    motivo = models.TextField(blank=True, default='')
    detalhe = models.JSONField(default=dict)

    execucao_id: int
    regra_id: int
    empresa_id: int

    class Meta:
        db_table = 'catalogo_resultado_regra'
        constraints = [
            models.UniqueConstraint(fields=['execucao', 'regra'], name='resultado_regra_unico_por_execucao'),
            # Chave que `catalogo_excecao_regra` referencia (FK composta na migração 0009): resultado da mesma empresa.
            models.UniqueConstraint(fields=['id', 'empresa'], name='resultado_chave_composta'),
            models.CheckConstraint(condition=Q(estado__in=list(RESULTADO_ESTADOS)), name='resultado_estado_conhecido'),
            models.CheckConstraint(condition=Q(severidade__in=list(REGRA_SEVERIDADES)), name='resultado_severidade_conhecida'),
            # Não verificado exige motivo de verdade (regex recusa '' e só espaço).
            models.CheckConstraint(
                condition=~Q(estado='nao_verificado') | Q(motivo__regex=REGEX_NAO_VAZIO),
                name='resultado_nao_verificado_com_motivo',
            ),
        ]


class ExcecaoRegra(models.Model):
    """Exceção registrada por quem decide a vigência sobre um resultado de alerta ou de erro grave não atendido (spec 017,
    R10, R12, R13; decisões 1 e 21). Append-only (C6: `SELECT, INSERT`). Erro grave só pela base `administrador`, checagem
    na aplicação (`catalogo.regras.pode_decidir_erro_grave_e_tolerancia`, T05.4). Justificativa sanitizada na aplicação
    (sem `<>` nem controle) e limitada a 2000 caracteres (`catalogo.metadados.LIMITE_TEXTO`)."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    revisao = models.ForeignKey(RevisaoEstudo, on_delete=models.PROTECT, related_name='+')
    resultado = models.ForeignKey(ResultadoRegra, on_delete=models.PROTECT, related_name='+')
    justificativa = models.CharField(max_length=2000)
    # Sem FK: o id de quem decide segue a convenção do catálogo (quem registra é sempre pessoa).
    registrada_por_id = models.BigIntegerField()
    registrada_em = models.DateTimeField(auto_now_add=True)
    # Quem publicou a camada da revisão aceita a própria exceção (decisão 21): a aceitação fica marcada, não bloqueada.
    mesma_pessoa_que_publicou = models.BooleanField(default=False)
    # Chave de envio do cliente: o reenvio da mesma chave devolve a mesma exceção (molde de `Documento.chave_envio`).
    chave_envio = models.UUIDField(null=True, blank=True, editable=False)

    empresa_id: int
    fazenda_id: int
    revisao_id: int
    resultado_id: int

    class Meta:
        db_table = 'catalogo_excecao_regra'
        constraints = [
            models.UniqueConstraint(fields=['resultado'], name='excecao_unica_por_resultado'),
            models.UniqueConstraint(fields=['empresa', 'chave_envio'], condition=Q(chave_envio__isnull=False),
                                    name='excecao_chave_envio_unica'),
            models.CheckConstraint(condition=Q(justificativa__regex=REGEX_NAO_VAZIO), name='excecao_justificativa_nao_vazia'),
        ]


class VinculoDocumentoFeicao(models.Model):
    """Vínculo de um anexo (016) a uma feição, sem copiar o arquivo (spec 017, R21; plan §Modelo de dados). Append-only
    (C6: `SELECT, INSERT`). A FK composta com `(id, empresa, fazenda)` prende documento e feição à mesma fazenda. Quem
    lê o vínculo precisa ler o documento (`catalogo.documentos.documentos_da_feicao`, checagem na aplicação)."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    documento = models.ForeignKey(Documento, on_delete=models.PROTECT, related_name='vinculos_feicao')
    feicao = models.ForeignKey(Feicao, on_delete=models.PROTECT, related_name='vinculos_documento')

    empresa_id: int
    fazenda_id: int
    documento_id: int
    feicao_id: int

    class Meta:
        db_table = 'catalogo_vinculo_documento_feicao'
        constraints = [
            models.UniqueConstraint(fields=['documento', 'feicao'], name='vinculo_documento_feicao_unico'),
        ]


# Fase 4 (spec 017, T4.1): sistema é dado, guardado em coluna com CHECK (plan §Modelo de dados), não constante de código.
SISTEMAS_CERTIFICACAO = ('SIGEF', 'SNCI')
SISTEMAS_CRUZAMENTO = ('SIGEF', 'CAR')
SITUACOES_CERTIFICACAO = ('identificada', 'nao_identificada_apos_consulta', 'pendente_verificacao')
SHA256 = r'^[0-9a-f]{64}$'


class CertificacaoFundiaria(models.Model):
    """Registro manual de certificação de uma matrícula em um sistema (spec 017, R23 a R25; T4.1 e T4.2). Append-only (C6:
    `SELECT, INSERT`): cada registro é uma linha nova, então o histórico fica. Cada sistema tem a própria linha; registrar um
    não altera o outro (R24). "Não identificada após consulta" exige data da consulta e fonte (CHECK abaixo); "pendente" não."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    feicao = models.ForeignKey(Feicao, on_delete=models.PROTECT, related_name='certificacoes')
    sistema = models.CharField(max_length=10, choices=[(s, s) for s in SISTEMAS_CERTIFICACAO])
    codigo = models.CharField(max_length=100, blank=True, default='')
    area_certificada = models.DecimalField(max_digits=18, decimal_places=4, null=True, blank=True)
    situacao = models.CharField(max_length=30, choices=[(s, s) for s in SITUACOES_CERTIFICACAO])
    data_consulta = models.DateField(null=True, blank=True)
    fonte = models.CharField(max_length=300, blank=True, default='')
    registrada_por_id = models.BigIntegerField(null=True, blank=True)
    registrada_em = models.DateTimeField(auto_now_add=True)

    empresa_id: int
    fazenda_id: int
    feicao_id: int

    class Meta:
        db_table = 'catalogo_certificacao_fundiaria'
        constraints = [
            models.CheckConstraint(condition=Q(sistema__in=list(SISTEMAS_CERTIFICACAO)), name='certificacao_sistema_conhecido'),
            models.CheckConstraint(condition=Q(situacao__in=list(SITUACOES_CERTIFICACAO)),
                                   name='certificacao_situacao_conhecida'),
            models.CheckConstraint(
                condition=~Q(situacao='nao_identificada_apos_consulta')
                | (Q(data_consulta__isnull=False) & Q(fonte__regex=REGEX_NAO_VAZIO)),
                name='certificacao_nao_identificada_exige_data_e_fonte'),
            models.CheckConstraint(condition=Q(area_certificada__isnull=True) | Q(area_certificada__gte=0),
                                   name='certificacao_area_nao_negativa'),
        ]


class CruzamentoGeometria(models.Model):
    """Resultado de um cruzamento de geometria por upload (spec 017, R26 e R54; T4.3 e T4.3a). Append-only (C6). Guarda o
    original no disco privado (`catalogo/original.py`, sem rota de download; MÉDIO-9) e só o apontamento: a geometria da
    `Feicao` não muda. `sistema` é SIGEF ou CAR (dado, com CHECK)."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    feicao = models.ForeignKey(Feicao, on_delete=models.PROTECT, related_name='cruzamentos')
    sistema = models.CharField(max_length=10, choices=[(s, s) for s in SISTEMAS_CRUZAMENTO])
    arquivo_interno = models.CharField(max_length=36)
    sha256 = models.CharField(max_length=64)
    resultado = models.JSONField(default=dict)
    executado_por_id = models.BigIntegerField(null=True, blank=True)
    executado_em = models.DateTimeField(auto_now_add=True)

    empresa_id: int
    fazenda_id: int
    feicao_id: int

    class Meta:
        db_table = 'catalogo_cruzamento_geometria'
        constraints = [
            models.CheckConstraint(condition=Q(sistema__in=list(SISTEMAS_CRUZAMENTO)), name='cruzamento_sistema_conhecido'),
            models.CheckConstraint(condition=Q(sha256__regex=SHA256), name='cruzamento_sha256'),
        ]


# Fase 5 (spec 017, T5.1; R28 a R30): quadro de áreas por estudo, append-only (C6). Cada quadro é uma versão nova; o total por
# união é calculado na criação e nunca é atualizado (sem UPDATE). `area_informada` é o valor digitado ou importado, sem
# recalcular (R29). NULL é "não informada", nunca zero.
ORIGENS_QUADRO = ('digitado', 'planilha')


class QuadroAreas(models.Model):
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    estudo = models.ForeignKey(Estudo, on_delete=models.PROTECT, related_name='quadros')
    versao = models.PositiveIntegerField()
    origem = models.CharField(max_length=10, choices=[(o, o) for o in ORIGENS_QUADRO])
    area_referencia = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    # Método do total por união (R28, MERCADO-14); vazio só se o cálculo não rodou (texto ausente é '', não NULL).
    # Total NULL = "Sem dados" (R30).
    metodo_calculo = models.TextField(blank=True, default='')
    total_uniao_calculada = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    calculada_em = models.DateTimeField(null=True, blank=True)
    criado_por_id = models.BigIntegerField(null=True, blank=True)
    criado_em = models.DateTimeField(auto_now_add=True)

    empresa_id: int
    fazenda_id: int
    estudo_id: int

    class Meta:
        db_table = 'catalogo_quadro_areas'
        constraints = [
            models.UniqueConstraint(fields=['estudo', 'versao'], name='quadro_versao_unica_no_estudo'),
            models.CheckConstraint(condition=Q(versao__gte=1), name='quadro_versao_positiva'),
            models.CheckConstraint(condition=Q(origem__in=list(ORIGENS_QUADRO)), name='quadro_origem_conhecida'),
            models.CheckConstraint(condition=Q(area_referencia__isnull=True) | Q(area_referencia__gte=0),
                                   name='quadro_referencia_nao_negativa'),
            models.CheckConstraint(condition=Q(total_uniao_calculada__isnull=True) | Q(total_uniao_calculada__gte=0),
                                   name='quadro_total_nao_negativo'),
            # Chave que os itens referenciam (FK composta): o quadro é da mesma empresa e da mesma fazenda do item.
            models.UniqueConstraint(fields=['id', 'empresa', 'fazenda'], name='quadro_chave_composta'),
        ]


class ItemQuadroArea(models.Model):
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    quadro = models.ForeignKey(QuadroAreas, on_delete=models.PROTECT, related_name='itens')
    # Classe com geometria vinculada (fonte do total por união, R30); NULL = sem geometria vinculada.
    camada_esperada = models.ForeignKey(CamadaEsperada, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    classe = models.CharField(max_length=200)
    area_informada = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    sobreposta = models.BooleanField(default=False)
    ordem = models.PositiveIntegerField()

    empresa_id: int
    fazenda_id: int
    quadro_id: int
    camada_esperada_id: int | None

    class Meta:
        db_table = 'catalogo_item_quadro_area'
        constraints = [
            models.CheckConstraint(condition=Q(area_informada__isnull=True) | Q(area_informada__gte=0),
                                   name='item_quadro_area_nao_negativa'),
            models.CheckConstraint(condition=Q(ordem__gte=1), name='item_quadro_ordem_positiva'),
            models.UniqueConstraint(fields=['quadro', 'ordem'], name='item_quadro_ordem_unica'),
        ]


# Fase 7a (spec 017, T7.1; R36 a R38, R40, R44): edição de atributo por proposta e valor validado. Estados e aberta/decidida
# são dados do banco (CHECK abaixo); o serviço é `catalogo/atributos.py`.
ESTADOS_PROPOSTA = ('proposto', 'validado', 'recusado', 'conflito')
ESTADOS_PROPOSTA_ABERTA = ('proposto', 'conflito')


class PropostaAtributo(models.Model):
    """Proposta de novo valor para um atributo de uma feição (spec 017, R36 e R37; RF-14 e RF-15). Quem propõe grava a linha
    (`propor_valor`); a decisão (`decidir_proposta`) muda só `estado`, `decidido_por_id`, `decidido_em` e `justificativa`, que
    são os únicos `UPDATE` concedidos por coluna (C6, `GRANTS_DE_COLUNA` da migração 0009). Duas propostas abertas no mesmo
    atributo da feição viram `conflito` e nenhuma sobrescreve a outra (R37)."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    feicao = models.ForeignKey(Feicao, on_delete=models.PROTECT, related_name='propostas_atributo')
    nome_atributo = models.CharField(max_length=100)
    valor_proposto = models.JSONField()
    estado = models.CharField(max_length=20, default='proposto')
    # Sem FK: o id de quem propõe e decide segue a convenção do catálogo (quem registra é sempre pessoa).
    proposto_por_id = models.BigIntegerField()
    proposto_em = models.DateTimeField(auto_now_add=True)
    decidido_por_id = models.BigIntegerField(null=True, blank=True)
    decidido_em = models.DateTimeField(null=True, blank=True)
    justificativa = models.TextField(blank=True, default='')
    # Lote da edição em massa (fase 7b, R47): nulo na edição única. FK composta com o lote (0009, `proposta_lote_da_fazenda`).
    lote_id = models.BigIntegerField(null=True, blank=True, db_index=True)  # índice: a decisão e a leitura em lote filtram por ele
    # Chave de envio do cliente: o reenvio da mesma chave, da mesma pessoa, devolve a proposta gravada (molde de excecao).
    chave_envio = models.UUIDField(null=True, blank=True, editable=False)

    empresa_id: int
    fazenda_id: int
    feicao_id: int

    class Meta:
        db_table = 'catalogo_proposta_atributo'
        constraints = [
            models.CheckConstraint(condition=Q(estado__in=['proposto', 'validado', 'recusado', 'conflito']),
                                   name='proposta_estado_conhecido'),
            models.CheckConstraint(condition=~Q(estado__in=['validado', 'recusado']) | Q(decidido_por_id__isnull=False),
                                   name='proposta_decidida_tem_quem_decidiu'),
            # Estado decidido tem quando (achado Sourcery, 1043): `decidir_proposta` grava `decidido_em` junto de `estado`.
            models.CheckConstraint(condition=~Q(estado__in=['validado', 'recusado']) | Q(decidido_em__isnull=False),
                                   name='proposta_decidida_tem_quando'),
            # Chave de envio é por proponente (achado 3): a busca do reenvio filtra por `proposto_por_id`, então o escopo é o mesmo.
            models.UniqueConstraint(fields=['empresa', 'proposto_por_id', 'chave_envio'], condition=Q(chave_envio__isnull=False),
                                    name='proposta_chave_envio_unica'),
            # Chave que o valor validado referencia (FK composta): o valor é da mesma feição, fazenda e empresa da proposta.
            models.UniqueConstraint(fields=['id', 'empresa', 'fazenda', 'feicao'], name='proposta_chave_composta'),
        ]


class ValorAtributoValidado(models.Model):
    """Valor oficial de um atributo da feição, gravado quando a proposta é validada (spec 017, R38 e R40; aceite 26). Append-only
    (C6: `SELECT, INSERT`): a validação é linha nova, ligada à proposta de origem. Não altera `Feicao.valores` (R38). Fonte e
    método vêm do atributo esperado no momento da validação; vazios quando o esquema não os informa (ausente, não zero)."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    feicao = models.ForeignKey(Feicao, on_delete=models.PROTECT, related_name='valores_atributo_validado')
    nome_atributo = models.CharField(max_length=100)
    valor = models.JSONField()
    fonte = models.CharField(max_length=300, blank=True, default='')
    metodo = models.CharField(max_length=300, blank=True, default='')
    proposta = models.ForeignKey(PropostaAtributo, on_delete=models.PROTECT, related_name='valor_validado')
    validado_por_id = models.BigIntegerField()
    validado_em = models.DateTimeField(auto_now_add=True)

    empresa_id: int
    fazenda_id: int
    feicao_id: int
    proposta_id: int

    class Meta:
        db_table = 'catalogo_valor_atributo_validado'
        constraints = [
            models.UniqueConstraint(fields=['proposta'], name='valor_validado_unico_por_proposta'),
        ]
        # Índice do último validado por feição e atributo (achado 4 da rodada de 2026-12-11).
        indexes = [
            models.Index(fields=['feicao', 'nome_atributo', '-id'], name='valor_feicao_nome_recente'),
        ]


class LoteEdicao(models.Model):
    """Lote de edição em massa de um atributo (spec 017, R47 a R50; fase 7b). Agrupa uma proposta por feição (R50: cada uma
    tem histórico e conflito próprios). Append-only, sem UPDATE nem DELETE (C6: `SELECT, INSERT`; o lote não muda depois de criado, então nenhuma coluna ganha UPDATE, achado 6). Quem propôs o lote é
    `criado_por_id`; a validação do lote não aceita ninguém que o propôs (R48, `decidir_proposta`)."""
    empresa = models.ForeignKey(EMPRESA, on_delete=models.PROTECT, related_name='+')
    fazenda = models.ForeignKey(FAZENDA, on_delete=models.PROTECT, related_name='+')
    versao = models.ForeignKey(VersaoCamada, on_delete=models.PROTECT, related_name='+')
    nome_atributo = models.CharField(max_length=100)
    total_feicoes = models.PositiveIntegerField()
    # Sem FK: quem propõe é pessoa, pelo id (convenção do catálogo, como em `PropostaAtributo`).
    criado_por_id = models.BigIntegerField()
    criado_em = models.DateTimeField(auto_now_add=True)
    # Chave de envio do cliente: o reenvio da mesma chave, da mesma pessoa, devolve o lote gravado (molde de `PropostaAtributo`).
    chave_envio = models.UUIDField(null=True, blank=True, editable=False)

    empresa_id: int
    fazenda_id: int
    versao_id: int

    class Meta:
        db_table = 'catalogo_lote_edicao'
        constraints = [
            models.CheckConstraint(condition=Q(total_feicoes__gte=1), name='lote_total_positivo'),
            models.UniqueConstraint(fields=['empresa', 'criado_por_id', 'chave_envio'], condition=Q(chave_envio__isnull=False),
                                    name='lote_chave_envio_unica'),
            # Chave que a proposta referencia (FK composta): a proposta é do mesmo lote, fazenda e empresa.
            models.UniqueConstraint(fields=['id', 'empresa', 'fazenda'], name='lote_chave_composta'),
        ]
