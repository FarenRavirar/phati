"""Estudos por fazenda e dicionário de camadas (spec 014, R1, R2, R3, R5, R6, R10): funções de domínio e checklist.

O checklist é a função única lida pela tela e por este teste. Caminho feliz e infeliz: colisão no restaurar, sem a ação e
escopo de outra empresa. A auditoria leva só ids, sigla e nome, nunca valor de atributo.
"""

import uuid
from types import SimpleNamespace

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.utils import timezone

from catalogo import estudos
from catalogo.models import Camada, CamadaEsperada, Estudo, Feicao, Tema, VersaoCamada
from comum.auditoria import CAMPOS_PERMITIDOS
from comum.models import EventoAuditoria
from permissao.pode import com_permissao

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


QUADRADO = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)


def _camada_com_feicao(estudo, esperada, no, nome, enviou):
    """Camada publicada com uma feição no nó: é o que a regra de alcance enxerga."""
    camada = _camada(estudo, esperada, nome)
    versao = VersaoCamada.objects.create(
        camada=camada, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, numero=1,
        sistema_original='EPSG:4674', origem='Levantamento sintetico', hash_original='a' * 64,
        caminho_original='x.bin', enviada_por=enviou,
    )
    Feicao.objects.create(versao=versao, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                          geometria=QUADRADO, sub_area=no, valores={})
    return camada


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
    assert nova.sigla == 'APP'
    assert terceira.pk != primeira.pk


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

    linhas = estudos.checklist_do_estudo(admin, estudo)
    assert [(linha['sigla'], linha['estado']) for linha in linhas] == [
        ('FAL', 'faltando'), ('OPC', 'opcional'), ('QUA', 'quando_aplicavel'), ('PUB', 'publicada'),
        ('ARQ', 'arquivada'), ('', 'nao_prevista'),
    ]
    assert linhas[0]['rotulo'] == 'Faltando'
    assert linhas[0]['tom'] == 'aviso'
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
    assert estudos.resumo_do_estudo(admin, estudo) == (1, 2)  # a arquivada e a não prevista não entram no denominador


def test_camada_esperada_arquivada_sem_camada_sai_do_checklist(admin, cenario):
    tipo = _tipo(admin, cenario)
    esperada = _esperada(admin, tipo, sigla='SEM')
    estudo = _estudo(admin, cenario, tipo)
    estudos.arquivar_camada_esperada(admin, esperada)
    assert estudos.checklist_do_estudo(admin, estudo) == []


# --- tradução das restrições de unicidade (R1, R2, R5) ---


class _CausaDoBanco(Exception):
    def __init__(self, constraint_name):
        self.diag = SimpleNamespace(constraint_name=constraint_name)


def test_traducao_de_restricao_conhecida_vira_erro_de_campo():
    erro = IntegrityError('duplicado')
    erro.__cause__ = _CausaDoBanco('catalogo_tema_nome_ativo_unico')
    with pytest.raises(ValidationError) as recusa:
        estudos._traduzir(erro)
    assert recusa.value.code == 'nome_duplicado'
    assert recusa.value.messages == ['Já existe um tipo de estudo com esse nome nesta empresa.']


def test_restricao_desconhecida_propaga_o_integrity_error():
    erro = IntegrityError('outra restrição')
    erro.__cause__ = _CausaDoBanco('restricao_desconhecida')
    with pytest.raises(IntegrityError) as recusa:
        estudos._traduzir(erro)
    assert recusa.value is erro


def test_falha_de_restricao_em_savepoint_nao_quebra_a_transacao(admin, cenario):
    _tipo(admin, cenario, 'Uso do Solo')
    with transaction.atomic():
        try:
            with transaction.atomic():
                Tema.objects.create(empresa=cenario.x, nome='Uso do Solo')
        except IntegrityError as erro:
            with pytest.raises(ValidationError) as recusa:
                estudos._traduzir(erro)
            assert recusa.value.code == 'nome_duplicado'
        novo = _tipo(admin, cenario, 'Topografia')
    assert Tema.objects.filter(pk=novo.pk).exists()


# --- ordem e tipo arquivado (R1, R2, R5) ---


def test_ordem_recusa_valor_acima_do_limite_do_inteiro_do_banco(admin, cenario):
    tipo = _tipo(admin, cenario)
    with pytest.raises(ValidationError) as recusa:
        _esperada(admin, tipo, ordem_cadastro=2_147_483_648)
    assert recusa.value.code == 'ordem_cadastro_invalida'
    with pytest.raises(ValidationError) as recusa:
        _esperada(admin, tipo, ordem_desenho=2_147_483_648)
    assert recusa.value.code == 'ordem_desenho_invalida'
    assert not CamadaEsperada.objects.filter(tema=tipo).exists()


