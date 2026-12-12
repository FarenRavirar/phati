"""Publicação de envio (008 T3.1; R4, R7, R9, R12, R13, R14, R15): caminho feliz, infeliz, RLS com papel `app`, falha no meio
e duas publicações simultâneas com transações reais. Dado sintético (R17)."""

import itertools
import uuid
import json
import threading
import time
from contextlib import contextmanager
from datetime import timedelta
from types import SimpleNamespace

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.db import connections, transaction
from django.db.models import Sum
from django.utils import timezone

from catalogo import envios, original, publicacao, revisao
from catalogo.models import (AtributoVersao, Camada, CamadaEsperada, EnvioCamada, Estudo, Feicao, ItemRevisao,
                             MarcaAtributo, RevisaoEstudo, Tema, VersaoCamada)
from catalogo.no_sugerido import contornos_da_divisao
from catalogo.publicacao import AlvoDaPublicacao, EnvioNaoEncontrado, RecusaPublicacao, ler_previa, publicar_envio
from catalogo.testes.test_ingestao import geojson, ponto_geojson
from comum.models import EventoAuditoria
from identidade.models import Pessoa
from permissao.models import Concessao
from permissao.pode import com_permissao
from territorio.models import SubArea

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

METADADOS = {'nome': 'Camada sintetica', 'tema': 'Solo', 'origem': 'Levantamento sintetico'}
QUADRADO = [[-48.30, -10.70], [-48.29, -10.70], [-48.29, -10.69], [-48.30, -10.69], [-48.30, -10.70]]


@pytest.fixture
def camadas(settings, tmp_path):
    settings.CAMADAS_DIR = tmp_path / 'camadas'
    settings.CAMADAS_DIR.mkdir()
    return settings.CAMADAS_DIR


@pytest.fixture
def mundo(camadas, catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    """Administrador da empresa X (com `publicar_camada`), estudo na F1, nós G1 > T1 e G2 na F1 (cenario)."""
    m = SimpleNamespace(x=cenario.x, y=cenario.y, f1=cenario.f1, f2=cenario.f2, g1=cenario.g1, t1=cenario.t1, g2=cenario.g2,
                        cargos=cenario.cargos_x)
    m.operador = fabrica_pessoa('Operadora Sintetica')
    conceder_direto(m.operador, cenario.cargos_x['administrador'], cenario.x)
    m.sem_permissao = fabrica_pessoa('Sem Permissao')
    m.tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    m.estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=m.tema, nome='Estudo F1')
    return m


def _pontos():
    """Duas feições: valor 0 e valor ausente (R10), e um atributo de texto que pode ser ocultado (R9)."""
    return geojson([
        {'type': 'Feature', 'properties': {'valor': 0, 'obs': 'sintetico'},
         'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]}},
        {'type': 'Feature', 'properties': {'valor': None, 'obs': None},
         'geometry': {'type': 'Point', 'coordinates': [-48.29, -10.69]}},
    ])


BIG = [[-48.40, -10.80], [-48.20, -10.80], [-48.20, -10.60], [-48.40, -10.60], [-48.40, -10.80]]  # contém QUADRADO
FAR = [[-47.00, -9.00], [-46.90, -9.00], [-46.90, -8.90], [-47.00, -8.90], [-47.00, -9.00]]  # longe de QUADRADO


def _divisao(mapa):
    """Divisão sintética: {nome do nó: anel}. A coluna 'no' traz o nome; a geometria é o contorno do nó (D119)."""
    return geojson([
        {'type': 'Feature', 'properties': {'no': nome}, 'geometry': {'type': 'Polygon', 'coordinates': [anel]}}
        for nome, anel in mapa.items()
    ])


def _poligonos(quantidade=2):
    return geojson([
        {'type': 'Feature', 'properties': {'valor': n}, 'geometry': {'type': 'Polygon', 'coordinates': [QUADRADO]}}
        for n in range(quantidade)
    ])


def _criar(mundo, dados=None, pessoa=None, fazenda=None):
    return envios.criar_envio(pessoa or mundo.operador, fazenda or mundo.f1, dados if dados is not None else _pontos())


def _item_da(versao):
    """Item da revisão de entrada da versão: é onde as marcas e o vínculo vivem desde a 015 (R3, R15)."""
    return ItemRevisao.objects.get(revisao_id=versao.revisao_de_entrada_id, camada_id=versao.camada_id)


def _publicar(mundo, envio, pessoa=None, nome=None, **kwargs):
    kwargs.setdefault('nos', [mundo.g1.pk, mundo.g1.pk])
    kwargs.setdefault('sistema_confirmado', True)
    alvo = {chave: kwargs.pop(chave) for chave in ('camada_id', 'camada_esperada_id') if chave in kwargs}
    metadados = {**METADADOS, 'nome': nome} if nome else dict(METADADOS)
    return publicar_envio(pessoa or mundo.operador, envio.pk, estudo_id=mundo.estudo.pk, metadados=metadados,
                          alvo=AlvoDaPublicacao(**alvo), **kwargs)


@contextmanager
def _papel_app():
    """Como `como_app`, mas só no trecho que publica: a montagem do cenário grava com o dono, sem RLS."""
    dono = connections['default']
    connections['default'] = connections['app']
    try:
        yield
    finally:
        connections['default'] = dono


def _arquivar(no, mundo):
    """Arquiva o nó com as três colunas juntas, como a CHECK `sub_area_arquivamento_coerente` exige."""
    SubArea.objects.filter(pk=no.pk).update(arquivada_em=timezone.now(), arquivada_por=mundo.sem_permissao, arquivamento=uuid.uuid4())


def _esperada(mundo, *, geometrias=('poligono',), tema=None, arquivada=False):
    """Camada esperada sintética do dicionário do estudo (spec 014, R2), com sigla única."""
    tema = tema or mundo.tema
    esperada = CamadaEsperada.objects.create(
        tema=tema, empresa=tema.empresa, sigla=f'CE{uuid.uuid4().hex[:8]}', nome='Camada esperada sintética',
        geometrias=list(geometrias), obrigatoriedade='opcional', ordem_cadastro=1, ordem_desenho=1,
    )
    if arquivada:
        CamadaEsperada.objects.filter(pk=esperada.pk).update(
            arquivada_em=timezone.now(), arquivada_por=mundo.sem_permissao, arquivamento=uuid.uuid4())
        esperada.refresh_from_db()
    return esperada


def _contagem():
    """Linhas de tudo que a publicação toca, inclusive revisão, item e edição. Falha no meio deixa tudo igual (R13)."""
    return (VersaoCamada.objects.count(), Feicao.objects.count(), AtributoVersao.objects.count(), Camada.objects.count(),
            EventoAuditoria.objects.count(), EnvioCamada.objects.count(), RevisaoEstudo.objects.count(),
            ItemRevisao.objects.count(), RevisaoEstudo.objects.aggregate(total=Sum('edicao'))['total'])


def _eventos(acao):
    return list(EventoAuditoria.objects.filter(acao=acao).order_by('id'))


# --- caminho feliz ---------------------------------------------------------------------------------------------------

def test_publica_em_analise_guarda_original_e_consome_o_envio(camadas, mundo):
    envio = _criar(mundo)
    nome_original, hash_original = envio.arquivo_temporario, envio.hash_original
    versao = _publicar(mundo, envio, nos=[mundo.g1.pk, mundo.g1.pk])
    assert versao.estado == 'em_analise'  # R2: nunca vigente
    assert versao.numero == 1
    assert versao.estudo_id == mundo.estudo.pk  # a versão pertence ao estudo escolhido na publicação
    assert versao.hash_original == hash_original
    assert versao.caminho_original == nome_original  # R15: o original é a versão, não some
    assert versao.sistema_original.startswith('EPSG:4326')
    assert versao.origem == 'Levantamento sintetico'
    assert Feicao.objects.filter(versao=versao).count() == 2
    assert not EnvioCamada.objects.filter(pk=envio.pk).exists()  # consumido só no sucesso
    assert (camadas / nome_original).exists()
    assert original.ler(nome_original, hash_original)  # confere ainda com o hash da versão


def test_ausente_fica_ausente_e_zero_fica_zero(camadas, mundo):
    versao = _publicar(mundo, _criar(mundo))
    valores = [f.valores for f in Feicao.objects.filter(versao=versao).order_by('id')]
    assert valores[0]['valor'] is not None  # zero não vira ausente
    assert valores[0]['valor'] == 0  # zero continua zero
    assert valores[1]['valor'] is None  # ausente continua ausente, nunca vira 0 ou texto vazio (R10)


def test_sistema_diferente_de_sirgas_so_publica_com_confirmacao(camadas, mundo):
    envio = _criar(mundo)
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, sistema_confirmado=False)
    assert 'exige confirmação' in excinfo.value.erros[0]
    assert _contagem() == antes
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()
    versao = _publicar(mundo, envio, sistema_confirmado=True)
    assert len(_eventos('sistema_confirmado')) == 1
    assert _eventos('sistema_confirmado')[0].detalhes['sistema'].startswith('EPSG:4326')
    assert versao.pk


