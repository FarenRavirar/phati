"""Envio em prévia (008 R12, R13, R15, T2.4): guarda o original, valida pela ingestão e cria a linha `EnvioCamada`.

Quem cria o envio precisa de `publicar_camada` na fazenda, checado por `pode()` no servidor. Recusa na ingestão ou
falha ao gravar a linha apaga o original: sem arquivo nem linha. A prévia guarda o nome interno e o hash; a
confirmação (Fase 3) relê o original guardado e confere o hash, sem reler o arquivo do usuário."""

import re
from datetime import timedelta

from django.core.exceptions import PermissionDenied
from django.db import transaction
from django.utils import timezone

from catalogo import original
from catalogo.alcance import camadas_do_estudo_para_publicar
from catalogo.ingestao import LIMITES_PADRAO, MENSAGEM_TAMANHO, RecusaIngestao, ingerir_envio
from catalogo.metadados import verificar_texto
from catalogo.models import CamadaEsperada, EnvioCamada, Estudo
from catalogo.revisao import camada_esperada_para_link
from permissao.pode import com_permissao, pode

# shortcut: validade inicial da prévia, a confirmar com o mantenedor (prazo de produto, não medido).
VALIDADE_PREVIA = timedelta(hours=24)
ACAO = 'publicar_camada'
LIMITE_NOME_ORIGINAL = 255  # NAME_MAX de Linux e Windows; nome mais longo é cortado, não recusado
LIMITE_NOME_CAMADA = 200  # Camada.nome e Estudo.nome
COMPONENTE_DE_CAMINHO = re.compile(r'[\\/]')
CARACTERE_PROIBIDO = re.compile(r'[\x00-\x1f\x7f<>]')  # controle, nulo e `<>` (texto de HTML); a sanitização é aqui, antes de gravar


def _nome_original(bruto):
    """Só o último componente do nome enviado, sem controle, nulo nem `<>`, cortado no limite. Vazio ou `.`/`..` vira None."""
    if not isinstance(bruto, str):
        return None
    limpo = CARACTERE_PROIBIDO.sub('', COMPONENTE_DE_CAMINHO.split(bruto)[-1]).strip()[:LIMITE_NOME_ORIGINAL].strip()
    return None if limpo in ('', '.', '..') else limpo


def _nome_camada(bruto):
    """Validação de texto de `metadados` (sem nulo, até 200 caracteres). Ausente ou em branco vira None."""
    nome, erro = verificar_texto({'nome_camada': bruto}, 'nome_camada', LIMITE_NOME_CAMADA, False)
    if erro:
        raise RecusaIngestao([erro])
    return nome


def _estudo_da_janela(fazenda, estudo_id):
    """Estudo ativo da fazenda; ausente na fazenda, arquivado ou inexistente recebe a mesma recusa."""
    if estudo_id is None:
        return None
    estudo = Estudo.objects.filter(pk=estudo_id, fazenda=fazenda, arquivada_em__isnull=True).first()
    if estudo is None:
        raise RecusaIngestao(['estudo não encontrado nesta fazenda'])
    return estudo


def _esperada_da_janela(estudo, camada_esperada_id):
    """Camada esperada ativa do tema do estudo (ou None); fora do tema ou inexistente recebe a mesma recusa."""
    if camada_esperada_id is None:
        return None
    esperada = CamadaEsperada.objects.filter(pk=camada_esperada_id, arquivada_em__isnull=True).first()
    if esperada is None or estudo is None or esperada.tema_id != estudo.tema_id:
        raise RecusaIngestao(['camada esperada não encontrada neste estudo'])
    return esperada


def _camada_da_janela(pessoa, fazenda, estudo, esperada, camada_id):
    """Camada publicada visível à pessoa e vinculada à camada esperada; sem vínculo ou fora do alcance, recusa."""
    if camada_id is None:
        return None
    if esperada is None:
        raise RecusaIngestao(['camada do envio exige camada esperada'])
    candidata = camadas_do_estudo_para_publicar(pessoa, estudo).filter(publico_id=camada_id).first()
    if candidata is not None:
        atual = camada_esperada_para_link(candidata, estudo, pessoa)
        if atual is not None and atual.pk == esperada.pk:
            return candidata
    raise RecusaIngestao(['camada não encontrada neste estudo'])


