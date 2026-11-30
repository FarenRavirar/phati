"""Camadas aguardando publicação (012 T7.2; R25): `pendencias_da_pessoa` e `fazendas_que_publicam` (catalogo/pendencias.py).

Caminho feliz, outra empresa, vencido (com a borda), publicado sai da lista, concessão só em sub-área vê zero, sem
permissão, arquivada, vazio e custo fixo de consultas. Dado sintético (AGENTS.md §Testes).
"""

import uuid
from datetime import timedelta

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from catalogo import envios, publicacao
from catalogo.models import EnvioCamada, Estudo, Tema
from catalogo.pendencias import contar_pendencias, fazendas_que_publicam, pendencias_da_pessoa
from catalogo.testes.test_ingestao import geojson
from permissao.models import Cargo, CargoPermissao
from territorio.models import Empresa, Fazenda

pytestmark = pytest.mark.django_db


@pytest.fixture
def publicador(fabrica_pessoa, conceder_direto, cenario):
    """Cria uma pessoa com `ver` e `publicar_camada`, concedida no escopo dado (padrão: F1). Cargo sintético."""

    def criar(nome, escopo=None):
        pessoa = fabrica_pessoa(nome)
        cargo = Cargo.objects.create(empresa=cenario.x, nome=f'Publicador {nome}', base='curador')
        CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'publicar_camada'))
        conceder_direto(pessoa, cargo, escopo or cenario.f1)
        return pessoa

    return criar


def _envio(pessoa, fazenda, expira_em=None, nome_camada='Camada sintetica'):
    return EnvioCamada.objects.create(
        criado_por=pessoa, empresa=fazenda.empresa, fazenda=fazenda, arquivo_temporario=f'{uuid.uuid4().hex}.bin',
        hash_original='0' * 64, expira_em=expira_em or timezone.now() + timedelta(hours=24), nome_camada=nome_camada,
    )


def _arquivar_fazenda(fazenda, pessoa):
    Fazenda.objects.filter(pk=fazenda.pk).update(arquivada_em=timezone.now(), arquivada_por=pessoa, arquivamento=uuid.uuid4())


# --- caminho feliz ---