def test_alterar_tipo_arquivado_e_recusado(admin, cenario):
    tipo = _tipo(admin, cenario)
    estudos.arquivar_tipo_estudo(admin, tipo)
    with pytest.raises(ValidationError) as recusa:
        estudos.alterar_tipo_estudo(admin, tipo, 'Outro nome', 'Outra descrição')
    assert recusa.value.code == 'tema_arquivado'
    tipo.refresh_from_db()
    assert tipo.nome == 'Uso do Solo'


def test_criar_estudo_recusa_tipo_arquivado_depois_de_carregado_na_memoria(admin, cenario):
    tipo = _tipo(admin, cenario)
    assert tipo.arquivada_em is None  # objeto em memória ainda ativo
    Tema.objects.filter(pk=tipo.pk).update(
        arquivada_em=timezone.now(), arquivada_por=admin, arquivamento=uuid.uuid4())
    with pytest.raises(ValidationError) as recusa:
        _estudo(admin, cenario, tipo, 'Estudo novo')
    assert recusa.value.code == 'tema_arquivado'
    assert not Estudo.objects.filter(fazenda=cenario.f1, nome='Estudo novo').exists()


# --- alcance do checklist e da contagem (spec 012 R23) ---


def test_checklist_e_contagem_respeitam_o_alcance_por_sub_area(admin, cenario, fabrica_pessoa, conceder_direto):
    tipo = _tipo(admin, cenario)
    da_g1 = _esperada(admin, tipo, sigla='G1', ordem_cadastro=1)
    da_g2 = _esperada(admin, tipo, sigla='G2', ordem_cadastro=2)
    estudo = _estudo(admin, cenario, tipo)
    _camada_com_feicao(estudo, da_g1, cenario.g1, 'Camada da G1', admin)
    _camada_com_feicao(estudo, da_g2, cenario.g2, 'Camada da G2', admin)
    leitor = fabrica_pessoa('Vê só a G1')
    conceder_direto(leitor, cenario.cargos_x['usuario'], cenario.g1)

    linhas = estudos.checklist_do_estudo(leitor, estudo)
    por_sigla = {linha['sigla']: linha for linha in linhas}
    assert por_sigla['G1']['estado'] == 'publicada'
    assert por_sigla['G1']['camada_nome'] == 'Camada da G1'
    assert por_sigla['G2']['estado'] == 'faltando'  # a camada da outra sub-área não existe para ela
    assert por_sigla['G2']['camada_nome'] == ''
    assert 'Camada da G2' not in {linha['camada_nome'] for linha in linhas}
    assert estudos.resumo_do_estudo(leitor, estudo) == (1, 2)
    assert estudos.resumo_do_estudo(admin, estudo) == (2, 2)  # Administrador vê tudo
    assert estudos.linhas_de_estudo(leitor, cenario.f1)[0]['publicadas'] == 1


# --- RLS do processo web (papel `app`): as funções de domínio abrem `com_permissao` ---


@pytest.fixture
def tipo_antes_do_app(cenario):
    """Gravado como dono, antes de `como_app`: sob o papel `app` a escrita passaria pela RLS."""
    return Tema.objects.create(empresa=cenario.x, nome='Tipo existente')


