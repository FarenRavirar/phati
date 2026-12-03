"""Catálogo de camadas (spec 008, §Modelo; R1, R2, R10). Cada tabela tem RLS na migração 0001 (T1.3).

Tema → Estudo → Camada → VersaoCamada → Feição, com atributos da versão. Esta spec só cria versão "em análise":
a CHECK abaixo impede qualquer outro estado; tornar vigente é da spec de revisão e vigência (R2)."""

import uuid

from django.contrib.gis.db import models as gis
from django.contrib.postgres.fields import ArrayField
from django.db import models
from django.db.models import Q
from django.db.models.functions import Lower

from territorio.models import Arquivavel, _arquivamento_coerente, _nome_ativo_unico

ESTADO_EM_ANALISE = 'em_analise'
# Texto com pelo menos um caractere que não é espaço (regex do PostgreSQL): vazio e só espaço são recusados pelo CHECK.
REGEX_NAO_VAZIO = r'[^[:space:]]'
SRID_GUARDA = 4674  # SIRGAS 2000 geográfico (D114 / plan §Propostas)
EMPRESA = 'territorio.Empresa'
FAZENDA = 'territorio.Fazenda'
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
    enviada_por = models.ForeignKey('identidade.Pessoa', on_delete=models.PROTECT, related_name='+')
    criada_em = models.DateTimeField(auto_now_add=True)
    camada_id: int
    empresa_id: int
    fazenda_id: int
    enviada_por_id: int

    class Meta:
        db_table = 'catalogo_versao_camada'
        constraints = [
            models.UniqueConstraint(fields=['camada', 'numero'], name='versao_camada_numero_unico'),
            models.CheckConstraint(condition=Q(numero__gte=1), name='versao_camada_numero_positivo'),
            models.CheckConstraint(condition=Q(estado=ESTADO_EM_ANALISE), name='versao_camada_so_em_analise'),
            # `origem` não pode ser vazia nem só espaço: pelo menos um caractere que não seja espaço.
            models.CheckConstraint(condition=Q(origem__regex=REGEX_NAO_VAZIO), name='versao_camada_origem_nao_vazia'),
            models.UniqueConstraint(fields=['id', 'empresa', 'fazenda'], name='versao_camada_chave_composta'),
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


class EnvioCamada(models.Model):
    """Envio em prévia: linha temporária com expiração, não versão (R12). O arquivo temporário expira com ela.
    `publico_id` é o identificador da URL (opaco, R11); o nome interno do arquivo nunca sai pela API (R15)."""
    publico_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    criado_por = models.ForeignKey('identidade.Pessoa', on_delete=models.PROTECT, related_name='+')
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
            models.CheckConstraint(condition=Q(hash_original__regex=r'^[0-9a-f]{64}$'), name='envio_camada_hash_valido'),
            # Vazio vira NULL, nunca string vazia nem só espaço (mesmo critério de `versao_camada_origem_nao_vazia`).
            models.CheckConstraint(condition=Q(nome_original__isnull=True) | Q(nome_original__regex=REGEX_NAO_VAZIO),
                                   name='envio_camada_nome_original_nao_vazio'),
            models.CheckConstraint(condition=Q(nome_camada__isnull=True) | Q(nome_camada__regex=REGEX_NAO_VAZIO),
                                   name='envio_camada_nome_camada_nao_vazio'),
        ]
