"""Publicação de um envio em análise (008 T3.1, T3.1b; R4, R7, R9, R12, R13, R14, R15; D119).

`publicar_envio` roda numa transação só (`com_permissao`). Ordem: envio travado, permissão e expiração (depois da trava),
estudo travado, original relido com hash, ingestão de novo, metadados, sistema de referência, nós (travados), divisão,
camada e versão, atributos, feições, auditoria e, por último, a linha do envio sai. O original não é apagado: vira
`caminho_original` da versão (R15).

Trava (R13): `select_for_update` no envio (publicar o mesmo envio duas vezes; e a limpeza de vencidos pula o envio travado),
no estudo (dois envios da mesma camada, ou a criação de camada nova com o mesmo nome, não calculam o mesmo número) e nos nós
escolhidos ou lidos (arquivamento concorrente não passa). A camada esperada é lida sem trava: `FOR UPDATE` exigiria a política
de UPDATE, que só o escopo de empresa tem; arquivamento concorrente cai no estado "camada de item arquivado" do checklist da
spec 014. Ordem fixa: envio, estudo, camada esperada (leitura), nós por pk, para não haver impasse.
Doc: Django 6.1, `QuerySet.select_for_update()`; PostgreSQL 18, "Explicit Locking" (linha travada até o COMMIT).
Uma divisão por fazenda é garantida pelo índice único parcial (`camada_divisao_unica_por_fazenda`), que cobre a corrida
entre estudos diferentes da mesma fazenda que a trava do estudo não serializa.

Divisão (D119): a camada marcada com `coluna_no` é a divisão da fazenda; cada feição dela liga-se ao nó pelo nome da
coluna (`SubArea.nome`). A sugestão de nó de outras publicações usa a versão mais recente da divisão.
"""

import json
import tempfile
from collections import defaultdict
from pathlib import Path
from typing import NamedTuple

from django.db.models import Max
from django.utils import timezone

from catalogo import original
from catalogo import regras as motor
from catalogo import revisao as modulo_revisao
from catalogo.atributos import nomes_lidos
from catalogo.envios import ACAO
from catalogo.esquema import RecusaEsquema, conferir_valores, esquema_atual, mapear_linhas
from catalogo.ingestao import ingerir_envio
from catalogo.metadados import atributos_da_previa, montar_previa
from catalogo.models import (ESTADO_EM_ANALISE, AtributoEsperado, AtributoVersao, Camada, EnvioCamada, Estudo, Feicao, ItemRevisao,
                             VersaoCamada)
from catalogo.no_sugerido import SugestaoNo, area_somada, contornos_da_divisao, nos_da_fazenda, sugerir_no
from catalogo.revisao import (AUSENTE, RecusaRevisao, _marcas_da_publicacao, aceitar_erros_graves_da_publicacao,
                              abrir_em_analise, acrescentar_item, camada_esperada_de_trabalho, revisao_em_analise,
                              validar_camada_esperada)
from comum.auditoria import auditar
from projeto.ficha import CAMPOS, SEM_INFORMACAO
from permissao.pode import com_permissao, escopo_arquivado, esquecer, pode
from territorio.models import SubArea


class EnvioNaoEncontrado(Exception):
    """Inexistente, de outra empresa ou fazenda, ou sem `publicar_camada` ali: a mesma resposta (R11)."""


class RecusaPublicacao(Exception):
    """Recusa de regra da publicação. `erros` tem uma linha por problema, para a tela."""

    def __init__(self, erros):
        super().__init__('; '.join(erros))
        self.erros = list(erros)


def _envio_da_confirmacao(pessoa, envio_id):
    """Envio travado e visível a `pessoa`. Inexistente e sem permissão viram a mesma exceção (R11).

    A permissão é relida depois da trava: `com_permissao` já carregou a memória de permissão antes da espera, e uma
    revogação enquanto a publicação esperava não pode passar (CodeRabbit, PR #69)."""
    envio = EnvioCamada.objects.select_for_update().filter(pk=envio_id).first()
    esquecer(pessoa)
    if envio is None or not pode(pessoa, ACAO, envio.fazenda):
        raise EnvioNaoEncontrado()
    return envio


