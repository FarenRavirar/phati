"""Situação fundiária e cruzamento de geometria (spec 017, fase 4; R23 a R27 e R54; T4.1 a T4.5). Dado sintético.

Caminho feliz e infeliz: os três estados de certificação e o CHECK do banco; SIGEF não identificado que não altera SNCI (R24);
registro e upload sem `registrar_certificacao` (404 pela API e pela URL direta); arquivo inválido, arquivo acima do limite e
CAR recusado (T0.4j); matrícula de outra fazenda. A9: a geometria da feição fica igual antes e depois do cruzamento, e a
mutação que grava o cruzamento na `Feicao` faz o teste falhar (saída citada no relatório da tarefa).
"""

import hashlib
import json
from types import SimpleNamespace

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import IntegrityError, transaction
from django.test import Client

from catalogo import fundiario, original
from catalogo.models import CertificacaoFundiaria, CruzamentoGeometria, Feicao
from catalogo.testes.test_regras_acervo import _camada, _poligono, mundo  # noqa: F401 (fixture)
from comum.models import EventoAuditoria
from identidade import sessao
from permissao.models import Cargo, CargoPermissao

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])


@pytest.fixture(autouse=True)
def _catalogo_recarregado(catalogo_da_corrida):
    """O teste transacional esvazia o catálogo de permissões; recarrega antes do `cenario` (conftest)."""


@pytest.fixture
def camadas_dir(settings, tmp_path):
    """Disco privado de originais isolado por teste: o original gravado aparece aqui, e a checagem lê esta pasta."""
    settings.CAMADAS_DIR = str(tmp_path)
    return tmp_path


@pytest.fixture
def base(mundo, fabrica_pessoa, conceder_direto, camadas_dir):
    """Uma matrícula sintética (quadrado 0..1) na F1, uma pessoa com a ação de fábrica do Administrador e outra sem ela."""
    cenario = mundo.cenario
    versao = _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {'numero_matricula': 'M-1'})])
    admin = fabrica_pessoa('Administradora sintética')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    tecnico = fabrica_pessoa('Técnica sintética')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.x)
    return SimpleNamespace(cenario=cenario, feicao=Feicao.objects.get(versao=versao), admin=admin, tecnico=tecnico,
                           camadas_dir=camadas_dir)


def _token(pessoa):
    return {'Authorization': f'Bearer {sessao.emitir_acesso(pessoa, "teste")}'}


def _url_certificacao(base):
    return f'/api/v1/fazendas/{base.cenario.f1.pk}/certificacoes'


def _url_cruzamento(base):
    return f'/api/v1/fazendas/{base.cenario.f1.pk}/cruzamentos'


def _geojson(*poligonos, crs='urn:ogc:def:crs:EPSG::4674'):
    """Arquivo GeoJSON com CRS explícito (sem transformação); cada polígono é (x0, y0, x1, y1)."""
    feicoes = []
    for x0, y0, x1, y1 in poligonos:
        anel = [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]
        feicoes.append({'type': 'Feature', 'properties': {}, 'geometry': {'type': 'Polygon', 'coordinates': [anel]}})
    return json.dumps({'type': 'FeatureCollection', 'crs': {'type': 'name', 'properties': {'name': crs}},
                       'features': feicoes}).encode()


def _hash_geometria(feicao_id):
    """Hash do WKB da geometria da feição, lido do banco (A9): igual antes e depois do cruzamento."""
    geometria = Feicao.objects.get(pk=feicao_id).geometria
    return hashlib.sha256(bytes(geometria.wkb)).hexdigest()


def _cruzar(base, dados, sistema='SIGEF', pessoa=None):
    arquivo = SimpleUploadedFile('certificado.geojson', dados, content_type='application/geo+json')
    return Client().post(_url_cruzamento(base), data={'arquivo': arquivo, 'feicao_id': base.feicao.pk, 'sistema': sistema},
                         headers=_token(pessoa or base.admin))


