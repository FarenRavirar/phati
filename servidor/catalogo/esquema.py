"""Esquema de atributos por camada esperada (spec 017, fase 1; R1, R2, R3, R5, R6, R7, R8).

Único lugar das regras do esquema: criar ou alterar atributo gera nova `EsquemaCamada`, nunca muda a publicada (R2).
Dado externo (JSON de importação, valores da prévia, colunas do arquivo) é desconhecido até passar pelos validadores
daqui. Ausente (célula vazia ou campo omitido) nunca vira zero: zero é valor. Erro não repete valor de célula (C7).
"""

import re
import unicodedata
from datetime import date
from decimal import Decimal, InvalidOperation

from django.db import transaction
from django.db.models import Max

from catalogo.models import (DEPENDENCIA_TIPOS, OBRIGATORIEDADES, TIPOS_DE_ATRIBUTO, AtributoEsperado, EsquemaCamada,
                             MapeamentoColuna)

FORMATO_EXPORTACAO = 1
TAMANHO_NOME = 100
TAMANHO_ROTULO = 200
TAMANHO_UNIDADE = 50
TAMANHO_TEXTO = 300
TAMANHO_FORMATO = 100
CAMPOS_DO_ATRIBUTO = frozenset({
    'nome', 'rotulo', 'tipo', 'unidade', 'obrigatoriedade', 'dominio', 'faixa_minima', 'faixa_maxima', 'formato',
    'dependencias', 'valor_padrao', 'somente_leitura', 'mensagem_erro', 'fonte', 'metodo', 'derivado', 'ordem',
})
# Máscara de alfabeto fechado (plan.md, T0.4d): 0 dígito, A letra, X letra ou dígito; o resto é literal. Sem regex livre.
MASCARA_CLASSES = {'0': str.isdigit, 'A': str.isalpha, 'X': str.isalnum}
_NOME = re.compile(r'^[a-z][a-z0-9_]*$')


class RecusaEsquema(Exception):
    """Recusa do esquema ou do arquivo importado. `erros` tem uma linha por problema, sem valor de célula (C7)."""

    def __init__(self, erros):
        super().__init__('; '.join(erros))
        self.erros = list(erros)


def _decimal(valor):
    """Número de faixa: aceita int, float ou texto numérico; bool e o resto são recusados."""
    if isinstance(valor, bool) or valor is None:
        return None
    try:
        return Decimal(str(valor))
    except (InvalidOperation, ValueError):
        return None


def _texto(valor, campo, tamanho, erros, obrigatorio=True):
    if valor is None:
        if obrigatorio:
            erros.append(f'{campo}: obrigatório')
        return ''
    if not isinstance(valor, str):
        erros.append(f'{campo}: texto esperado')
        return ''
    limpo = valor.strip()
    if obrigatorio and not limpo:
        erros.append(f'{campo}: obrigatório')
    if len(limpo) > tamanho:
        erros.append(f'{campo}: passa de {tamanho} caracteres')
    return limpo