def test_sirgas_no_arquivo_publica_sem_confirmar(camadas, mundo):
    envio = _criar(mundo, geojson([ponto_geojson()], crs='urn:ogc:def:crs:EPSG::4674'))
    _publicar(mundo, envio, nos=[mundo.g1.pk], sistema_confirmado=False)
    assert _eventos('sistema_confirmado') == []  # sem transformação, sem confirmação exigida (R4)


def test_nova_versao_da_mesma_camada_recebe_o_numero_seguinte(camadas, mundo):
    primeira = _publicar(mundo, _criar(mundo))
    camada = primeira.camada
    segunda = _publicar(mundo, _criar(mundo), camada_id=camada.pk)
    assert (primeira.numero, segunda.numero) == (1, 2)
    assert Camada.objects.filter(estudo=mundo.estudo).count() == 1  # não criou camada nova


def test_atributo_oculto_fica_invisivel_guarda_valor_e_audita_sem_valor(camadas, mundo):
    versao = _publicar(mundo, _criar(mundo), ocultos=('obs',))
    assert not AtributoVersao.objects.get(versao=versao, nome='obs').visivel
    assert AtributoVersao.objects.get(versao=versao, nome='valor').visivel
    evento = _eventos('atributo_ocultado')
    assert len(evento) == 1
    assert evento[0].detalhes == {'nome_atributo': 'obs', 'versao': 1, 'camada': versao.camada_id}
    assert 'sintetico' not in json.dumps(evento[0].detalhes)  # R14: sem valor de atributo no detalhe


def test_troca_de_no_sugerido_e_auditada_em_um_evento_com_a_contagem(camadas, mundo):
    _publicar(mundo, _criar(mundo, _divisao({'G1': BIG, 'G2': FAR})), nos=(), coluna_no='no', nome='Divisao')
    envio = _criar(mundo, _poligonos(3))
    versao = _publicar(mundo, envio, nos=[mundo.g2.pk, mundo.g2.pk, mundo.g1.pk])
    evento = _eventos('no_trocado')
    assert len(evento) == 1  # R14: um evento por publicação, não um por feição
    assert evento[0].detalhes == {'camada': versao.camada_id, 'versao': 1, 'quantidade': 2}


def test_sem_contornos_nao_ha_sugestao_nem_troca(camadas, mundo):
    envio = _criar(mundo, _poligonos())
    _publicar(mundo, envio, nos=[mundo.g2.pk, mundo.g1.pk])
    assert _eventos('no_trocado') == []


# --- caminho infeliz -------------------------------------------------------------------------------------------------

def test_envio_inexistente_responde_nao_encontrado_sem_gravar(camadas, mundo):
    antes = _contagem()
    with pytest.raises(EnvioNaoEncontrado):
        publicar_envio(mundo.operador, 999_999, estudo_id=mundo.estudo.pk, metadados=dict(METADADOS), nos=[mundo.g1.pk, mundo.g1.pk])
    assert _contagem() == antes


def test_sem_permissao_recebe_a_mesma_resposta_do_inexistente(camadas, mundo):
    envio = _criar(mundo)
    antes = _contagem()
    with pytest.raises(EnvioNaoEncontrado) as excinfo:
        _publicar(mundo, envio, pessoa=mundo.sem_permissao)
    assert str(excinfo.value) == ''  # mesma exceção sem detalhe do inexistente (R11)
    assert _contagem() == antes
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()


def test_permissao_revogada_entre_previa_e_confirmacao_recusa(camadas, mundo):
    envio = _criar(mundo)  # `operador` carrega a memória de permissão até aqui
    Concessao.objects.filter(pessoa=mundo.operador).delete()
    antes = _contagem()
    with pytest.raises(EnvioNaoEncontrado):
        _publicar(mundo, envio)
    assert _contagem() == antes


def test_envio_expirado_recusa_e_mantem_o_envio(camadas, mundo):
    envio = _criar(mundo)
    antes = _contagem()
    depois = timezone.now() + timedelta(hours=25)
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, agora=depois)
    assert excinfo.value.erros == ['envio expirado: envie o arquivo de novo']
    assert _contagem() == antes


def test_original_alterado_recusa_sem_criar_nada(camadas, mundo):
    envio = _criar(mundo)
    (camadas / envio.arquivo_temporario).write_bytes(b'alterado')
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio)
    assert excinfo.value.erros == ['original não confere com o hash guardado no envio']
    assert _contagem() == antes
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()


def test_no_de_outra_fazenda_recusa(camadas, mundo):
    no_f2 = SubArea.objects.create(empresa=mundo.x, fazenda=mundo.f2, nivel=1, nome='G-F2')
    envio = _criar(mundo)
    antes = _contagem()
    with pytest.raises(RecusaPublicacao):
        _publicar(mundo, envio, nos=[no_f2.pk, no_f2.pk])
    assert _contagem() == antes


def test_no_arquivado_entre_previa_e_confirmacao_recusa(camadas, mundo):
    envio = _criar(mundo)
    _arquivar(mundo.g1, mundo)
    antes = _contagem()
    with pytest.raises(RecusaPublicacao):
        _publicar(mundo, envio, nos=[mundo.g1.pk, mundo.g1.pk])
    assert _contagem() == antes


def test_no_com_ancestral_arquivado_recusa(camadas, mundo):
    envio = _criar(mundo)
    _arquivar(mundo.g1, mundo)  # T1 é filho de G1
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, nos=[mundo.t1.pk, mundo.t1.pk])
    assert 'ancestral arquivado' in excinfo.value.erros[0]


def test_feicao_fora_de_todo_no_fica_na_fazenda_mesmo_com_nos_na_fazenda(camadas, mundo):
    # Decisão do mantenedor: feição fora de todos os nós fica na própria fazenda (nó None) e a publicação não exige escolha.
    envio = _criar(mundo)
    publicada = _publicar(mundo, envio, nos=[None, mundo.g1.pk])
    assert publicada.numero == 1
    gravadas = Feicao.objects.filter(versao=publicada).order_by('id').values_list('sub_area_id', flat=True)
    assert list(gravadas) == [None, mundo.g1.pk]  # na ordem de gravação: a da fazenda e a do nó 1


def test_quantidade_de_nos_diferente_das_feicoes_recusa(camadas, mundo):
    envio = _criar(mundo)
    with pytest.raises(RecusaPublicacao):
        _publicar(mundo, envio, nos=[mundo.g1.pk])


def test_tema_do_arquivo_nao_precisa_bater_com_o_estudo(camadas, mundo):
    # Spec 014, R8: o tema do arquivo deixa de ser conferido; o tipo vem do estudo escolhido e a camada esperada,
    # quando informada, é conferida contra o tema dele.
    envio = _criar(mundo)
    versao = publicar_envio(mundo.operador, envio.pk, estudo_id=mundo.estudo.pk, nos=[mundo.g1.pk, mundo.g1.pk],
                            metadados={**METADADOS, 'tema': 'Outro'}, sistema_confirmado=True)
    assert _item_da(versao).camada_esperada_id is None


def test_ponto_em_camada_esperada_so_de_poligono_recusa_sem_gravar(camadas, mundo):
    esperada = _esperada(mundo, geometrias=('poligono',))
    envio = _criar(mundo)  # pontos, criado antes da contagem: a recusa não deixa versão nem camada
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, camada_esperada_id=esperada.pk)
    assert excinfo.value.erros == ['geometria do arquivo (ponto) não aceita por esta camada esperada']
    assert _contagem() == antes  # sem versão nem camada parcial


def test_camada_esperada_de_outro_tema_recusa(camadas, mundo):
    outro_tema = Tema.objects.create(empresa=mundo.x, nome='Outro tema')
    esperada = _esperada(mundo, tema=outro_tema)
    envio = _criar(mundo)
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, camada_esperada_id=esperada.pk)
    assert excinfo.value.erros == ['camada esperada de outro tema do estudo']
    assert _contagem() == antes