def _registro(base, **campos):
    corpo = {'feicao_id': base.feicao.pk, 'sistema': 'SIGEF', 'situacao': 'identificada', 'codigo': 'P-1', 'fonte': 'Acervo'}
    corpo.update(campos)
    return Client().post(_url_certificacao(base), data=json.dumps(corpo), content_type='application/json',
                         headers=_token(base.admin))


# --- T4.1: os três estados e o CHECK condicional (no banco, sem passar pelo serviço) ---------------------------------------


def _certificacao(base, **campos):
    dados = {'empresa': base.cenario.x, 'fazenda': base.cenario.f1, 'feicao': base.feicao, 'sistema': 'SIGEF',
             'situacao': 'identificada'}
    dados.update(campos)
    return CertificacaoFundiaria.objects.create(**dados)


def test_identificada_sem_data_e_sem_fonte_e_gravada(base):
    assert _certificacao(base, situacao='identificada').pk


def test_pendente_sem_data_e_sem_fonte_e_gravada(base):
    # R23: "pendente de verificação" não exige data da consulta nem fonte.
    assert _certificacao(base, situacao='pendente_verificacao').pk


def test_nao_identificada_com_data_e_fonte_e_gravada(base):
    from datetime import date
    assert _certificacao(base, situacao='nao_identificada_apos_consulta', data_consulta=date(2026, 12, 1), fonte='Acervo').pk


@pytest.mark.parametrize('campos', [
    {'data_consulta': None, 'fonte': 'Acervo'},
    {'data_consulta': '2026-12-01', 'fonte': ''},
], ids=['sem_data', 'sem_fonte'])
def test_nao_identificada_sem_data_ou_sem_fonte_e_recusada_pelo_banco(base, campos):
    # R23: "não identificada após consulta" é diferente de "pendente": exige data e fonte. O CHECK do banco recusa.
    with pytest.raises(IntegrityError), transaction.atomic():
        _certificacao(base, situacao='nao_identificada_apos_consulta', **campos)


def test_sistema_fora_da_lista_e_recusado_pelo_banco(base):
    with pytest.raises(IntegrityError), transaction.atomic():
        _certificacao(base, sistema='OUTRO')


# --- T4.2: registro manual com histórico e R24 --------------------------------------------------------------------------


def test_registro_sigef_nao_identificado_nao_altera_o_snci(base):
    # R24: ausência em SIGEF não prova SNCI. Cada sistema tem a própria linha; a de SNCI segue como estava.
    from datetime import date
    _certificacao(base, sistema='SNCI', situacao='identificada', codigo='SNCI-1', fonte='Ofício')
    fundiario.registrar_certificacao(base.admin, base.cenario.f1, base.feicao.pk, sistema='SIGEF',
                                     situacao='nao_identificada_apos_consulta', data_consulta=date(2026, 12, 1), fonte='Acervo')
    snci = CertificacaoFundiaria.objects.get(feicao=base.feicao, sistema='SNCI')
    assert snci.situacao == 'identificada'
    assert CertificacaoFundiaria.objects.filter(feicao=base.feicao).count() == 2


def test_registro_novo_mantem_o_anterior_como_historico(base):
    primeira = fundiario.registrar_certificacao(base.admin, base.cenario.f1, base.feicao.pk, sistema='SIGEF',
                                                situacao='pendente_verificacao')
    segunda = fundiario.registrar_certificacao(base.admin, base.cenario.f1, base.feicao.pk, sistema='SIGEF',
                                               situacao='identificada', codigo='P-9', fonte='Acervo')
    assert primeira.pk != segunda.pk
    assert CertificacaoFundiaria.objects.filter(feicao=base.feicao, sistema='SIGEF').count() == 2


