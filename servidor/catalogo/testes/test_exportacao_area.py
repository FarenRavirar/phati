"""Exportação GeoJSON da divisão e do limite vigentes (spec 015, R16, R27; A34).

Caminho feliz com atributos visíveis, fonte e data; negativo sem `exportar_dados`, estudo arquivado e acima do teto.
Cultura oculta não sai. O evento `dados_exportados` leva a quantidade, sem valor de atributo. Dado sintético.
"""

import pytest
from datetime import date
from types import SimpleNamespace
from uuid import uuid4

from django.contrib.gis.geos import GEOSGeometry
from django.core.exceptions import PermissionDenied
from django.utils import timezone

from catalogo import atributos
from catalogo.exportacao_area import RecusaExportacao, _feature, exportar_area
from catalogo.ingestao import Limites
from catalogo.models import AtributoVersao, Estudo, VersaoCamada
from catalogo.testes.suporte_area import atributo, feicao, item, nova_camada, revisao
from comum.models import EventoAuditoria
from permissao.models import Cargo, CargoPermissao

pytestmark = pytest.mark.django_db


def _admin(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin da exportacao')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    return admin


def _divisao(fazenda, pessoa, *, tipo='divisao'):
    estudo, camada, versao = nova_camada(fazenda, pessoa)
    revisao_ = revisao(estudo, pessoa)
    marcas = {'limite': True} if tipo == 'limite' else {'coluna_no': 'NOME'}
    item(revisao_, camada, versao, **marcas)
    return estudo, versao


def test_exporta_divisao_com_atributos_visiveis_fonte_data_e_audita(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, versao = _divisao(cenario.f1, admin)
    VersaoCamada.objects.filter(pk=versao.pk).update(data_referencia=date(2025, 12, 31))
    atributo(versao, 'cultura')
    atributo(versao, 'segredo', visivel=False)
    feicao(versao, sub_area=cenario.t1, valores={'cultura': 'Soja', 'segredo': 'nao sai'})
    feicao(versao, sub_area=cenario.g2, valores={'cultura': 'Milho'})

    colecao = exportar_area(admin, estudo, 'divisao')

    assert colecao['type'] == 'FeatureCollection'
    assert len(colecao['features']) == 2  # `ver` na fazenda inteira
    propriedades = colecao['features'][0]['properties']
    assert propriedades['cultura'] == 'Soja'
    assert 'segredo' not in propriedades
    assert propriedades['fonte'] == 'Levantamento sintetico'
    assert propriedades['data'] == '2025-12-31'
    evento = EventoAuditoria.objects.get(acao='dados_exportados')
    assert evento.detalhes == {'quantidade': 2, 'formato': 'geojson', 'tipo': 'divisao'}
    assert evento.alvo_id == estudo.pk


def test_exporta_limite_e_respeita_o_alcance_de_no(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, versao = _divisao(cenario.f1, admin, tipo='limite')
    feicao(versao, sub_area=cenario.t1)
    feicao(versao, sub_area=cenario.g2)
    # `ver` só no T1, `exportar_dados` na fazenda inteira: a ação passa e o alcance corta as demais feições.
    cargo_exportador = Cargo.objects.create(empresa=cenario.x, nome='Exportador da fazenda', base='tecnico')
    CargoPermissao.objects.create(cargo=cargo_exportador, permissao_id='exportar_dados')
    exportador = fabrica_pessoa('Exportador da fazenda')
    conceder_direto(exportador, cargo_exportador, cenario.x)
    conceder_direto(exportador, cenario.cargos_x['usuario'], cenario.t1)

    colecao = exportar_area(exportador, estudo, 'limite')

    assert len(colecao['features']) == 1
    assert colecao['features'][0]['geometry'] is not None


def test_sem_exportar_dados_e_negado(cenario, fabrica_pessoa, conceder_direto):
    leitor = fabrica_pessoa('Leitor')
    conceder_direto(leitor, cenario.cargos_x['usuario'], cenario.x)
    estudo, _ = _divisao(cenario.f1, leitor)

    with pytest.raises(PermissionDenied):
        exportar_area(leitor, estudo, 'divisao')


def test_estudo_arquivado_nao_exporta(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, _ = _divisao(cenario.f1, admin)
    Estudo.objects.filter(pk=estudo.pk).update(arquivada_em=timezone.now(), arquivada_por=admin, arquivamento=uuid4())
    estudo.refresh_from_db()

    with pytest.raises(PermissionDenied):
        exportar_area(admin, estudo, 'divisao')


def test_estudo_arquivado_depois_da_leitura_nao_exporta(cenario, fabrica_pessoa, conceder_direto):
    """A instância da rota pode estar velha: o serviço relê o estudo dentro da transação (R22)."""
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, _ = _divisao(cenario.f1, admin)
    Estudo.objects.filter(pk=estudo.pk).update(arquivada_em=timezone.now(), arquivada_por=admin, arquivamento=uuid4())
    # Sem `refresh_from_db`: o objeto ainda diz `arquivada_em=None`, e a leitura nova dentro do serviço é que barra.
    assert estudo.arquivada_em is None

    with pytest.raises(PermissionDenied):
        exportar_area(admin, estudo, 'divisao')


def test_exportacao_atendida_sem_feicoes_audita_quantidade_zero(cenario, fabrica_pessoa, conceder_direto):
    """R16: exportação atendida com 0 feições ainda grava `dados_exportados` com `quantidade` 0."""
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, _ = _divisao(cenario.f1, admin)

    colecao = exportar_area(admin, estudo, 'divisao')

    assert colecao == {'type': 'FeatureCollection', 'features': []}
    evento = EventoAuditoria.objects.get(acao='dados_exportados')
    assert evento.detalhes == {'quantidade': 0, 'formato': 'geojson', 'tipo': 'divisao'}


def test_sem_item_vigente_devolve_colecao_vazia(cenario, fabrica_pessoa, conceder_direto):
    """Sem divisão vigente a resposta é um arquivo vazio, e ele é exportação atendida: audita quantidade 0.

    R16 vale para toda exportação atendida; o retorno antecipado sem item não pode pular a auditoria.
    """
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, _ = _divisao(cenario.f1, admin, tipo='limite')

    assert exportar_area(admin, estudo, 'divisao') == {'type': 'FeatureCollection', 'features': []}
    evento = EventoAuditoria.objects.get(acao='dados_exportados')
    assert evento.detalhes == {'quantidade': 0, 'formato': 'geojson', 'tipo': 'divisao'}
    assert evento.alvo_id == estudo.pk


def test_acima_do_teto_recusa_sem_exportar(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, versao = _divisao(cenario.f1, admin)
    feicao(versao, sub_area=cenario.t1)
    feicao(versao, sub_area=cenario.g2)

    with pytest.raises(RecusaExportacao) as erro:
        exportar_area(admin, estudo, 'divisao', limites=Limites(feicoes=1))
    assert 'limite de 1 feições' in str(erro.value)
    assert not EventoAuditoria.objects.filter(acao='dados_exportados').exists()


def test_tipo_desconhecido_e_recusado(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, _ = _divisao(cenario.f1, admin)

    with pytest.raises(RecusaExportacao):
        exportar_area(admin, estudo, 'poligono')


def test_sem_exportar_dados_tipo_desconhecido_continua_negado(cenario, fabrica_pessoa, conceder_direto):
    """A permissão vem antes do tipo: sem a ação, a resposta é 404, nunca um 400 de parâmetro."""
    leitor = fabrica_pessoa('Leitor sem exportar')
    conceder_direto(leitor, cenario.cargos_x['usuario'], cenario.x)
    estudo, _ = _divisao(cenario.f1, leitor)

    with pytest.raises(PermissionDenied):
        exportar_area(leitor, estudo, 'poligono')


def test_feicao_exportada_converte_para_wgs84():
    """RFC 7946 §4: a geometria sai em WGS 84, como a prévia de publicação; coordenada projetada não vaza."""
    utm = GEOSGeometry('POINT(500000 1000000)', srid=31982)

    feature = _feature(SimpleNamespace(geometria=utm, valores={}), set(), 'fonte', None)

    longitude, latitude = feature['geometry']['coordinates']
    assert -180 <= longitude <= 180
    assert -90 <= latitude <= 90


def test_exportacao_entrega_o_valor_validado_no_geojson_ponta_a_ponta(cenario, fabrica_pessoa, conceder_direto):
    """Ponta a ponta com `exportar_area` real: o valor validado (não o importado) sai no GeoJSON da feição exportada."""
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    tecnico = fabrica_pessoa('Tecnica da exportacao')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.x)
    estudo, versao = _divisao(cenario.f1, admin)
    AtributoVersao.objects.create(versao=versao, empresa_id=versao.empresa_id, fazenda_id=versao.fazenda_id, nome='cultura', tipo='texto')
    feicao_validada = feicao(versao, sub_area=cenario.t1, valores={'cultura': 'Soja'})
    proposta = atributos.propor_valor(tecnico, feicao_validada.pk, 'cultura', 'Milho validado')
    atributos.decidir_proposta(admin, proposta.pk, aceitar=True)
    colecao = exportar_area(admin, estudo, 'divisao')
    propriedades = {f['properties'].get('cultura') for f in colecao['features']}
    assert 'Milho validado' in propriedades  # o validado sai
    assert 'Soja' not in propriedades  # o importado antigo não sai onde há validado


def test_limite_exato_exporta_e_limite_mais_um_recusa_sem_carregar_a_versao_inteira(cenario, fabrica_pessoa, conceder_direto):
    """Teto de feições: no limite exato a exportação sai; com uma a mais, recusa e a consulta traz no máximo teto + 1 linhas."""
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, versao = _divisao(cenario.f1, admin)
    for _ in range(3):
        feicao(versao, sub_area=cenario.t1, valores={})
    assert len(exportar_area(admin, estudo, 'divisao', limites=Limites(feicoes=3))['features']) == 3
    with pytest.raises(RecusaExportacao) as recusa:
        exportar_area(admin, estudo, 'divisao', limites=Limites(feicoes=2))
    assert recusa.value.codigo == 'teto'
    # Mutação (carregar tudo antes do teto) faz a consulta trazer as 3 linhas e este teste falhar: ver o `[:limite + 1]`.
    from django.test.utils import CaptureQueriesContext
    from django.db import connection
    with CaptureQueriesContext(connection) as consultas:
        with pytest.raises(RecusaExportacao):
            exportar_area(admin, estudo, 'divisao', limites=Limites(feicoes=2))
    sql = [q['sql'] for q in consultas.captured_queries if 'catalogo_feicao' in q['sql'] and 'LIMIT' in q['sql']]
    assert sql, 'a consulta de feições tem de trazer LIMIT (teto + 1)'
    # Teto 2 vira `LIMIT 3` na consulta principal (achado 14 da PR 172): só a presença de LIMIT não basta, o valor é que prova o corte.
    assert any(' LIMIT 3' in trecho for trecho in sql), sql