def test_lista_envio_de_outro_autor_na_fazenda_que_a_pessoa_publica(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Quem publica')
    autor = fabrica_pessoa('Quem enviou')
    envio = _envio(autor, cenario.f1, nome_camada='APP 2026')
    encontrado = pendencias_da_pessoa(pessoa)
    assert [e.pk for e in encontrado] == [envio.pk]
    assert encontrado[0].fazenda.nome == 'F1'
    assert encontrado[0].criado_por.nome == 'Quem enviou'
    assert encontrado[0].nome_camada == 'APP 2026'


def test_permissao_na_empresa_inteira_alcanca_todas_as_fazendas_dela(publicador, cenario):
    pessoa = publicador('Da empresa', cenario.x)
    _envio(pessoa, cenario.f1)
    _envio(pessoa, cenario.f2)
    assert {e.fazenda.nome for e in pendencias_da_pessoa(pessoa)} == {'F1', 'F2'}
    assert {f.nome for f in fazendas_que_publicam(pessoa)} == {'F1', 'F2'}


def test_plataforma_ve_envios_de_todas_as_empresas(plataforma, cenario, fabrica_pessoa):
    autor = fabrica_pessoa('Autor')
    _envio(autor, cenario.f1)
    _envio(autor, cenario.fy)
    assert {e.fazenda.nome for e in pendencias_da_pessoa(plataforma)} == {'F1', 'FY'}


# --- caminho infeliz ---


def test_envio_de_outra_empresa_nao_aparece_mesmo_com_permissao_na_outra(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Da empresa X')
    _envio(fabrica_pessoa('Autor'), cenario.fy)  # FY é da empresa Y
    assert pendencias_da_pessoa(pessoa) == []


def test_envio_de_outra_fazenda_nao_aparece_com_permissao_so_na_f1(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('So da F1')
    _envio(fabrica_pessoa('Autor'), cenario.f2)
    assert pendencias_da_pessoa(pessoa) == []


def test_envio_vencido_nao_aparece_e_a_borda_e_vencido(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Quem publica')
    agora = timezone.now()
    _envio(fabrica_pessoa('Autor'), cenario.f1, expira_em=agora)  # `expira_em <= agora` já é vencido (publicacao._vencido)
    assert pendencias_da_pessoa(pessoa, agora=agora) == []
    vigente = _envio(fabrica_pessoa('Autor'), cenario.f1, expira_em=agora + timedelta(seconds=1))
    assert [e.pk for e in pendencias_da_pessoa(pessoa, agora=agora)] == [vigente.pk]


def test_envio_publicado_sai_da_lista(publicador, cenario, fabrica_pessoa, settings, tmp_path):
    settings.CAMADAS_DIR = tmp_path / 'camadas'
    settings.CAMADAS_DIR.mkdir()
    pessoa = publicador('Quem publica')
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo F1')
    dados = geojson([
        {'type': 'Feature', 'properties': {'valor': 1}, 'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]}},
        {'type': 'Feature', 'properties': {'valor': 2}, 'geometry': {'type': 'Point', 'coordinates': [-48.29, -10.69]}},
    ])
    envio = envios.criar_envio(pessoa, cenario.f1, dados)
    assert [e.pk for e in pendencias_da_pessoa(pessoa)] == [envio.pk]
    publicacao.publicar_envio(
        pessoa, envio.pk, estudo_id=estudo.pk, metadados={'nome': 'Camada sintetica', 'tema': 'Solo', 'origem': 'Levantamento sintetico'},
        nos=[None, None], sistema_confirmado=True,
    )
    assert pendencias_da_pessoa(pessoa) == []  # a linha saiu, então o envio não está mais pendente


def test_concessao_so_em_subarea_ve_zero(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('So na sub-area', cenario.g1)
    _envio(fabrica_pessoa('Autor'), cenario.f1)
    assert fazendas_que_publicam(pessoa) == []
    assert pendencias_da_pessoa(pessoa) == []


def test_sem_permissao_ve_zero(fabrica_pessoa, cenario):
    pessoa = fabrica_pessoa('Sem permissao')
    _envio(fabrica_pessoa('Autor'), cenario.f1)
    assert pendencias_da_pessoa(pessoa) == []


def test_fazenda_arquivada_some_e_a_vizinha_fica(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Quem publica', cenario.x)
    _envio(fabrica_pessoa('Autor'), cenario.f1)
    _envio(fabrica_pessoa('Autor'), cenario.f2)
    _arquivar_fazenda(cenario.f1, pessoa)
    assert [e.fazenda.nome for e in pendencias_da_pessoa(pessoa)] == ['F2']


def test_empresa_arquivada_some_com_todas_as_fazendas(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Quem publica', cenario.x)
    _envio(fabrica_pessoa('Autor'), cenario.f1)
    Empresa.objects.filter(pk=cenario.x.pk).update(arquivada_em=timezone.now(), arquivada_por=pessoa, arquivamento=uuid.uuid4())
    assert pendencias_da_pessoa(pessoa) == []
    assert fazendas_que_publicam(pessoa) == []


def test_sem_envio_a_lista_e_vazia(publicador, cenario):
    assert pendencias_da_pessoa(publicador('Quem publica')) == []


# --- custo fixo ---


def test_consultas_nao_crescem_com_o_numero_de_fazendas(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Da empresa', cenario.x)
    _envio(fabrica_pessoa('Autor'), cenario.f1)
    pendencias_da_pessoa(pessoa)  # a primeira chamada carrega a memória de permissão da pessoa; a medida é a das seguintes
    with CaptureQueriesContext(connection) as uma:
        pendencias_da_pessoa(pessoa)
    for indice in range(4):
        fazenda = Fazenda.objects.create(empresa=cenario.x, nome=f'Extra {indice}')
        _envio(fabrica_pessoa('Autor'), fazenda)
    with CaptureQueriesContext(connection) as varias:
        encontrados = pendencias_da_pessoa(pessoa)
    assert len(encontrados) == 5
    assert len(varias) == len(uma)


# --- contagem (o contador do menu): mesmo filtro da lista, sem trazer as linhas ---


def test_contagem_igual_ao_tamanho_da_lista_com_envio_vencido_e_vigente(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Quem publica')
    agora = timezone.now()
    _envio(fabrica_pessoa('Autor'), cenario.f1, expira_em=agora)  # vencido: fica fora da lista e da contagem
    _envio(fabrica_pessoa('Autor'), cenario.f1, expira_em=agora + timedelta(hours=1))
    assert contar_pendencias(pessoa, agora=agora) == len(pendencias_da_pessoa(pessoa, agora=agora)) == 1


def test_contagem_ignora_envio_de_outra_empresa_como_a_lista(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Da empresa X')
    _envio(fabrica_pessoa('Autor'), cenario.fy)  # FY é da empresa Y
    assert contar_pendencias(pessoa) == len(pendencias_da_pessoa(pessoa)) == 0


def test_contagem_com_concessao_so_em_subarea_e_zero_e_nao_consulta_envio(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('So na sub-area', cenario.g1)
    _envio(fabrica_pessoa('Autor'), cenario.f1)
    with CaptureQueriesContext(connection) as consultas:
        assert contar_pendencias(pessoa) == 0
    assert not [q for q in consultas if 'catalogo_envio_camada' in q['sql']]


def test_contagem_de_plataforma_conta_todas_as_empresas_como_a_lista(plataforma, cenario, fabrica_pessoa):
    autor = fabrica_pessoa('Autor')
    _envio(autor, cenario.f1)
    _envio(autor, cenario.fy)
    assert contar_pendencias(plataforma) == len(pendencias_da_pessoa(plataforma)) == 2


def test_consultas_da_contagem_nao_crescem_com_o_numero_de_envios(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Da empresa', cenario.x)
    _envio(fabrica_pessoa('Autor'), cenario.f1)
    contar_pendencias(pessoa)  # a primeira chamada carrega a memória de permissão da pessoa; a medida é a das seguintes
    with CaptureQueriesContext(connection) as uma:
        contar_pendencias(pessoa)
    for _ in range(4):
        _envio(fabrica_pessoa('Autor'), cenario.f2)
    with CaptureQueriesContext(connection) as varias:
        assert contar_pendencias(pessoa) == 5
    assert len(varias) == len(uma)


# --- limite (sino, R32): corta na consulta, mesma ordem ---


def test_limite_corta_na_consulta_e_preserva_a_ordem(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Quem publica', cenario.x)
    criados = [_envio(fabrica_pessoa(f'Autor {n}'), cenario.f1, nome_camada=f'Camada {n}') for n in range(4)]
    todas = [e.pk for e in pendencias_da_pessoa(pessoa)]
    assert todas == [e.pk for e in criados]
    with CaptureQueriesContext(connection) as consultas:
        cortadas = pendencias_da_pessoa(pessoa, limite=2)
    assert [e.pk for e in cortadas] == todas[:2]
    assert any('LIMIT 2' in consulta['sql'] for consulta in consultas.captured_queries)  # o corte é no banco, não em Python


def test_sem_limite_traz_todas_as_pendencias(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Quem publica', cenario.x)
    for n in range(4):
        _envio(fabrica_pessoa(f'Autor {n}'), cenario.f1)
    assert len(pendencias_da_pessoa(pessoa)) == 4
    assert len(pendencias_da_pessoa(pessoa, limite=None)) == 4


def test_limite_zero_e_limite_acima_do_total_nao_quebram(publicador, cenario, fabrica_pessoa):
    pessoa = publicador('Quem publica', cenario.x)
    for n in range(2):
        _envio(fabrica_pessoa(f'Autor {n}'), cenario.f1)
    assert pendencias_da_pessoa(pessoa, limite=0) == []  # borda: zero corta tudo
    assert len(pendencias_da_pessoa(pessoa, limite=50)) == 2  # negativo: limite acima do total não corta nada


def test_limite_sem_permissao_segue_vazio(fabrica_pessoa, cenario):
    pessoa = fabrica_pessoa('Sem permissao')
    _envio(fabrica_pessoa('Autor'), cenario.f1)
    assert pendencias_da_pessoa(pessoa, limite=10) == []  # negativo: o corte não abre acesso
