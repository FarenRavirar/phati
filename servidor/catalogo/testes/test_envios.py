"""Envio em prévia (008 T2.4; R12, R13, R15, R16): criação ponta a ponta, recusa sem arquivo nem linha, permissão e RLS.

Gravado pela conexão padrão e lido pelo papel `app` (RLS), como em test_rls.py. Dado sintético (R17)."""

import hashlib
from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from django.core.exceptions import PermissionDenied
from django.db import connections, transaction

from catalogo import envios, original
from catalogo.ingestao import Limites, RecusaIngestao
from catalogo.models import (Camada, CamadaEsperada, EnvioCamada, Estudo, Feicao, ItemRevisao, RevisaoEstudo, Tema,
                             VersaoCamada)
from catalogo.testes.test_ingestao import geojson, kml, placemark_poligono, placemark_ponto, ponto_geojson, shapefile, zip_com
from permissao.contexto import fixar_contexto

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])


@pytest.fixture
def camadas(settings, tmp_path):
    settings.CAMADAS_DIR = tmp_path / 'camadas'
    settings.CAMADAS_DIR.mkdir()
    return settings.CAMADAS_DIR


@pytest.fixture
def mundo(catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto):
    """Operador com `publicar_camada` pela concessão do cargo de administrador da empresa X (não pela plataforma)."""
    m = SimpleNamespace(x=cenario.x, f1=cenario.f1, f2=cenario.f2)
    m.operador = fabrica_pessoa('Operadora Sintética')
    conceder_direto(m.operador, cenario.cargos_x['administrador'], cenario.x)
    m.sem_permissao = fabrica_pessoa('Sem Permissao')
    return m


def _envio_valido():
    return geojson([ponto_geojson()])


def _kml_hostil():
    return b'<!DOCTYPE kml [<!ENTITY e SYSTEM "file:///etc/passwd">]><kml><Document/></kml>'


def _arquivos(camadas):
    return sorted(p.name for p in camadas.iterdir())


def test_envio_valido_cria_linha_com_nome_interno_e_hash(camadas, mundo):
    envio = envios.criar_envio(mundo.operador, mundo.f1, _envio_valido())
    assert envio.hash_original == hashlib.sha256(_envio_valido()).hexdigest()
    assert envio.arquivo_temporario in _arquivos(camadas)
    assert original.ler(envio.arquivo_temporario, envio.hash_original) == _envio_valido()


def test_kml_hostil_e_recusado_sem_arquivo_e_sem_linha(camadas, mundo):
    antes = EnvioCamada.objects.count()
    hostil = _kml_hostil()
    with pytest.raises(RecusaIngestao):
        envios.criar_envio(mundo.operador, mundo.f1, hostil)
    assert _arquivos(camadas) == []
    assert EnvioCamada.objects.count() == antes


def test_shapefile_sem_prj_e_recusado_sem_arquivo_e_sem_linha(camadas, mundo):
    antes = EnvioCamada.objects.count()
    sem_prj = shapefile(1, [('ponto', -48.3, -10.7)], prj=None, sem=('prj',))
    with pytest.raises(RecusaIngestao):
        envios.criar_envio(mundo.operador, mundo.f1, sem_prj)
    assert _arquivos(camadas) == []
    assert EnvioCamada.objects.count() == antes


def test_falha_ao_gravar_a_linha_apaga_o_original(camadas, mundo, monkeypatch):
    def falha(**campos):
        raise RuntimeError('banco caiu (simulado)')

    monkeypatch.setattr(EnvioCamada.objects, 'create', falha)
    envio = _envio_valido()
    with pytest.raises(RuntimeError):
        envios.criar_envio(mundo.operador, mundo.f1, envio)
    assert _arquivos(camadas) == []


def test_quem_nao_tem_permissao_nao_grava_nada(camadas, mundo):
    antes = EnvioCamada.objects.count()
    envio = _envio_valido()
    with pytest.raises(PermissionDenied):
        envios.criar_envio(mundo.sem_permissao, mundo.f1, envio)
    assert _arquivos(camadas) == []  # a permissão é checada antes de gravar
    assert EnvioCamada.objects.count() == antes


