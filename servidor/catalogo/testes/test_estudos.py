"""Estudos por fazenda e dicionário de camadas (spec 014, R1, R2, R3, R5, R6, R10): funções de domínio e checklist.

O checklist é a função única lida pela tela e por este teste. Caminho feliz e infeliz: colisão no restaurar, sem a ação e
escopo de outra empresa. A auditoria leva só ids, sigla e nome, nunca valor de atributo.
"""

import pytest
from django.core.exceptions import PermissionDenied, ValidationError

from catalogo import estudos
from catalogo.models import Camada, CamadaEsperada, Estudo, Tema
from comum.auditoria import CAMPOS_PERMITIDOS
from comum.models import EventoAuditoria

pytestmark = pytest.mark.django_db


@pytest.fixture
def admin(cenario, fabrica_pessoa, conceder_direto):
    pessoa = fabrica_pessoa('Administradora')
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    return pessoa


@pytest.fixture
def usuario(cenario, fabrica_pessoa, conceder_direto):
    pessoa = fabrica_pessoa('Usuária')
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1)
    return pessoa


def _tipo(pessoa, cenario, nome='Uso do Solo'):
    return estudos.criar_tipo_estudo(pessoa, cenario.x, nome, 'Descrição sintética')


def _esperada(pessoa, tipo, sigla='APP', nome='Área de Preservação', obrigatoriedade='obrigatoria',
              geometrias=('poligono',), ordem_cadastro=1, ordem_desenho=2):
    return estudos.criar_camada_esperada(
        pessoa, tipo, sigla, nome, list(geometrias), obrigatoriedade, ordem_cadastro, ordem_desenho, 'Descrição',
    )


def _estudo(pessoa, cenario, tipo, nome='Estudo sintético'):
    return estudos.criar_estudo(pessoa, cenario.f1, tipo, nome)


def _camada(estudo, esperada, nome='Camada publicada'):
    return Camada.objects.create(estudo=estudo, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                                 nome=nome, camada_esperada=esperada)


# --- tipo de estudo ---


def test_criar_e_alterar_tipo_de_estudo_auditam_sem_valor_de_atributo(admin, cenario):
    tipo = _tipo(admin, cenario)
    assert (tipo.nome, tipo.descricao, tipo.arquivada_em) == ('Uso do Solo', 'Descrição sintética', None)
    estudos.alterar_tipo_estudo(admin, tipo, 'Uso do Solo Novo', 'Outra descrição')
    tipo.refresh_from_db()
    assert (tipo.nome, tipo.descricao) == ('Uso do Solo Novo', 'Outra descrição')
    criado = EventoAuditoria.objects.get(acao='tipo_estudo_criado')
    alterado = EventoAuditoria.objects.get(acao='tipo_estudo_alterado')
    assert set(criado.detalhes) <= CAMPOS_PERMITIDOS['tipo_estudo_criado']
    assert set(alterado.detalhes) <= CAMPOS_PERMITIDOS['tipo_estudo_alterado']
    assert all('atributo' not in chave and 'cpf' not in chave for evento in (criado, alterado) for chave in evento.detalhes)


def test_tipo_arquivado_sai_da_criacao_e_restaura_com_nome_livre(admin, cenario):
    tipo = _tipo(admin, cenario)
    estudos.arquivar_tipo_estudo(admin, tipo)
    tipo.refresh_from_db()
    assert tipo.arquivada_em is not None
    assert not Tema.objects.filter(pk=tipo.pk, arquivada_em__isnull=True).exists()
    assert EventoAuditoria.objects.filter(acao='tipo_estudo_arquivado').count() == 1
    estudos.desarquivar_tipo_estudo(admin, tipo)
    tipo.refresh_from_db()
    assert tipo.arquivada_em is None
    assert EventoAuditoria.objects.filter(acao='tipo_estudo_desarquivado').count() == 1


