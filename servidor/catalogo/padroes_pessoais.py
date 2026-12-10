"""Padrões pessoais de fábrica (spec 017, R5, R33, decisão 28; T05.12).

Cada empresa nasce com a categoria "Dado pessoal" e com os padrões de nome como regra `classificacao` do catálogo
(`catalogo_regra`). Coluna cujo nome casa um padrão vivo entra restrita por padrão (R5, R33). A migração 0009 congela uma
cópia desta lista e desta comparação para a carga de fábrica e o backfill; mudança aqui pede migração nova.
Comparação de nome: sem acento, sem caixa, separadores viram espaço, palavras inteiras em sequência.
"""

import re
import unicodedata

from django.db import DEFAULT_DB_ALIAS, connections, transaction

from catalogo.models import TIPO_CLASSIFICACAO, Regra
from permissao.categorias_dado import carregar_categorias_de_fabrica
from permissao.contexto import fixar_contexto, ler_contexto, restaurar_contexto

# Decisão 28 (R5): titular ou proprietário, CPF, CNPJ, RG, telefone, e-mail, endereço pessoal.
PADROES_DE_FABRICA = (
    ('titular', 'titular'), ('proprietario', 'proprietario'), ('cpf', 'cpf'), ('cnpj', 'cnpj'), ('rg', 'rg'),
    ('telefone', 'telefone'), ('email', 'email'), ('e_mail', 'e mail'), ('endereco_pessoal', 'endereco pessoal'),
)
PREFIXO_CODIGO = 'pessoal_'
# Spec 017, R14 e R15 (decisões 20 e 23): fechamentos de fábrica por empresa. Sem `tolerancia`: quem define é o
# Administrador (R18); sem ela o resultado é não verificado, nunca atendido. Siglas de `catalogo/modelo_acervo.py`.
# Cópia congelada na migração 0009 (`_carregar_regras_de_fabrica`); mudança aqui pede migração nova.
REGRAS_DE_FABRICA = (
    ('aef_fechamento', {'alvo': 'AEF', 'soma': ['AEF Aberta', 'ARD'], 'classes': ['AEF Aberta', 'ARD']},
     'AEF não fecha com AEF Aberta + ARD no perímetro'),
    ('area_util_fechamento', {'alvo': ['AUA Consolidada', 'AUA Antropizada'], 'soma': ['TALH', 'AUA'],
                              'classes': ['AUA Consolidada', 'AUA Antropizada', 'TALH', 'AUA']},
     'área útil não fecha: AUA Consolidada + AUA Antropizada diferente de Talhonamento + AUA'),
)


# Camada marcada obrigatória no tema e ausente da revisão gera alerta (R3). Sem esta regra de fábrica, a marcação não aciona
# nada (achado do Codex e do CodeRabbit, PR 163). Tipo `presenca`, não `fechamento`.
REGRAS_DE_FABRICA_PRESENCA = (
    ('presenca_obrigatorias', {}, 'camada obrigatória do tema ausente da revisão'),
)

def _tokens(texto):
    # Acento sai antes de separar (marca combinante não quebra a palavra); depois, qualquer caractere que não é letra
    # nem dígito separa, travessão incluso (`CPF–contato` e `CPF-contato` dão os mesmos tokens).
    sem_marca = ''.join(c for c in unicodedata.normalize('NFKD', texto) if not unicodedata.combining(c))
    palavras = (p.encode('ascii', 'ignore').decode().lower() for p in re.findall(r'[^\W_]+', sem_marca))
    return [p for p in palavras if p]


def casa(nome, padrao):
    """Palavras inteiras em sequência: `rg` casa `RG do titular`, não `organizacao`. Padrão vazio não casa nada."""
    nome_tokens, padrao_tokens = _tokens(nome), _tokens(padrao)
    if not padrao_tokens:
        return False
    tamanho = len(padrao_tokens)
    return any(nome_tokens[i:i + tamanho] == padrao_tokens for i in range(len(nome_tokens) - tamanho + 1))


def padroes_vivos(empresa_id):
    """Padrões de classificação não arquivados da empresa (o padrão vivo do R33)."""
    regras = Regra.objects.filter(empresa_id=empresa_id, tipo=TIPO_CLASSIFICACAO, arquivada_em__isnull=True)
    return [regra.parametros['padrao'] for regra in regras]


def casa_algum_padrao(nome, padroes):
    return any(casa(nome, padrao) for padrao in padroes)


def carregar_padroes_pessoais(empresa):
    """Cria a categoria e os padrões de fábrica que a empresa ainda não tem. Idempotente: o que já existe fica como está.

    Grava com a identidade da própria empresa (`fixar_contexto`), como `carregar_categorias_de_fabrica`: quem chama
    (`territorio.cadastro.criar_empresa`) já checou a permissão de criar empresa, e a escrita de regra não depende do
    contexto de quem chama.
    """
    carregar_categorias_de_fabrica(empresa)
    with transaction.atomic(), connections[DEFAULT_DB_ALIAS].cursor() as consulta:
        anteriores = ler_contexto(consulta)
        fixar_contexto(consulta, '', str(empresa.pk), '', '')
        for codigo, padrao in PADROES_DE_FABRICA:
            Regra.objects.get_or_create(
                empresa=empresa, codigo=f'{PREFIXO_CODIGO}{codigo}', versao=1,
                defaults={'tipo': TIPO_CLASSIFICACAO, 'parametros': {'padrao': padrao}},
            )
        for tipo, regras in (('fechamento', REGRAS_DE_FABRICA), ('presenca', REGRAS_DE_FABRICA_PRESENCA)):
            for codigo, parametros, mensagem in regras:
                Regra.objects.get_or_create(
                    empresa=empresa, codigo=codigo, versao=1,
                    defaults={'tipo': tipo, 'parametros': parametros, 'severidade': 'alerta_de_regra',
                              'mensagem': mensagem},
                )
        restaurar_contexto(consulta, anteriores)