def test_papel_app_so_enxerga_envio_da_propria_fazenda(camadas, mundo):
    envio_f1 = envios.criar_envio(mundo.operador, mundo.f1, _envio_valido())
    envio_f2 = envios.criar_envio(mundo.operador, mundo.f2, _envio_valido())
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        consulta.execute("SELECT set_config('app.plataforma', '', true), set_config('app.empresas', '', true), "
                         "set_config('app.empresas_de_fazendas', '', true), set_config('app.fazendas', %s, true)",
                         [str(mundo.f1.pk)])
        fixar_contexto(consulta, '', '', '', str(mundo.f1.pk))
        consulta.execute('SELECT id FROM catalogo_envio_camada')
        visiveis = {linha[0] for linha in consulta.fetchall()}
    assert envio_f1.pk in visiveis
    assert envio_f2.pk not in visiveis  # negativo: envio de outra fazenda não aparece para o papel app


def test_sem_assinatura_o_papel_app_nao_enxerga_envio(camadas, mundo):
    envios.criar_envio(mundo.operador, mundo.f1, _envio_valido())
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        consulta.execute('SELECT count(*) FROM catalogo_envio_camada')
        assert consulta.fetchone()[0] == 0


def test_falha_depois_do_insert_na_saida_da_permissao_apaga_o_original(camadas, mundo, monkeypatch):
    # Achado 1: exceção depois da gravação (saída do contexto de permissão) deixava o original no disco.
    @contextmanager
    def saida_falha(pessoa, acao):
        yield
        raise RuntimeError('falha na saída da permissão (simulado)')

    monkeypatch.setattr(envios, 'com_permissao', saida_falha)
    envio = _envio_valido()
    with pytest.raises(RuntimeError):
        envios.criar_envio(mundo.operador, mundo.f1, envio)
    assert _arquivos(camadas) == []


def test_entrada_acima_do_limite_e_recusada_antes_de_gravar(camadas, mundo, monkeypatch):
    # Achado 2: o limite de tamanho vale antes de gravar, com a mesma mensagem de ingerir_envio.
    monkeypatch.setattr(envios, 'LIMITES_PADRAO', Limites(tamanho_bytes=10))
    antes = EnvioCamada.objects.count()
    envio = _envio_valido()
    with pytest.raises(RecusaIngestao) as excinfo:
        envios.criar_envio(mundo.operador, mundo.f1, envio)
    assert excinfo.value.erros == ['arquivo acima do limite de tamanho']
    assert _arquivos(camadas) == []
    assert EnvioCamada.objects.count() == antes


def _feicao(coordenadas):
    return {'type': 'Feature', 'properties': {}, 'geometry': {'type': 'Point', 'coordinates': coordenadas}}


# Cada recusa de R6 e de R16 do gate T2.8: nenhuma linha nova, nenhuma feição, nenhum arquivo em CAMADAS_DIR.
RECUSAS = {
    'nan_geojson': geojson([ponto_geojson()]).decode().replace('-48.3', 'NaN').encode(),
    'infinito_geojson': geojson([ponto_geojson()]).decode().replace('-48.3', 'Infinity').encode(),
    'fora_da_faixa': geojson([ponto_geojson(x=200.0)]),
    'anel_aberto': geojson([{'type': 'Feature', 'properties': {}, 'geometry': {'type': 'Polygon', 'coordinates': [
        [[-48.3, -10.7], [-48.29, -10.7], [-48.29, -10.69], [-48.3, -10.69]]]}}]),
    'geometria_invalida': geojson([{'type': 'Feature', 'properties': {}, 'geometry': {'type': 'Polygon', 'coordinates': [
        [[0, 0], [1, 1], [1, 0], [0, 1], [0, 0]]]}}]),
    'tipo_misturado': kml(placemark_ponto('-48.3,-10.7'), placemark_poligono('-48.3,-10.7 -48.29,-10.7 -48.29,-10.69 -48.3,-10.7')),
    'kml_nan': kml(placemark_ponto('NaN,-10.7')),
    'kml_nao_numerico': kml(placemark_ponto('abc,-10.7')),
    'kml_doctype_hostil': b'<!DOCTYPE kml [<!ENTITY e SYSTEM "file:///etc/passwd">]>' + kml(placemark_ponto('-48.3,-10.7')),
    'camada_vazia': geojson([]),
    'shapefile_nan': shapefile(1, [('ponto', float('nan'), -10.7)]),
    'shapefile_sem_prj': shapefile(1, [('ponto', -48.3, -10.7)], prj=None, sem=('prj',)),
    'zip_caminho_fora': zip_com({'../fora.kml': kml(placemark_ponto('1,2'))}),
    'tipo_nao_suportado': b'texto puro sem formato',
}