def test_camada_esperada_arquivada_recusa(camadas, mundo):
    esperada = _esperada(mundo, arquivada=True)
    envio = _criar(mundo)
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, camada_esperada_id=esperada.pk)
    assert excinfo.value.erros == ['camada esperada arquivada']
    assert _contagem() == antes


def test_sem_camada_esperada_publica_como_nao_prevista(camadas, mundo):
    versao = _publicar(mundo, _criar(mundo))
    assert _item_da(versao).camada_esperada_id is None  # "não prevista" (R7)


def test_camada_esperada_compativel_grava_o_vinculo_no_item(camadas, mundo):
    esperada = _esperada(mundo, geometrias=('poligono',))
    versao = _publicar(mundo, _criar(mundo, _poligonos()), camada_esperada_id=esperada.pk)
    assert _item_da(versao).camada_esperada_id == esperada.pk
    # R3: o vínculo deixa de ser gravado na camada; a fonte é o item da revisão.
    assert Camada.objects.get(pk=versao.camada_id).camada_esperada_id is None


def test_nova_versao_mantem_a_camada_esperada_da_camada_existente(camadas, mundo):
    esperada = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), camada_esperada_id=esperada.pk)
    segunda = _publicar(mundo, _criar(mundo, _poligonos()), camada_id=primeira.camada_id)
    assert _item_da(segunda).camada_esperada_id == esperada.pk


def test_nova_versao_de_pontos_recusa_camada_esperada_so_de_poligono_mesmo_sem_id(camadas, mundo):
    # Regressão: com o id omitido, a camada existente mantém a sua camada esperada, mas conferida como as demais.
    esperada = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), camada_esperada_id=esperada.pk)
    envio = _criar(mundo)  # pontos
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, camada_id=primeira.camada_id)
    assert excinfo.value.erros == ['geometria do arquivo (ponto) não aceita por esta camada esperada']
    assert _contagem() == antes  # sem versão nem camada parcial


def test_nova_versao_recusa_camada_esperada_arquivada_mesmo_sem_id(camadas, mundo):
    esperada = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), camada_esperada_id=esperada.pk)
    CamadaEsperada.objects.filter(pk=esperada.pk).update(
        arquivada_em=timezone.now(), arquivada_por=mundo.sem_permissao, arquivamento=uuid.uuid4())
    envio = _criar(mundo, _poligonos())
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, camada_id=primeira.camada_id)
    assert excinfo.value.erros == ['camada esperada arquivada']
    assert _contagem() == antes  # sem versão nem camada parcial


def test_nova_versao_troca_a_camada_esperada_quando_vem_outra_compativel(camadas, mundo):
    primeira_esperada = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), camada_esperada_id=primeira_esperada.pk)
    nova_esperada = _esperada(mundo, geometrias=('poligono',))
    segunda = _publicar(mundo, _criar(mundo, _poligonos()), camada_id=primeira.camada_id, camada_esperada_id=nova_esperada.pk)
    assert _item_da(segunda).camada_esperada_id == nova_esperada.pk


def test_atributo_a_ocultar_inexistente_recusa(camadas, mundo):
    envio = _criar(mundo)
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, ocultos=('nao_existe',))
    assert excinfo.value.erros == ['atributo a ocultar não existe no arquivo']


def test_nome_de_camada_ja_existente_sem_camada_id_recusa(camadas, mundo):
    _publicar(mundo, _criar(mundo))
    envio = _criar(mundo)
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio)
    assert excinfo.value.erros == ['já existe camada com este nome neste estudo']
    assert _contagem() == antes


def test_camada_de_outro_estudo_recusa(camadas, mundo):
    primeira = _publicar(mundo, _criar(mundo))
    outro = Estudo.objects.create(empresa=mundo.x, fazenda=mundo.f1, tema=mundo.tema, nome='Outro estudo')
    envio = _criar(mundo)
    with pytest.raises(RecusaPublicacao):
        publicar_envio(mundo.operador, envio.pk, estudo_id=outro.pk, metadados=dict(METADADOS), nos=[mundo.g1.pk, mundo.g1.pk],
                       alvo=AlvoDaPublicacao(camada_id=primeira.camada_id), sistema_confirmado=True)


def test_falha_no_meio_deixa_o_banco_como_estava_e_o_envio_serve_de_novo(camadas, mundo, monkeypatch):
    envio = _criar(mundo)
    antes = _contagem()
    arquivos = sorted(p.name for p in camadas.iterdir())
    def falha(*_a, **_k):
        raise RuntimeError('falha simulada no meio')

    monkeypatch.setattr(Feicao.objects, 'bulk_create', falha)
    with pytest.raises(RuntimeError):
        _publicar(mundo, envio)
    assert _contagem() == antes  # versão, atributos e camada já criados também somem
    assert sorted(p.name for p in camadas.iterdir()) == arquivos
    monkeypatch.undo()
    assert _publicar(mundo, envio).numero == 1  # o envio não foi consumido


def test_publicar_em_estudo_arquivado_recusa_sem_gravar(camadas, mundo):
    envio = _criar(mundo)
    Estudo.objects.filter(pk=mundo.estudo.pk).update(
        arquivada_em=timezone.now(), arquivada_por=mundo.sem_permissao, arquivamento=uuid.uuid4())
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio)
    assert excinfo.value.erros == ['estudo arquivado']
    assert _contagem() == antes  # nenhuma Camada ou VersaoCamada
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()


def test_nova_versao_com_camada_esperada_nula_remove_o_vinculo(camadas, mundo):
    esperada = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), camada_esperada_id=esperada.pk)
    segunda = _publicar(mundo, _criar(mundo, _poligonos()), camada_id=primeira.camada_id, camada_esperada_id=None)
    assert _item_da(segunda).camada_esperada_id is None  # nulo explícito = "não prevista"


def test_nula_remove_o_vinculo_mesmo_com_a_camada_esperada_anterior_arquivada(camadas, mundo):
    esperada = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), camada_esperada_id=esperada.pk)
    CamadaEsperada.objects.filter(pk=esperada.pk).update(
        arquivada_em=timezone.now(), arquivada_por=mundo.sem_permissao, arquivamento=uuid.uuid4())
    segunda = _publicar(mundo, _criar(mundo, _poligonos()), camada_id=primeira.camada_id, camada_esperada_id=None)
    assert _item_da(segunda).camada_esperada_id is None


def test_segunda_camada_nova_na_mesma_camada_esperada_e_recusada_sem_gravar(camadas, mundo):
    esperada = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), nome='Camada A', camada_esperada_id=esperada.pk)
    envio = _criar(mundo, _poligonos())
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, nome='Camada B', camada_esperada_id=esperada.pk)
    assert 'publique como nova versão da camada existente' in excinfo.value.erros[0]
    assert _contagem() == antes
    segunda = _publicar(mundo, _criar(mundo, _poligonos()), nome='Camada A', camada_id=primeira.camada_id)
    assert segunda.numero == 2  # nova versão da própria camada segue permitida


# --- controle de acesso pelo papel `app` (RLS, R11) ------------------------------------------------------------------

def test_publica_com_o_papel_app_e_a_auditoria_passa_pela_rls(camadas, mundo):
    envio = _criar(mundo)
    with _papel_app():
        versao = _publicar(mundo, envio, ocultos=('obs',))
    assert versao.estado == 'em_analise'
    assert len(_eventos('camada_publicada')) == 1


def test_nula_remove_o_vinculo_pelo_papel_app(camadas, mundo):
    esperada = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), camada_esperada_id=esperada.pk)
    envio = _criar(mundo, _poligonos())
    with _papel_app():
        segunda = _publicar(mundo, envio, camada_id=primeira.camada_id, camada_esperada_id=None)
    assert _item_da(segunda).camada_esperada_id is None


def test_publicador_de_outra_empresa_nao_publica_envio_de_x_pelo_papel_app(camadas, mundo, fabrica_pessoa, conceder_direto,
                                                                          cenario):
    intruso = fabrica_pessoa('Intrusa de Y')
    conceder_direto(intruso, cenario.cargos_y['administrador'], cenario.y)
    envio = _criar(mundo)
    antes = _contagem()
    with _papel_app(), pytest.raises(EnvioNaoEncontrado):
        _publicar(mundo, envio, pessoa=intruso)
    assert _contagem() == antes


def test_escopo_so_de_outra_fazenda_nao_publica_pelo_papel_app(camadas, mundo, fabrica_pessoa, conceder_direto):
    so_f2 = fabrica_pessoa('Operadora so de F2')
    conceder_direto(so_f2, mundo.cargos['administrador'], mundo.f2)  # concessão só da F2
    envio = _criar(mundo)  # envio da F1
    antes = _contagem()
    with _papel_app(), pytest.raises(EnvioNaoEncontrado):
        _publicar(mundo, envio, pessoa=so_f2)
    assert _contagem() == antes