def _estudo_da_fazenda(envio, estudo_id):
    """Estudo existente e travado, da mesma fazenda do envio. Tema e estudo não são criados aqui (D119)."""
    estudo = Estudo.objects.select_for_update().filter(pk=estudo_id, fazenda_id=envio.fazenda_id).first()
    if estudo is None:
        raise RecusaPublicacao(['estudo não encontrado nesta fazenda'])
    if estudo.arquivada_em is not None:
        raise RecusaPublicacao(['estudo arquivado'])
    return estudo


def _original_conferido(envio):
    try:
        return original.ler(envio.arquivo_temporario, envio.hash_original)
    except original.OriginalInvalido:
        raise RecusaPublicacao(['original não confere com o hash guardado no envio']) from None


def _ingerir_original(envio):
    """Prévia do original guardado: relê com hash e ingere de novo (a ingestão não guarda estado)."""
    dados = _original_conferido(envio)
    with tempfile.TemporaryDirectory() as pasta:
        copia = Path(pasta) / 'envio.bin'
        copia.write_bytes(dados)
        return ingerir_envio(copia)


def _nos_escolhidos(envio, nos, feicoes):
    """Nó de cada feição (R7). `None` é a própria fazenda: vale com ou sem nós na fazenda, e a publicação não exige escolha
    (decisão do mantenedor). Nó escolhido precisa ser ativo e da fazenda; lista com tamanho errado é recusada.

    Os nós escolhidos são travados (ordem por pk) e revalidados aqui: arquivamento concorrente espera a publicação (R13)."""
    if len(nos) != len(feicoes):
        raise RecusaPublicacao(['escolha de nó não confere com a quantidade de feições'])
    # Empate entre dois nós (R7; spec 008:55): sem sugestão automática, então a pessoa escolhe. Recalculado aqui, não do cliente.
    sugestoes = _sugestoes(envio, feicoes, contornos_da_divisao(envio.fazenda))
    if any(sugestao.motivo == 'empate' and escolha is None for sugestao, escolha in zip(sugestoes, nos)):
        raise RecusaPublicacao(['feição em empate entre dois nós: escolha o nó'])
    ativos = set(nos_da_fazenda(envio.fazenda))
    escolhidos = set(nos) - {None}
    if not ativos:
        if escolhidos:
            raise RecusaPublicacao(['a fazenda não tem nós, mas uma feição recebeu nó'])
        return
    if not escolhidos <= ativos:
        raise RecusaPublicacao(['nó inexistente, arquivado ou de outra fazenda'])
    for no in SubArea.objects.select_for_update().filter(pk__in=escolhidos).order_by('pk'):
        if escopo_arquivado(no):
            raise RecusaPublicacao(['nó arquivado, ou com ancestral arquivado'])


def _nos_pelo_nome(envio, coluna, atributos, feicoes):
    """Nó de cada feição pelo nome na coluna da divisão (D119). Recusa coluna ausente, nome repetido na fazenda, nome sem
    correspondente ou valor vazio. A mensagem não repete o valor do arquivo (texto hostil, R21)."""
    if coluna not in atributos:
        raise RecusaPublicacao(['coluna do nó não existe no arquivo'])
    por_nome = defaultdict(list)
    nos_ativos = SubArea.objects.select_for_update().filter(
        fazenda_id=envio.fazenda_id, arquivada_em__isnull=True).order_by('pk').values_list('id', 'nome')
    for id_no, nome in nos_ativos:
        por_nome[nome].append(id_no)
    if any(len(ids) > 1 for ids in por_nome.values()):
        raise RecusaPublicacao(['nome de nó repetido na fazenda: a divisão não pode ser marcada'])
    ids = []
    for indice, feicao in enumerate(feicoes, start=1):
        valor = feicao.valores.get(coluna)
        candidatos = por_nome.get(valor.strip()) if isinstance(valor, str) else None
        if not candidatos:
            raise RecusaPublicacao([f'feição {indice}: nome do nó sem correspondente na fazenda'])
        ids.append(candidatos[0])
    return ids


