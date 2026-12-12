# Spec 017, T05.2 (fase 0.5; R5, R33, R44, C2, C3, C6; decisão 28) e fase 1 (R1, R2, R5, R40, R44). Aditiva: cria as
# tabelas `catalogo_regra`, `catalogo_marca_atributo`, `catalogo_esquema_camada`, `catalogo_atributo_esperado` e
# `catalogo_mapeamento_coluna`, e acrescenta colunas nulas ou com `db_default` em `catalogo_versao_camada` e
# `catalogo_atributo_versao`. Fase 1 entrou nesta migração por decisão técnica (2026-12-09): 0009 não estava no deploy
# (SHA `7c39b1e`), então a SKILL migracao-aditiva manda editar a última não deployada, não criar 0010. Número: 0008 é reservada à 016 (plan.md §Estado atual); esta é a
# próxima livre.
# Estrutura: chave composta por empresa (FK composta, como em 0001), RLS por empresa no molde de 0001 (escrita) mais leitura
# por fazenda no molde de 0007 (`leitura`, SELECT; PR 149 achado 1) e grants por tabela
# (C6: `SELECT, INSERT, UPDATE`, sem DELETE; lista em `GRANTS`, lida pelo teste de grants). Depois da estrutura, a carga:
# padrões pessoais de fábrica por empresa e backfill do legado (C2), que grava a marca "Dado pessoal" só onde não há marca e
# o nome casa padrão vivo. A carga fica por último: o PostgreSQL recusa ALTER TABLE com eventos de gatilho de FK pendentes
# na mesma transação (ver 0007).
# Padrões e comparação de nome são cópia congelada de `catalogo/padroes_pessoais.py`, de propósito: a migração não importa
# código do app, que pode mudar depois. Mudança da lista de fábrica vai em migração nova.
#
# Fase 2a (T2.2, 2026-12-09; 0009 ainda não deployada, então a SKILL migracao-aditiva manda editar esta, não criar 0010):
# acrescenta ao fim `catalogo_par_sobreposicao`, `catalogo_execucao_validacao` e `catalogo_resultado_regra` (RLS, grants
# C6 sem DELETE, FKs compostas com empresa) e a coluna nula `data_referencia` em `catalogo_revisao_estudo`.
# Fase 2b (T2.8, 2026-12-09; mesma 0009, ainda não deployada): acrescenta ao fim `catalogo_excecao_regra` (SELECT, INSERT;
# RLS; FKs compostas com empresa, fazenda e revisão e com o resultado) e a chave composta `resultado_chave_composta`.
# PR 163 (Codex P1-b, mesma 0009): a escrita de execução, resultado e exceção também vale pelo escopo da fazenda
# (`ESCRITA_POR_TABELA`); a leitura continua como estava.
# Fase 3 (T3.1, 2026-12-10; mesma 0009, ainda não deployada): acrescenta `catalogo_vinculo_documento_feicao` (SELECT, INSERT;
# RLS por fazenda; FKs compostas com documento e feição, cada uma com `(id, empresa_id, fazenda_id)`) e a chave composta
# `feicao_chave_composta` em `catalogo_feicao`. Só aditivo: nenhuma coluna ou tabela existente muda.
# Fase 4 (T4.1, 2026-12-11; mesma 0009, ainda não deployada: o SHA 7c39b1e não a contém): acrescenta
# `catalogo_certificacao_fundiaria` (CHECK: não identificada após consulta exige data da consulta e fonte) e
# `catalogo_cruzamento_geometria` (coluna `sistema`, SIGEF ou CAR), ambas SELECT, INSERT, RLS por fazenda e FKs compostas.
# Fase 5 (T5.1, 2026-12-11; mesma 0009, ainda não deployada): acrescenta `catalogo_quadro_areas` (versão por estudo, UNIQUE
# (estudo, versão), total por união com método, sem UPDATE) e `catalogo_item_quadro_area` (`area_informada` numeric(14,2),
# NULL = não informada, CHECK de não negativo), ambas SELECT, INSERT, RLS por fazenda e FKs compostas.
# Fase 7a (T7.1, 2026-12-11; mesma 0009, ainda não deployada: `git cat-file` do SHA 7c39b1e não encontra este arquivo, rc 128):
# acrescenta `catalogo_proposta_atributo` (estado CHECK; UPDATE por coluna só em `estado`, `decidido_por_id`, `decidido_em` e
# `justificativa`; sem DELETE; RLS por fazenda; FK composta com feição) e `catalogo_valor_atributo_validado` (SELECT, INSERT,
# append-only; uma linha por proposta; FK composta com a proposta). Só aditivo: `Feicao.valores` não muda.
# Fase 7b (T7.9, 2026-12-11; mesma 0009, ainda não deployada): acrescenta `catalogo_lote_edicao` (lote da edição em massa,
# SELECT, INSERT, sem UPDATE nem DELETE; RLS por fazenda; FKs compostas com empresa, fazenda e versão) e a FK composta de
# `catalogo_proposta_atributo.lote_id` com o lote (`proposta_lote_da_fazenda`, nula na edição única: MATCH SIMPLE).

import importlib
import re
import unicodedata

import django.db.models.deletion
import django.utils.timezone
from django.conf import settings
from django.db import migrations, models
from django.db.models import F, Q

contexto = importlib.import_module('permissao.migrations.0004_contexto_assinado')