@pytest.mark.parametrize('nome', sorted(RECUSAS))
def test_recusa_nao_deixa_linha_feicao_versao_nem_arquivo(camadas, mundo, nome):
    antes = (EnvioCamada.objects.count(), Feicao.objects.count(), VersaoCamada.objects.count())
    with pytest.raises((RecusaIngestao, PermissionDenied)) as excinfo:
        envios.criar_envio(mundo.operador, mundo.f1, RECUSAS[nome])
    assert isinstance(excinfo.value, RecusaIngestao), nome  # recusa de conteúdo, não de permissão
    depois = (EnvioCamada.objects.count(), Feicao.objects.count(), VersaoCamada.objects.count())
    assert depois == antes, nome
    assert _arquivos(camadas) == [], nome


def test_envio_valido_nao_cria_versao_nem_feicao(camadas, mundo):
    # R12: a prévia não persiste versão nem feição; só a linha de envio temporário.
    antes = (VersaoCamada.objects.count(), Feicao.objects.count())
    envios.criar_envio(mundo.operador, mundo.f1, _envio_valido())
    depois = (VersaoCamada.objects.count(), Feicao.objects.count())
    assert depois == antes



# --- nome do arquivo, nome da camada e tipo (spec 012 T7.0, R24, Q22) -------------------------------------------------

@pytest.mark.parametrize(('bruto', 'esperado'), [
    ('../../etc/passwd', 'passwd'),  # caminho POSIX: só o último componente
    ('..\\..\\windows\\evil.kml', 'evil.kml'),  # caminho Windows
    ('<script>alert(1)</script>.geojson', 'script.geojson'),  # `<>` some; a barra separa o componente antes
    ('camada\x00.kml', 'camada.kml'),  # byte nulo some
    ('linha\nquebra.kml', 'linhaquebra.kml'),  # controle some
    ('  espaços.kml  ', 'espaços.kml'),
    ('', None),  # vazio vira NULL, nunca string vazia
    ('   ', None),
    ('..', None),
    ('.', None),
    ('/', None),
    (None, None),  # ausente
])
def test_nome_original_e_sanitizado_antes_de_gravar(camadas, mundo, bruto, esperado):
    envio = envios.criar_envio(mundo.operador, mundo.f1, _envio_valido(), nome_original=bruto)
    envio.refresh_from_db()
    assert envio.nome_original == esperado
    assert envio.nome_original not in ('', '.', '..')


def test_nome_original_longo_e_cortado_no_limite_do_campo(camadas, mundo):
    envio = envios.criar_envio(mundo.operador, mundo.f1, _envio_valido(), nome_original='a' * 300 + '.geojson')
    envio.refresh_from_db()
    assert envio.nome_original == 'a' * 255  # cortado, não recusado
    assert _arquivos(camadas) == [envio.arquivo_temporario]