def test_escopo_so_de_fazenda_publica_com_camada_esperada_pelo_papel_app(camadas, mundo, fabrica_pessoa, conceder_direto):
    # Regressão: o `SELECT FOR UPDATE` na camada esperada aplicava também a política de UPDATE, que é só de empresa;
    # quem publica só na fazenda recebia None e a publicação era recusada como "camada esperada não encontrada".
    so_f1 = fabrica_pessoa('Publicadora so de F1')
    conceder_direto(so_f1, mundo.cargos['administrador'], mundo.f1)
    esperada = _esperada(mundo, geometrias=('poligono',))
    envio = _criar(mundo, _poligonos(), pessoa=so_f1)
    with _papel_app():
        versao = _publicar(mundo, envio, pessoa=so_f1, camada_esperada_id=esperada.pk)
    assert _item_da(versao).camada_esperada_id == esperada.pk


def test_nova_versao_so_de_fazenda_mantem_camada_esperada_sem_id_pelo_papel_app(camadas, mundo, fabrica_pessoa, conceder_direto):
    # Mesmo caminho com o id omitido: a camada existente traz a camada esperada, lida sem trava, e o vínculo continua.
    so_f1 = fabrica_pessoa('Publicadora so de F1')
    conceder_direto(so_f1, mundo.cargos['administrador'], mundo.f1)
    esperada = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), camada_esperada_id=esperada.pk)
    envio = _criar(mundo, _poligonos(), pessoa=so_f1)
    with _papel_app():
        segunda = _publicar(mundo, envio, pessoa=so_f1, camada_id=primeira.camada_id)
    assert _item_da(segunda).camada_esperada_id == esperada.pk


# --- duas publicações simultâneas (transações reais, R13) ------------------------------------------------------------

ESPERA_DE_TRAVA = '10s'  # teto de espera de trava por conexão de teste: um impasse vira erro, não teste pendurado


def _rodar_em_threads(alvos):
    """Roda cada função em sua thread, com conexões próprias, e devolve (resultado ou exceção) por thread.

    Cada conexão recebe `lock_timeout`: espera de trava acima dele vira erro de banco, em vez de travar o teste. Thread
    ainda viva depois do `join` falha o teste explicitamente."""
    barreira = threading.Barrier(len(alvos))
    resultados: list[object] = [None] * len(alvos)

    def corre(indice, alvo):
        try:
            try:
                for alias in connections:
                    with connections[alias].cursor() as cursor:
                        cursor.execute(f"SET lock_timeout = '{ESPERA_DE_TRAVA}'")
            except BaseException:
                barreira.abort()  # falha de preparo: as outras threads recebem BrokenBarrierError, não ficam presas
                raise
            barreira.wait(timeout=30)
            resultados[indice] = alvo()
        except BaseException as erro:  # noqa: BLE001 — o teste confere o que cada thread recebeu
            resultados[indice] = erro
        finally:
            connections.close_all()

    fios = [threading.Thread(target=corre, args=(i, alvo)) for i, alvo in enumerate(alvos)]
    for fio in fios:
        fio.start()
    for fio in fios:
        fio.join(timeout=60)
    vivas = [fio.name for fio in fios if fio.is_alive()]
    assert not vivas, f'thread ainda viva depois de 60 s: {vivas}'
    return resultados


def test_falha_de_preparo_numa_thread_nao_deixa_a_outra_presa_na_barreira(monkeypatch):
    """Achado CodeRabbit: a barreira sem timeout deixava as outras threads presas se uma falhasse ao preparar a conexão."""
    chamadas = []

    class _Cursor:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def execute(self, sql):
            chamadas.append(sql)
            if len(chamadas) == 1:  # só a primeira preparação falha
                raise RuntimeError('preparo falhou')

    class _Conexao:
        def cursor(self):
            return _Cursor()

    class _Conexoes:
        def __iter__(self):
            return iter(['default'])

        def __getitem__(self, alias):
            return _Conexao()

        def close_all(self):
            pass

    monkeypatch.setitem(globals(), 'connections', _Conexoes())
    inicio = time.monotonic()
    resultados = _rodar_em_threads([lambda: 'ok', lambda: 'ok'])
    assert time.monotonic() - inicio < 20, 'a outra thread ficou presa na barreira'
    erros = [r for r in resultados if isinstance(r, BaseException)]
    assert any(isinstance(e, RuntimeError) and str(e) == 'preparo falhou' for e in erros), resultados
    assert all(isinstance(e, (RuntimeError, threading.BrokenBarrierError)) for e in erros), resultados


def _atrasar_a_primeira_numeracao(monkeypatch, atraso=0.5):
    """Segura a primeira publicação logo depois de calcular o número, para a outra entrar no meio."""
    original_numero = publicacao._proximo_numero
    primeira = itertools.count()

    def numero_com_atraso(camada):
        valor = original_numero(camada)
        if next(primeira) == 0:
            time.sleep(atraso)
        return valor

    monkeypatch.setattr(publicacao, '_proximo_numero', numero_com_atraso)


def _publicador(mundo, envio_pk, **kwargs):
    def publicar():
        pessoa = Pessoa.objects.get(pk=mundo.operador.pk)
        kwargs.setdefault('nos', [mundo.g1.pk, mundo.g1.pk])
        alvo = {chave: kwargs.pop(chave) for chave in ('camada_id', 'camada_esperada_id') if chave in kwargs}
        return publicar_envio(pessoa, envio_pk, estudo_id=mundo.estudo.pk, metadados=dict(METADADOS),
                              sistema_confirmado=True, alvo=AlvoDaPublicacao(**alvo), **kwargs)
    return publicar


def test_mesmo_envio_publicado_duas_vezes_publica_uma(camadas, mundo, monkeypatch):
    envio = _criar(mundo)
    _atrasar_a_primeira_numeracao(monkeypatch)
    resultados = _rodar_em_threads([_publicador(mundo, envio.pk), _publicador(mundo, envio.pk)])
    publicadas = [r for r in resultados if isinstance(r, VersaoCamada)]
    recusadas = [r for r in resultados if isinstance(r, EnvioNaoEncontrado)]
    assert len(publicadas) == 1, resultados
    assert len(recusadas) == 1, resultados
    assert VersaoCamada.objects.count() == 1  # o envio não gera duas versões


def test_dois_envios_da_mesma_camada_geram_numeros_distintos(camadas, mundo, monkeypatch):
    primeira = _publicar(mundo, _criar(mundo))
    envio_a, envio_b = _criar(mundo), _criar(mundo)
    _atrasar_a_primeira_numeracao(monkeypatch)
    alvo = lambda envio: _publicador(mundo, envio.pk, camada_id=primeira.camada_id)
    resultados = _rodar_em_threads([alvo(envio_a), alvo(envio_b)])
    assert all(isinstance(r, VersaoCamada) for r in resultados), resultados
    numeros = sorted(v.numero for v in VersaoCamada.objects.filter(camada_id=primeira.camada_id))
    assert numeros == [1, 2, 3]  # sem a trava no estudo, as duas pegam o mesmo máximo e uma falha


# --- divisão da fazenda (D119): marcação, sugestão pelos contornos publicados ----------------------------------------

def test_marca_divisao_e_liga_cada_feicao_ao_no_pelo_nome(camadas, mundo):
    antes = (Tema.objects.count(), Estudo.objects.count())  # D119: tema e estudo são só lidos, nunca criados
    versao = _publicar(mundo, _criar(mundo, _divisao({'G1': BIG, 'G2': FAR})), nos=(), coluna_no='no', nome='Divisao')
    assert (Tema.objects.count(), Estudo.objects.count()) == antes
    # R15/T2.4: a marca vive no item; o código novo não grava mais `Camada.coluna_no`.
    assert _item_da(versao).coluna_no == 'no'
    assert Camada.objects.get(pk=versao.camada_id).coluna_no is None
    ligadas = {f.valores['no']: f.sub_area_id for f in Feicao.objects.filter(versao=versao)}
    assert ligadas == {'G1': mundo.g1.pk, 'G2': mundo.g2.pk}