# Cópia de `catalogo.models.REGEX_NAO_VAZIO` (congelada, como os padrões): texto com algum caractere que não é espaço.
REGEX_NAO_VAZIO = r'[^[:space:]]'
EMPRESA_POLITICA = "app_lista_contem('app.empresas', empresa_id)"
# Leitura também por fazenda (como 0007 e 0003): quem tem concessão só em fazenda precisa ler a regra e a marca da empresa
# para restringir o atributo pessoal. Só SELECT: a escrita continua na `escopo` (FOR ALL, só `app.empresas`).
POLITICA_LEITURA = "app_lista_contem('app.empresas', empresa_id) OR app_lista_contem('app.empresas_de_fazendas', empresa_id)"
# Escrita da execução e da exceção pelo escopo da fazenda (molde de 0001 e 0007, `POLITICA_POR_FAZENDA`): quem tem a ação só
# numa fazenda grava lá, sem liberar a empresa inteira. O resultado não tem fazenda: sai da execução, lida pela subconsulta.
POLITICA_ESCRITA_POR_FAZENDA = "app_lista_contem('app.empresas', empresa_id) OR app_lista_contem('app.fazendas', fazenda_id)"
POLITICA_ESCRITA_DO_RESULTADO = (
    "app_lista_contem('app.empresas', empresa_id) OR execucao_id IN ("
    "SELECT e.id FROM catalogo_execucao_validacao e "
    "WHERE e.fazenda_id = ANY (coalesce((SELECT das_fazendas FROM app_contexto()), '{}')))"
)
TABELA_REGRA = 'catalogo_regra'
TABELA_MARCA = 'catalogo_marca_atributo'
TABELA_ESQUEMA = 'catalogo_esquema_camada'
TABELA_ATRIBUTO_ESPERADO = 'catalogo_atributo_esperado'
TABELA_MAPEAMENTO = 'catalogo_mapeamento_coluna'
# Fase 2a (spec 017, T2.2): pares de sobreposição, execuções do motor e resultados por regra (append-only, C6).
TABELA_PAR = 'catalogo_par_sobreposicao'
TABELA_EXECUCAO = 'catalogo_execucao_validacao'
TABELA_RESULTADO = 'catalogo_resultado_regra'
# Fase 2b (spec 017, T2.8): exceções de alerta e de erro grave, append-only (C6).
TABELA_EXCECAO = 'catalogo_excecao_regra'
# Fase 3 (spec 017, T3.1): vínculo de anexo (016) a feição, append-only (C6), na fazenda do vínculo.
TABELA_VINCULO = 'catalogo_vinculo_documento_feicao'
# Fase 4 (spec 017, T4.1): certificação fundiária por matrícula e cruzamento de geometria, append-only (C6).
TABELA_CERTIFICACAO = 'catalogo_certificacao_fundiaria'
TABELA_CRUZAMENTO = 'catalogo_cruzamento_geometria'
# Fase 5 (spec 017, T5.1): quadro de áreas por estudo e itens (classes e áreas informadas), append-only (C6).
TABELA_QUADRO = 'catalogo_quadro_areas'
TABELA_ITEM_QUADRO = 'catalogo_item_quadro_area'
# Fase 7a (spec 017, T7.1): proposta de valor de atributo e valor validado, append-only (C6), com UPDATE por coluna na proposta.
TABELA_PROPOSTA = 'catalogo_proposta_atributo'
TABELA_VALOR = 'catalogo_valor_atributo_validado'
# Fase 7b (spec 017, T7.9): lote da edição em massa, um por ação de proposta em massa (R47), append-only (C6).
TABELA_LOTE = 'catalogo_lote_edicao'
TABELAS_NOVAS = (
    TABELA_REGRA, TABELA_MARCA, TABELA_ESQUEMA, TABELA_ATRIBUTO_ESPERADO, TABELA_MAPEAMENTO,
    TABELA_PAR, TABELA_EXECUCAO, TABELA_RESULTADO, TABELA_EXCECAO, TABELA_VINCULO,
    TABELA_CERTIFICACAO, TABELA_CRUZAMENTO, TABELA_QUADRO, TABELA_ITEM_QUADRO, TABELA_PROPOSTA, TABELA_VALOR,
    TABELA_LOTE,
)
# Políticas de escrita (`escopo`) que fogem da regra da empresa. As demais tabelas novas seguem `EMPRESA_POLITICA`.
ESCRITA_POR_TABELA = {
    TABELA_EXECUCAO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_EXCECAO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_RESULTADO: POLITICA_ESCRITA_DO_RESULTADO,
    TABELA_VINCULO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_CERTIFICACAO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_CRUZAMENTO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_QUADRO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_ITEM_QUADRO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_PROPOSTA: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_VALOR: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_LOTE: POLITICA_ESCRITA_POR_FAZENDA,
}
# Leitura (`leitura`) de registro vinculado à fazenda segue o escopo da fazenda, igual à escrita (Codex P1, PR 163): quem
# tem só a F1 não lê execução, resultado nem exceção da F2 da mesma empresa. O resto segue `POLITICA_LEITURA` (cadastro da
# empresa). A tabela de pares não tem `fazenda_id`: é cadastro da empresa, então fica em `POLITICA_LEITURA`.
LEITURA_POR_TABELA = {
    TABELA_EXECUCAO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_EXCECAO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_RESULTADO: POLITICA_ESCRITA_DO_RESULTADO,
    TABELA_VINCULO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_CERTIFICACAO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_CRUZAMENTO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_QUADRO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_ITEM_QUADRO: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_PROPOSTA: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_VALOR: POLITICA_ESCRITA_POR_FAZENDA,
    TABELA_LOTE: POLITICA_ESCRITA_POR_FAZENDA,
}
# Grants por tabela (C6, R44, plan.md §Modelo de dados). Nenhuma tabela ganha DELETE.
GRANTS = {
    TABELA_REGRA: ('SELECT', 'INSERT', 'UPDATE'), TABELA_MARCA: ('SELECT', 'INSERT', 'UPDATE'),
    TABELA_ESQUEMA: ('SELECT', 'INSERT'), TABELA_ATRIBUTO_ESPERADO: ('SELECT', 'INSERT', 'UPDATE'),
    TABELA_MAPEAMENTO: ('SELECT', 'INSERT', 'UPDATE'),
    TABELA_PAR: ('SELECT', 'INSERT', 'UPDATE'), TABELA_EXECUCAO: ('SELECT', 'INSERT'), TABELA_RESULTADO: ('SELECT', 'INSERT'),
    TABELA_EXCECAO: ('SELECT', 'INSERT'), TABELA_VINCULO: ('SELECT', 'INSERT'),
    TABELA_CERTIFICACAO: ('SELECT', 'INSERT'), TABELA_CRUZAMENTO: ('SELECT', 'INSERT'),
    TABELA_QUADRO: ('SELECT', 'INSERT'), TABELA_ITEM_QUADRO: ('SELECT', 'INSERT'),
    TABELA_PROPOSTA: ('SELECT', 'INSERT'), TABELA_VALOR: ('SELECT', 'INSERT'),
    TABELA_LOTE: ('SELECT', 'INSERT'),  # achado 6: o lote não muda depois de criado; sem UPDATE de tabela nem de coluna
}
# C6 por coluna (R44, A27): `UPDATE` só nas colunas de decisão da proposta, sem `UPDATE` na tabela inteira. A lista é a mesma
# para a migração (`GRANT UPDATE (...)`) e para o teste de `information_schema.role_column_grants`.
COLUNAS_DECISAO_PROPOSTA = ('estado', 'decidido_por_id', 'decidido_em', 'justificativa')
GRANTS_DE_COLUNA = {TABELA_PROPOSTA: COLUNAS_DECISAO_PROPOSTA}
# (filho, nome, colunas do filho, pai, colunas do pai). Chaves do pai: as UNIQUE de 0001 e 0007.
CHAVES_COMPOSTAS = (
    (TABELA_MARCA, 'marca_camada_da_empresa', '(camada_esperada_id, empresa_id)',
     'catalogo_camada_esperada', '(id, empresa_id)'),
    (TABELA_MARCA, 'marca_categoria_da_empresa', '(categoria_dado_id, empresa_id)', 'categoria_dado', '(id, empresa_id)'),
    (TABELA_ESQUEMA, 'esquema_camada_da_empresa', '(camada_esperada_id, empresa_id)',
     'catalogo_camada_esperada', '(id, empresa_id)'),
    (TABELA_ATRIBUTO_ESPERADO, 'atributo_esquema_da_empresa', '(esquema_id, empresa_id)',
     TABELA_ESQUEMA, '(id, empresa_id)'),
    (TABELA_MAPEAMENTO, 'mapeamento_camada_da_empresa', '(camada_esperada_id, empresa_id)',
     'catalogo_camada_esperada', '(id, empresa_id)'),
    (TABELA_PAR, 'par_tema_da_empresa', '(tema_id, empresa_id)', 'catalogo_tema', '(id, empresa_id)'),
    (TABELA_PAR, 'par_camada_a_da_empresa', '(camada_a_id, empresa_id)', 'catalogo_camada_esperada', '(id, empresa_id)'),
    (TABELA_PAR, 'par_camada_b_da_empresa', '(camada_b_id, empresa_id)', 'catalogo_camada_esperada', '(id, empresa_id)'),
    # R13 (CodeRabbit): as duas camadas do par pertencem ao tema do par (chave da camada esperada com o tema, abaixo).
    (TABELA_PAR, 'par_camada_a_do_tema', '(camada_a_id, tema_id)', 'catalogo_camada_esperada', '(id, tema_id)'),
    (TABELA_PAR, 'par_camada_b_do_tema', '(camada_b_id, tema_id)', 'catalogo_camada_esperada', '(id, tema_id)'),
    (TABELA_EXECUCAO, 'execucao_fazenda_da_empresa', '(fazenda_id, empresa_id)', 'fazenda', '(id, empresa_id)'),
    (TABELA_EXECUCAO, 'execucao_esquema_da_empresa', '(esquema_id, empresa_id)', TABELA_ESQUEMA, '(id, empresa_id)'),
    (TABELA_EXECUCAO, 'execucao_versao_da_empresa', '(alvo_versao_id, empresa_id, fazenda_id)',
     'catalogo_versao_camada', '(id, empresa_id, fazenda_id)'),
    (TABELA_EXECUCAO, 'execucao_revisao_da_empresa', '(alvo_revisao_id, empresa_id, fazenda_id)',
     'catalogo_revisao_estudo', '(id, empresa_id, fazenda_id)'),
    (TABELA_RESULTADO, 'resultado_execucao_da_empresa', '(execucao_id, empresa_id)', TABELA_EXECUCAO, '(id, empresa_id)'),
    (TABELA_RESULTADO, 'resultado_regra_da_empresa', '(regra_id, empresa_id)', TABELA_REGRA, '(id, empresa_id)'),
    (TABELA_EXCECAO, 'excecao_fazenda_da_empresa', '(fazenda_id, empresa_id)', 'fazenda', '(id, empresa_id)'),
    (TABELA_EXCECAO, 'excecao_revisao_da_empresa', '(revisao_id, empresa_id, fazenda_id)',
     'catalogo_revisao_estudo', '(id, empresa_id, fazenda_id)'),
    (TABELA_EXCECAO, 'excecao_resultado_da_empresa', '(resultado_id, empresa_id)', TABELA_RESULTADO, '(id, empresa_id)'),
    # CodeRabbit R3: o resultado pertence à revisão da exceção (e a execução, à revisão do resultado).
    (TABELA_RESULTADO, 'resultado_execucao_da_revisao', '(execucao_id, alvo_revisao_id)', TABELA_EXECUCAO,
     '(id, alvo_revisao_id)'),
    (TABELA_EXCECAO, 'excecao_resultado_da_revisao', '(resultado_id, revisao_id)', TABELA_RESULTADO, '(id, alvo_revisao_id)'),
    # Fase 3 (T3.1): documento e feição do vínculo são da mesma fazenda e da mesma empresa que o vínculo (fazenda divergente recusa).
    (TABELA_VINCULO, 'vinculo_fazenda_da_empresa', '(fazenda_id, empresa_id)', 'fazenda', '(id, empresa_id)'),
    (TABELA_VINCULO, 'vinculo_documento_da_fazenda', '(documento_id, empresa_id, fazenda_id)', 'catalogo_documento',
     '(id, empresa_id, fazenda_id)'),
    (TABELA_VINCULO, 'vinculo_feicao_da_fazenda', '(feicao_id, empresa_id, fazenda_id)', 'catalogo_feicao',
     '(id, empresa_id, fazenda_id)'),
    # Fase 4 (T4.1): matrícula e fazenda de cada certificação e cruzamento são as da própria linha (FK composta).
    (TABELA_CERTIFICACAO, 'certificacao_fazenda_da_empresa', '(fazenda_id, empresa_id)', 'fazenda', '(id, empresa_id)'),
    (TABELA_CERTIFICACAO, 'certificacao_feicao_da_fazenda', '(feicao_id, empresa_id, fazenda_id)', 'catalogo_feicao',
     '(id, empresa_id, fazenda_id)'),
    (TABELA_CRUZAMENTO, 'cruzamento_fazenda_da_empresa', '(fazenda_id, empresa_id)', 'fazenda', '(id, empresa_id)'),
    (TABELA_CRUZAMENTO, 'cruzamento_feicao_da_fazenda', '(feicao_id, empresa_id, fazenda_id)', 'catalogo_feicao',
     '(id, empresa_id, fazenda_id)'),
    # Fase 5 (T5.1): estudo e fazenda do quadro são da mesma empresa; cada item é do próprio quadro, com a fazenda dele.
    (TABELA_QUADRO, 'quadro_estudo_da_fazenda', '(estudo_id, empresa_id, fazenda_id)', 'catalogo_estudo',
     '(id, empresa_id, fazenda_id)'),
    (TABELA_QUADRO, 'quadro_fazenda_da_empresa', '(fazenda_id, empresa_id)', 'fazenda', '(id, empresa_id)'),
    (TABELA_ITEM_QUADRO, 'item_quadro_da_fazenda', '(quadro_id, empresa_id, fazenda_id)', TABELA_QUADRO,
     '(id, empresa_id, fazenda_id)'),
    (TABELA_ITEM_QUADRO, 'item_fazenda_da_empresa', '(fazenda_id, empresa_id)', 'fazenda', '(id, empresa_id)'),
    (TABELA_ITEM_QUADRO, 'item_camada_da_empresa', '(camada_esperada_id, empresa_id)', 'catalogo_camada_esperada',
     '(id, empresa_id)'),
    # Fase 7a (T7.1): proposta e valor validado são da fazenda e da feição da própria linha (FK composta, como nas fases 3 a 5).
    (TABELA_PROPOSTA, 'proposta_fazenda_da_empresa', '(fazenda_id, empresa_id)', 'fazenda', '(id, empresa_id)'),
    (TABELA_PROPOSTA, 'proposta_feicao_da_fazenda', '(feicao_id, empresa_id, fazenda_id)', 'catalogo_feicao',
     '(id, empresa_id, fazenda_id)'),
    (TABELA_VALOR, 'valor_fazenda_da_empresa', '(fazenda_id, empresa_id)', 'fazenda', '(id, empresa_id)'),
    (TABELA_VALOR, 'valor_feicao_da_fazenda', '(feicao_id, empresa_id, fazenda_id)', 'catalogo_feicao',
     '(id, empresa_id, fazenda_id)'),
    # O valor validado é da mesma proposta, feição e fazenda (a chave composta da proposta, em `operations`).
    (TABELA_VALOR, 'valor_proposta_da_feicao', '(proposta_id, empresa_id, fazenda_id, feicao_id)', TABELA_PROPOSTA,
     '(id, empresa_id, fazenda_id, feicao_id)'),
    # Fase 7b (T7.9): lote é da fazenda e da versão da empresa; a proposta de lote é do mesmo lote (lote_id nulo: sem checagem).
    (TABELA_LOTE, 'lote_fazenda_da_empresa', '(fazenda_id, empresa_id)', 'fazenda', '(id, empresa_id)'),
    (TABELA_LOTE, 'lote_versao_da_fazenda', '(versao_id, empresa_id, fazenda_id)', 'catalogo_versao_camada',
     '(id, empresa_id, fazenda_id)'),
    (TABELA_PROPOSTA, 'proposta_lote_da_fazenda', '(lote_id, empresa_id, fazenda_id)', TABELA_LOTE,
     '(id, empresa_id, fazenda_id)'),
)
NOME_CATEGORIA_PESSOAL = 'Dado pessoal'
CHAVE_CATEGORIA_PESSOAL = 'pessoal'  # cópia de `permissao.categorias_dado.CHAVE_CATEGORIA_PESSOAL` (0017 cria a chave)
# Decisão 28 (R5): titular ou proprietário, CPF, CNPJ, RG, telefone, e-mail, endereço pessoal.
PADROES_DE_FABRICA = (
    ('titular', 'titular'), ('proprietario', 'proprietario'), ('cpf', 'cpf'), ('cnpj', 'cnpj'), ('rg', 'rg'),
    ('telefone', 'telefone'), ('email', 'email'), ('e_mail', 'e mail'), ('endereco_pessoal', 'endereco pessoal'),
)