def _sugestoes(envio, feicoes, contornos):
    """Sugestão completa de cada feição (motivo e área por nó), recalculada aqui e não confiada ao cliente (R7).
    Sem divisão, toda feição fica sem sugestão."""
    if not contornos:
        return [SugestaoNo(None, 'sem_divisao', {}) for _ in feicoes]
    ativos = set(nos_da_fazenda(envio.fazenda))
    nos = [(id_no, geometria) for id_no, geometria in contornos.items() if id_no in ativos]
    return [sugerir_no(feicao.geometria, nos) for feicao in feicoes]


def _sugeridos(envio, feicoes, contornos):
    """Nó sugerido (id) de cada feição: a parte da publicação que não precisa do motivo."""
    return [sugestao.sub_area_id for sugestao in _sugestoes(envio, feicoes, contornos)]


def _proximo_numero(camada):
    """Número seguinte da camada. Chamado só com o estudo travado: sem a trava, dois envios pegam o mesmo máximo."""
    maximo = VersaoCamada.objects.filter(camada=camada).aggregate(maximo=Max('numero'))['maximo']
    return (maximo or 0) + 1


def _camada_da_publicacao(estudo, camada_id, nome):
    if camada_id is None:
        if Camada.objects.filter(estudo=estudo, nome=nome).exists():
            raise RecusaPublicacao(['já existe camada com este nome neste estudo'])
        return Camada.objects.create(estudo=estudo, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, nome=nome)
    camada = Camada.objects.filter(pk=camada_id, estudo=estudo).first()
    if camada is None:
        raise RecusaPublicacao(['camada não encontrada neste estudo'])
    if camada.nome != nome:
        raise RecusaPublicacao(['nome do arquivo diferente do nome da camada'])
    return camada


def _camada_esperada_efetiva(camada, estudo, camada_esperada_id, pessoa):
    """Id efetivo: informado, ou o do item de trabalho quando omitido; sem item, a reserva `Camada.camada_esperada` (R3)."""
    if camada_esperada_id is not AUSENTE:
        return camada_esperada_id
    esperada = camada_esperada_de_trabalho(camada, estudo, pessoa)
    return esperada.pk if esperada is not None else None


def _conferir_previa(previa, completa, ocultos, sistema_confirmado):
    """Regras da prévia contra a entrada. Devolve os nomes de atributo do arquivo.

    O tema do arquivo não é mais conferido com o do estudo (spec 014, R8): o tipo vem do estudo escolhido e a camada
    esperada, quando informada, é conferida em `_camada_esperada_da_publicacao`."""
    if previa.transformacao != 'nenhuma' and not sistema_confirmado:
        raise RecusaPublicacao([f'sistema de referência {previa.sistema} exige confirmação antes de publicar'])
    atributos = {a.nome for a in completa.atributos}
    if set(ocultos) - atributos:
        raise RecusaPublicacao(['atributo a ocultar não existe no arquivo'])
    return atributos


def _nos_da_publicacao(envio, previa, atributos, nos, coluna_no):
    """Nó de cada feição: pelo nome na coluna da divisão (D119), ou o escolhido pelo Administrador (R7)."""
    if coluna_no is None:
        _nos_escolhidos(envio, nos, previa.feicoes)
        return nos
    if previa.tipo != 'poligono':  # contorno de área (D119): divisão de ponto ou linha não tem onde ser sugerida
        raise RecusaPublicacao([f'a divisão da fazenda precisa de polígonos, não de {previa.tipo}'])
    nos_da_coluna = _nos_pelo_nome(envio, coluna_no, atributos, previa.feicoes)
    if nos and list(nos) != nos_da_coluna:
        raise RecusaPublicacao(['nó escolhido diverge do nome na coluna marcada'])
    return nos_da_coluna