def _contexto_da_janela(pessoa, fazenda, estudo_id, camada_esperada_id, camada_id):
    """Estudo, camada esperada e camada publicada que a janela do estudo passou ao envio (spec 014, R7). Fora da
    fazenda, arquivado ou de outro tema, a recusa é a mesma da publicação; nenhum contexto estranho chega a gravar a
    linha. A camada do link precisa ser do estudo, de quem tem `publicar_camada` (`camadas_do_estudo_para_publicar`) e vinculada à
    camada esperada: o vínculo vem do item da revisão de trabalho (`camada_esperada_para_link`), com a reserva
    `Camada.camada_esperada` só quando não há revisão de trabalho; camada retirada não volta pela reserva (spec 015,
    R3/A41). O valor inválido ou de outra empresa recebe a mesma recusa,
    sem vazar o nome. `camada_id` sem `camada_esperada_id` não tem vínculo a conferir e é recusado: o link do checklist
    só traz a camada junto da esperada (R7)."""
    estudo = _estudo_da_janela(fazenda, estudo_id)
    esperada = _esperada_da_janela(estudo, camada_esperada_id)
    camada = _camada_da_janela(pessoa, fazenda, estudo, esperada, camada_id)
    return estudo, esperada, camada


def criar_envio(pessoa, fazenda, dados, agora=None, *, nome_original=None, nome_camada=None, estudo_id=None, camada_esperada_id=None,
                camada_id=None):
    """Cria a prévia. Recusa (ingestão, permissão ou banco) não deixa arquivo nem linha.

    `nome_original` e `nome_camada` são opcionais (envio sem eles fica com NULL). São validados antes de gravar o
    original, então recusa deles também não deixa arquivo. O antigo campo `tipo` saiu do envio (spec 014, R7): o tipo
    vem do estudo escolhido. `estudo_id`, `camada_esperada_id` e `camada_id` vêm da janela do estudo (R7) e são
    conferidos antes de gravar; nulos são o envio solto."""
    agora = agora or timezone.now()
    nome = None
    try:
        with com_permissao(pessoa, ACAO):  # a saída do contexto também pode falhar: a limpeza cobre o bloco inteiro
            if not pode(pessoa, ACAO, fazenda):
                raise PermissionDenied
            if len(dados) > LIMITES_PADRAO.tamanho_bytes:  # antes de gravar: mesma recusa de ingerir_envio
                raise RecusaIngestao([MENSAGEM_TAMANHO])
            estudo, camada_esperada, camada = _contexto_da_janela(pessoa, fazenda, estudo_id, camada_esperada_id, camada_id)
            campos = {'nome_original': _nome_original(nome_original), 'nome_camada': _nome_camada(nome_camada),
                      'estudo': estudo, 'camada_esperada': camada_esperada, 'camada': camada}
            nome, digest = original.gravar(dados)
            ingerir_envio(original.caminho_interno(nome))  # valida; o original fica se passar
            with transaction.atomic():
                envio = EnvioCamada.objects.create(
                    criado_por=pessoa, empresa=fazenda.empresa, fazenda=fazenda, arquivo_temporario=nome,
                    hash_original=digest, expira_em=agora + VALIDADE_PREVIA, **campos,
                )
    except BaseException:
        if nome is not None:
            original.remover(nome)
        raise
    return envio


def _remover_vencido(pk, agora):
    """Apaga o original e a linha vencidos na mesma transação. Devolve False se a linha não foi removida.

    Mesmo protocolo da publicação: a linha é travada com `skip_locked`. Publicação em curso segura a trava, então a
    limpeza pula e o original fica (quem publica já o tem como `caminho_original`). Quem trava depois da limpeza não
    acha a linha e recebe EnvioNaoEncontrado. Nunca há versão sem original: a publicação só lê linha vigente, e a
    vencida é recusada antes de ler o arquivo. Falha ao apagar o arquivo desfaz a transação: a linha volta e a próxima
    limpeza tenta de novo (achado Greptile, P2: antes a linha saía e o arquivo ficava órfão)."""
    with transaction.atomic():
        envio = EnvioCamada.objects.select_for_update(skip_locked=True).filter(pk=pk, expira_em__lte=agora).first()
        if envio is None:  # travada por publicação, já removida ou não vencida
            return False
        try:
            original.caminho_interno(envio.arquivo_temporario)
        except original.OriginalInvalido:
            return False
        original.remover(envio.arquivo_temporario)  # antes da linha: se falhar, a transação desfaz e a linha fica
        envio.delete()
    return True


def limpar_expirados(pessoa, agora=None):
    """Apaga os envios vencidos e os originais deles, só dentro de CAMADAS_DIR. Devolve (removidos, ignorados).

    Vê só o que a RLS deixa à pessoa: para a limpeza da plataforma, o operador é o Administrador da plataforma.
    Ignorado = nome interno inválido (a linha fica) ou envio travado por publicação em curso (a limpeza pula)."""
    agora = agora or timezone.now()
    removidos = ignorados = 0
    with com_permissao(pessoa, ACAO):
        pks = list(EnvioCamada.objects.filter(expira_em__lte=agora).values_list('pk', flat=True))
        for pk in pks:
            if _remover_vencido(pk, agora):
                removidos += 1
            else:
                ignorados += 1
    return removidos, ignorados