def test_envio_sem_os_campos_novos_fica_com_nulos(camadas, mundo):
    # Envio antigo (ou chamada sem os campos): a linha existe, os dois nomes ficam NULL e o contexto do estudo também.
    envio = envios.criar_envio(mundo.operador, mundo.f1, _envio_valido())
    envio.refresh_from_db()
    assert (envio.nome_original, envio.nome_camada) == (None, None)
    assert (envio.estudo_id, envio.camada_esperada_id) == (None, None)


def test_envio_com_os_campos_novos_grava_nome_e_nome_da_camada(camadas, mundo):
    envio = envios.criar_envio(mundo.operador, mundo.f1, _envio_valido(), nome_original='divisao.geojson',
                               nome_camada='APP 2026')
    envio.refresh_from_db()
    assert (envio.nome_original, envio.nome_camada) == ('divisao.geojson', 'APP 2026')
    assert EnvioCamada.objects.get(pk=envio.pk).nome_camada == 'APP 2026'  # lido de volta do banco, não do objeto em memória


def test_tipo_do_envio_foi_removido_do_modelo():
    # Spec 014, R7: o campo `tipo` saiu do envio; o tipo vem do estudo escolhido na publicação.
    assert 'tipo' not in {campo.name for campo in EnvioCamada._meta.get_fields()}


def test_criar_envio_nao_aceita_mais_o_parametro_tipo(camadas, mundo):
    antes = EnvioCamada.objects.count()
    dados = _envio_valido()
    with pytest.raises(TypeError):
        # Chamada no molde antigo, montada por dicionário: o pyright não a trata como assinatura válida, e o `TypeError`
        # confirma que o parâmetro saiu de vez (spec 014, R7).
        envios.criar_envio(mundo.operador, mundo.f1, dados, **{'tipo': 'Divisão'})
    assert _arquivos(camadas) == []
    assert EnvioCamada.objects.count() == antes


def test_envio_nasce_sem_estudo_e_sem_camada_esperada(camadas, mundo):
    # Envio solto (R7): sem contexto, os dois campos ficam nulos; "não prevista" é a camada publicada sem camada esperada.
    envio = envios.criar_envio(mundo.operador, mundo.f1, _envio_valido())
    envio.refresh_from_db()
    assert (envio.estudo_id, envio.camada_esperada_id) == (None, None)


def _estudo_com_esperada(mundo, tema=None, fazenda=None, nome='Estudo sintético', sigla='APP'):
    fazenda = fazenda or mundo.f1
    tema = tema or Tema.objects.create(empresa=mundo.x, nome='Tema sintético')
    estudo = Estudo.objects.create(empresa=mundo.x, fazenda=fazenda, tema=tema, nome=nome)
    esperada = CamadaEsperada.objects.create(
        tema=tema, empresa=mundo.x, sigla=sigla, nome='Área de Preservação', geometrias=['poligono'],
        obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1,
    )
    return estudo, esperada


def test_envio_com_camada_publicada_grava_o_vinculo(camadas, mundo):
    estudo, esperada = _estudo_com_esperada(mundo)
    camada = Camada.objects.create(estudo=estudo, empresa=mundo.x, fazenda=mundo.f1, nome='APP 2026',
                                   camada_esperada=esperada)
    envio = envios.criar_envio(mundo.operador, mundo.f1, _envio_valido(), estudo_id=estudo.pk,
                               camada_esperada_id=esperada.pk, camada_id=camada.publico_id)
    envio.refresh_from_db()
    assert (envio.estudo_id, envio.camada_esperada_id, envio.camada_id) == (estudo.pk, esperada.pk, camada.pk)


def _item_em_analise(estudo, esperada, pessoa):
    """Camada com o vínculo só no item da revisão em análise, como a publicação da Fase 2 grava (spec 015 R3)."""
    camada = Camada.objects.create(estudo=estudo, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                                   nome='APP 2026')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, numero=1,
        sistema_original='EPSG:4674', origem='Levantamento sintético', hash_original='d' * 64,
        caminho_original='d.bin', enviada_por=pessoa,
    )
    revisao = RevisaoEstudo.objects.create(
        empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, estudo=estudo, numero=1,
        estado='em_analise', criada_por=pessoa,
    )
    ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=versao, estudo=estudo,
                               camada_esperada=esperada, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id)
    return camada