def test_duas_divisoes_em_analise_sao_permitidas_e_o_conflito_fica_na_aprovacao(camadas, mundo):
    # R15: publicar em análise não toca a vigente; a unicidade de divisão por fazenda é conferida em `tornar_vigente`.
    _publicar(mundo, _criar(mundo, _divisao({'G1': BIG})), nos=(), coluna_no='no', nome='Divisao')
    outro = Estudo.objects.create(empresa=mundo.x, fazenda=mundo.f1, tema=mundo.tema, nome='Outro estudo')
    envio = _criar(mundo, _divisao({'G2': FAR}))
    versao = publicar_envio(mundo.operador, envio.pk, estudo_id=outro.pk, metadados={**METADADOS, 'nome': 'Outra'},
                            nos=(), coluna_no='no', sistema_confirmado=True)
    assert _item_da(versao).coluna_no == 'no'
    assert VersaoCamada.objects.filter(revisao_de_entrada__estudo=outro).count() == 1


def test_divisao_de_outra_fazenda_nao_conflita_com_a_de_f1(camadas, mundo):
    _publicar(mundo, _criar(mundo, _divisao({'G1': BIG})), nos=(), coluna_no='no', nome='Divisao F1')
    estudo_f2 = Estudo.objects.create(empresa=mundo.x, fazenda=mundo.f2, tema=mundo.tema, nome='Estudo F2')
    no_f2 = SubArea.objects.create(empresa=mundo.x, fazenda=mundo.f2, nivel=1, nome='GF2')
    envio = _criar(mundo, _divisao({'GF2': FAR}), fazenda=mundo.f2)
    versao = publicar_envio(mundo.operador, envio.pk, estudo_id=estudo_f2.pk, metadados={**METADADOS, 'nome': 'Divisao F2'},
                            nos=(), coluna_no='no', sistema_confirmado=True)
    assert Feicao.objects.get(versao=versao).sub_area_id == no_f2.pk


def test_nome_sem_correspondente_recusa_a_marcacao_sem_gravar(camadas, mundo):
    envio = _criar(mundo, _divisao({'G1': BIG, 'X9': FAR}))
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, nos=(), coluna_no='no', nome='Divisao')
    assert excinfo.value.erros == ['feição 2: nome do nó sem correspondente na fazenda']
    assert _contagem() == antes
    assert EnvioCamada.objects.filter(pk=envio.pk).exists()


def test_nome_de_no_repetido_na_fazenda_recusa_a_marcacao(camadas, mundo):
    SubArea.objects.create(empresa=mundo.x, fazenda=mundo.f1, pai=mundo.g2, nivel=2, nome='G1')  # mesmo nome, outro ramo
    envio = _criar(mundo, _divisao({'G1': BIG}))
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, nos=(), coluna_no='no', nome='Divisao')
    assert excinfo.value.erros == ['nome de nó repetido na fazenda: a divisão não pode ser marcada']
    assert _contagem() == antes


def test_coluna_do_no_inexistente_recusa(camadas, mundo):
    envio = _criar(mundo, _divisao({'G1': BIG}))
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, nos=(), coluna_no='nao_existe', nome='Divisao')
    assert excinfo.value.erros == ['coluna do nó não existe no arquivo']


def test_no_escolhido_diferente_do_nome_na_coluna_recusa(camadas, mundo):
    envio = _criar(mundo, _divisao({'G1': BIG, 'G2': FAR}))
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, nos=[mundo.g2.pk, mundo.g2.pk], coluna_no='no', nome='Divisao')
    assert excinfo.value.erros == ['nó escolhido diverge do nome na coluna marcada']


def test_reenvio_sem_coluna_no_mantem_a_divisao_do_item(camadas, mundo):
    # R15/A44: omitir `coluna_no` herda a divisão do item anterior, se a coluna continua no arquivo novo.
    primeira = _publicar(mundo, _criar(mundo, _divisao({'G1': BIG})), nos=(), coluna_no='no', nome='Divisao')
    envio = _criar(mundo, _divisao({'G1': BIG}))
    segunda = _publicar(mundo, envio, camada_id=primeira.camada_id, nome='Divisao', nos=())
    assert _item_da(segunda).coluna_no == 'no'
    assert Feicao.objects.get(versao=segunda).sub_area_id == mundo.g1.pk

    # Nulo explícito retira a divisão do item.
    envio = _criar(mundo, _divisao({'G1': BIG}))
    terceira = _publicar(mundo, envio, camada_id=primeira.camada_id, nome='Divisao', nos=[mundo.g1.pk],
                         coluna_no=None)
    assert _item_da(terceira).coluna_no == ''


def _divisao_com_cultura(mapa):
    return geojson([
        {'type': 'Feature', 'properties': {'no': nome, 'cult': 'Soja'},
         'geometry': {'type': 'Polygon', 'coordinates': [anel]}}
        for nome, anel in mapa.items()
    ])


def test_retirar_divisao_limpa_cultura_herdada_antes_de_conferir_a_coluna(camadas, mundo):
    # A44: o arquivo novo sem a coluna de cultura anterior não pode barrar a retirada da divisão. A cultura herdada é
    # limpa antes da conferência da coluna.
    primeira = _publicar(mundo, _criar(mundo, _divisao_com_cultura({'G1': BIG})), nos=(), coluna_no='no',
                         coluna_cultura='cult', nome='Divisao')
    assert (_item_da(primeira).coluna_no, _item_da(primeira).coluna_cultura) == ('no', 'cult')
    envio = _criar(mundo, _divisao({'G1': BIG}))
    segunda = _publicar(mundo, envio, camada_id=primeira.camada_id, nome='Divisao', nos=[mundo.g1.pk],
                        coluna_no=None)
    item = _item_da(segunda)
    assert (item.coluna_no, item.coluna_cultura) == ('', '')


@pytest.mark.parametrize('retirar', [True, False])
def test_cultura_explicita_sem_divisao_continua_recusada(camadas, mundo, retirar):
    # Nulo explícito e campo omitido sem item anterior: cultura não vazia sem divisão é recusada com a mensagem própria.
    envio = _criar(mundo, _cultura_e_divisao())
    kwargs = {'coluna_no': None} if retirar else {}
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, nos=(), coluna_cultura='cult', nome='Divisao', **kwargs)
    assert excinfo.value.erros == ['coluna de cultura só vale no item que é divisão']


def test_sugestao_por_maior_area_usa_a_divisao_publicada(camadas, mundo):
    _publicar(mundo, _criar(mundo, _divisao({'G1': BIG, 'G2': FAR})), nos=(), coluna_no='no', nome='Divisao')
    versao = _publicar(mundo, _criar(mundo, _poligonos(1)), nos=[mundo.g2.pk])  # o contorno de G1 cobre a feição
    evento = _eventos('no_trocado')
    assert len(evento) == 1
    assert evento[0].detalhes['quantidade'] == 1
    assert evento[0].detalhes['camada'] == versao.camada_id


def test_empate_entre_dois_nos_nao_sugere_e_nao_audita_troca(camadas, mundo):
    _publicar(mundo, _criar(mundo, _divisao({'G1': BIG, 'T1': BIG})), nos=(), coluna_no='no', nome='Divisao')
    _publicar(mundo, _criar(mundo, _poligonos(1)), nos=[mundo.g2.pk])
    assert _eventos('no_trocado') == []  # áreas iguais: sem sugestão, o Administrador escolhe (R7)


def test_sugestao_usa_a_versao_mais_recente_da_divisao(camadas, mundo):
    v1 = _publicar(mundo, _criar(mundo, _divisao({'G1': BIG, 'G2': FAR})), nos=(), coluna_no='no', nome='Divisao')
    _publicar(mundo, _criar(mundo, _divisao({'G1': FAR, 'G2': BIG})), nos=(), coluna_no='no', camada_id=v1.camada_id,
              nome='Divisao')
    versao = _publicar(mundo, _criar(mundo, _poligonos(1)), nos=[mundo.g1.pk])  # a v2 põe o contorno de G2 sobre a feição
    evento = _eventos('no_trocado')
    assert len(evento) == 1
    assert evento[0].detalhes['quantidade'] == 1
    assert evento[0].detalhes['camada'] == versao.camada_id


def test_contornos_da_divisao_respeitam_o_escopo_do_chamador(camadas, mundo, fabrica_pessoa, conceder_direto):
    _publicar(mundo, _criar(mundo, _divisao({'G1': BIG})), nos=(), coluna_no='no', nome='Divisao')
    so_f2 = fabrica_pessoa('So F2')
    conceder_direto(so_f2, mundo.cargos['administrador'], mundo.f2)
    with _papel_app(), com_permissao(so_f2, 'ver'):
        assert contornos_da_divisao(mundo.f1) == {}  # fora do escopo: a RLS não traz a divisão da F1
    with _papel_app(), com_permissao(mundo.operador, 'ver'):
        assert set(contornos_da_divisao(mundo.f1)) == {mundo.g1.pk}