def _tokens(texto):
    # Cópia de `catalogo.padroes_pessoais._tokens` (congelada): acento sai antes de separar; travessão separa.
    sem_marca = ''.join(c for c in unicodedata.normalize('NFKD', texto) if not unicodedata.combining(c))
    palavras = (p.encode('ascii', 'ignore').decode().lower() for p in re.findall(r'[^\W_]+', sem_marca))
    return [p for p in palavras if p]


def _casa(nome, padrao):
    """Palavras inteiras, em sequência: `rg` casa `RG do titular`, não `organizacao`."""
    nome_tokens, padrao_tokens = _tokens(nome), _tokens(padrao)
    if not padrao_tokens:
        return False
    tamanho = len(padrao_tokens)
    return any(nome_tokens[i:i + tamanho] == padrao_tokens for i in range(len(nome_tokens) - tamanho + 1))


# Regras de fábrica R14 e R15: cópia congelada de `catalogo/padroes_pessoais.REGRAS_DE_FABRICA` (sem tolerância).
REGRAS_DE_FABRICA_CONGELADAS = (
    ('aef_fechamento', {'alvo': 'AEF', 'soma': ['AEF Aberta', 'ARD'], 'classes': ['AEF Aberta', 'ARD']},
     'AEF não fecha com AEF Aberta + ARD no perímetro'),
    ('area_util_fechamento', {'alvo': ['AUA Consolidada', 'AUA Antropizada'], 'soma': ['TALH', 'AUA'],
                              'classes': ['AUA Consolidada', 'AUA Antropizada', 'TALH', 'AUA']},
     'área útil não fecha: AUA Consolidada + AUA Antropizada diferente de Talhonamento + AUA'),
)


# Regra `presenca` de fábrica (cópia congelada de `catalogo/padroes_pessoais.REGRAS_DE_FABRICA_PRESENCA`).
REGRAS_DE_FABRICA_PRESENCA_CONGELADAS = (
    ('presenca_obrigatorias', {}, 'camada obrigatória do tema ausente da revisão'),
)


def _carregar_regras_de_fabrica(apps, schema_editor):
    """Regras de fábrica R14, R15 e presença para as empresas existentes. Idempotente: `ignore_conflicts` na chave
    (empresa, codigo, versão)."""
    modelo_empresa = apps.get_model('territorio', 'Empresa')
    modelo_regra = apps.get_model('catalogo', 'Regra')
    for empresa in modelo_empresa.objects.all():
        modelo_regra.objects.bulk_create(
            [modelo_regra(empresa=empresa, codigo=codigo, versao=1, tipo=tipo, parametros=parametros,
                          severidade='alerta_de_regra', mensagem=mensagem)
             for tipo, regras in (('fechamento', REGRAS_DE_FABRICA_CONGELADAS), ('presenca', REGRAS_DE_FABRICA_PRESENCA_CONGELADAS))
             for codigo, parametros, mensagem in regras],
            ignore_conflicts=True,
        )


# Chaves únicas que as FKs compostas desta migração referenciam: (tabela, nome, colunas).
UNICAS_REFERENCIADAS = (
    ('catalogo_camada_esperada', 'camada_esperada_id_tema', '(id, tema_id)'),  # R13: o par com o tema
    (TABELA_EXECUCAO, 'execucao_id_alvo_revisao', '(id, alvo_revisao_id)'),  # R3
    (TABELA_RESULTADO, 'resultado_id_alvo_revisao', '(id, alvo_revisao_id)'),  # R3
)


def _chaves_compostas(apps, schema_editor):
    for tabela, nome, colunas in UNICAS_REFERENCIADAS:
        schema_editor.execute(f'ALTER TABLE {tabela} ADD CONSTRAINT {nome} UNIQUE {colunas}')
    for tabela, nome, colunas, pai, colunas_pai in CHAVES_COMPOSTAS:
        schema_editor.execute(
            f'ALTER TABLE {schema_editor.quote_name(tabela)} ADD CONSTRAINT {schema_editor.quote_name(nome)} '
            f'FOREIGN KEY {colunas} REFERENCES {schema_editor.quote_name(pai)} {colunas_pai}'
        )


def _desfazer_chaves_compostas(apps, schema_editor):
    # Sem isto a reversão falha: `atributo_esquema_da_empresa` depende do índice de `esquema_chave_composta`, e o
    # DROP TABLE de `catalogo_esquema_camada` recusa a queda sem CASCADE. Medido no teste de reversão (T1.2).
    for tabela, nome, _colunas, _pai, _colunas_pai in CHAVES_COMPOSTAS:
        schema_editor.execute(f'ALTER TABLE {schema_editor.quote_name(tabela)} DROP CONSTRAINT {schema_editor.quote_name(nome)}')
    for tabela, nome, _colunas in UNICAS_REFERENCIADAS:
        schema_editor.execute(f'ALTER TABLE {tabela} DROP CONSTRAINT {nome}')