@pytest.fixture
def estudo_antes_do_app(cenario, tipo_antes_do_app):
    return Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tipo_antes_do_app, nome='Estudo existente')


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_funcoes_de_estudo_sob_o_papel_app_criam_editam_arquivam_e_restauram(
        catalogo_da_corrida, admin, cenario, como_app):
    # Antes da correção, sem `com_permissao` o papel `app` recusava a gravação e a leitura por RLS.
    tipo = estudos.criar_tipo_estudo(admin, cenario.x, 'Uso do Solo', 'Descrição')
    esperada = estudos.criar_camada_esperada(admin, tipo, 'APP', 'Área de Preservação', ['poligono'], 'obrigatoria', 1, 2)
    estudo = estudos.criar_estudo(admin, cenario.f1, tipo, 'Estudo A')

    tipo = estudos.alterar_tipo_estudo(admin, tipo, 'Uso do Solo Novo', 'Outra descrição')
    assert tipo.nome == 'Uso do Solo Novo'
    esperada = estudos.alterar_camada_esperada(admin, esperada, 'APP2', 'Área nova', ['poligono', 'raster'], 'opcional', 2, 3)
    assert esperada.sigla == 'APP2'

    tipo = estudos.arquivar_tipo_estudo(admin, tipo)
    assert tipo.arquivada_em is not None
    tipo = estudos.desarquivar_tipo_estudo(admin, tipo)
    assert tipo.arquivada_em is None
    esperada = estudos.arquivar_camada_esperada(admin, esperada)
    assert esperada.arquivada_em is not None
    esperada = estudos.desarquivar_camada_esperada(admin, esperada)
    assert esperada.arquivada_em is None
    estudo = estudos.arquivar_estudo(admin, estudo)
    assert estudo.arquivada_em is not None
    estudo = estudos.desarquivar_estudo(admin, estudo)
    assert estudo.arquivada_em is None


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_funcoes_de_estudo_sem_acao_sob_o_papel_app_sao_negadas(
        catalogo_da_corrida, usuario, cenario, tipo_antes_do_app, estudo_antes_do_app, como_app):
    with pytest.raises(PermissionDenied):
        estudos.criar_tipo_estudo(usuario, cenario.x, 'Novo tipo')
    with pytest.raises(PermissionDenied):
        estudos.criar_camada_esperada(usuario, tipo_antes_do_app, 'APP', 'Área', ['poligono'], 'obrigatoria', 1, 1)
    with pytest.raises(PermissionDenied):
        estudos.criar_estudo(usuario, cenario.f1, tipo_antes_do_app, 'Novo estudo')
    with pytest.raises(PermissionDenied):
        estudos.arquivar_estudo(usuario, estudo_antes_do_app)


@pytest.fixture
def tipo_arquivado_antes_do_app(admin, cenario):
    tipo = _tipo(admin, cenario, 'Tipo arquivado')
    estudos.arquivar_tipo_estudo(admin, tipo)
    return tipo


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_guarda_de_tipo_arquivado_sob_o_papel_app(
        catalogo_da_corrida, admin, cenario, tipo_arquivado_antes_do_app, como_app):
    tipo = tipo_arquivado_antes_do_app
    with pytest.raises(ValidationError) as recusa:
        estudos.alterar_tipo_estudo(admin, tipo, 'Outro nome', '')
    assert recusa.value.code == 'tema_arquivado'
    with pytest.raises(ValidationError) as recusa:
        estudos.criar_camada_esperada(admin, tipo, 'APP', 'Área', ['poligono'], 'obrigatoria', 1, 1)
    assert recusa.value.code == 'tema_arquivado'
    with pytest.raises(ValidationError) as recusa:
        estudos.criar_estudo(admin, cenario.f1, tipo, 'Estudo novo')
    assert recusa.value.code == 'tema_arquivado'


@pytest.fixture
def checklist_por_alcance(admin, cenario, fabrica_pessoa, conceder_direto):
    tipo = _tipo(admin, cenario, 'Uso do Solo')
    da_g1 = _esperada(admin, tipo, sigla='G1', ordem_cadastro=1)
    da_g2 = _esperada(admin, tipo, sigla='G2', ordem_cadastro=2)
    estudo = _estudo(admin, cenario, tipo)
    _camada_com_feicao(estudo, da_g1, cenario.g1, 'Camada da G1', admin)
    _camada_com_feicao(estudo, da_g2, cenario.g2, 'Camada da G2', admin)
    leitor = fabrica_pessoa('Vê só a G1')
    conceder_direto(leitor, cenario.cargos_x['usuario'], cenario.g1)
    return SimpleNamespace(estudo=estudo, leitor=leitor, fazenda=cenario.f1)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_checklist_respeita_o_alcance_sob_o_papel_app(catalogo_da_corrida, checklist_por_alcance, como_app):
    c = checklist_por_alcance
    with com_permissao(c.leitor, 'ver'):
        linhas = estudos.checklist_do_estudo(c.leitor, c.estudo)
        resumo = estudos.resumo_do_estudo(c.leitor, c.estudo)
        da_fazenda = estudos.linhas_de_estudo(c.leitor, c.fazenda)
    por_sigla = {linha['sigla']: linha for linha in linhas}
    assert por_sigla['G1']['camada_nome'] == 'Camada da G1'
    assert por_sigla['G2']['camada_nome'] == ''
    assert resumo == (1, 2)
    assert da_fazenda[0]['publicadas'] == 1