def _conferir_esquema(camada_esperada, esquema, previa):
    """Valores da prévia contra o esquema da camada (spec 017, T1.7). A conferência usa o nome do atributo do mapeamento
    confirmado (R5); a persistência grava os valores com o nome original da coluna, sem mudança. Sem esquema, nada a
    conferir. Erro sem valor (C7)."""
    if esquema is None:
        return
    try:
        linhas = mapear_linhas(camada_esperada, esquema, [f.valores for f in previa.feicoes])
    except RecusaEsquema as recusa:
        raise RecusaPublicacao(recusa.erros) from recusa
    erros = conferir_valores(list(AtributoEsperado.objects.filter(esquema=esquema)), linhas)
    if erros:
        raise RecusaPublicacao(erros)


def _gravar_versao(pessoa, envio, camada, previa, completa, ocultos, nos, revisao, esquema=None):
    """Versão "em análise" com atributos e feições. Chamado com o estudo travado (o número depende disso).
    Com esquema, a versão guarda `esquema_id` e cada atributo o seu `esquema_atributo_id` (T1.6a); a restrição não é
    copiada: vem da marca por camada e nome (C3)."""
    m = completa.metadados
    numero = _proximo_numero(camada)
    versao = VersaoCamada.objects.create(
        camada=camada, empresa_id=envio.empresa_id, fazenda_id=envio.fazenda_id, numero=numero,
        estado=ESTADO_EM_ANALISE, sistema_original=f'{previa.sistema}; {previa.origem_sistema}',
        origem=m.obrigatorios['origem'], hash_original=envio.hash_original,
        caminho_original=envio.arquivo_temporario, enviada_por=pessoa, estudo=camada.estudo,
        revisao_de_entrada=revisao, esquema=esquema, **m.opcionais,
    )
    esperados = {a.nome: a for a in AtributoEsperado.objects.filter(esquema=esquema)} if esquema is not None else {}
    AtributoVersao.objects.bulk_create([
        AtributoVersao(versao=versao, empresa_id=envio.empresa_id, fazenda_id=envio.fazenda_id,
                       nome=a.nome, visivel=a.nome not in ocultos,
                       **_campos_do_esquema(esperados.get(a.nome)))
        for a in completa.atributos
    ])
    Feicao.objects.bulk_create([
        Feicao(versao=versao, empresa_id=envio.empresa_id, fazenda_id=envio.fazenda_id,
               geometria=f.geometria, valores=f.valores, sub_area_id=no)
        for f, no in zip(previa.feicoes, nos)
    ])
    return versao


def _campos_do_esquema(esperado):
    """Tipo, obrigatoriedade e estimativa do atributo esperado; sem esperado, nulo ou falso (ausente não vira zero)."""
    if esperado is None:
        return {}
    return {'tipo': esperado.tipo, 'obrigatorio': esperado.obrigatoriedade == 'obrigatoria',
            'derivado': esperado.derivado, 'esquema_atributo': esperado}


def _linha_do_erro_grave(resultado, motivos):
    """Linha de erro grave da recusa. É a mesma que a tela recebe e devolve em `erros_vistos` (R10)."""
    return f'regra {resultado.regra.codigo}: erro grave não atendido ({motivos[resultado.pk]})'