# C1 (Codex, PR 163): comparação entre matrículas sob o papel `app`. A RLS esconde a outra fazenda do papel `app`, então a
# consulta ORM devolvia [] e a regra dava "atendido" com conflito real. Esta função roda como dono (SECURITY DEFINER, sem
# RLS) e devolve só ids, fazenda e sub-área de quem cruza: nunca geometria nem atributo. Quem decide o que mostrar é o
# Python, pelo alcance. Para o papel `app` (sessão), exige escopo na empresa inteira ou na fazenda de origem (`p_fazenda`);
# ter só alguma fazenda da empresa não basta (Codex P1, PR 163, achado B). Sem escopo, levanta erro (fail-closed).
# O nome do papel `app` (config, não entrada do usuário) entra em dois lugares com escaping próprio: `__APP_LITERAL__`
# (comparação com `session_user`, como literal) e `__APP_IDENT__` (`GRANT`, como identificador). Ver `_sql_funcao_cruzamentos`.
FUNCAO_CRUZAMENTOS = """
CREATE FUNCTION catalogo_cruzamentos_entre_matriculas(p_empresa bigint, p_fazenda bigint, p_ids bigint[],
    p_classes bigint[], p_limite integer)
RETURNS TABLE (id_propria bigint, id_outra bigint, fazenda_outra bigint, sub_area_outra bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF session_user = __APP_LITERAL__ AND NOT EXISTS (
        SELECT 1 FROM public.app_contexto() c
        WHERE c.de_plataforma OR p_empresa = ANY (coalesce(c.das_empresas, '{}'))
            OR p_fazenda = ANY (coalesce(c.das_fazendas, '{}'))
    ) THEN
        RAISE EXCEPTION 'cruzamento entre matrículas sem escopo na empresa' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
    WITH outras AS (
        SELECT f.id AS fid, f.fazenda_id AS ffazenda, f.sub_area_id AS fsub, f.geometria AS geom, i.camada_esperada_id AS cls
        FROM public.catalogo_item_revisao i
        JOIN public.catalogo_revisao_estudo r ON r.id = i.revisao_id
        -- Estudo arquivado sai do cruzamento; restaurado, volta (a arquivação não apaga a revisão).
        JOIN public.catalogo_estudo s ON s.id = r.estudo_id AND s.arquivada_em IS NULL
        JOIN public.catalogo_feicao f ON f.versao_id = i.versao_id
        WHERE r.estado = 'vigente' AND r.empresa_id = p_empresa AND i.empresa_id = p_empresa AND f.empresa_id = p_empresa
            AND r.fazenda_id <> p_fazenda AND i.camada_esperada_id IS NOT NULL
    )
    SELECT p.id, o.fid, o.ffazenda, o.fsub
    FROM unnest(p_ids, p_classes) AS pr(id, cls)
    JOIN public.catalogo_feicao p ON p.id = pr.id AND p.empresa_id = p_empresa AND p.fazenda_id = p_fazenda
    JOIN outras o ON o.cls = pr.cls AND o.geom && p.geometria AND ST_Relate(p.geometria, o.geom, 'T********')
    ORDER BY p.id, o.fid
    LIMIT p_limite;
END
$$;
REVOKE ALL ON FUNCTION catalogo_cruzamentos_entre_matriculas(bigint, bigint, bigint[], bigint[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalogo_cruzamentos_entre_matriculas(bigint, bigint, bigint[], bigint[], integer) TO __APP_IDENT__;
"""


def _sql_funcao_cruzamentos(app):
    """SQL da função com o papel `app` escapado em cada contexto: literal entre aspas simples (aspas simples dobradas) para a
    comparação com `session_user`; identificador entre aspas duplas (aspas duplas dobradas) para o `GRANT`. Nome com hífen
    (ex.: `app-leitura`) exige as aspas do identificador; o literal não pode ser interpolado como identificador."""
    literal = "'" + app.replace("'", "''") + "'"
    identificador = '"' + app.replace('"', '""') + '"'
    valores = {'__APP_LITERAL__': literal, '__APP_IDENT__': identificador}
    # Uma passagem só sobre o modelo: o texto já inserido (ex.: nome do papel contendo `__APP_IDENT__`) não é reprocessado.
    return re.sub('|'.join(map(re.escape, valores)), lambda casa: valores[casa.group(0)], FUNCAO_CRUZAMENTOS)


def _funcao_cruzamentos(apps, schema_editor):
    schema_editor.execute(_sql_funcao_cruzamentos(settings.DATABASES['app']['USER']))


# CodeRabbit R15 (PR 163): o resultado copia a revisão da execução. Com `alvo_revisao_id` nulo, a FK composta
# `resultado_execucao_da_revisao` não confere nada (MATCH SIMPLE: basta um campo nulo para pular a checagem), e MATCH FULL
# recusaria o resultado de execução de versão (`execucao_id` preenchido, revisão nula). Por isso o gatilho cuida só do caso
# nulo: resultado sem revisão de execução que tem revisão. Com revisão preenchida, a FK nomeada já confere.
# SECURITY DEFINER: a checagem de integridade lê só ids e não pode depender da RLS de quem insere. AFTER: a RLS de escrita
# (WITH CHECK) decide antes; um BEFORE recusaria com erro de FK o que o escopo recusaria com 42501 (medido nos testes de escopo).
GATILHO_RESULTADO_REVISAO = """
CREATE FUNCTION catalogo_resultado_confere_revisao() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF NEW.alvo_revisao_id IS NULL AND EXISTS (
        SELECT 1 FROM public.catalogo_execucao_validacao e WHERE e.id = NEW.execucao_id AND e.alvo_revisao_id IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'revisão do resultado difere da revisão da execução' USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER resultado_confere_revisao AFTER INSERT OR UPDATE ON public.catalogo_resultado_regra
    FOR EACH ROW EXECUTE FUNCTION public.catalogo_resultado_confere_revisao();
"""


def _gatilho_resultado_revisao(apps, schema_editor):
    schema_editor.execute(GATILHO_RESULTADO_REVISAO)


def _desfazer_gatilho_resultado_revisao(apps, schema_editor):
    schema_editor.execute('DROP TRIGGER resultado_confere_revisao ON catalogo_resultado_regra')
    schema_editor.execute('DROP FUNCTION catalogo_resultado_confere_revisao()')


def _desfazer_funcao_cruzamentos(apps, schema_editor):
    schema_editor.execute('DROP FUNCTION catalogo_cruzamentos_entre_matriculas(bigint, bigint, bigint[], bigint[], integer)')


def _politicas_e_grants(apps, schema_editor):
    app = schema_editor.quote_name(settings.DATABASES['app']['USER'])
    for tabela in TABELAS_NOVAS:
        nome = schema_editor.quote_name(tabela)
        schema_editor.execute(f'ALTER TABLE {nome} ENABLE ROW LEVEL SECURITY')
        expressao = contexto._com_contexto(ESCRITA_POR_TABELA.get(tabela, EMPRESA_POLITICA))
        schema_editor.execute(
            f'CREATE POLICY escopo ON {nome} FOR ALL USING ({contexto.PLATAFORMA_ASSINADA} OR {expressao})'
        )
        leitura = contexto._com_contexto(LEITURA_POR_TABELA.get(tabela, POLITICA_LEITURA))
        schema_editor.execute(
            f'CREATE POLICY leitura ON {nome} FOR SELECT USING ({contexto.PLATAFORMA_ASSINADA} OR {leitura})'
        )
        # `ALTER DEFAULT PRIVILEGES` (comum/0001) dá SELECT, INSERT, UPDATE e DELETE ao `app` em toda tabela nova. Medido:
        # sem este REVOKE o papel app apagava linha de `catalogo_regra` (teste de DELETE). Tira tudo e concede a lista.
        schema_editor.execute(f'REVOKE ALL ON {nome} FROM {app}')
        schema_editor.execute(f'GRANT {", ".join(GRANTS[tabela])} ON {nome} TO {app}')
        if tabela in GRANTS_DE_COLUNA:  # colunas fixas do módulo, não entrada de usuário
            schema_editor.execute(f'GRANT UPDATE ({", ".join(GRANTS_DE_COLUNA[tabela])}) ON {nome} TO {app}')
        seq = schema_editor.quote_name(f'{tabela}_id_seq')
        schema_editor.execute(f'GRANT USAGE, SELECT ON SEQUENCE {seq} TO {app}')


def _desfazer_politicas_e_grants(apps, schema_editor):
    app = schema_editor.quote_name(settings.DATABASES['app']['USER'])
    for tabela in TABELAS_NOVAS:
        nome = schema_editor.quote_name(tabela)
        seq = schema_editor.quote_name(f'{tabela}_id_seq')
        schema_editor.execute(f'DROP POLICY leitura ON {nome}')
        schema_editor.execute(f'DROP POLICY escopo ON {nome}')
        schema_editor.execute(f'ALTER TABLE {nome} DISABLE ROW LEVEL SECURITY')
        # Grants dados acima: sem REVOKE a reversão deixa privilégio órfão no papel app.
        schema_editor.execute(f'REVOKE {", ".join(GRANTS[tabela])} ON {nome} FROM {app}')
        if tabela in GRANTS_DE_COLUNA:  # sem isto a reversão deixa o UPDATE por coluna órfão no papel app
            schema_editor.execute(f'REVOKE UPDATE ({", ".join(GRANTS_DE_COLUNA[tabela])}) ON {nome} FROM {app}')
        schema_editor.execute(f'REVOKE USAGE, SELECT ON SEQUENCE {seq} FROM {app}')