@pytest.mark.parametrize('campos, erro', [
    ({'sistema': 'OUTRO'}, 'sistema desconhecido'),
    ({'situacao': 'talvez'}, 'situação desconhecida'),
    ({'situacao': 'nao_identificada_apos_consulta', 'data_consulta': None, 'fonte': 'Acervo'},
     'não identificada após consulta exige data da consulta e fonte'),
    ({'area_certificada': -1}, 'área certificada inválida'),
    ({'codigo': 'x' * 101}, 'código longo demais'),
], ids=['sistema', 'situacao', 'nao_identificada_sem_data', 'area_negativa', 'codigo_longo'])
def test_registro_invalido_e_recusado_antes_do_banco(base, campos, erro):
    from decimal import Decimal
    entrada = {'sistema': 'SIGEF', 'situacao': 'identificada'} | campos
    if 'area_certificada' in entrada:
        entrada['area_certificada'] = Decimal(entrada['area_certificada'])
    with pytest.raises(fundiario.RecusaFundiaria) as recusa:
        fundiario.registrar_certificacao(base.admin, base.cenario.f1, base.feicao.pk, **entrada)
    assert erro in recusa.value.erros
    assert CertificacaoFundiaria.objects.count() == 0


def test_matricula_de_outra_fazenda_e_recusada(base, mundo):
    outra = _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {})], fazenda=base.cenario.f2)
    feicao_f2 = Feicao.objects.get(versao=outra)
    with pytest.raises(fundiario.RecusaFundiaria):
        fundiario.registrar_certificacao(base.admin, base.cenario.f1, feicao_f2.pk, sistema='SIGEF', situacao='pendente_verificacao')


def test_registro_pela_api_grava_e_audita(base):
    resposta = _registro(base, area_certificada='1.5', data_consulta='2026-12-01')
    assert resposta.status_code == 201
    assert CertificacaoFundiaria.objects.get(pk=resposta.json()['certificacao_id']).sistema == 'SIGEF'
    assert EventoAuditoria.objects.filter(acao='certificacao_registrada').exists()


def test_registro_pela_api_sem_corpo_e_recusado_com_422(base):
    resposta = Client().post(_url_certificacao(base), headers=_token(base.admin))
    assert resposta.status_code == 422


# --- Negativos de acesso: sem `registrar_certificacao`, 404 igual ao de inexistente, pela API e pela URL direta --------


def test_sem_registrar_certificacao_o_registro_responde_404(base):
    resposta = _registro_com(base, base.tecnico)
    assert resposta.status_code == 404
    assert resposta.json() == {'detalhe': 'nao_encontrado'}
    assert CertificacaoFundiaria.objects.count() == 0


def test_sem_registrar_certificacao_e_sem_corpo_o_registro_ainda_responde_404(base):
    # Negativo de R11: a permissão vem antes da validação do corpo; sem a ação, 404 mesmo sem corpo.
    resposta = Client().post(_url_certificacao(base), headers=_token(base.tecnico))
    assert resposta.status_code == 404
    assert resposta.json() == {'detalhe': 'nao_encontrado'}


def test_sem_registrar_certificacao_o_upload_responde_404_e_nao_grava_original(base):
    resposta = _cruzar(base, _geojson((0.5, 0, 1.5, 1)), pessoa=base.tecnico)
    assert resposta.status_code == 404
    assert resposta.json() == {'detalhe': 'nao_encontrado'}
    assert list(base.camadas_dir.iterdir()) == []


def test_sem_credencial_recebe_401_no_upload(base):
    arquivo = SimpleUploadedFile('certificado.geojson', _geojson((0.5, 0, 1.5, 1)), content_type='application/geo+json')
    resposta = Client().post(_url_cruzamento(base), data={'arquivo': arquivo, 'feicao_id': base.feicao.pk, 'sistema': 'SIGEF'})
    assert resposta.status_code == 401


def _registro_com(base, pessoa):
    corpo = {'feicao_id': base.feicao.pk, 'sistema': 'SIGEF', 'situacao': 'pendente_verificacao'}
    return Client().post(_url_certificacao(base), data=json.dumps(corpo), content_type='application/json', headers=_token(pessoa))