def test_divisao_de_pontos_ou_linhas_e_recusada_sem_gravar(camadas, mundo):
    ponto = geojson([{'type': 'Feature', 'properties': {'no': 'G1'}, 'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]}}])
    envio = _criar(mundo, ponto)
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, nos=(), coluna_no='no', nome='Divisao')
    assert excinfo.value.erros == ['a divisão da fazenda precisa de polígonos, não de ponto']
    assert _contagem() == antes
    linha = geojson([{'type': 'Feature', 'properties': {'no': 'G1'}, 'geometry': {'type': 'LineString',
                      'coordinates': [[-48.3, -10.7], [-48.29, -10.69]]}}])
    envio_linha = _criar(mundo, linha)
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio_linha, nos=(), coluna_no='no', nome='Divisao')
    assert excinfo.value.erros == ['a divisão da fazenda precisa de polígonos, não de linha']


def test_divisao_de_poligonos_e_aceita(camadas, mundo):
    versao = _publicar(mundo, _criar(mundo, _divisao({'G1': BIG})), nos=(), coluna_no='no', nome='Divisao')
    assert versao.estado == 'em_analise'


def test_duas_publicacoes_de_divisao_em_estudos_diferentes_ficam_em_analise(camadas, mundo):
    # R15: a publicação não confere o conflito entre estudos (fica na aprovação, sob a trava da Fazenda). Duas divisões
    # em análise convivem; nenhuma é gravada em `Camada.coluna_no`.
    outro = Estudo.objects.create(empresa=mundo.x, fazenda=mundo.f1, tema=mundo.tema, nome='Estudo corrida')
    primeira = _publicar(mundo, _criar(mundo, _divisao({'G1': BIG})), nos=(), coluna_no='no', nome='Div A')
    segunda = publicar_envio(mundo.operador, _criar(mundo, _divisao({'G2': FAR})).pk, estudo_id=outro.pk,
                             metadados={**METADADOS, 'nome': 'Div B'}, nos=(), coluna_no='no', sistema_confirmado=True)
    assert (_item_da(primeira).coluna_no, _item_da(segunda).coluna_no) == ('no', 'no')
    assert Camada.objects.filter(fazenda=mundo.f1, coluna_no__isnull=False).count() == 0


# --- trava x revogação, arquivamento, limpeza e expiração (R13) ---------------------------------------------------------

def _capturar(alvo):
    try:
        return alvo()
    except BaseException as erro:  # noqa: BLE001 — o teste confere o que cada thread recebeu
        return erro
    finally:
        connections.close_all()


def _esperar_trava(timeout=10):
    """Espera até alguma sessão do banco ficar bloqueada por trava (pg_stat_activity), sem depender de tempo fixo."""
    prazo = time.monotonic() + timeout
    while time.monotonic() < prazo:
        with connections['default'].cursor() as cursor:
            cursor.execute("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()")
            if cursor.fetchone()[0]:
                return True
        time.sleep(0.05)
    return False


def _travar_envio(envio_pk, segurando, soltar):
    """Thread que trava o envio numa transação até `soltar`: a publicação concorrente fica esperando a trava."""
    def segura():
        try:
            with transaction.atomic():
                EnvioCamada.objects.select_for_update().get(pk=envio_pk)
                segurando.set()
                soltar.wait(timeout=30)
        finally:
            connections.close_all()
    return segura


def test_revogacao_durante_a_espera_da_trava_impede_a_publicacao(camadas, mundo):
    envio = _criar(mundo)
    antes = _contagem()
    segurando, soltar = threading.Event(), threading.Event()
    dono = threading.Thread(target=_travar_envio(envio.pk, segurando, soltar))
    dono.start()
    assert segurando.wait(timeout=10)
    resultados = []
    publicadora = threading.Thread(target=lambda: resultados.append(_capturar(_publicador(mundo, envio.pk))))
    publicadora.start()
    assert _esperar_trava(), 'a publicação não chegou à trava'  # ela já leu a permissão antes de esperar
    Concessao.objects.filter(pessoa=mundo.operador).delete()  # revoga enquanto espera
    soltar.set()
    dono.join(timeout=10)
    publicadora.join(timeout=10)
    assert not publicadora.is_alive()
    assert isinstance(resultados[0], EnvioNaoEncontrado), resultados
    assert _contagem() == antes  # sem versão, feição, atributo, camada nem auditoria


def test_arquivamento_durante_a_publicacao_espera_a_trava(camadas, mundo, monkeypatch):
    envio = _criar(mundo)
    pausado, arquivou = threading.Event(), threading.Event()
    visto_na_publicacao = []
    numero_original = publicacao._proximo_numero

    def numero_com_pausa(camada):
        valor = numero_original(camada)  # os nós já estão travados aqui
        pausado.set()
        arquivou.wait(timeout=3)
        visto_na_publicacao.append(arquivou.is_set())
        return valor

    monkeypatch.setattr(publicacao, '_proximo_numero', numero_com_pausa)

    def arquiva():
        try:
            _arquivar(mundo.g1, mundo)
        finally:
            arquivou.set()
            connections.close_all()

    resultados = []
    publicadora = threading.Thread(target=lambda: resultados.append(_capturar(_publicador(mundo, envio.pk))))
    publicadora.start()
    assert pausado.wait(timeout=10)
    arquivadora = threading.Thread(target=arquiva)
    arquivadora.start()
    publicadora.join(timeout=30)
    arquivadora.join(timeout=30)
    assert not publicadora.is_alive() and not arquivadora.is_alive()
    assert visto_na_publicacao == [False], 'o arquivamento não podia terminar durante a publicação'
    assert isinstance(resultados[0], VersaoCamada), resultados
    assert SubArea.objects.get(pk=mundo.g1.pk).arquivada_em is not None


def test_limpeza_de_vencidos_pula_envio_em_publicacao(camadas, mundo, monkeypatch):
    envio = _criar(mundo)
    antes_do_vencimento = timezone.now()
    depois_do_vencimento = antes_do_vencimento + timedelta(hours=48)
    pausado, liberar = threading.Event(), threading.Event()
    numero_original = publicacao._proximo_numero

    def numero_com_pausa(camada):
        valor = numero_original(camada)
        pausado.set()
        liberar.wait(timeout=30)
        return valor

    monkeypatch.setattr(publicacao, '_proximo_numero', numero_com_pausa)
    resultados = []
    publicadora = threading.Thread(
        target=lambda: resultados.append(_capturar(_publicador(mundo, envio.pk, agora=antes_do_vencimento))))
    publicadora.start()
    assert pausado.wait(timeout=10)
    # A publicação começou antes do vencimento e segura a trava: a limpeza pula o envio e o original fica.
    assert envios.limpar_expirados(mundo.operador, depois_do_vencimento) == (0, 1)
    liberar.set()
    publicadora.join(timeout=30)
    assert not publicadora.is_alive()
    versao = resultados[0]
    assert isinstance(versao, VersaoCamada), resultados
    assert (camadas / versao.caminho_original).exists()  # sem versão apontando para arquivo apagado
    assert original.ler(versao.caminho_original, versao.hash_original)


def test_expiracao_e_conferida_depois_da_espera_pela_trava(camadas, mundo):
    envio = _criar(mundo)
    EnvioCamada.objects.filter(pk=envio.pk).update(expira_em=timezone.now() + timedelta(seconds=2))
    segurando, soltar = threading.Event(), threading.Event()
    dono = threading.Thread(target=_travar_envio(envio.pk, segurando, soltar))
    dono.start()
    assert segurando.wait(timeout=10)
    resultados = []
    publicadora = threading.Thread(target=lambda: resultados.append(_capturar(_publicador(mundo, envio.pk))))
    publicadora.start()
    assert _esperar_trava()
    time.sleep(2.5)  # o envio vence enquanto a publicação espera a trava
    soltar.set()
    dono.join(timeout=10)
    publicadora.join(timeout=10)
    assert isinstance(resultados[0], RecusaPublicacao), resultados
    assert resultados[0].erros == ['envio expirado: envie o arquivo de novo']
    assert VersaoCamada.objects.count() == 0


# --- empate exige escolha; fora de todos os nós segue na fazenda (R7; spec 008:55 e A3) --------------------------------------

def test_empate_sem_escolha_e_recusado_com_erro_claro(camadas, mundo):
    _publicar(mundo, _criar(mundo, _divisao({'G1': BIG, 'T1': BIG})), nos=(), coluna_no='no', nome='Divisao')
    envio = _criar(mundo, _poligonos(1))
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, nos=[None])
    assert excinfo.value.erros == ['feição em empate entre dois nós: escolha o nó']
    assert _contagem() == antes  # nada gravado