def test_restaurar_tipo_com_nome_ocupado_por_ativo_e_recusado(admin, cenario):
    antigo = _tipo(admin, cenario, 'Uso do Solo')
    estudos.arquivar_tipo_estudo(admin, antigo)
    _tipo(admin, cenario, 'Uso do Solo')
    with pytest.raises(ValidationError) as recusa:
        estudos.desarquivar_tipo_estudo(admin, antigo)
    assert recusa.value.code == 'nome_duplicado'
    antigo.refresh_from_db()
    assert antigo.arquivada_em is not None  # nada mudou


def test_tipo_de_outra_empresa_e_sem_acao_sao_negados(admin, usuario, cenario, fabrica_pessoa):
    with pytest.raises(PermissionDenied):
        estudos.criar_tipo_estudo(usuario, cenario.x, 'Sem ação')
    tipo_y = Tema.objects.create(empresa=cenario.y, nome='Tipo da Y')
    with pytest.raises(ValidationError) as recusa:
        estudos.criar_estudo(admin, cenario.f1, tipo_y, 'Estudo cruzado')
    assert recusa.value.code == 'tema_de_outra_empresa'


# --- camada esperada ---


def test_camada_esperada_respeita_ordem_e_colide_na_sigla_ao_restaurar(admin, cenario):
    tipo = _tipo(admin, cenario)
    terceira = _esperada(admin, tipo, sigla='TALH', ordem_cadastro=3)
    primeira = _esperada(admin, tipo, sigla='APP', ordem_cadastro=1)
    tipo2 = _tipo(admin, cenario, 'Topografia')
    estudos.criar_camada_esperada(admin, tipo2, 'CURV', 'Curvas', ['linha'], 'quando_aplicavel', 1, 1)

    assert [e.sigla for e in CamadaEsperada.objects.filter(tema=tipo).order_by('ordem_cadastro', 'pk')] == ['APP', 'TALH']
    estudos.arquivar_camada_esperada(admin, primeira)
    nova = _esperada(admin, tipo, sigla='APP', nome='Outra APP', ordem_cadastro=1)
    with pytest.raises(ValidationError) as recusa:
        estudos.desarquivar_camada_esperada(admin, primeira)
    assert recusa.value.code == 'sigla_duplicada'
    assert nova.sigla == 'APP' and terceira.pk != primeira.pk


def test_alterar_camada_esperada_troca_campos_e_audita(admin, cenario):
    tipo = _tipo(admin, cenario)
    esperada = _esperada(admin, tipo, geometrias=('poligono',))
    estudos.alterar_camada_esperada(admin, esperada, 'APP', 'APP nova', ['poligono', 'raster'], 'quando_aplicavel', 4, 5, 'Nova')
    esperada.refresh_from_db()
    assert (esperada.nome, esperada.geometrias, esperada.obrigatoriedade, esperada.ordem_cadastro, esperada.ordem_desenho) == (
        'APP nova', ['poligono', 'raster'], 'quando_aplicavel', 4, 5,
    )
    evento = EventoAuditoria.objects.get(acao='camada_esperada_alterada')
    assert set(evento.detalhes) <= CAMPOS_PERMITIDOS['camada_esperada_alterada']


def test_geometria_vazia_ou_desconhecida_e_recusada(admin, cenario):
    tipo = _tipo(admin, cenario)
    with pytest.raises(ValidationError) as vazia:
        _esperada(admin, tipo, geometrias=())
    assert vazia.value.code == 'geometria_invalida'
    with pytest.raises(ValidationError) as desconhecida:
        _esperada(admin, tipo, geometrias=('poligono', 'nuvem'))
    assert desconhecida.value.code == 'geometria_invalida'


# --- estudo ---


def test_criar_dois_estudos_do_mesmo_tipo_e_nome_repetido_recusado(admin, cenario):
    tipo = _tipo(admin, cenario)
    primeiro = _estudo(admin, cenario, tipo, 'Estudo A')
    segundo = _estudo(admin, cenario, tipo, 'Estudo B')
    assert (primeiro.tema_id, segundo.tema_id) == (tipo.pk, tipo.pk)
    with pytest.raises(ValidationError) as recusa:
        _estudo(admin, cenario, tipo, 'estudo a')
    assert recusa.value.code == 'nome_duplicado'


