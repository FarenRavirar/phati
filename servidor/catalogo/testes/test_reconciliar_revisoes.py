"""Comando `reconciliar_revisoes` (spec 015, T1.3; A17, A36): versão da pilha antiga vira item uma vez só."""

import uuid
from io import StringIO

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connections
from django.utils import timezone

from catalogo.models import Camada, CamadaEsperada, Estudo, ItemRevisao, RevisaoEstudo, Tema, VersaoCamada

pytestmark = pytest.mark.django_db


def _legado(cenario, pessoa, nome='Camada legada', numero=1, coluna_no=None, camada=None):
    tema = cenario.tema if hasattr(cenario, 'tema') else Tema.objects.create(empresa=cenario.x, nome='Solo legado')
    cenario.tema = tema
    estudo = getattr(cenario, 'estudo', None) or Estudo.objects.create(
        empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo legado')
    cenario.estudo = estudo
    camada = camada or Camada.objects.create(estudo=estudo, empresa=cenario.x, fazenda=cenario.f1, nome=nome, coluna_no=coluna_no)
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=numero, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='a' * 64, caminho_original='originais/x.bin', enviada_por=pessoa,
    )
    return camada, versao


def _rodar(plataforma):
    call_command('reconciliar_revisoes', operador=plataforma.pk, stdout=StringIO())


def test_sem_operador_recusa(cenario):
    with pytest.raises(CommandError):
        call_command('reconciliar_revisoes', stdout=StringIO())


def test_operador_que_nao_e_administrador_da_plataforma_recusa(cenario, fabrica_pessoa):
    pessoa = fabrica_pessoa('Operador comum')
    with pytest.raises(CommandError, match='Administrador da plataforma'):
        call_command('reconciliar_revisoes', operador=pessoa.pk, stdout=StringIO())


def test_cria_revisao_em_analise_com_item_e_revisao_de_entrada(cenario, plataforma):
    _camada, versao = _legado(cenario, plataforma, coluna_no='no')
    _rodar(plataforma)
    revisao = RevisaoEstudo.objects.get(estudo=cenario.estudo)
    assert revisao.estado == 'em_analise'
    assert revisao.numero == 1
    assert revisao.criada_por_id == plataforma.pk
    item = ItemRevisao.objects.get(revisao=revisao)
    assert item.versao_id == versao.pk
    assert item.coluna_no == 'no'
    assert item.limite is False
    versao.refresh_from_db()
    assert versao.revisao_de_entrada_id == revisao.pk


def test_coluna_no_so_com_espaco_vira_vazia_no_item(cenario, plataforma):
    # A camada legada não tinha CHECK; a carga da 0007 e o comando normalizam igual para não violar item_coluna_no_nao_vazia.
    _legado(cenario, plataforma, coluna_no='   ')
    _rodar(plataforma)
    item = ItemRevisao.objects.get(revisao__estudo=cenario.estudo)
    assert item.coluna_no == ''


def test_rodar_duas_vezes_nao_duplica(cenario, plataforma):
    _legado(cenario, plataforma)
    _rodar(plataforma)
    antes = (RevisaoEstudo.objects.count(), ItemRevisao.objects.count())
    _rodar(plataforma)
    assert (RevisaoEstudo.objects.count(), ItemRevisao.objects.count()) == antes == (1, 1)


def test_versao_da_pilha_antiga_depois_da_migracao_aparece_ao_rodar(cenario, plataforma):
    camada, primeira = _legado(cenario, plataforma)
    _rodar(plataforma)
    segunda = VersaoCamada.objects.create(
        camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=2, sistema_original='EPSG:4674',
        origem='Levantamento sintético novo', hash_original='b' * 64, caminho_original='originais/y.bin', enviada_por=plataforma,
    )
    _rodar(plataforma)
    item = ItemRevisao.objects.get(revisao__estudo=cenario.estudo)
    assert item.versao_id == segunda.pk
    segunda.refresh_from_db()
    assert segunda.revisao_de_entrada_id == item.revisao_id
    primeira.refresh_from_db()
    assert primeira.revisao_de_entrada_id == item.revisao_id


