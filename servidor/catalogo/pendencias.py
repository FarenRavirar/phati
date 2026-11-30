"""Camadas aguardando publicação (012 T7.2; R25, Q11, Q14): a lista da tela, o contador do menu e, depois, o sino.

Um envio publicado sai da tabela: `publicacao.publicar_envio` apaga a linha do envio (`envio.delete()`) e o original vira
`caminho_original` da versão. Então "não publicado" é "a linha existe". "Não vencido" é `expira_em > agora`, o complemento
exato de `publicacao._vencido` (`expira_em <= agora`).

A checagem de acesso é só `pode()`, uma vez por fazenda, com o arquivamento já lido da lista (sem consulta por fazenda).
Sub-área concedida não passa: `pode()` exige a fazenda inteira ou a empresa, então quem tem só uma sub-área vê zero.
"""

from django.utils import timezone

from catalogo.models import EnvioCamada
from permissao.pode import com_permissao, pode
from territorio.listagem import fazendas_autorizadas

ACAO = 'publicar_camada'  # mesma de `catalogo.envios.ACAO`


def _arquivada(fazenda):
    """Mesma regra de `pode.escopo_arquivado` para uma fazenda (ela ou a empresa arquivada), lida da linha já carregada."""
    return fazenda.arquivada_em is not None or fazenda.empresa.arquivada_em is not None


def fazendas_que_publicam(pessoa):
    """Fazendas não arquivadas em que `pessoa` pode `publicar_camada`. Uma consulta de fazendas e nenhuma por fazenda."""
    return [fazenda for fazenda in fazendas_autorizadas(pessoa) if pode(pessoa, ACAO, fazenda, arquivado=_arquivada(fazenda))]


def _consulta_pendencias(pessoa, agora):
    """Único filtro das pendências (autorização e expiração), usado pela lista e pela contagem. None quando a pessoa não
    publica em fazenda alguma: nesse caso nenhum envio é consultado. A consulta roda dentro de `com_permissao`."""
    fazendas = fazendas_que_publicam(pessoa)
    if not fazendas:
        return None
    return EnvioCamada.objects.filter(fazenda__in=fazendas, expira_em__gt=agora)


def pendencias_da_pessoa(pessoa, agora=None, limite=None):
    """Envios não publicados e não vencidos das fazendas de `fazendas_que_publicam`, de qualquer autor, mais antigos primeiro.

    `limite` corta na própria consulta (LIMIT do banco); None traz tudo. Quem não publica em fazenda alguma recebe lista
    vazia, sem consultar envio. O custo é fixo: não cresce com o número de fazendas.
    """
    consulta = _consulta_pendencias(pessoa, agora or timezone.now())
    if consulta is None:
        return []
    with com_permissao(pessoa, ACAO):
        pendentes = consulta.select_related('fazenda', 'criado_por').order_by('criado_em', 'pk')
        return list(pendentes if limite is None else pendentes[:limite])


def contar_pendencias(pessoa, agora=None):
    """Quantidade de `pendencias_da_pessoa`, sem trazer as linhas (o contador do menu). Mesmo filtro, por `_consulta_pendencias`."""
    consulta = _consulta_pendencias(pessoa, agora or timezone.now())
    if consulta is None:
        return 0
    with com_permissao(pessoa, ACAO):
        return consulta.count()