def test_cargo_personalizado_sem_a_acao_nao_registra(base, fabrica_pessoa, conceder_direto):
    # Negativo R43: cargo de base técnico sem `registrar_certificacao` segue sem a ação.
    cargo = Cargo.objects.create(empresa=base.cenario.x, nome='Sem registrar', base='tecnico', de_base=False)
    CargoPermissao.objects.create(cargo=cargo, permissao_id='ver')
    pessoa = fabrica_pessoa('Sem registrar')
    conceder_direto(pessoa, cargo, base.cenario.x)
    assert _registro_com(base, pessoa).status_code == 404


# --- T4.3 e T4.3a: cruzamento por upload (SIGEF feliz, CAR recusado, arquivo inválido e acima do limite) -----------------


def test_sigef_com_sobreposicao_aponta_diferenca_e_guarda_o_original(base):
    resposta = _cruzar(base, _geojson((0.5, 0, 1.5, 1)))
    assert resposta.status_code == 201
    corpo = resposta.json()
    assert corpo['sistema'] == 'SIGEF'
    assert corpo['resultado']['sobreposicao_m2'] > 0
    assert corpo['resultado']['parte_fora_m2'] > 0
    assert corpo['resultado']['sem_par'] is False
    cruzamento = CruzamentoGeometria.objects.get(pk=corpo['cruzamento_id'])
    assert len(list(base.camadas_dir.iterdir())) == 1
    assert hashlib.sha256((base.camadas_dir / cruzamento.arquivo_interno).read_bytes()).hexdigest() == cruzamento.sha256
    assert EventoAuditoria.objects.filter(acao='cruzamento_executado').exists()


def test_sigef_sem_par_marca_matricula_sem_par(base):
    resposta = _cruzar(base, _geojson((5, 5, 6, 6)))
    assert resposta.status_code == 201
    assert resposta.json()['resultado']['sem_par'] is True
    assert resposta.json()['resultado']['sobreposicao_m2'] == 0


def test_car_com_sobreposicao_grava_com_sistema_car_e_aponta_diferenca(base):
    # T4.3a (R54, decisão 26): o CAR usa o mesmo cruzamento do SIGEF, com `sistema` = CAR e só apontamento.
    resposta = _cruzar(base, _geojson((0.5, 0, 1.5, 1)), sistema='CAR')
    assert resposta.status_code == 201
    assert resposta.json()['sistema'] == 'CAR'
    assert resposta.json()['resultado']['parte_fora_m2'] > 0
    assert CruzamentoGeometria.objects.get(pk=resposta.json()['cruzamento_id']).sistema == 'CAR'


def test_a30_car_nao_altera_a_geometria_da_feicao(base):
    # A30 / A9 para o CAR: o hash da geometria da matrícula é igual antes e depois do cruzamento.
    antes = _hash_geometria(base.feicao.pk)
    assert _cruzar(base, _geojson((0.5, 0, 1.5, 1)), sistema='CAR').status_code == 201
    assert _hash_geometria(base.feicao.pk) == antes


def test_car_sem_registrar_certificacao_responde_404_pela_api_e_pela_url_direta(base):
    # A30: upload do CAR sem a ação responde 404, igual ao de inexistente, por API e URL direta (é a mesma rota).
    resposta = _cruzar(base, _geojson((0.5, 0, 1.5, 1)), sistema='CAR', pessoa=base.tecnico)
    assert resposta.status_code == 404
    assert resposta.json() == {'detalhe': 'nao_encontrado'}
    assert list(base.camadas_dir.iterdir()) == []