def _conferir_erros_graves(pessoa, revisao, justificativa=AUSENTE, chave_excecao=None, erros_vistos=()):
    """Erro grave não atendido na revisão, com esta publicação dentro, recusa a publicação (R7, T2.8). A execução é
    gravada na mesma transação: a recusa desfaz também o registro dela. Sem `justificativa`, recusa. Com ela, só a base
    administrador aceita: a exceção fica ligada aos resultados desta execução (decisão do mantenedor, R10), e a
    recusa de quem não pode vira a mesma lista de erros (`RecusaRevisao`, convertida pelo chamador).
    Com `justificativa`, a exceção só vale sobre as linhas que a tela viu (`erros_vistos`, a lista da recusa anterior):
    erro que o próprio envio acrescenta e a tela não mostrou recusa de novo. O hash visto não basta: ele confere a entrada
    antes da inclusão, e a execução desta transação inclui o envio (achado CodeRabbit Major, ~L352)."""
    execucao = motor.execucao_vigente(pessoa, revisao)
    if execucao is None:
        return
    # Achado CodeRabbit 7: leitura de cruzamento incompleta não publica, com ou sem exceção (mesma recusa da vigência).
    if motor.leitura_de_cruzamento_incompleta(execucao):
        raise RecusaPublicacao([motor.MENSAGEM_LEITURA_INCOMPLETA])
    pendentes = motor.erros_graves_pendentes(execucao)
    if not pendentes:
        return
    motivos = motor.motivos_para_quem_le(pessoa, pendentes)  # R34: sem nome de coluna restrita a quem não lê
    linhas = [_linha_do_erro_grave(r, motivos) for r in pendentes]
    if justificativa is AUSENTE:
        raise RecusaPublicacao(linhas)
    novas = [linha for linha in linhas if linha not in erros_vistos]
    if novas:
        raise RecusaPublicacao(['erro grave não visto na tela: recarregue a página e confira a lista'] + novas)
    aceitar_erros_graves_da_publicacao(pessoa, revisao, pendentes, justificativa, chave_excecao)


def _auditar(pessoa, envio, versao, camada, previa, ocultos, nos, sugeridos):
    numero = versao.numero
    auditar('camada_publicada', pessoa, versao, envio.empresa_id, {'nome_camada': camada.nome, 'versao': numero})
    if previa.transformacao != 'nenhuma':
        auditar('sistema_confirmado', pessoa, versao, envio.empresa_id,
                {'camada': camada.pk, 'versao': numero, 'sistema': previa.sistema})
    for nome in sorted(set(ocultos)):
        auditar('atributo_ocultado', pessoa, versao, envio.empresa_id,
                {'nome_atributo': nome, 'versao': numero, 'camada': camada.pk})
    trocados = sum(1 for escolhido, sugerido in zip(nos, sugeridos) if sugerido is not None and escolhido != sugerido)
    if trocados:  # R14 pede o evento de troca de nó, não um por feição: uma linha por publicação, com a contagem
        auditar('no_trocado', pessoa, versao, envio.empresa_id, {'camada': camada.pk, 'versao': numero, 'quantidade': trocados})


class AlvoDaPublicacao(NamedTuple):
    """Camada da publicação e camada esperada escolhida. Agrupadas para `publicar_envio` ficar no teto de 13 parâmetros
    (SonarCloud S107). `camada_id` nulo publica numa camada nova; `camada_esperada_id` ausente vem do item de trabalho."""

    camada_id: int | None = None
    camada_esperada_id: object = AUSENTE


class ExcecaoDaPublicacao(NamedTuple):
    """Exceção de erro grave na publicação: justificativa, hash das regras que a tela mostrou, chave de envio e as linhas de
    erro grave que a tela recebeu (`erros_vistos`; vazio = a tela não viu nenhuma). Agrupadas pelo mesmo motivo de
    `AlvoDaPublicacao`."""

    justificativa: object = AUSENTE
    entrada_hash_vista: object = AUSENTE
    chave: object = None
    erros_vistos: tuple = ()


def _conferir_hash_visto(pessoa, revisao, excecao):
    """Com revisão em análise já existente (ALTO-2; achado CodeRabbit 3): exceção exige o hash visto, e ele tem de bater com as
    regras atuais. Sem revisão antes da publicação, não há hash: o hash inclui o pk da revisão, e a recusa desfaz a revisão
    criada nesta transação, então a próxima tentativa teria outro pk. Nesse caso `erros_vistos` é a prova (fail-closed)."""
    hash_visto = excecao.entrada_hash_vista
    if excecao.justificativa is not AUSENTE and hash_visto is AUSENTE:
        raise RecusaRevisao(['recarregue a página: a exceção precisa das regras que a tela mostrou'], codigo='execucao')
    if hash_visto is not AUSENTE and hash_visto != motor.hash_da_entrada_atual(pessoa, revisao):
        raise RecusaRevisao(['as regras mudaram desde a execução vista: recarregue a página'], codigo='execucao')