def _validar_atributo(bruto, indice, erros):
    """Um atributo bruto (dado externo) vira dict tipado. Chave desconhecida é recusada: a lista de campos é fechada."""
    if not isinstance(bruto, dict):
        erros.append(f'atributo {indice}: objeto esperado')
        return None
    desconhecidos = sorted(set(bruto) - CAMPOS_DO_ATRIBUTO)
    if desconhecidos:
        erros.append(f'atributo {indice}: campo desconhecido {", ".join(desconhecidos)}')
    marca = len(erros)
    nome = _texto(bruto.get('nome'), f'atributo {indice}: nome', TAMANHO_NOME, erros)
    if nome and not _NOME.match(nome):
        erros.append(f'atributo {indice}: nome só com minúscula, dígito e sublinhado, começando por letra')
    rotulo = _texto(bruto.get('rotulo'), f'atributo {indice}: rótulo', TAMANHO_ROTULO, erros)
    tipo = bruto.get('tipo')
    if tipo not in TIPOS_DE_ATRIBUTO:
        erros.append(f'atributo {indice}: tipo fora da lista')
    obrigatoriedade = bruto.get('obrigatoriedade', 'opcional')
    if obrigatoriedade not in OBRIGATORIEDADES:
        erros.append(f'atributo {indice}: obrigatoriedade fora da lista')
    unidade = _texto(bruto.get('unidade', ''), f'atributo {indice}: unidade', TAMANHO_UNIDADE, erros, obrigatorio=False)
    dominio = bruto.get('dominio')
    if tipo == 'escolha':
        if not isinstance(dominio, list) or not dominio or not all(isinstance(v, str) and v.strip() for v in dominio):
            erros.append(f'atributo {indice}: escolha exige domínio com textos')
            dominio = None
    elif dominio is not None:
        erros.append(f'atributo {indice}: domínio só vale para escolha')
        dominio = None
    minima, maxima = bruto.get('faixa_minima'), bruto.get('faixa_maxima')
    if minima is not None or maxima is not None:
        if tipo != 'numero':
            erros.append(f'atributo {indice}: faixa só vale para número')
        minima_d, maxima_d = _decimal(minima), _decimal(maxima)
        if (minima is not None and minima_d is None) or (maxima is not None and maxima_d is None):
            erros.append(f'atributo {indice}: faixa precisa ser número')
        elif minima_d is not None and maxima_d is not None and minima_d > maxima_d:
            erros.append(f'atributo {indice}: faixa mínima maior que a máxima')
    else:
        minima_d = maxima_d = None
    formato = _texto(bruto.get('formato', ''), f'atributo {indice}: formato', TAMANHO_FORMATO, erros, obrigatorio=False)
    if formato and (tipo != 'texto' or any(c not in MASCARA_CLASSES and not c.isalnum() and c not in ' -./' for c in formato)):
        erros.append(f'atributo {indice}: formato só vale para texto, com máscara 0, A, X e separadores')
    fonte = _texto(bruto.get('fonte', ''), f'atributo {indice}: fonte', TAMANHO_TEXTO, erros, obrigatorio=False)
    metodo = _texto(bruto.get('metodo', ''), f'atributo {indice}: método', TAMANHO_TEXTO, erros, obrigatorio=False)
    mensagem = _texto(bruto.get('mensagem_erro', ''), f'atributo {indice}: mensagem', TAMANHO_TEXTO, erros, obrigatorio=False)
    dependencias = bruto.get('dependencias', [])
    if not isinstance(dependencias, list):
        erros.append(f'atributo {indice}: dependências em lista')
        dependencias = []
    for k in ('somente_leitura', 'derivado'):
        if not isinstance(bruto.get(k, False), bool):
            erros.append(f'atributo {indice}: {k} booleano esperado')
    ordem = bruto.get('ordem', 1)
    if isinstance(ordem, bool) or not isinstance(ordem, int) or ordem < 1:
        erros.append(f'atributo {indice}: ordem inteira positiva')
        ordem = 1
    if len(erros) > marca:
        return None
    return {
        'nome': nome, 'rotulo': rotulo, 'tipo': tipo, 'unidade': unidade, 'obrigatoriedade': obrigatoriedade,
        'dominio': dominio, 'faixa_minima': minima_d, 'faixa_maxima': maxima_d, 'formato': formato,
        'dependencias': dependencias, 'valor_padrao': bruto.get('valor_padrao'),
        'somente_leitura': bruto.get('somente_leitura', False), 'mensagem_erro': mensagem, 'fonte': fonte,
        'metodo': metodo, 'derivado': bruto.get('derivado', False), 'ordem': ordem,
    }


def _validar_dependencias(atributos, erros):
    """Dependência em dois tipos: `obrigatorio_quando` e `valores_permitidos_quando`. Campo inexistente é recusado; a
    combinação é a lista (um atributo pode depender de vários campos). Não depende de si mesmo."""
    nomes = {a['nome'] for a in atributos}
    for a in atributos:
        for dep in a['dependencias']:
            if not isinstance(dep, dict) or dep.get('tipo') not in DEPENDENCIA_TIPOS:
                erros.append(f'{a["nome"]}: dependência com tipo fora da lista')
                continue
            campo = dep.get('campo')
            if campo not in nomes:
                erros.append(f'{a["nome"]}: dependência para campo inexistente')
            elif campo == a['nome']:
                erros.append(f'{a["nome"]}: dependência para o próprio atributo')
            if not isinstance(dep.get('valor'), str) or not dep.get('valor'):
                erros.append(f'{a["nome"]}: dependência sem valor de comparação')
            if dep.get('tipo') == 'valores_permitidos_quando':
                permitidos = dep.get('valores_permitidos')
                if not isinstance(permitidos, list) or not permitidos or not all(isinstance(v, str) for v in permitidos):
                    erros.append(f'{a["nome"]}: valores permitidos em lista de textos')


def validar_atributos(brutos):
    """Valida a lista inteira. Nome único e dependências conferidas contra o conjunto. Levanta RecusaEsquema."""
    erros = []
    if not isinstance(brutos, list) or not brutos:
        raise RecusaEsquema(['esquema sem atributos'])
    validados = [a for a in (_validar_atributo(b, i, erros) for i, b in enumerate(brutos, start=1)) if a is not None]
    nomes = [a['nome'] for a in validados]
    if len(set(nomes)) != len(nomes):
        erros.append('nome de atributo repetido no esquema')
    _validar_dependencias(validados, erros)
    if erros:
        raise RecusaEsquema(erros)
    return validados