def test_empate_com_no_escolhido_e_aceito(camadas, mundo):
    _publicar(mundo, _criar(mundo, _divisao({'G1': BIG, 'T1': BIG})), nos=(), coluna_no='no', nome='Divisao')
    versao = _publicar(mundo, _criar(mundo, _poligonos(1)), nos=[mundo.g2.pk])
    assert versao.numero == 1


def test_sem_intersecao_com_none_continua_aceito(camadas, mundo):
    _publicar(mundo, _criar(mundo, _divisao({'G1': BIG})), nos=(), coluna_no='no', nome='Divisao')
    longe = geojson([{'type': 'Feature', 'properties': {'valor': 1}, 'geometry': {'type': 'Polygon', 'coordinates': [FAR]}}])
    versao = _publicar(mundo, _criar(mundo, longe), nos=[None])
    assert versao.numero == 1  # fora de todo nó: fica na fazenda (decisão do mantenedor)


def test_interseccao_positiva_abaixo_de_um_por_cento_entra_na_revisao_como_fora_de_nos(camadas, mundo):
    # Um nó que toca só 0,5% da feição: o motivo é 'abaixo_do_limiar', a feição fica sem sugestão e aparece na revisão.
    tira = [[-48.30, -10.70], [-48.29995, -10.70], [-48.29995, -10.69], [-48.30, -10.69], [-48.30, -10.70]]
    _publicar(mundo, _criar(mundo, _divisao({'G1': tira})), nos=(), coluna_no='no', nome='Divisao')
    previa = ler_previa(_criar(mundo, _poligonos(1)), mundo.operador)
    assert [item['motivo'] for item in previa['revisao']] == ['abaixo_do_limiar']
    assert previa['revisao'][0]['sugerido'] is None
    assert previa['nos_sugeridos'] == [None]


# --- colunas da prévia (spec 012 T7.1, R24): preenchida, tipo derivado e quantidade ------------------------------------------

@pytest.mark.parametrize('valor', [0, 0.0, False, 'x', ' x '])
def test_valor_preenchido_inclui_zero_e_falso(valor):
    assert publicacao._preenchida(valor) is True


@pytest.mark.parametrize('valor', [None, '', '   ', '\t'])
def test_ausente_vazio_ou_so_espaco_nao_conta_como_preenchido(valor):
    assert publicacao._preenchida(valor) is False


@pytest.mark.parametrize(('valores', 'tipo'), [
    ([1, 2.5, None], 'numero'),
    ([0, 0], 'numero'),  # zero é número preenchido (ausente ≠ zero)
    ([True, None, False], 'booleano'),
    (['a', '', None], 'texto'),
    ([1, 'a'], 'texto'),  # mistura: texto
    ([True, 1], 'texto'),  # bool não é número: mistura vira texto
    ([None, '', '  '], None),  # coluna vazia: sem tipo, não é texto
    ([], None),
])
def test_tipo_da_coluna_vem_dos_valores_preenchidos(valores, tipo):
    assert publicacao._tipo_da_coluna(valores) == tipo


def test_colunas_detalhe_conta_preenchidas_e_mantem_a_ordem_do_arquivo():
    previa = SimpleNamespace(campos=('valor', 'obs', 'vazia'), feicoes=[
        SimpleNamespace(valores={'valor': 0, 'obs': 'sintetico', 'vazia': ''}),
        SimpleNamespace(valores={'valor': None, 'obs': '  ', 'vazia': None}),
        SimpleNamespace(valores={'valor': 3, 'obs': None, 'vazia': ' '}),
    ])
    assert publicacao._colunas_detalhe(previa) == [
        {'nome': 'valor', 'tipo': 'numero', 'preenchidas': 2},
        {'nome': 'obs', 'tipo': 'texto', 'preenchidas': 1},
        {'nome': 'vazia', 'tipo': None, 'preenchidas': 0},
    ]


# --- revisão: vigente intocada, marcas por item e guarda por item (015 R3, R15, A2, A20, A28, A32, A41, A44, A46) --------


def _aprovar(rev, pessoa, justificativa='Aprovação sintética'):
    atual = RevisaoEstudo.objects.get(pk=rev.pk)
    if not atual.resumo_mudanca:
        revisao.editar(pessoa, atual, 'Resumo sintético', '', '', atual.edicao)
        atual.refresh_from_db()
    return revisao.tornar_vigente(pessoa, atual, justificativa, atual.edicao)


def _cultura_e_divisao():
    """Um polígono com a coluna do nó e a coluna de cultura."""
    return geojson([{
        'type': 'Feature', 'properties': {'no': 'G1', 'cult': 'Soja'},
        'geometry': {'type': 'Polygon', 'coordinates': [QUADRADO]},
    }])


def test_publicar_com_vigente_existente_nao_altera_a_vigente(camadas, mundo):
    # A2: o envio em análise nunca toca a vigente; a nova versão fica só na revisão em análise.
    primeira = _publicar(mundo, _criar(mundo, _poligonos()))
    vigente = _aprovar(primeira.revisao_de_entrada, mundo.operador)
    item_vigente = ItemRevisao.objects.get(revisao=vigente, camada_id=primeira.camada_id)
    antes = (item_vigente.pk, item_vigente.versao_id)
    segunda = _publicar(mundo, _criar(mundo, _poligonos()), camada_id=primeira.camada_id)
    item_vigente.refresh_from_db()
    assert antes == (item_vigente.pk, item_vigente.versao_id)
    assert segunda.revisao_de_entrada_id != vigente.pk
    assert _item_da(segunda).versao_id == segunda.pk


def test_limite_e_cultura_vao_para_o_item_e_o_limite_em_ponto_recusa(camadas, mundo):
    versao = _publicar(mundo, _criar(mundo, _cultura_e_divisao()), nos=(), coluna_no='no', limite=True,
                       coluna_cultura='cult', nome='Divisao')
    item = _item_da(versao)
    assert (item.coluna_no, item.coluna_cultura, item.limite) == ('no', 'cult', True)

    ponto = _criar(mundo)  # pontos, sem polígono
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, ponto, limite=True, nome='Ponto')
    assert 'polígono' in excinfo.value.erros[0]
    assert _contagem() == antes


def test_coluna_cultura_inexistente_oculta_ou_sem_divisao_recusa(camadas, mundo):
    for kwargs, mensagem in (
        ({'coluna_cultura': 'nao_existe'}, 'não existe no arquivo'),
        ({'coluna_cultura': 'cult'}, 'só vale no item que é divisão'),
    ):
        envio = _criar(mundo, _cultura_e_divisao())
        antes = _contagem()
        with pytest.raises(RecusaPublicacao) as excinfo:
            _publicar(mundo, envio, nos=(), nome='Sem divisão', **kwargs)
        assert mensagem in excinfo.value.erros[0]
        assert _contagem() == antes

    envio = _criar(mundo, _cultura_e_divisao())
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, nos=(), coluna_no='no', coluna_cultura='cult', ocultos=('cult',), nome='Oculta')
    assert 'oculta' in excinfo.value.erros[0]


def test_segundo_limite_na_mesma_revisao_e_recusado_sem_gravar(camadas, mundo):
    _publicar(mundo, _criar(mundo, _poligonos()), limite=True, nome='Limite A')
    envio = _criar(mundo, _poligonos())
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, limite=True, nome='Limite B')
    assert 'limite' in excinfo.value.erros[0]
    assert _contagem() == antes


def test_reenvio_sem_a_coluna_herdada_recusa_sem_gravar(camadas, mundo):
    # A44: a marca herdada é revalidada contra o arquivo novo.
    primeira = _publicar(mundo, _criar(mundo, _cultura_e_divisao()), nos=(), coluna_no='no', coluna_cultura='cult',
                         nome='Divisao')
    envio_sem_cultura = _criar(mundo, _divisao({'G1': BIG}))
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio_sem_cultura, nos=(), camada_id=primeira.camada_id, nome='Divisao')
    assert 'cultura' in excinfo.value.erros[0]
    assert _contagem() == antes


def test_guarda_de_camada_esperada_olha_o_item_nao_a_camada(camadas, mundo):
    # A28: a reserva `Camada.camada_esperada` sozinha não ocupa o vínculo; só o item da revisão ocupa.
    esperada = _esperada(mundo, geometrias=('poligono',))
    Camada.objects.create(estudo=mundo.estudo, empresa_id=mundo.x.pk, fazenda_id=mundo.f1.pk, nome='Reserva antiga',
                          camada_esperada=esperada)
    versao = _publicar(mundo, _criar(mundo, _poligonos()), nome='Nova', camada_esperada_id=esperada.pk)
    assert _item_da(versao).camada_esperada_id == esperada.pk