def test_item_retirado_ou_versao_trocada_nao_volta(cenario, plataforma):
    camada, versao = _legado(cenario, plataforma)
    _rodar(plataforma)
    revisao = RevisaoEstudo.objects.get(estudo=cenario.estudo)
    ItemRevisao.objects.filter(revisao=revisao).delete()  # retirada feita pela pessoa na revisão
    nova = VersaoCamada.objects.create(
        camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=2, sistema_original='EPSG:4674',
        origem='Reenvio sintético', hash_original='c' * 64, caminho_original='originais/z.bin', enviada_por=plataforma,
        revisao_de_entrada=revisao, estudo=cenario.estudo,
    )
    ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=nova, estudo=cenario.estudo,
                               empresa=cenario.x, fazenda=cenario.f1)
    _rodar(plataforma)
    assert list(ItemRevisao.objects.filter(revisao=revisao).values_list('versao_id', flat=True)) == [nova.pk]


def test_versao_mais_antiga_nao_substitui_a_do_item(cenario, plataforma):
    camada, nova = _legado(cenario, plataforma, numero=2)
    _rodar(plataforma)
    revisao = RevisaoEstudo.objects.get(estudo=cenario.estudo)
    antiga = VersaoCamada.objects.create(
        camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=1, sistema_original='EPSG:4674',
        origem='Versão antiga', hash_original='d' * 64, caminho_original='originais/w.bin', enviada_por=plataforma,
    )
    _rodar(plataforma)
    assert ItemRevisao.objects.get(revisao=revisao).versao_id == nova.pk
    antiga.refresh_from_db()
    assert antiga.revisao_de_entrada_id == revisao.pk  # recebeu entrada sem voltar a item


def test_estudo_arquivado_e_reconciliado_do_mesmo_jeito(cenario, plataforma):
    cenario.estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=Tema.objects.create(empresa=cenario.x, nome='Solo arquivado'), nome='Estudo arquivado')
    cenario.tema = cenario.estudo.tema
    _legado(cenario, plataforma)
    Estudo.objects.filter(pk=cenario.estudo.pk).update(arquivada_em=timezone.now(), arquivada_por=plataforma, arquivamento=uuid.uuid4())
    _rodar(plataforma)
    assert RevisaoEstudo.objects.filter(estudo=cenario.estudo, estado='em_analise').exists()


def test_duas_camadas_legadas_na_mesma_camada_esperada_ficam_na_revisao(cenario, plataforma):
    # Duas camadas disputando a mesma camada esperada: as duas viram item; uma mantém o vínculo e a outra fica None
    # (a ordem não é garantida, então o teste não fixa qual). A unique parcial (revisao, camada_esperada) não barra.
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo duplicado')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo duplicado')
    esperada = CamadaEsperada.objects.create(
        tema=tema, empresa=cenario.x, sigla='DUP', nome='Esperada duplicada', geometrias=['poligono'],
        obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1,
    )
    for numero, nome in enumerate(('Camada A', 'Camada B'), start=1):
        camada = Camada.objects.create(
            estudo=estudo, empresa=cenario.x, fazenda=cenario.f1, nome=nome, camada_esperada=esperada,
        )
        VersaoCamada.objects.create(
            camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=1, sistema_original='EPSG:4674',
            origem='Levantamento sintético', hash_original=f'{numero}' * 64, caminho_original=f'originais/{numero}.bin',
            enviada_por=plataforma,
        )
    _rodar(plataforma)
    itens = list(ItemRevisao.objects.filter(revisao__estudo=estudo))
    assert len(itens) == 2
    assert {item.camada_esperada_id for item in itens} == {None, esperada.pk}


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_roda_como_papel_app_sem_erro_de_privilegio(catalogo_da_corrida, cenario, plataforma):
    _legado(cenario, plataforma)  # dado preparado pelo dono, como no banco de produção
    original = connections['default']
    connections['default'] = connections['app']
    try:
        _rodar(plataforma)
    finally:
        connections['default'] = original
    revisao = RevisaoEstudo.objects.get(estudo=cenario.estudo)
    assert ItemRevisao.objects.filter(revisao=revisao).count() == 1