def publicar_envio(pessoa, envio_id, *, estudo_id, metadados, alvo=AlvoDaPublicacao(), ocultos=(), nos=(),
                   coluna_no=AUSENTE, limite=AUSENTE, coluna_cultura=AUSENTE, sistema_confirmado=False, agora=None,
                   excecao=ExcecaoDaPublicacao()):
    """Publica o envio como versão "em análise", na revisão de trabalho (R2, R3, R15). Recusa desfaz tudo, inclusive a
    revisão aberta nesta transação.

    `nos`: um id de nó (ou None) por feição, na ordem da prévia. `coluna_no`, `limite` e `coluna_cultura` seguem a regra
    de `_marcas_da_publicacao`: ausente herda o item anterior da camada, nulo/falso remove, texto/verdadeiro define.
    `alvo.camada_esperada_id` omitido vem do item de trabalho (em análise, senão vigente); sem item, da reserva
    `Camada.camada_esperada`. Um id troca para ele, com a mesma conferência (existe, não arquivada, tema e geometria).
    `ocultos`: nomes de coluna a ocultar (R9). `sistema_confirmado`: obrigatório fora de SIRGAS 2000 (R4).
    `agora` (opcional) é tomado depois da trava: a espera pela trava conta para a expiração (R12).
    `excecao`: erro grave sem `excecao.justificativa` recusa; com ela, só a base administrador aceita (R10).
    `excecao.entrada_hash_vista` é o hash das regras que a tela mostrou: se a revisão mudou depois, recusa (ALTO-2). Com
    revisão em análise já existente e `excecao.justificativa`, o hash é obrigatório: ausente recusa antes de gravar a exceção
    (achado CodeRabbit 3). Sem revisão antes da publicação, o hash não existe (ver `_conferir_hash_visto`).
    `excecao.chave` é a chave de envio da exceção: o reenvio não duplica (ver `aceitar_erros_graves_da_publicacao`).
    `excecao.erros_vistos` são as linhas de erro grave da recusa anterior: a exceção só vale sobre elas (fail-closed; vazio
    recusa erro grave do próprio envio, que a tela não mostrou).
    """
    with com_permissao(pessoa, ACAO):
        envio = _envio_da_confirmacao(pessoa, envio_id)
        agora = agora or timezone.now()
        if envio.expira_em <= agora:
            raise RecusaPublicacao(['envio expirado: envie o arquivo de novo'])
        estudo = _estudo_da_fazenda(envio, estudo_id)
        previa = _ingerir_original(envio)
        completa = montar_previa(previa, metadados)
        atributos = _conferir_previa(previa, completa, ocultos, sistema_confirmado)
        camada = _camada_da_publicacao(estudo, alvo.camada_id, completa.metadados.obrigatorios['nome'])
        try:
            existente = revisao_em_analise(estudo)
            revisao = existente or abrir_em_analise(estudo, pessoa)
            # Trava da empresa antes de qualquer leitura de cruzamento (hash e execução abaixo lêem outras matrículas): a mesma
            # de `tornar_vigente`, não outra. Sem ela, uma publicação com exceção passaria sem ver a aprovação concorrente.
            modulo_revisao._serializar_aprovacoes_da_empresa(envio.empresa_id)
            if existente is not None:
                _conferir_hash_visto(pessoa, revisao, excecao)
            item_anterior = ItemRevisao.objects.filter(revisao=revisao, camada=camada).first()
            esperada_id = _camada_esperada_efetiva(camada, estudo, alvo.camada_esperada_id, pessoa)
            camada_esperada = validar_camada_esperada(esperada_id, envio.empresa_id, estudo, previa.tipo)
            esquema = esquema_atual(camada_esperada) if camada_esperada is not None else None
            _conferir_esquema(camada_esperada, esquema, previa)  # spec 017, T1.7: valor fora do esquema recusa antes de gravar
            # Uma camada esperada já ligada a outra camada da revisão: publicar como nova versão da existente (R3, A28).
            if camada_esperada is not None and ItemRevisao.objects.filter(
                    revisao=revisao, camada_esperada=camada_esperada).exclude(camada=camada).exists():
                raise RecusaRevisao(['já existe camada desta camada esperada neste estudo: publique como nova versão da camada existente'])
            marcas = _marcas_da_publicacao(
                coluna_no=coluna_no, limite=limite, coluna_cultura=coluna_cultura, item_anterior=item_anterior,
                atributos=atributos, ocultos=set(ocultos), tipo=previa.tipo, revisao=revisao, camada=camada,
            )
            coluna_efetiva = marcas.coluna_no or None
            nos = _nos_da_publicacao(envio, previa, atributos, nos, coluna_efetiva)
            contornos = {} if coluna_efetiva is not None else contornos_da_divisao(envio.fazenda)
            sugeridos = _sugeridos(envio, previa.feicoes, contornos)
            versao = _gravar_versao(pessoa, envio, camada, previa, completa, ocultos, nos, revisao, esquema)
            acrescentar_item(pessoa, revisao, versao, camada_esperada, marcas=marcas)
            _conferir_erros_graves(pessoa, revisao, excecao.justificativa, excecao.chave, excecao.erros_vistos)  # T2.8
            _auditar(pessoa, envio, versao, camada, previa, ocultos, nos, sugeridos)
        except RecusaRevisao as erro:
            raise RecusaPublicacao(erro.erros) from None
        envio.delete()  # o original fica: é `caminho_original` da versão (R15); só a linha do envio sai
    return versao


