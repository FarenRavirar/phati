"""Indicadores do Início (spec 012, R19; Q9, Q18): uma leitura só, usada pela página e, depois, pela API.

Toda leitura parte de `fazendas_autorizadas` (alcance e fazendas arquivadas já filtrados) ou de `pode()`. Ausente não é
zero: área sem dado e data de ortofoto sem envio saem `None`; contagem de coisa que existe (talhões, pendências) sai como
número, zero inclusive. A tela troca `None` por "Sem dados" e "Nenhuma ortofoto enviada" (telas.md, §2).
"""

from dataclasses import dataclass
from datetime import date

from django.db.models import Count

from catalogo.area import areas_das_fazendas
from catalogo.pendencias import contar_pendencias
from pacote import manifesto as contrato
from pacote.models import VersaoPacote
from permissao.pode import com_permissao, escopos_da_acao, pode
from territorio.listagem import NIVEL_TALHAO, _alcance_sub_areas, fazendas_autorizadas
from territorio.models import SubArea


@dataclass(frozen=True)
class Area:
    valor: float | None  # ha; `None` = sem dado. Soma só quando todas as fazendas têm área (parcial mentiria).
    fazendas: int
    fonte: str | None = None  # só quando as áreas somadas têm a mesma fonte e data
    data: date | None = None


@dataclass(frozen=True)
class Talhoes:
    valor: int  # sub-áreas ativas de nível 2 no alcance
    fazendas: int  # quantas dessas fazendas têm talhão


@dataclass(frozen=True)
class UltimaOrtofoto:
    capturada_em: date | None  # `None` = nenhuma ortofoto enviada
    fazenda: str | None  # nome da fazenda da ortofoto (rodapé)


@dataclass(frozen=True)
class Indicadores:
    area: Area
    talhoes: Talhoes
    camadas_pendentes: int  # a mesma contagem do menu (Q18)
    ultima_ortofoto: UltimaOrtofoto


def _area(pessoa, fazendas) -> Area:
    areas = areas_das_fazendas(pessoa, fazendas)
    medidas = [areas[fazenda.pk] for fazenda in fazendas if fazenda.pk in areas]
    valor = sum(medida.valor for medida in medidas) if fazendas and len(medidas) == len(fazendas) else None
    # A fonte e a data só são uma só quando todas as áreas somadas vieram da mesma versão; senão, "Sem informação".
    procedencias = {(medida.fonte, medida.data) for medida in medidas}
    fonte, data = next(iter(procedencias)) if valor is not None and len(procedencias) == 1 else (None, None)
    return Area(valor=valor, fazendas=len(fazendas), fonte=fonte, data=data)


def _talhoes(pessoa, fazendas) -> Talhoes:
    if not fazendas:
        return Talhoes(valor=0, fazendas=0)
    escopos = escopos_da_acao(pessoa, 'ver')
    with com_permissao(pessoa, 'ver'):
        consulta = (
            SubArea.objects.filter(fazenda_id__in=[f.pk for f in fazendas], nivel=NIVEL_TALHAO, arquivada_em__isnull=True)
            .filter(_alcance_sub_areas(escopos, fazendas))
        )
        dados = consulta.aggregate(total=Count('pk'), com_talhao=Count('fazenda_id', distinct=True))
    return Talhoes(valor=dados['total'], fazendas=dados['com_talhao'])


def _ultima_ortofoto(pessoa, fazendas) -> UltimaOrtofoto:
    """Mais recente `capturada_em` entre os pacotes vigentes das fazendas com `ver` na fazenda inteira (mesma regra de
    `pacote/pagina.py`: manifesto válido e com fundo). Empate: a fazenda de maior pk."""
    with com_permissao(pessoa, 'ver'):  # `pode()` consulta arquivamento na RLS: também dentro do bloco (PR 106, achado 2a)
        inteiras = {f.pk: f for f in fazendas if pode(pessoa, 'ver', f)}
        if not inteiras:
            return UltimaOrtofoto(capturada_em=None, fazenda=None)
        versoes = list(VersaoPacote.objects.filter(fazenda_id__in=list(inteiras), vigente=True))
    candidatos = []
    for versao in versoes:
        try:
            arquivos = {a.papel: a for a in contrato.validar(versao.manifesto).arquivos}
        except contrato.ManifestoInvalido:
            continue
        ortofoto = arquivos.get('ortofoto')
        if 'fundo' in arquivos and ortofoto is not None and ortofoto.capturada_em is not None:
            candidatos.append((ortofoto.capturada_em, versao.fazenda_id))
    if not candidatos:
        return UltimaOrtofoto(capturada_em=None, fazenda=None)
    capturada_em, fazenda_id = max(candidatos)
    return UltimaOrtofoto(capturada_em=capturada_em, fazenda=inteiras[fazenda_id].nome)


def indicadores_do_escopo(pessoa, empresa) -> Indicadores | None:
    """Indicadores do Início para `pessoa` na `empresa` escolhida. `None` quando não há empresa (a tela oculta o painel).

    Fazendas: só as que `fazendas_autorizadas` devolve para a empresa (arquivadas ficam de fora). Camadas pendentes: o
    total do menu, sem recorte por empresa (Q18 pede a mesma contagem)."""
    if empresa is None:
        return None
    fazendas = fazendas_autorizadas(pessoa, empresa_id=empresa.pk)
    return Indicadores(
        area=_area(pessoa, fazendas),
        talhoes=_talhoes(pessoa, fazendas),
        camadas_pendentes=contar_pendencias(pessoa),
        ultima_ortofoto=_ultima_ortofoto(pessoa, fazendas),
    )