def _gravar(empresa, camada_esperada, validados, pessoa_id):
    with transaction.atomic():
        maximo = EsquemaCamada.objects.filter(camada_esperada=camada_esperada).aggregate(m=Max('versao'))['m']
        esquema = EsquemaCamada.objects.create(
            empresa=empresa, camada_esperada=camada_esperada, versao=(maximo or 0) + 1, criado_por_id=pessoa_id,
        )
        AtributoEsperado.objects.bulk_create([AtributoEsperado(esquema=esquema, empresa=empresa, **a) for a in validados])
    return esquema


def criar_esquema(empresa, camada_esperada, brutos, pessoa_id=None):
    """Cria a versão seguinte do esquema da camada. Nunca altera versão existente (R2)."""
    if camada_esperada.empresa_id != empresa.pk:
        raise RecusaEsquema(['camada de outra empresa'])
    return _gravar(empresa, camada_esperada, validar_atributos(brutos), pessoa_id)


def esquema_atual(camada_esperada):
    """Versão mais nova do esquema, ou None quando a camada ainda não tem esquema."""
    return EsquemaCamada.objects.filter(camada_esperada=camada_esperada).order_by('-versao').first()


def alterar_atributo(empresa, camada_esperada, nome, mudancas, pessoa_id=None):
    """Nova versão do esquema com um atributo alterado: copia os outros, aplica `mudancas` e revalida tudo."""
    atual = esquema_atual(camada_esperada)
    if atual is None:
        raise RecusaEsquema(['camada sem esquema'])
    existentes = list(AtributoEsperado.objects.filter(esquema=atual).order_by('ordem', 'id'))
    if nome not in {a.nome for a in existentes}:
        raise RecusaEsquema(['atributo inexistente no esquema'])
    brutos = [_como_bruto(a) for a in existentes]
    for bruto in brutos:
        if bruto['nome'] == nome:
            bruto.update(mudancas)
    return criar_esquema(empresa, camada_esperada, brutos, pessoa_id)


def _como_bruto(atributo):
    return {campo: getattr(atributo, campo) for campo in CAMPOS_DO_ATRIBUTO}


def exportar_esquema(esquema):
    """JSON do esquema (sem id), com a empresa de origem para a importação conferir (R3)."""
    atributos = []
    for a in AtributoEsperado.objects.filter(esquema=esquema).order_by('ordem', 'id'):
        bruto = _como_bruto(a)
        bruto['faixa_minima'] = None if a.faixa_minima is None else str(a.faixa_minima)
        bruto['faixa_maxima'] = None if a.faixa_maxima is None else str(a.faixa_maxima)
        atributos.append(bruto)
    return {'formato': FORMATO_EXPORTACAO, 'empresa_id': esquema.empresa_id, 'atributos': atributos}


def importar_esquema(empresa, camada_esperada, dados):
    """Importa o JSON como nova versão da camada de destino. Dado externo: valida tipo, campos e dependências. Só a
    mesma empresa (de origem e de destino) passa (R3)."""
    if not isinstance(dados, dict) or dados.get('formato') != FORMATO_EXPORTACAO or not isinstance(dados.get('atributos'), list):
        raise RecusaEsquema(['arquivo de esquema fora do formato'])
    if dados.get('empresa_id') != empresa.pk:
        raise RecusaEsquema(['esquema é de outra empresa'])
    return criar_esquema(empresa, camada_esperada, dados['atributos'])


def normalizar_coluna(texto):
    """Chave de comparação de nome: sem acento, minúscula, só letra e dígito, separados por sublinhado."""
    sem_acento = ''.join(c for c in unicodedata.normalize('NFKD', str(texto)) if not unicodedata.combining(c))
    return '_'.join(re.findall(r'[a-z0-9]+', sem_acento.lower()))