def _preenchida(valor):
    """Preenchida: não é ausente, nem string vazia ou só espaço. Zero e falso contam (ausente ≠ zero, R10)."""
    return valor is not None and not (isinstance(valor, str) and not valor.strip())


def _tipo_da_coluna(valores):
    """Tipo pelos valores preenchidos: 'booleano', 'numero' ou 'texto' (mistura também é 'texto'). Sem valor preenchido, None."""
    tipos = {'booleano' if isinstance(v, bool) else 'numero' if isinstance(v, (int, float)) else 'texto'
             for v in valores if _preenchida(v)}
    if not tipos:
        return None
    return tipos.pop() if len(tipos) == 1 else 'texto'


def _colunas_detalhe(previa):
    """Por coluna do arquivo, na ordem dele: nome, tipo derivado e quantidade de valores preenchidos (R24)."""
    detalhe = []
    for nome in previa.campos:
        valores = [feicao.valores.get(nome) for feicao in previa.feicoes]
        detalhe.append({'nome': nome, 'tipo': _tipo_da_coluna(valores), 'preenchidas': sum(_preenchida(v) for v in valores)})
    return detalhe


def ler_previa(envio, pessoa):
    """Prévia de um envio já guardado (R12): relê o original com hash, ingere de novo e sugere nós. Sem valor de atributo:
    colunas (nome, tipo e quantidade preenchida), sistema, transformação, avisos, contagem, área somada (ausente sem polígono) e o
    nó sugerido de cada feição; e nome do arquivo e nome da camada (nulos em envio antigo). Envio vencido é recusado
    (mesma regra de `publicar_envio`: `expira_em <= agora`). 017 R34: coluna restrita que `pessoa` não lê não sai, nem o nome
    (a mesma decisão de `atributos_visiveis`, por nome e lugar, porque o envio ainda não tem versão)."""
    if _vencido(envio):
        raise RecusaPublicacao(['envio vencido'])
    previa = _ingerir_original(envio)
    # Marcas da prévia: a camada esperada do envio e, se o destino já está vinculado, a da camada publicada (união).
    destino = envio.camada.camada_esperada_id if envio.camada_id is not None else None
    vinculos = sorted({envio.camada_esperada_id, destino} - {None})
    lidas = nomes_lidos(pessoa, envio.empresa_id, envio.fazenda_id, vinculos, list(previa.campos))
    sugestoes = _sugestoes(envio, previa.feicoes, contornos_da_divisao(envio.fazenda))
    ativos = SubArea.objects.filter(fazenda=envio.fazenda, arquivada_em__isnull=True).order_by('pk')
    nomes = {no.pk: no.nome for no in ativos}
    # Revisão (R7/R12): feição que cruza dois ou mais nós, empata nas duas maiores áreas, ou fica fora de todos os nós. Fora
    # de todos fica na própria fazenda (nó None), sem escolha obrigatória. O motivo e as áreas vêm do `sugerir_no`, não do JS.
    revisao = [
        {'indice': indice, 'motivo': sugestao.motivo, 'sugerido': sugestao.sub_area_id,
         'areas': [{'no': no, 'nome': nomes.get(no, ''), 'area': area} for no, area in sugestao.areas.items()]}
        for indice, sugestao in enumerate(sugestoes, start=1)
        if len(sugestao.areas) >= 2 or sugestao.motivo in ('empate', 'sem_intersecao', 'abaixo_do_limiar')
    ] if nomes else []
    return {
        'formato': previa.formato, 'tipo': previa.tipo, 'sistema': previa.sistema,
        'origem_sistema': previa.origem_sistema, 'transformacao': previa.transformacao,
        'avisos': list(previa.avisos), 'contagem': previa.contagem,
        'colunas': [nome for nome in previa.campos if nome in lidas],
        'colunas_detalhe': [detalhe for detalhe in _colunas_detalhe(previa) if detalhe['nome'] in lidas],
        'area_somada_m2': area_somada([f.geometria for f in previa.feicoes]),
        'nome_original': envio.nome_original, 'nome_camada': envio.nome_camada,
        'nos_sugeridos': [sugestao.sub_area_id for sugestao in sugestoes],
        'nos_da_fazenda': [{'no': no, 'nome': nome} for no, nome in nomes.items()],
        'revisao': revisao,
    }