def test_car_arquivo_invalido_e_acima_do_limite_sao_recusados_sem_original(base, monkeypatch):
    resposta = _cruzar(base, b'nao e vetorial', sistema='CAR')
    assert resposta.status_code == 422
    monkeypatch.setattr(fundiario, 'LIMITES_PADRAO', SimpleNamespace(tamanho_bytes=10))
    assert _cruzar(base, _geojson((0.5, 0, 1.5, 1)), sistema='CAR').status_code == 422
    assert list(base.camadas_dir.iterdir()) == []


def test_car_sem_par_marca_matricula_sem_par(base):
    resposta = _cruzar(base, _geojson((5, 5, 6, 6)), sistema='CAR')
    assert resposta.status_code == 201
    assert resposta.json()['resultado']['sem_par'] is True


def test_alcance_por_sub_area_recusa_matricula_fora_do_no_e_aceita_a_do_no(base, mundo, fabrica_pessoa, conceder_direto):
    # Resultado sem alcance não aparece (R54, A30): quem registra na fazenda mas só lê o nó G1 não cruza a feição de G2.
    # Feições em G1 e G2 (sub-área), pessoa com `registrar_certificacao` na F1 e `ver` só no nó G1 (ver cargos do cenário).
    from catalogo.models import Feicao as _Feicao
    from permissao.models import Cargo as _Cargo, CargoPermissao as _CargoPermissao
    cenario = base.cenario
    versao = _camada(mundo, 'ALT', [(_poligono(0, 0, 1, 1), {}), (_poligono(0, 0, 1, 1), {})], fazenda=cenario.f1)
    feicao_g1, feicao_g2 = _Feicao.objects.filter(versao=versao).order_by('id')
    _Feicao.objects.filter(pk=feicao_g1.pk).update(sub_area=cenario.g1)
    _Feicao.objects.filter(pk=feicao_g2.pk).update(sub_area=cenario.g2)
    cargo = _Cargo.objects.create(empresa=cenario.x, nome='Registra na fazenda', base='usuario', de_base=False)
    _CargoPermissao.objects.create(cargo=cargo, permissao_id='registrar_certificacao')
    pessoa = fabrica_pessoa('Registra na F1, lê só G1')
    conceder_direto(pessoa, cargo, cenario.f1)
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.g1)
    dados = _geojson((0.5, 0, 1.5, 1))
    with pytest.raises(fundiario.RecusaFundiaria):
        fundiario.cruzar_geometria(pessoa, cenario.f1, feicao_g2.pk, 'CAR', dados)
    assert CruzamentoGeometria.objects.filter(feicao=feicao_g2).count() == 0
    assert fundiario.cruzar_geometria(pessoa, cenario.f1, feicao_g1.pk, 'CAR', dados).feicao_id == feicao_g1.pk


def test_sistema_desconhecido_no_cruzamento_e_recusado(base):
    resposta = _cruzar(base, _geojson((0.5, 0, 1.5, 1)), sistema='SNCI')
    assert resposta.status_code == 422
    assert list(base.camadas_dir.iterdir()) == []


def test_arquivo_invalido_e_recusado_e_o_original_nao_fica(base):
    resposta = _cruzar(base, b'isto nao e um arquivo vetorial')
    assert resposta.status_code == 422
    assert list(base.camadas_dir.iterdir()) == []


def test_arquivo_acima_do_limite_e_recusado_sem_gravar(base, monkeypatch):
    monkeypatch.setattr(fundiario, 'LIMITES_PADRAO', SimpleNamespace(tamanho_bytes=10))
    resposta = _cruzar(base, _geojson((0.5, 0, 1.5, 1)))
    assert resposta.status_code == 422
    assert list(base.camadas_dir.iterdir()) == []


def test_envio_sem_campos_obrigatorios_e_recusado_com_quem_tem_a_acao(base):
    resposta = Client().post(_url_cruzamento(base), headers=_token(base.admin))
    assert resposta.status_code == 422