def sugerir_mapeamento(camada_esperada, colunas, esquema):
    """Coluna -> nome do atributo. Lembrança da camada (`MapeamentoColuna`) vence a sugestão por nome normalizado.
    Devolve (mapa, nao_mapeadas, erros): duplicidade de coluna ou de atributo vira erro, sem escolher sozinho."""
    lembrados = dict(MapeamentoColuna.objects.filter(camada_esperada=camada_esperada, atributo__isnull=False)
                     .values_list('coluna_normalizada', 'atributo__nome'))
    atributos = {normalizar_coluna(a.nome): a.nome for a in AtributoEsperado.objects.filter(esquema=esquema)} if esquema else {}
    mapa, nao_mapeadas, erros, vistos = {}, [], [], {}
    for coluna in colunas:
        chave = normalizar_coluna(coluna)
        alvo = lembrados.get(chave) or atributos.get(chave)
        if alvo is None:
            nao_mapeadas.append(coluna)
            continue
        if alvo in vistos:
            erros.append(f'atributo {alvo} recebe mais de uma coluna')
        vistos[alvo] = coluna
        mapa[coluna] = alvo
    return mapa, nao_mapeadas, erros


def lembrar_mapeamento(camada_esperada, mapa, esquema, pessoa_id=None):
    """Grava a confirmação (coluna normalizada -> atributo) para a camada. Atributo fora do esquema é recusado."""
    nomes = {a.nome: a for a in AtributoEsperado.objects.filter(esquema=esquema)}
    faltam = [alvo for alvo in mapa.values() if alvo not in nomes]
    if faltam:
        raise RecusaEsquema(['mapeamento para atributo fora do esquema'])
    for coluna, alvo in mapa.items():
        MapeamentoColuna.objects.update_or_create(
            camada_esperada=camada_esperada, coluna_normalizada=normalizar_coluna(coluna),
            defaults={'empresa_id': camada_esperada.empresa_id, 'atributo': nomes[alvo], 'atualizado_por_id': pessoa_id},
        )


def _casa_formato(valor, formato):
    if len(valor) != len(formato):
        return False
    for v, m in zip(valor, formato):
        classe = MASCARA_CLASSES.get(m)
        if classe is None:
            if v != m:
                return False
        elif not classe(v):
            return False
    return True


def _tipo_confere(tipo, valor, dominio):
    if tipo == 'texto':
        return isinstance(valor, str)
    if tipo == 'numero':
        return isinstance(valor, (int, float, Decimal)) and not isinstance(valor, bool)
    if tipo == 'data':
        return isinstance(valor, date) or (isinstance(valor, str) and _data_iso(valor))
    if tipo == 'booleano':
        return isinstance(valor, bool)
    if tipo == 'escolha':
        return isinstance(valor, str) and valor in (dominio or [])
    return False


def _data_iso(texto):
    try:
        date.fromisoformat(texto)
        return True
    except ValueError:
        return False


def conferir_valores(atributos, linhas):
    """Valida os valores de cada linha contra o esquema (T1.7). `atributos` são `AtributoEsperado`; `linhas` são dicts
    nome -> valor. Ausente (None ou só espaço) não é zero: obrigatório só se marcado (R3). Devolve linhas de erro, sem valor."""
    erros = []
    for i, linha in enumerate(linhas, start=1):
        for a in atributos:
            valor = linha.get(a.nome)
            ausente = valor is None or (isinstance(valor, str) and not valor.strip())
            if ausente:
                if a.obrigatoriedade == 'obrigatoria':
                    erros.append(f'linha {i}: {a.nome}: obrigatório ausente')
                continue
            if not _tipo_confere(a.tipo, valor, a.dominio):
                erros.append(f'linha {i}: {a.nome}: tipo diferente do esquema')
                continue
            if a.tipo == 'numero' and (a.faixa_minima is not None or a.faixa_maxima is not None):
                numero = Decimal(str(valor))
                if (a.faixa_minima is not None and numero < a.faixa_minima) or (a.faixa_maxima is not None and numero > a.faixa_maxima):
                    erros.append(f'linha {i}: {a.nome}: fora da faixa')
            if a.formato and isinstance(valor, str) and not _casa_formato(valor, a.formato):
                erros.append(f'linha {i}: {a.nome}: formato diferente do esquema')
        erros.extend(_erros_de_dependencia(atributos, linha, i))
    return erros


def _erros_de_dependencia(atributos, linha, i):
    erros = []
    for a in atributos:
        ausente = linha.get(a.nome) is None or (isinstance(linha.get(a.nome), str) and not linha[a.nome].strip())
        for dep in a.dependencias:
            if linha.get(dep['campo']) != dep['valor']:
                continue
            if dep['tipo'] == 'obrigatorio_quando' and ausente:
                erros.append(f'linha {i}: {a.nome}: obrigatório quando {dep["campo"]} é {dep["valor"]}')
            if dep['tipo'] == 'valores_permitidos_quando' and not ausente and linha.get(a.nome) not in dep['valores_permitidos']:
                erros.append(f'linha {i}: {a.nome}: valor fora do permitido quando {dep["campo"]} é {dep["valor"]}')
    return erros