COR_DA_PREVIA = '--cor-camada-provisoria-1'  # nome da variável CSS (camadas.css), não cor: o mapa.js resolve `cor` por getPropertyValue
FICHA_DA_PREVIA = {**dict.fromkeys(CAMPOS, SEM_INFORMACAO), 'camada': 'Prévia do envio (em análise)'}


def _vencido(envio):
    return envio.expira_em <= timezone.now()


def ler_geometria(envio, limite):
    """Geometria do envio para o mapa de teste (008 R12): até `limite` feições em 4326, com o total e a flag de truncado.
    Sem atributo. Envio vencido é o mesmo `EnvioNaoEncontrado` de publicar (a API responde 404)."""
    if _vencido(envio):
        raise EnvioNaoEncontrado()
    feicoes = _ingerir_original(envio).feicoes
    return {
        'type': 'FeatureCollection',  # GeoJSON: a chave é `type`, como o `validarColecao` do mapa.js espera
        'features': [
            # Contrato do `mapa.js` (`validarColecao`): `camada_id`, `cor` e `grupo` strings, e todo campo da ficha string. O envio não tem
            # tema (grupo do painel) ainda: vai "Sem informação". O envio não tem
            # fonte, data, situação nem origem: vai "Sem informação" (ausente, nunca zero), como na ficha das camadas publicadas.
            {'type': 'Feature', 'properties': {**FICHA_DA_PREVIA, 'indice': indice, 'camada_id': str(envio.publico_id), 'cor': COR_DA_PREVIA, 'grupo': SEM_INFORMACAO},
             'geometry': json.loads(feicao.geometria.transform(4326, clone=True).json)}
            for indice, feicao in enumerate(feicoes[:limite], start=1)
        ],
        'total': len(feicoes), 'limite': limite, 'truncado': len(feicoes) > limite,
    }