def test_matricula_fora_da_fazenda_no_upload_e_recusada_sem_gravar(base, mundo):
    outra = _camada(mundo, 'MAT', [(_poligono(0, 0, 1, 1), {})], fazenda=base.cenario.f2)
    feicao_f2 = Feicao.objects.get(versao=outra)
    with pytest.raises(fundiario.RecusaFundiaria):
        fundiario.cruzar_geometria(base.admin, base.cenario.f1, feicao_f2.pk, 'SIGEF', _geojson((0.5, 0, 1.5, 1)))
    assert CruzamentoGeometria.objects.count() == 0
    assert list(base.camadas_dir.iterdir()) == []


# --- A9: a geometria de origem não muda (SIGEF e CAR); mutação: gravar o cruzamento na `Feicao` faz o teste falhar ---------


def test_a9_geometria_da_feicao_igual_antes_e_depois_do_cruzamento(base):
    antes = _hash_geometria(base.feicao.pk)
    assert _cruzar(base, _geojson((0.5, 0, 1.5, 1))).status_code == 201
    assert _hash_geometria(base.feicao.pk) == antes


# --- Revisão da PR 168: versão em análise, área com limite de dígitos, feição com id inválido, auditoria e OpenAPI ---


def _pessoa_que_registra_e_le(base, fabrica_pessoa, conceder_direto, *, em_analise=False):
    """Cargo personalizado com `registrar_certificacao` e `ver` na empresa; com `em_analise`, também `ver_revisao_em_analise`."""
    from permissao.models import Cargo as _Cargo, CargoPermissao as _CargoPermissao
    cenario = base.cenario
    cargo = _Cargo.objects.create(empresa=cenario.x, nome=f'Registra e lê {em_analise}', base='usuario', de_base=False)
    acoes = ['registrar_certificacao', 'ver'] + (['ver_revisao_em_analise'] if em_analise else [])
    for acao in acoes:
        _CargoPermissao.objects.create(cargo=cargo, permissao_id=acao)
    pessoa = fabrica_pessoa(f'Registra e lê {em_analise}')
    conceder_direto(pessoa, cargo, cenario.x)
    return pessoa


def _feicao_em_analise(base, mundo):
    """Feição da F2 numa revisão em análise (não vigente): quem não tem `ver_revisao_em_analise` não a alcança."""
    from catalogo.models import RevisaoEstudo
    versao = _camada(mundo, 'EA', [(_poligono(0, 0, 1, 1), {})], fazenda=base.cenario.f2)
    RevisaoEstudo.objects.filter(estudo__fazenda=base.cenario.f2).update(
        estado='em_analise', decidida_por=None, decidida_em=None, justificativa='', substituida_em=None)
    return Feicao.objects.get(versao=versao)


def test_versao_em_analise_nao_cruza_sem_ver_revisao_em_analise(base, mundo, fabrica_pessoa, conceder_direto):
    # PR 168 (Codex P1, CodeRabbit Major): a seleção de feição segue a visibilidade da leitura (`versoes_visiveis`).
    em_analise = _feicao_em_analise(base, mundo)
    pessoa = _pessoa_que_registra_e_le(base, fabrica_pessoa, conceder_direto)
    with pytest.raises(fundiario.RecusaFundiaria):
        fundiario.cruzar_geometria(pessoa, base.cenario.f2, em_analise.pk, 'SIGEF', _geojson((0.5, 0, 1.5, 1)))
    assert CruzamentoGeometria.objects.filter(feicao=em_analise).count() == 0


def test_versao_vigente_cruza_como_controle(base, mundo, fabrica_pessoa, conceder_direto):
    _feicao_em_analise(base, mundo)
    pessoa = _pessoa_que_registra_e_le(base, fabrica_pessoa, conceder_direto)
    assert fundiario.cruzar_geometria(pessoa, base.cenario.f1, base.feicao.pk, 'SIGEF', _geojson((0.5, 0, 1.5, 1))).pk