def test_restaurar_estudo_com_nome_ocupado_por_ativo_e_recusado(admin, cenario):
    tipo = _tipo(admin, cenario)
    antigo = _estudo(admin, cenario, tipo, 'Estudo A')
    estudos.arquivar_estudo(admin, antigo)
    _estudo(admin, cenario, tipo, 'Estudo A')
    with pytest.raises(ValidationError) as recusa:
        estudos.desarquivar_estudo(admin, antigo)
    assert recusa.value.code == 'nome_duplicado'
    antigo.refresh_from_db()
    assert antigo.arquivada_em is not None


def test_sem_criar_estudo_e_negado(usuario, cenario):
    tipo = Tema.objects.create(empresa=cenario.x, nome='Tipo da X')
    with pytest.raises(PermissionDenied):
        estudos.criar_estudo(usuario, cenario.f1, tipo, 'Sem ação')


# --- checklist: os seis estados ---


def test_checklist_tem_os_seis_estados_na_ordem_de_cadastro(admin, cenario):
    tipo = _tipo(admin, cenario)
    faltando = _esperada(admin, tipo, sigla='FAL', ordem_cadastro=1, obrigatoriedade='obrigatoria')
    opcional = _esperada(admin, tipo, sigla='OPC', ordem_cadastro=2, obrigatoriedade='opcional')
    quando = _esperada(admin, tipo, sigla='QUA', ordem_cadastro=3, obrigatoriedade='quando_aplicavel')
    publicada = _esperada(admin, tipo, sigla='PUB', ordem_cadastro=4, obrigatoriedade='obrigatoria')
    arquivada = _esperada(admin, tipo, sigla='ARQ', ordem_cadastro=5, obrigatoriedade='obrigatoria')
    estudo = _estudo(admin, cenario, tipo)
    _camada(estudo, publicada, 'Camada da PUB')
    _camada(estudo, arquivada, 'Camada da ARQ')
    Camada.objects.create(estudo=estudo, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, nome='Camada solta')
    estudos.arquivar_camada_esperada(admin, arquivada)

    linhas = estudos.checklist_do_estudo(estudo)
    assert [(linha['sigla'], linha['estado']) for linha in linhas] == [
        ('FAL', 'faltando'), ('OPC', 'opcional'), ('QUA', 'quando_aplicavel'), ('PUB', 'publicada'),
        ('ARQ', 'arquivada'), ('', 'nao_prevista'),
    ]
    assert linhas[0]['rotulo'] == 'Faltando' and linhas[0]['tom'] == 'aviso'
    assert linhas[4]['camada_nome'] == 'Camada da ARQ'  # R3: a camada publicada no item arquivado continua listada
    assert linhas[5]['nome'] == 'Camada solta'


def test_resumo_conta_publicadas_sobre_esperadas_ativas(admin, cenario):
    tipo = _tipo(admin, cenario)
    publicada = _esperada(admin, tipo, sigla='PUB', ordem_cadastro=1)
    _esperada(admin, tipo, sigla='FAL', ordem_cadastro=2)
    arquivada = _esperada(admin, tipo, sigla='ARQ', ordem_cadastro=3)
    estudo = _estudo(admin, cenario, tipo)
    _camada(estudo, publicada, 'Camada da PUB')
    _camada(estudo, arquivada, 'Camada da ARQ')
    Camada.objects.create(estudo=estudo, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, nome='Solta')
    estudos.arquivar_camada_esperada(admin, arquivada)
    assert estudos.resumo_do_estudo(estudo) == (1, 2)  # a arquivada e a não prevista não entram no denominador


def test_camada_esperada_arquivada_sem_camada_sai_do_checklist(admin, cenario):
    tipo = _tipo(admin, cenario)
    esperada = _esperada(admin, tipo, sigla='SEM')
    estudo = _estudo(admin, cenario, tipo)
    estudos.arquivar_camada_esperada(admin, esperada)
    assert estudos.checklist_do_estudo(estudo) == []