def test_envio_com_vinculo_so_no_item_da_revisao_grava_o_vinculo(camadas, mundo):
    # Regressão da Fase 2: a publicação grava o vínculo só no item; criar o envio precisa ler o item, não só a reserva.
    estudo, esperada = _estudo_com_esperada(mundo)
    camada = _item_em_analise(estudo, esperada, mundo.operador)
    envio = envios.criar_envio(mundo.operador, mundo.f1, _envio_valido(), estudo_id=estudo.pk,
                               camada_esperada_id=esperada.pk, camada_id=camada.publico_id)
    envio.refresh_from_db()
    assert (envio.estudo_id, envio.camada_esperada_id, envio.camada_id) == (estudo.pk, esperada.pk, camada.pk)


def test_envio_com_camada_retirada_da_revisao_de_trabalho_recusa(camadas, mundo):
    # Achado de revisão: camada retirada da revisão de trabalho não volta pela reserva `Camada.camada_esperada`.
    estudo, esperada = _estudo_com_esperada(mundo)
    retirada = Camada.objects.create(estudo=estudo, empresa=mundo.x, fazenda=mundo.f1, nome='Retirada',
                                     camada_esperada=esperada)
    RevisaoEstudo.objects.create(
        empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, estudo=estudo, numero=1,
        estado='em_analise', criada_por=mundo.operador,
    )
    antes = EnvioCamada.objects.count()
    dados = _envio_valido()
    with pytest.raises(RecusaIngestao) as erro:
        envios.criar_envio(mundo.operador, mundo.f1, dados, estudo_id=estudo.pk,
                           camada_esperada_id=esperada.pk, camada_id=retirada.publico_id)
    assert erro.value.erros == ['camada não encontrada neste estudo']
    assert _arquivos(camadas) == []
    assert EnvioCamada.objects.count() == antes


def test_envio_com_camada_de_item_de_outra_esperada_recusa(camadas, mundo):
    # A leitura do item não pode aceitar qualquer camada: a esperada informada tem de ser a do item de trabalho.
    estudo, esperada = _estudo_com_esperada(mundo)
    outra = CamadaEsperada.objects.create(
        tema=esperada.tema, empresa=mundo.x, sigla='OUT', nome='Outra camada', geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=2, ordem_desenho=2,
    )
    camada = _item_em_analise(estudo, outra, mundo.operador)
    antes = EnvioCamada.objects.count()
    dados = _envio_valido()
    with pytest.raises(RecusaIngestao) as erro:
        envios.criar_envio(mundo.operador, mundo.f1, dados, estudo_id=estudo.pk,
                           camada_esperada_id=esperada.pk, camada_id=camada.publico_id)
    assert erro.value.erros == ['camada não encontrada neste estudo']
    assert _arquivos(camadas) == []
    assert EnvioCamada.objects.count() == antes


@pytest.mark.parametrize('caso', ['outro_estudo', 'sem_vinculo'])
def test_envio_com_camada_invalida_recusa_sem_arquivo_nem_linha(camadas, mundo, caso):
    estudo, esperada = _estudo_com_esperada(mundo)
    if caso == 'outro_estudo':
        outro, _ = _estudo_com_esperada(mundo, tema=esperada.tema, nome='Outro estudo', sigla='OUT')
        camada = Camada.objects.create(estudo=outro, empresa=mundo.x, fazenda=mundo.f1, nome='APP 2026',
                                       camada_esperada=esperada)
    else:
        camada = Camada.objects.create(estudo=estudo, empresa=mundo.x, fazenda=mundo.f1, nome='APP 2026')
    antes = EnvioCamada.objects.count()
    dados = _envio_valido()
    with pytest.raises(RecusaIngestao) as erro:
        envios.criar_envio(mundo.operador, mundo.f1, dados, estudo_id=estudo.pk,
                           camada_esperada_id=esperada.pk, camada_id=camada.publico_id)
    assert erro.value.erros == ['camada não encontrada neste estudo']
    assert _arquivos(camadas) == []
    assert EnvioCamada.objects.count() == antes