def test_versao_em_analise_cruza_com_ver_revisao_em_analise(base, mundo, fabrica_pessoa, conceder_direto):
    em_analise = _feicao_em_analise(base, mundo)
    pessoa = _pessoa_que_registra_e_le(base, fabrica_pessoa, conceder_direto, em_analise=True)
    assert fundiario.cruzar_geometria(pessoa, base.cenario.f2, em_analise.pk, 'SIGEF', _geojson((0.5, 0, 1.5, 1))).pk


@pytest.mark.parametrize('valor', ['100000000000000', '99999999999999.99999'], ids=['15_digitos', 'arredonda_para_15'])
def test_area_com_mais_de_14_digitos_inteiros_e_recusada_antes_do_banco(base, valor):
    # PR 168 (Codex P2, CodeRabbit Minor): o campo tem 14 dígitos inteiros; estouro vira 422, não erro interno.
    from decimal import Decimal
    with pytest.raises(fundiario.RecusaFundiaria) as recusa:
        fundiario.registrar_certificacao(base.admin, base.cenario.f1, base.feicao.pk, sistema='SIGEF',
                                         situacao='pendente_verificacao', area_certificada=Decimal(valor))
    assert 'área certificada fora do limite de 14 dígitos inteiros' in recusa.value.erros
    assert CertificacaoFundiaria.objects.count() == 0


def test_area_com_14_digitos_inteiros_e_gravada(base):
    from decimal import Decimal
    certificacao = fundiario.registrar_certificacao(base.admin, base.cenario.f1, base.feicao.pk, sistema='SIGEF',
                                                    situacao='pendente_verificacao', area_certificada=Decimal('99999999999999.9999'))
    assert certificacao.area_certificada == Decimal('99999999999999.9999')


def test_area_com_estouro_pela_api_responde_422(base):
    resposta = _registro(base, area_certificada='100000000000000')
    assert resposta.status_code == 422
    assert CertificacaoFundiaria.objects.count() == 0


def test_feicao_id_invalido_sem_permissao_responde_404_e_com_permissao_422(base):
    # PR 168 (CodeRabbit Minor): o id é lido depois da permissão. Sem a ação: 404; com a ação: 422.
    def envio(pessoa):
        arquivo = SimpleUploadedFile('certificado.geojson', _geojson((0.5, 0, 1.5, 1)), content_type='application/geo+json')
        return Client().post(_url_cruzamento(base), data={'arquivo': arquivo, 'feicao_id': 'abc', 'sistema': 'SIGEF'},
                             headers=_token(pessoa))
    assert envio(base.tecnico).status_code == 404
    assert envio(base.admin).status_code == 422


def test_escopo_da_auditoria_dos_alvos_fundiarios(base):
    # PR 168 (CodeRabbit Minor): cada evento leva o lugar da fazenda e nenhuma sub-área; o alvo sem lugar cai no escopo de empresa.
    from comum.auditoria import _lugar_do_alvo
    fundiario.registrar_certificacao(base.admin, base.cenario.f1, base.feicao.pk, sistema='SIGEF', situacao='pendente_verificacao')
    fundiario.cruzar_geometria(base.admin, base.cenario.f1, base.feicao.pk, 'CAR', _geojson((0.5, 0, 1.5, 1)))
    for evento in EventoAuditoria.objects.filter(acao__in=['certificacao_registrada', 'cruzamento_executado']):
        assert evento.fazenda_id == base.cenario.f1.pk
        assert evento.sub_area_id is None
    assert _lugar_do_alvo(object()) == (None, None)


def test_contrato_declara_o_corpo_da_certificacao(base):
    # PR 168 (CodeRabbit Minor): a operação de certificação descreve o corpo JSON no OpenAPI.
    from projeto.api import api
    caminhos = [chave for chave in api.get_openapi_schema()['paths'] if chave.endswith('/certificacoes')]
    assert caminhos
    operacao = api.get_openapi_schema()['paths'][caminhos[0]]['post']
    assert 'requestBody' in operacao
    assert 'feicao_id' in json.dumps(operacao['requestBody'])