def test_reenvio_de_camada_retirada_usa_a_reserva_livre_da_camada(camadas, mundo):
    # A41: camada retirada e reenviada pelo `camada_id`; a camada esperada omitida vem da reserva, se livre.
    esperada = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), nome='Camada', camada_esperada_id=esperada.pk)
    camada = Camada.objects.get(pk=primeira.camada_id)
    Camada.objects.filter(pk=camada.pk).update(camada_esperada=esperada)  # reserva de camada legada
    revisao_atual = RevisaoEstudo.objects.get(pk=primeira.revisao_de_entrada_id)
    item = ItemRevisao.objects.get(revisao=revisao_atual, camada=camada)
    revisao.retirar_item(mundo.operador, revisao_atual, item, revisao_atual.edicao)
    versao = _publicar(mundo, _criar(mundo, _poligonos()), camada_id=camada.pk, nome='Camada')
    assert _item_da(versao).camada_esperada_id == esperada.pk


def test_camada_esperada_de_trabalho_acompanha_editar_item(camadas, mundo):
    # A46: depois de `editar_item`, a publicação com o vínculo omitido mantém o vínculo novo do item.
    esperada_x = _esperada(mundo, geometrias=('poligono',))
    esperada_y = _esperada(mundo, geometrias=('poligono',))
    primeira = _publicar(mundo, _criar(mundo, _poligonos()), nome='Camada', camada_esperada_id=esperada_x.pk)
    revisao_atual = RevisaoEstudo.objects.get(pk=primeira.revisao_de_entrada_id)
    item = ItemRevisao.objects.get(revisao=revisao_atual, camada_id=primeira.camada_id)
    revisao.editar_item(mundo.operador, revisao_atual, item, revisao_atual.edicao, vinculo=esperada_y)
    segunda = _publicar(mundo, _criar(mundo, _poligonos()), camada_id=primeira.camada_id, nome='Camada')
    assert _item_da(segunda).camada_esperada_id == esperada_y.pk


# --- esquema de atributos (spec 017, fase 1; T1.6a, T1.7; R2, R7, R8, C3, C7). Dado sintético. -----------------------

def _esquema_pontos(mundo, brutos):
    """Camada esperada de pontos com esquema (sintético); a publicação com `camada_esperada_id` usa esse esquema."""
    from catalogo.esquema import criar_esquema
    esperada = _esperada(mundo, geometrias=('ponto',), tema=mundo.tema)
    return esperada, criar_esquema(mundo.x, esperada, brutos)


def test_publicar_com_esquema_grava_o_esquema_e_o_tipo_de_cada_atributo(camadas, mundo):
    esperada, esquema = _esquema_pontos(mundo, [
        {'nome': 'valor', 'rotulo': 'Valor', 'tipo': 'numero', 'ordem': 1},
        {'nome': 'obs', 'rotulo': 'Observação', 'tipo': 'texto', 'ordem': 2},
    ])
    versao = _publicar(mundo, _criar(mundo), camada_esperada_id=esperada.pk)
    assert versao.esquema_id == esquema.pk  # T1.6a: a versão guarda o esquema usado
    atributo = AtributoVersao.objects.get(versao=versao, nome='valor')
    assert (atributo.tipo, atributo.obrigatorio, atributo.derivado) == ('numero', False, False)
    assert atributo.esquema_atributo.nome == 'valor'


def test_nova_versao_do_esquema_nao_muda_a_versao_publicada(camadas, mundo):
    from catalogo.esquema import criar_esquema
    esperada, esquema_v1 = _esquema_pontos(mundo, [{'nome': 'valor', 'rotulo': 'Valor', 'tipo': 'numero'}])
    versao = _publicar(mundo, _criar(mundo), camada_esperada_id=esperada.pk)
    criar_esquema(mundo.x, esperada, [{'nome': 'valor', 'rotulo': 'Valor', 'tipo': 'texto'}])
    versao.refresh_from_db()
    assert versao.esquema_id == esquema_v1.pk  # A1: a publicada segue com a versão que usou
    assert AtributoVersao.objects.get(versao=versao, nome='valor').tipo == 'numero'


def test_obrigatoria_ausente_recusa_a_publicacao_sem_gravar_nada(camadas, mundo):
    esperada, _ = _esquema_pontos(mundo, [{'nome': 'obs', 'rotulo': 'Obs', 'tipo': 'texto', 'obrigatoriedade': 'obrigatoria'}])
    envio = _criar(mundo)
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, camada_esperada_id=esperada.pk)
    assert excinfo.value.erros == ['linha 2: obs: obrigatório ausente']  # a segunda feição tem obs ausente
    assert _contagem() == antes  # recusa desfaz tudo (R13)


def test_valor_fora_da_faixa_recusa_a_publicacao_sem_mostrar_o_valor(camadas, mundo):
    esperada, _ = _esquema_pontos(mundo, [{'nome': 'valor', 'rotulo': 'Valor', 'tipo': 'numero', 'faixa_maxima': '-1'}])
    envio = _criar(mundo)
    antes = _contagem()
    with pytest.raises(RecusaPublicacao) as excinfo:
        _publicar(mundo, envio, camada_esperada_id=esperada.pk)
    assert excinfo.value.erros == ['linha 1: valor: fora da faixa']  # o zero da 1ª feição; a 2ª é ausente, sem alerta
    assert '-1' not in excinfo.value.erros[0]  # erro sem valor de célula (C7)
    assert _contagem() == antes


def test_camada_sem_esquema_publica_como_antes(camadas, mundo):
    esperada = _esperada(mundo, geometrias=('ponto',), tema=mundo.tema)
    versao = _publicar(mundo, _criar(mundo), camada_esperada_id=esperada.pk)
    assert versao.esquema_id is None  # sem esquema, nada a conferir e nada gravado (ausente não vira valor)
    assert AtributoVersao.objects.filter(versao=versao, esquema_atributo__isnull=False).count() == 0


def test_restricao_nao_entra_na_versao_e_marca_depois_muda_a_leitura_da_versao_antiga(
        camadas, mundo, fabrica_pessoa, conceder_direto):
    # T1.6a (R2 x R33, C3): a versão não copia a restrição. Marca criada depois da publicação vale para a versão antiga;
    # nova versão do esquema não muda a restrição. Dado sintético.
    from catalogo.atributos import atributos_visiveis
    from catalogo.esquema import criar_esquema
    from catalogo.padroes_pessoais import carregar_padroes_pessoais
    from permissao.categorias_dado import NOME_CATEGORIA_PESSOAL
    from permissao.models import CategoriaDado

    esperada, _esquema = _esquema_pontos(mundo, [
        {'nome': 'valor', 'rotulo': 'Valor', 'tipo': 'numero', 'ordem': 1},
        {'nome': 'obs', 'rotulo': 'Observação', 'tipo': 'texto', 'ordem': 2},
    ])
    versao = _publicar(mundo, _criar(mundo), camada_esperada_id=esperada.pk)
    tecnica = fabrica_pessoa('Tecnica sintetica')
    conceder_direto(tecnica, mundo.cargos['tecnico'], mundo.f1)
    assert 'obs' in {a.nome for a in atributos_visiveis(tecnica, versao)}

    carregar_padroes_pessoais(mundo.x)
    categoria = CategoriaDado.objects.get(empresa=mundo.x, nome=NOME_CATEGORIA_PESSOAL)
    MarcaAtributo.objects.create(empresa=mundo.x, camada_esperada=esperada, nome='obs', categoria_dado=categoria,
                                 rotulo_do_mapa=False, definida_por_id=None)
    criar_esquema(mundo.x, esperada, [
        {'nome': 'valor', 'rotulo': 'Valor', 'tipo': 'numero', 'ordem': 1},
        {'nome': 'obs', 'rotulo': 'Observação', 'tipo': 'texto', 'ordem': 2},
    ])

    assert 'obs' not in {a.nome for a in atributos_visiveis(tecnica, versao)}
    com_categoria = fabrica_pessoa('Tecnica com categoria')
    conceder_direto(com_categoria, mundo.cargos['tecnico'], mundo.f1, categorias=(categoria,))
    assert 'obs' in {a.nome for a in atributos_visiveis(com_categoria, versao)}
    assert 'categoria_dado' not in {c.name for c in AtributoVersao._meta.get_fields()}