# Esquema inicial da MAT, cópia congelada de `catalogo/modelo_acervo.py` (ATRIBUTOS_MAT), pelo mesmo motivo dos padrões:
# a migração não importa código do app. Mudança da lista vai em migração nova. Tupla: nome, rótulo, tipo, unidade, domínio.
ATRIBUTOS_MAT_CONGELADOS = (
    ('id_interno', 'ID interno permanente', 'texto', '', None),
    ('numero_matricula', 'Número da matrícula', 'texto', '', None),
    ('cartorio', 'Cartório', 'texto', '', None),
    ('cns', 'CNS', 'texto', '', None),
    ('municipio', 'Município', 'texto', '', None),
    ('uf', 'UF', 'texto', '', None),
    ('titularidade', 'Titularidade', 'texto', '', None),
    ('area_registral', 'Área registral', 'numero', 'ha', None),
    ('area_espacial', 'Área espacial', 'numero', 'ha', None),
    ('situacao_registral', 'Situação registral', 'texto', '', None),
    ('sistema', 'Sistema de certificação', 'escolha', '', ['SIGEF', 'SNCI']),
    ('codigo_parcela', 'Código da parcela', 'texto', '', None),
    ('area_certificada', 'Área certificada', 'numero', 'ha', None),
    ('situacao_certificacao', 'Situação da certificação', 'texto', '', None),
    ('data_consulta', 'Data da consulta', 'data', '', None),
    ('fonte', 'Fonte', 'texto', '', None),
    ('origem', 'Origem', 'texto', '', None),
    ('revisao_geometria', 'Revisão da geometria', 'texto', '', None),
    ('matricula_antecessora', 'Matrícula antecessora', 'texto', '', None),
    ('matricula_sucessora', 'Matrícula sucessora', 'texto', '', None),
    ('observacoes', 'Observações', 'texto', '', None),
)
SIGLA_MAT_CONGELADA = 'MAT'
ATRIBUTO_RESTRITO_MAT = 'titularidade'


def _carregar_esquema_mat(apps, schema_editor):
    """Esquema v1 da MAT e marca de titularidade para as empresas que já existem (o `carregar_esquema_rev06` só roda em
    empresa nova). Idempotente: camada com esquema fica como está, e a marca usa get_or_create."""
    modelo_camada = apps.get_model('catalogo', 'CamadaEsperada')
    modelo_esquema = apps.get_model('catalogo', 'EsquemaCamada')
    modelo_atributo = apps.get_model('catalogo', 'AtributoEsperado')
    modelo_marca = apps.get_model('catalogo', 'MarcaAtributo')
    modelo_categoria = apps.get_model('permissao', 'CategoriaDado')
    for mat in modelo_camada.objects.filter(sigla__iexact=SIGLA_MAT_CONGELADA, arquivada_em__isnull=True):
        if modelo_esquema.objects.filter(camada_esperada=mat).exists():
            continue
        esquema = modelo_esquema.objects.create(empresa_id=mat.empresa_id, camada_esperada=mat, versao=1, criado_por_id=None)
        modelo_atributo.objects.bulk_create([
            modelo_atributo(esquema=esquema, empresa_id=mat.empresa_id, nome=nome, rotulo=rotulo, tipo=tipo, unidade=unidade,
                            dominio=dominio, ordem=posicao)
            for posicao, (nome, rotulo, tipo, unidade, dominio) in enumerate(ATRIBUTOS_MAT_CONGELADOS, start=1)
        ])
        pessoal, _criada = modelo_categoria.objects.get_or_create(
            empresa_id=mat.empresa_id, chave=CHAVE_CATEGORIA_PESSOAL, defaults={'nome': NOME_CATEGORIA_PESSOAL},
        )
        modelo_marca.objects.get_or_create(
            empresa_id=mat.empresa_id, camada_esperada=mat, nome=ATRIBUTO_RESTRITO_MAT,
            defaults={'categoria_dado': pessoal, 'rotulo_do_mapa': False, 'definida_por_id': None},
        )


# Esquema v1 da AEF, cópia congelada de `catalogo/modelo_acervo.py` (ATRIBUTOS_AEF), pelo mesmo motivo da MAT (spec 017,
# fase 3, R20). Validade e emissão são data; condicionantes, texto. Validade ausente é não informado, sem padrão (R22).
ATRIBUTOS_AEF_CONGELADOS = (
    ('processo', 'Processo', 'texto', '', None),
    ('orgao_emissor', 'Órgão emissor', 'texto', '', None),
    ('data_emissao', 'Data de emissão', 'data', '', None),
    ('validade', 'Validade', 'data', '', None),
    ('condicionantes', 'Condicionantes', 'texto', '', None),
)
SIGLA_AEF_CONGELADA = 'AEF'


def _carregar_esquema_aef(apps, schema_editor):
    """Esquema v1 da AEF para as camadas AEF que já existem (o `carregar_esquema_aef` só roda em empresa nova). Idempotente:
    camada com esquema fica como está. Sem camada AEF ativa, não faz nada."""
    modelo_camada = apps.get_model('catalogo', 'CamadaEsperada')
    modelo_esquema = apps.get_model('catalogo', 'EsquemaCamada')
    modelo_atributo = apps.get_model('catalogo', 'AtributoEsperado')
    for aef in modelo_camada.objects.filter(sigla__iexact=SIGLA_AEF_CONGELADA, arquivada_em__isnull=True):
        if modelo_esquema.objects.filter(camada_esperada=aef).exists():
            continue
        esquema = modelo_esquema.objects.create(empresa_id=aef.empresa_id, camada_esperada=aef, versao=1, criado_por_id=None)
        modelo_atributo.objects.bulk_create([
            modelo_atributo(esquema=esquema, empresa_id=aef.empresa_id, nome=nome, rotulo=rotulo, tipo=tipo, unidade=unidade,
                            dominio=dominio, ordem=posicao)
            for posicao, (nome, rotulo, tipo, unidade, dominio) in enumerate(ATRIBUTOS_AEF_CONGELADOS, start=1)
        ])


def _carregar_padroes_e_marcar(apps, schema_editor):
    modelo_empresa = apps.get_model('territorio', 'Empresa')
    modelo_regra = apps.get_model('catalogo', 'Regra')
    modelo_marca = apps.get_model('catalogo', 'MarcaAtributo')
    modelo_atributo = apps.get_model('catalogo', 'AtributoVersao')
    modelo_item = apps.get_model('catalogo', 'ItemRevisao')
    modelo_categoria = apps.get_model('permissao', 'CategoriaDado')
    for empresa in modelo_empresa.objects.all():
        # Pela chave estável (PR 149 P2): a categoria pode ter sido renomeada; o nome só serve à criação de fábrica.
        categoria, _criada = modelo_categoria.objects.get_or_create(
            empresa=empresa, chave=CHAVE_CATEGORIA_PESSOAL, defaults={'nome': NOME_CATEGORIA_PESSOAL},
        )
        modelo_regra.objects.bulk_create(
            [modelo_regra(empresa=empresa, codigo=f'pessoal_{codigo}', versao=1, tipo='classificacao',
                          parametros={'padrao': padrao}) for codigo, padrao in PADROES_DE_FABRICA],
            ignore_conflicts=True,
        )
        padroes = [
            regra.parametros['padrao']
            for regra in modelo_regra.objects.filter(empresa=empresa, tipo='classificacao', arquivada_em__isnull=True)
        ]
        ja_marcados = set(modelo_marca.objects.filter(empresa=empresa).values_list('camada_esperada_id', 'nome'))
        # Pares (camada esperada, nome) da versão publicada e dos vínculos gravados nos itens da revisão (PR 149, P1): a
        # camada esperada que só existe no item também recebe a marca. União por conjunto: nada duplicado.
        candidatos = set(modelo_atributo.objects.filter(
            empresa=empresa, versao__camada__camada_esperada__isnull=False,
        ).values_list('versao__camada__camada_esperada_id', 'nome'))
        vinculos = list(modelo_item.objects.filter(
            empresa=empresa, camada_esperada__isnull=False,
        ).values_list('camada_esperada_id', 'versao_id'))
        nomes_da_versao = {}
        for versao_id, nome in modelo_atributo.objects.filter(
                empresa=empresa, versao_id__in={versao for _camada, versao in vinculos}).values_list('versao_id', 'nome'):
            nomes_da_versao.setdefault(versao_id, []).append(nome)
        candidatos.update((camada, nome) for camada, versao in vinculos for nome in nomes_da_versao.get(versao, []))
        novas = sorted({(camada, nome) for camada, nome in candidatos if any(_casa(nome, p) for p in padroes)} - ja_marcados)
        modelo_marca.objects.bulk_create(
            [modelo_marca(empresa=empresa, camada_esperada_id=camada, nome=nome, categoria_dado=categoria,
                          rotulo_do_mapa=False, definida_por_id=None) for camada, nome in novas],
            ignore_conflicts=True,
        )