@pytest.mark.parametrize('com_estudo', [True, False])
def test_envio_com_camada_sem_camada_esperada_recusa_sem_arquivo_nem_linha(camadas, mundo, com_estudo):
    # O `camada_id` vem do link da linha do checklist, que só existe junto da camada esperada (R7). Sozinho, não há
    # vínculo a conferir, e a camada não pode ser pré-selecionada na confirmação sem camada esperada.
    estudo, _ = _estudo_com_esperada(mundo)
    camada = Camada.objects.create(estudo=estudo, empresa=mundo.x, fazenda=mundo.f1, nome='APP 2026')
    antes = EnvioCamada.objects.count()
    dados = _envio_valido()
    with pytest.raises(RecusaIngestao) as erro:
        envios.criar_envio(mundo.operador, mundo.f1, dados, estudo_id=estudo.pk if com_estudo else None,
                           camada_id=camada.publico_id)
    assert erro.value.erros == ['camada do envio exige camada esperada']
    assert _arquivos(camadas) == []
    assert EnvioCamada.objects.count() == antes


def test_envio_com_camada_de_outra_fazenda_recusa_sem_vazar(camadas, mundo):
    tema = Tema.objects.create(empresa=mundo.x, nome='Tema sintético')
    estudo_f2, esperada_f2 = _estudo_com_esperada(mundo, tema=tema, fazenda=mundo.f2, nome='Estudo F2')
    camada_f2 = Camada.objects.create(estudo=estudo_f2, empresa=mundo.x, fazenda=mundo.f2, nome='Nome secreto',
                                      camada_esperada=esperada_f2)
    estudo_f1, esperada_f1 = _estudo_com_esperada(mundo, tema=tema, sigla='OUT')
    dados = _envio_valido()
    with pytest.raises(RecusaIngestao) as erro:
        envios.criar_envio(mundo.operador, mundo.f1, dados, estudo_id=estudo_f1.pk,
                           camada_esperada_id=esperada_f1.pk, camada_id=camada_f2.publico_id)
    assert erro.value.erros == ['camada não encontrada neste estudo']
    assert 'Nome secreto' not in str(erro.value.erros)


@pytest.mark.parametrize(('bruto', 'esperado'), [('APP 2026', 'APP 2026'), ('   ', None), ('', None), (None, None)])
def test_nome_da_camada_valido_ou_ausente(camadas, mundo, bruto, esperado):
    envio = envios.criar_envio(mundo.operador, mundo.f1, _envio_valido(), nome_camada=bruto)
    envio.refresh_from_db()
    assert envio.nome_camada == esperado


@pytest.mark.parametrize('bruto', ['x' * 201, 'nome\x00hostil', 123])
def test_nome_da_camada_invalido_e_recusado_sem_arquivo_nem_linha(camadas, mundo, bruto):
    antes = EnvioCamada.objects.count()
    dados = _envio_valido()
    with pytest.raises(RecusaIngestao):
        envios.criar_envio(mundo.operador, mundo.f1, dados, nome_camada=bruto)
    assert _arquivos(camadas) == []
    assert EnvioCamada.objects.count() == antes


def test_sem_permissao_nao_valida_nem_grava_os_campos_novos(camadas, mundo):
    # Permissão vem antes da validação: quem não pode enviar recebe PermissionDenied, não a recusa do campo.
    dados = _envio_valido()
    with pytest.raises(PermissionDenied):
        envios.criar_envio(mundo.sem_permissao, mundo.f1, dados, nome_camada='x' * 201)
    assert _arquivos(camadas) == []