class Migration(migrations.Migration):

    dependencies = [
        ('catalogo', '0007_revisao_estudo'),
        ('territorio', '0008_fase_fazendas'),
        ('permissao', '0017_acoes_acervo'),
    ]

    operations = [
        migrations.CreateModel(
            name='Regra',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('codigo', models.CharField(max_length=80)),
                ('versao', models.PositiveIntegerField(default=1)),
                ('tipo', models.CharField(max_length=20)),
                ('parametros', models.JSONField(default=dict)),
                ('severidade', models.CharField(blank=True, max_length=20, null=True)),
                ('mensagem', models.TextField(blank=True, default='')),
                ('criado_por_id', models.BigIntegerField(blank=True, null=True)),
                ('criado_em', models.DateTimeField(auto_now_add=True)),
                ('arquivada_em', models.DateTimeField(blank=True, null=True)),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
            ],
            options={'db_table': TABELA_REGRA},
        ),
        migrations.CreateModel(
            name='MarcaAtributo',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('nome', models.CharField(max_length=100)),
                ('rotulo_do_mapa', models.BooleanField(default=False)),
                ('definida_por_id', models.BigIntegerField(blank=True, null=True)),
                ('definida_em', models.DateTimeField(default=django.utils.timezone.now)),
                ('camada_esperada', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='marcas_de_atributo', to='catalogo.camadaesperada')),
                ('categoria_dado', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to='permissao.categoriadado')),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
            ],
            options={'db_table': TABELA_MARCA},
        ),
        migrations.AddConstraint(
            model_name='regra',
            constraint=models.UniqueConstraint(fields=('empresa', 'codigo', 'versao'), name='regra_versao_unica_na_empresa'),
        ),
        migrations.AddConstraint(
            model_name='regra',
            constraint=models.CheckConstraint(condition=Q(tipo__in=['atributo', 'fechamento', 'cobertura', 'fundiaria', 'validade', 'classificacao', 'quadro', 'unicidade', 'presenca']), name='regra_tipo_conhecido'),
        ),
        migrations.AddConstraint(
            model_name='regra',
            constraint=models.CheckConstraint(condition=Q(severidade__isnull=True) | Q(severidade__in=['erro_grave', 'alerta_de_regra', 'informacao']), name='regra_severidade_conhecida'),
        ),
        migrations.AddConstraint(
            model_name='marcaatributo',
            constraint=models.UniqueConstraint(fields=('camada_esperada', 'nome'), name='marca_atributo_unica_por_camada'),
        ),
        migrations.AddConstraint(
            model_name='marcaatributo',
            constraint=models.UniqueConstraint(condition=Q(rotulo_do_mapa=True), fields=('camada_esperada',), name='marca_rotulo_unico_por_camada'),
        ),
        migrations.CreateModel(
            name='EsquemaCamada',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('versao', models.PositiveIntegerField()),
                ('criado_por_id', models.BigIntegerField(blank=True, null=True)),
                ('criado_em', models.DateTimeField(auto_now_add=True)),
                ('camada_esperada', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='esquemas', to='catalogo.camadaesperada')),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
            ],
            options={'db_table': TABELA_ESQUEMA},
        ),
        migrations.CreateModel(
            name='AtributoEsperado',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('nome', models.CharField(max_length=100)),
                ('rotulo', models.CharField(max_length=200)),
                ('tipo', models.CharField(max_length=20)),
                ('unidade', models.CharField(blank=True, default='', max_length=50)),
                ('obrigatoriedade', models.CharField(default='opcional', max_length=20)),
                ('dominio', models.JSONField(blank=True, null=True)),
                ('faixa_minima', models.DecimalField(blank=True, decimal_places=6, max_digits=20, null=True)),
                ('faixa_maxima', models.DecimalField(blank=True, decimal_places=6, max_digits=20, null=True)),
                ('formato', models.CharField(blank=True, default='', max_length=100)),
                ('dependencias', models.JSONField(default=list)),
                ('valor_padrao', models.JSONField(blank=True, null=True)),
                ('somente_leitura', models.BooleanField(default=False)),
                ('mensagem_erro', models.CharField(blank=True, default='', max_length=300)),
                ('fonte', models.CharField(blank=True, default='', max_length=300)),
                ('metodo', models.CharField(blank=True, default='', max_length=300)),
                ('derivado', models.BooleanField(default=False)),
                ('ordem', models.PositiveIntegerField(default=1)),
                ('arquivado_em', models.DateTimeField(blank=True, null=True)),
                ('esquema', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='atributos', to='catalogo.esquemacamada')),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
            ],
            options={'db_table': TABELA_ATRIBUTO_ESPERADO},
        ),
        migrations.CreateModel(
            name='MapeamentoColuna',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('coluna_normalizada', models.CharField(max_length=100)),
                ('atualizado_por_id', models.BigIntegerField(blank=True, null=True)),
                ('atualizado_em', models.DateTimeField(default=django.utils.timezone.now)),
                ('atributo', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.atributoesperado')),
                ('camada_esperada', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='mapeamentos_de_coluna', to='catalogo.camadaesperada')),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
            ],
            options={'db_table': TABELA_MAPEAMENTO},
        ),
        migrations.AddConstraint(
            model_name='esquemacamada',
            constraint=models.UniqueConstraint(fields=('camada_esperada', 'versao'), name='esquema_versao_unica_na_camada'),
        ),
        migrations.AddConstraint(
            model_name='esquemacamada',
            constraint=models.CheckConstraint(condition=Q(versao__gte=1), name='esquema_versao_positiva'),
        ),
        migrations.AddConstraint(
            model_name='esquemacamada',
            constraint=models.UniqueConstraint(fields=('id', 'empresa'), name='esquema_chave_composta'),
        ),
        migrations.AddConstraint(
            model_name='atributoesperado',
            constraint=models.UniqueConstraint(fields=('esquema', 'nome'), name='atributo_esperado_nome_unico'),
        ),
        migrations.AddConstraint(
            model_name='atributoesperado',
            constraint=models.CheckConstraint(condition=Q(tipo__in=['texto', 'numero', 'data', 'booleano', 'escolha']), name='atributo_esperado_tipo_conhecido'),
        ),
        migrations.AddConstraint(
            model_name='atributoesperado',
            constraint=models.CheckConstraint(condition=Q(obrigatoriedade__in=['obrigatoria', 'opcional', 'quando_aplicavel']), name='atributo_esperado_obrigatoriedade_conhecida'),
        ),
        migrations.AddConstraint(
            model_name='atributoesperado',
            constraint=models.CheckConstraint(condition=Q(faixa_minima__isnull=True) | Q(faixa_maxima__isnull=True) | Q(faixa_minima__lte=F('faixa_maxima')), name='atributo_esperado_faixa_coerente'),
        ),
        migrations.AddConstraint(
            model_name='atributoesperado',
            constraint=models.CheckConstraint(condition=Q(faixa_minima__isnull=True) | Q(tipo='numero'), name='atributo_esperado_faixa_so_numero'),
        ),
        migrations.AddConstraint(
            model_name='atributoesperado',
            constraint=models.CheckConstraint(condition=Q(ordem__gte=1), name='atributo_esperado_ordem_positiva'),
        ),
        migrations.AddConstraint(
            model_name='atributoesperado',
            constraint=models.UniqueConstraint(fields=('id', 'empresa'), name='atributo_esperado_chave_composta'),
        ),
        migrations.AddConstraint(
            model_name='mapeamentocoluna',
            constraint=models.UniqueConstraint(fields=('camada_esperada', 'coluna_normalizada'), name='mapeamento_coluna_unico'),
        ),
        migrations.AddField(
            model_name='versaocamada',
            name='esquema',
            field=models.ForeignKey(blank=True, db_index=False, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.esquemacamada'),
        ),
        migrations.AddField(
            model_name='atributoversao',
            name='tipo',
            field=models.CharField(blank=True, default='', db_default='', max_length=20),
        ),
        migrations.AddField(
            model_name='atributoversao',
            name='obrigatorio',
            field=models.BooleanField(db_default=False, default=False),
        ),
        migrations.AddField(
            model_name='atributoversao',
            name='derivado',
            field=models.BooleanField(db_default=False, default=False),
        ),
        migrations.AddField(
            model_name='atributoversao',
            name='esquema_atributo',
            field=models.ForeignKey(blank=True, db_index=False, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.atributoesperado'),
        ),
        migrations.AddConstraint(
            model_name='regra',
            constraint=models.UniqueConstraint(fields=('id', 'empresa'), name='regra_chave_composta'),
        ),
        migrations.AddField(
            model_name='revisaoestudo',
            name='data_referencia',
            field=models.DateField(blank=True, null=True),
        ),
        migrations.CreateModel(
            name='ParSobreposicao',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('criado_por_id', models.BigIntegerField(blank=True, null=True)),
                ('criado_em', models.DateTimeField(auto_now_add=True)),
                ('camada_a', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.camadaesperada')),
                ('camada_b', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.camadaesperada')),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('tema', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.tema')),
            ],
            options={'db_table': TABELA_PAR},
        ),
        migrations.CreateModel(
            name='ExecucaoValidacao',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('data_referencia', models.DateField(blank=True, null=True)),
                ('executada_por_id', models.BigIntegerField(blank=True, null=True)),
                ('executada_em', models.DateTimeField(auto_now_add=True)),
                ('entrada_hash', models.CharField(max_length=64)),
                ('versao_regras', models.PositiveIntegerField()),
                ('alvo_revisao', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.revisaoestudo')),
                ('alvo_versao', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.versaocamada')),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('esquema', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.esquemacamada')),
                ('fazenda', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.fazenda')),
            ],
            options={'db_table': TABELA_EXECUCAO},
        ),
        migrations.CreateModel(
            name='ResultadoRegra',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('severidade', models.CharField(max_length=20)),
                ('estado', models.CharField(max_length=20)),
                ('motivo', models.TextField(blank=True, default='')),
                ('detalhe', models.JSONField(default=dict)),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('execucao', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='resultados', to='catalogo.execucaovalidacao')),
                ('regra', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.regra')),
                # CodeRabbit R3: revisão da execução, copiada no resultado (nula só para execução de versão). A FK composta
                # `resultado_execucao_da_revisao` e a exceção (`excecao_resultado_da_revisao`) a amarram.
                ('alvo_revisao', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT,
                                                   related_name='+', to='catalogo.revisaoestudo')),
            ],
            options={'db_table': TABELA_RESULTADO},
        ),
        migrations.AddConstraint(
            model_name='parsobreposicao',
            constraint=models.CheckConstraint(condition=Q(camada_a__lt=F('camada_b')), name='par_sobreposicao_ordenado'),
        ),
        migrations.AddConstraint(
            model_name='parsobreposicao',
            constraint=models.UniqueConstraint(fields=('empresa', 'camada_a', 'camada_b'), name='par_sobreposicao_unico'),
        ),
        migrations.AddConstraint(
            model_name='execucaovalidacao',
            constraint=models.UniqueConstraint(fields=('id', 'empresa'), name='execucao_chave_composta'),
        ),
        migrations.AddConstraint(
            model_name='execucaovalidacao',
            constraint=models.CheckConstraint(condition=(Q(alvo_versao__isnull=False, alvo_revisao__isnull=True) | Q(alvo_versao__isnull=True, alvo_revisao__isnull=False)), name='execucao_um_alvo'),
        ),
        migrations.AddConstraint(
            model_name='execucaovalidacao',
            constraint=models.CheckConstraint(condition=Q(entrada_hash__regex=r'^[0-9a-f]{64}$'), name='execucao_entrada_sha256'),
        ),
        migrations.AddConstraint(
            model_name='execucaovalidacao',
            constraint=models.CheckConstraint(condition=Q(versao_regras__gte=1), name='execucao_versao_regras_positiva'),
        ),
        migrations.AddConstraint(
            model_name='resultadoregra',
            constraint=models.UniqueConstraint(fields=('execucao', 'regra'), name='resultado_regra_unico_por_execucao'),
        ),
        migrations.AddConstraint(
            model_name='resultadoregra',
            constraint=models.CheckConstraint(condition=Q(estado__in=['atendido', 'nao_atendido', 'nao_verificado']), name='resultado_estado_conhecido'),
        ),
        migrations.AddConstraint(
            model_name='resultadoregra',
            constraint=models.CheckConstraint(condition=Q(severidade__in=['erro_grave', 'alerta_de_regra', 'informacao']), name='resultado_severidade_conhecida'),
        ),
        migrations.AddConstraint(
            model_name='resultadoregra',
            constraint=models.CheckConstraint(condition=~Q(estado='nao_verificado') | Q(motivo__regex=REGEX_NAO_VAZIO), name='resultado_nao_verificado_com_motivo'),
        ),
        migrations.AddConstraint(
            model_name='resultadoregra',
            constraint=models.UniqueConstraint(fields=('id', 'empresa'), name='resultado_chave_composta'),
        ),
        migrations.CreateModel(
            name='ExcecaoRegra',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('justificativa', models.CharField(max_length=2000)),
                ('registrada_por_id', models.BigIntegerField()),
                ('registrada_em', models.DateTimeField(auto_now_add=True)),
                ('mesma_pessoa_que_publicou', models.BooleanField(default=False)),
                ('chave_envio', models.UUIDField(blank=True, editable=False, null=True)),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('fazenda', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.fazenda')),
                ('resultado', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.resultadoregra')),
                ('revisao', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.revisaoestudo')),
            ],
            options={'db_table': TABELA_EXCECAO},
        ),
        migrations.AddConstraint(
            model_name='excecaoregra',
            constraint=models.UniqueConstraint(fields=('resultado',), name='excecao_unica_por_resultado'),
        ),
        migrations.AddConstraint(
            model_name='excecaoregra',
            constraint=models.UniqueConstraint(condition=Q(chave_envio__isnull=False), fields=('empresa', 'chave_envio'), name='excecao_chave_envio_unica'),
        ),
        migrations.AddConstraint(
            model_name='excecaoregra',
            constraint=models.CheckConstraint(condition=Q(justificativa__regex=REGEX_NAO_VAZIO), name='excecao_justificativa_nao_vazia'),
        ),
        # Fase 3 (T3.1): vínculo de documento a feição. A chave composta da feição precede as FKs compostas (`_chaves_compostas`).
        migrations.AddConstraint(
            model_name='feicao',
            constraint=models.UniqueConstraint(fields=('id', 'empresa', 'fazenda'), name='feicao_chave_composta'),
        ),
        migrations.CreateModel(
            name='VinculoDocumentoFeicao',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('documento', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='vinculos_feicao', to='catalogo.documento')),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('fazenda', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.fazenda')),
                ('feicao', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='vinculos_documento', to='catalogo.feicao')),
            ],
            options={'db_table': TABELA_VINCULO},
        ),
        migrations.AddConstraint(
            model_name='vinculodocumentofeicao',
            constraint=models.UniqueConstraint(fields=('documento', 'feicao'), name='vinculo_documento_feicao_unico'),
        ),
        # Fase 4 (T4.1): certificação por matrícula e cruzamento de geometria. As FKs compostas ficam em `_chaves_compostas`.
        migrations.CreateModel(
            name='CertificacaoFundiaria',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('sistema', models.CharField(choices=[('SIGEF', 'SIGEF'), ('SNCI', 'SNCI')], max_length=10)),
                ('codigo', models.CharField(blank=True, default='', max_length=100)),
                ('area_certificada', models.DecimalField(blank=True, decimal_places=4, max_digits=18, null=True)),
                ('situacao', models.CharField(choices=[('identificada', 'identificada'), ('nao_identificada_apos_consulta', 'nao_identificada_apos_consulta'), ('pendente_verificacao', 'pendente_verificacao')], max_length=30)),
                ('data_consulta', models.DateField(blank=True, null=True)),
                ('fonte', models.CharField(blank=True, default='', max_length=300)),
                ('registrada_por_id', models.BigIntegerField(blank=True, null=True)),
                ('registrada_em', models.DateTimeField(auto_now_add=True)),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('fazenda', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.fazenda')),
                ('feicao', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='certificacoes', to='catalogo.feicao')),
            ],
            options={'db_table': TABELA_CERTIFICACAO},
        ),
        migrations.AddConstraint(
            model_name='certificacaofundiaria',
            constraint=models.CheckConstraint(condition=Q(sistema__in=['SIGEF', 'SNCI']), name='certificacao_sistema_conhecido'),
        ),
        migrations.AddConstraint(
            model_name='certificacaofundiaria',
            constraint=models.CheckConstraint(condition=Q(situacao__in=['identificada', 'nao_identificada_apos_consulta', 'pendente_verificacao']), name='certificacao_situacao_conhecida'),
        ),
        migrations.AddConstraint(
            model_name='certificacaofundiaria',
            constraint=models.CheckConstraint(condition=~Q(situacao='nao_identificada_apos_consulta') | (Q(data_consulta__isnull=False) & Q(fonte__regex=REGEX_NAO_VAZIO)), name='certificacao_nao_identificada_exige_data_e_fonte'),
        ),
        migrations.AddConstraint(
            model_name='certificacaofundiaria',
            constraint=models.CheckConstraint(condition=Q(area_certificada__isnull=True) | Q(area_certificada__gte=0), name='certificacao_area_nao_negativa'),
        ),
        migrations.CreateModel(
            name='CruzamentoGeometria',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('sistema', models.CharField(choices=[('SIGEF', 'SIGEF'), ('CAR', 'CAR')], max_length=10)),
                ('arquivo_interno', models.CharField(max_length=36)),
                ('sha256', models.CharField(max_length=64)),
                ('resultado', models.JSONField(default=dict)),
                ('executado_por_id', models.BigIntegerField(blank=True, null=True)),
                ('executado_em', models.DateTimeField(auto_now_add=True)),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('fazenda', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.fazenda')),
                ('feicao', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='cruzamentos', to='catalogo.feicao')),
            ],
            options={'db_table': TABELA_CRUZAMENTO},
        ),
        migrations.AddConstraint(
            model_name='cruzamentogeometria',
            constraint=models.CheckConstraint(condition=Q(sistema__in=['SIGEF', 'CAR']), name='cruzamento_sistema_conhecido'),
        ),
        migrations.AddConstraint(
            model_name='cruzamentogeometria',
            constraint=models.CheckConstraint(condition=Q(sha256__regex=r'^[0-9a-f]{64}$'), name='cruzamento_sha256'),
        ),
        # Fase 5 (T5.1): quadro de áreas (versão por estudo) e itens. As FKs compostas ficam em `_chaves_compostas`.
        migrations.CreateModel(
            name='QuadroAreas',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('versao', models.PositiveIntegerField()),
                ('origem', models.CharField(choices=[('digitado', 'digitado'), ('planilha', 'planilha')], max_length=10)),
                ('area_referencia', models.DecimalField(blank=True, decimal_places=2, max_digits=14, null=True)),
                ('metodo_calculo', models.TextField(blank=True, default='')),
                ('total_uniao_calculada', models.DecimalField(blank=True, decimal_places=2, max_digits=14, null=True)),
                ('calculada_em', models.DateTimeField(blank=True, null=True)),
                ('criado_por_id', models.BigIntegerField(blank=True, null=True)),
                ('criado_em', models.DateTimeField(auto_now_add=True)),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('fazenda', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.fazenda')),
                ('estudo', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='quadros', to='catalogo.estudo')),
            ],
            options={'db_table': TABELA_QUADRO},
        ),
        migrations.AddConstraint(
            model_name='quadroareas',
            constraint=models.UniqueConstraint(fields=('estudo', 'versao'), name='quadro_versao_unica_no_estudo'),
        ),
        migrations.AddConstraint(
            model_name='quadroareas',
            constraint=models.CheckConstraint(condition=Q(versao__gte=1), name='quadro_versao_positiva'),
        ),
        migrations.AddConstraint(
            model_name='quadroareas',
            constraint=models.CheckConstraint(condition=Q(origem__in=['digitado', 'planilha']), name='quadro_origem_conhecida'),
        ),
        migrations.AddConstraint(
            model_name='quadroareas',
            constraint=models.CheckConstraint(condition=Q(area_referencia__isnull=True) | Q(area_referencia__gte=0), name='quadro_referencia_nao_negativa'),
        ),
        migrations.AddConstraint(
            model_name='quadroareas',
            constraint=models.CheckConstraint(condition=Q(total_uniao_calculada__isnull=True) | Q(total_uniao_calculada__gte=0), name='quadro_total_nao_negativo'),
        ),
        migrations.AddConstraint(
            model_name='quadroareas',
            constraint=models.UniqueConstraint(fields=('id', 'empresa', 'fazenda'), name='quadro_chave_composta'),
        ),
        migrations.CreateModel(
            name='ItemQuadroArea',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('classe', models.CharField(max_length=200)),
                ('area_informada', models.DecimalField(blank=True, decimal_places=2, max_digits=14, null=True)),
                ('sobreposta', models.BooleanField(default=False)),
                ('ordem', models.PositiveIntegerField()),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('fazenda', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.fazenda')),
                ('quadro', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='itens', to='catalogo.quadroareas')),
                ('camada_esperada', models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.camadaesperada')),
            ],
            options={'db_table': TABELA_ITEM_QUADRO},
        ),
        migrations.AddConstraint(
            model_name='itemquadroarea',
            constraint=models.CheckConstraint(condition=Q(area_informada__isnull=True) | Q(area_informada__gte=0), name='item_quadro_area_nao_negativa'),
        ),
        migrations.AddConstraint(
            model_name='itemquadroarea',
            constraint=models.CheckConstraint(condition=Q(ordem__gte=1), name='item_quadro_ordem_positiva'),
        ),
        migrations.AddConstraint(
            model_name='itemquadroarea',
            constraint=models.UniqueConstraint(fields=('quadro', 'ordem'), name='item_quadro_ordem_unica'),
        ),
        # Fase 7a (T7.1): proposta e valor validado. As FKs compostas ficam em `_chaves_compostas`, depois destas chaves únicas.
        migrations.CreateModel(
            name='PropostaAtributo',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('nome_atributo', models.CharField(max_length=100)),
                ('valor_proposto', models.JSONField()),
                ('estado', models.CharField(default='proposto', max_length=20)),
                ('proposto_por_id', models.BigIntegerField()),
                ('proposto_em', models.DateTimeField(auto_now_add=True)),
                ('decidido_por_id', models.BigIntegerField(blank=True, null=True)),
                ('decidido_em', models.DateTimeField(blank=True, null=True)),
                ('justificativa', models.TextField(blank=True, default='')),
                ('lote_id', models.BigIntegerField(blank=True, db_index=True, null=True)),
                ('chave_envio', models.UUIDField(blank=True, editable=False, null=True)),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('fazenda', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.fazenda')),
                ('feicao', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='propostas_atributo', to='catalogo.feicao')),
            ],
            options={'db_table': TABELA_PROPOSTA},
        ),
        migrations.AddConstraint(
            model_name='propostaatributo',
            constraint=models.CheckConstraint(condition=Q(estado__in=['proposto', 'validado', 'recusado', 'conflito']), name='proposta_estado_conhecido'),
        ),
        migrations.AddConstraint(
            model_name='propostaatributo',
            constraint=models.CheckConstraint(condition=~Q(estado__in=['validado', 'recusado']) | Q(decidido_por_id__isnull=False), name='proposta_decidida_tem_quem_decidiu'),
        ),
        migrations.AddConstraint(
            model_name='propostaatributo',
            constraint=models.CheckConstraint(condition=~Q(estado__in=['validado', 'recusado']) | Q(decidido_em__isnull=False), name='proposta_decidida_tem_quando'),
        ),
        migrations.AddConstraint(
            model_name='propostaatributo',
            constraint=models.UniqueConstraint(condition=Q(chave_envio__isnull=False), fields=('empresa', 'proposto_por_id', 'chave_envio'), name='proposta_chave_envio_unica'),
        ),
        migrations.AddConstraint(
            model_name='propostaatributo',
            constraint=models.UniqueConstraint(fields=('id', 'empresa', 'fazenda', 'feicao'), name='proposta_chave_composta'),
        ),
        migrations.CreateModel(
            name='ValorAtributoValidado',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('nome_atributo', models.CharField(max_length=100)),
                ('valor', models.JSONField()),
                ('fonte', models.CharField(blank=True, default='', max_length=300)),
                ('metodo', models.CharField(blank=True, default='', max_length=300)),
                ('validado_por_id', models.BigIntegerField()),
                ('validado_em', models.DateTimeField(auto_now_add=True)),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('fazenda', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.fazenda')),
                ('feicao', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='valores_atributo_validado', to='catalogo.feicao')),
                ('proposta', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='valor_validado', to='catalogo.propostaatributo')),
            ],
            options={'db_table': TABELA_VALOR},
        ),
        migrations.AddConstraint(
            model_name='valoratributovalidado',
            constraint=models.UniqueConstraint(fields=('proposta',), name='valor_validado_unico_por_proposta'),
        ),
        # Último validado da feição e do atributo (`valor_oficial_json`, `valores_oficiais`, histórico): índice por feição,
        # atributo e id decrescente, para o DISTINCT ON e o subselect `LIMIT 1` não varrerem a tabela inteira.
        migrations.AddIndex(
            model_name='valoratributovalidado',
            index=models.Index(fields=['feicao', 'nome_atributo', '-id'], name='valor_feicao_nome_recente'),
        ),
        # Fase 7b (T7.9, R47): lote da edição em massa. Criado antes das FKs compostas (`_chaves_compostas`, abaixo).
        migrations.CreateModel(
            name='LoteEdicao',
            fields=[
                ('id', models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name='ID')),
                ('nome_atributo', models.CharField(max_length=100)),
                ('total_feicoes', models.PositiveIntegerField()),
                ('criado_por_id', models.BigIntegerField()),
                ('criado_em', models.DateTimeField(auto_now_add=True)),
                ('chave_envio', models.UUIDField(blank=True, editable=False, null=True)),
                ('empresa', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.empresa')),
                ('fazenda', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='territorio.fazenda')),
                ('versao', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to='catalogo.versaocamada')),
            ],
            options={'db_table': TABELA_LOTE},
        ),
        migrations.AddConstraint(
            model_name='loteedicao',
            constraint=models.CheckConstraint(condition=Q(total_feicoes__gte=1), name='lote_total_positivo'),
        ),
        migrations.AddConstraint(
            model_name='loteedicao',
            constraint=models.UniqueConstraint(condition=Q(chave_envio__isnull=False), fields=('empresa', 'criado_por_id', 'chave_envio'), name='lote_chave_envio_unica'),
        ),
        migrations.AddConstraint(
            model_name='loteedicao',
            constraint=models.UniqueConstraint(fields=('id', 'empresa', 'fazenda'), name='lote_chave_composta'),
        ),
        migrations.RunPython(_chaves_compostas, _desfazer_chaves_compostas),
        migrations.RunPython(_politicas_e_grants, _desfazer_politicas_e_grants),
        migrations.RunPython(_funcao_cruzamentos, _desfazer_funcao_cruzamentos),
        migrations.RunPython(_gatilho_resultado_revisao, _desfazer_gatilho_resultado_revisao),
        # Carga por último (ver cabeçalho): a reversão não apaga linhas, a tabela cai com a reversão do CreateModel.
        migrations.RunPython(_carregar_padroes_e_marcar, migrations.RunPython.noop),
        migrations.RunPython(_carregar_regras_de_fabrica, migrations.RunPython.noop),
        # Reversão sem ação: as tabelas caem com a reversão do CreateModel. Esquema MAT das empresas já existentes (P2).
        migrations.RunPython(_carregar_esquema_mat, migrations.RunPython.noop),
        # Esquema AEF das empresas já existentes (spec 017, fase 3, R20). Mesma reversão sem ação.
        migrations.RunPython(_carregar_esquema_aef, migrations.RunPython.noop),
    ]
