"""Categorias de dado da empresa (spec 016, decisão de 2026-12-08): serviço, checagem de acesso e arquivamento.

Caminho feliz e infeliz: nome inválido, duplicado, última ativa, já arquivada, edição com nome visto desatualizado,
Técnico e Curador sem a ação, administrador de outra empresa e administrador só de uma fazenda (404 na rota, PermissionDenied
no serviço). Dado sintético.
"""

import uuid

import pytest
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.utils import timezone

from catalogo.documentos import categorias_para_envio
from comum.models import EventoAuditoria
from permissao import categorias_dado as servico
from permissao import delegacao
from permissao.categorias_dado import CategoriaDadoDesatualizada, CategoriaDadoRecusada
from permissao.models import CategoriaDado, Concessao, ConcessaoCategoria
from permissao.pode import pode_gerenciar_categoria_dado

pytestmark = pytest.mark.django_db


@pytest.fixture
def admin(cenario, fabrica_pessoa, conceder_direto):
    pessoa = fabrica_pessoa('Administradora sintética')
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    return pessoa


@pytest.fixture
def geral(cenario):
    return CategoriaDado.objects.create(empresa=cenario.x, nome='Geral')


def _com_cargo(fabrica_pessoa, conceder_direto, cargo, escopo, nome):
    pessoa = fabrica_pessoa(nome)
    conceder_direto(pessoa, cargo, escopo)
    return pessoa


# --- Fábrica ---------------------------------------------------------------------------------------------------------------


def test_fabrica_cria_geral_e_roda_de_novo_sem_duplicar(cenario):
    servico.carregar_categorias_de_fabrica(cenario.x)
    servico.carregar_categorias_de_fabrica(cenario.x)
    # Fábrica: `Geral` e, desde a 017 (T05.12, decisão 28), `Dado pessoal`; rodar de novo não duplica nenhuma.
    nomes = CategoriaDado.objects.filter(empresa=cenario.x).values_list('nome', flat=True)
    assert sorted(nomes) == ['Dado pessoal', 'Geral']


def test_fabrica_nao_recria_geral_arquivada(cenario, admin):
    geral = CategoriaDado.objects.create(empresa=cenario.x, nome='Geral')
    servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    servico.arquivar_categoria_dado(admin, geral)
    servico.carregar_categorias_de_fabrica(cenario.x)  # nome já existe, arquivado: a carga não o desarquiva
    assert CategoriaDado.objects.filter(empresa=cenario.x, nome='Geral', arquivada_em__isnull=True).count() == 0


# --- Criar -------------------------------------------------------------------------------------------------------------------


def test_admin_da_empresa_cria_categoria_e_audita(cenario, admin):
    categoria = servico.criar_categoria_dado(admin, cenario.x, '  Solo  ')
    assert categoria.nome == 'Solo'  # nome sai aparado
    assert EventoAuditoria.objects.filter(acao='categoria_dado_criada', empresa_id=cenario.x.pk).exists()


@pytest.mark.parametrize('nome', ['', '   ', 'x' * 101, 'com\x00nulo', None, 7])
def test_nome_invalido_e_recusado_sem_gravar(cenario, admin, nome):
    with pytest.raises(CategoriaDadoRecusada, match='inválido'):
        servico.criar_categoria_dado(admin, cenario.x, nome)
    assert not CategoriaDado.objects.filter(empresa=cenario.x).exists()


def test_nome_duplicado_na_mesma_empresa_e_recusado(cenario, admin, geral):
    with pytest.raises(CategoriaDadoRecusada, match='Já existe'):
        servico.criar_categoria_dado(admin, cenario.x, 'Geral')


def test_mesmo_nome_em_outra_empresa_e_aceito(cenario, admin, conceder_direto, fabrica_pessoa):
    CategoriaDado.objects.create(empresa=cenario.y, nome='Solo')
    categoria = servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    assert categoria.empresa_id == cenario.x.pk


# --- Acesso negado ----------------------------------------------------------------------------------------------------------


def test_curador_sem_a_acao_nao_cria(cenario, fabrica_pessoa, conceder_direto):
    curador = _com_cargo(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.x, 'Curador sintético')
    with pytest.raises(PermissionDenied):
        servico.criar_categoria_dado(curador, cenario.x, 'Solo')
    assert not CategoriaDado.objects.filter(empresa=cenario.x).exists()


def test_tecnico_nao_cria_nem_renomeia_nem_arquiva(cenario, fabrica_pessoa, conceder_direto, geral):
    tecnico = _com_cargo(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.x, 'Técnico sintético')
    with pytest.raises(PermissionDenied):
        servico.criar_categoria_dado(tecnico, cenario.x, 'Solo')
    with pytest.raises(PermissionDenied):
        servico.renomear_categoria_dado(tecnico, geral, 'Outro', nome_visto='Geral')
    with pytest.raises(PermissionDenied):
        servico.arquivar_categoria_dado(tecnico, geral)
    geral.refresh_from_db()
    assert geral.nome == 'Geral'
    assert geral.arquivada_em is None


def test_admin_de_outra_empresa_nao_cria_na_empresa_alheia(cenario, admin):
    with pytest.raises(PermissionDenied):
        servico.criar_categoria_dado(admin, cenario.y, 'Solo')


def test_admin_so_de_uma_fazenda_nao_gere_a_categoria_da_empresa(cenario, fabrica_pessoa, conceder_direto):
    # Alcance do pedido: Administrador da plataforma e da empresa. Concessão só de fazenda não basta.
    so_fazenda = _com_cargo(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.f1, 'Admin fazenda')
    assert pode_gerenciar_categoria_dado(so_fazenda, cenario.x.pk) is False
    with pytest.raises(PermissionDenied):
        servico.criar_categoria_dado(so_fazenda, cenario.x, 'Solo')


def test_administrador_da_plataforma_pode(cenario, plataforma):
    assert pode_gerenciar_categoria_dado(plataforma, cenario.x.pk) is True
    categoria = servico.criar_categoria_dado(plataforma, cenario.x, 'Solo da plataforma')
    assert categoria.pk is not None


def test_pessoa_sem_identidade_nao_passa(cenario):
    assert pode_gerenciar_categoria_dado(None, cenario.x.pk) is False


# --- Renomear (trava de versão) ---------------------------------------------------------------------------------------------


def test_renomear_com_nome_visto_igual_grava_e_audita(cenario, admin, geral):
    servico.renomear_categoria_dado(admin, geral, 'Geral da fazenda', nome_visto='Geral')
    geral.refresh_from_db()
    assert geral.nome == 'Geral da fazenda'
    assert EventoAuditoria.objects.filter(acao='categoria_dado_alterada').exists()


def test_renomear_com_nome_visto_antigo_e_409_e_nao_grava(cenario, admin, geral):
    with pytest.raises(CategoriaDadoDesatualizada):
        servico.renomear_categoria_dado(admin, geral, 'Outro', nome_visto='Nome que nunca existiu')
    geral.refresh_from_db()
    assert geral.nome == 'Geral'


def test_renomear_para_nome_de_outra_ativa_e_recusado(cenario, admin, geral):
    servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    with pytest.raises(CategoriaDadoRecusada, match='Já existe'):
        servico.renomear_categoria_dado(admin, geral, 'Solo', nome_visto='Geral')


# --- Arquivar e desarquivar -------------------------------------------------------------------------------------------------


def test_arquivar_tira_das_opcoes_novas_e_nao_apaga(cenario, admin, geral):
    solo = servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    arquivada = servico.arquivar_categoria_dado(admin, solo)
    assert arquivada.arquivada_em is not None
    assert arquivada.arquivada_por_id == admin.pk
    assert [c.nome for c in servico.ativas_para_nova_opcao(cenario.x)] == ['Geral']
    assert CategoriaDado.objects.filter(pk=solo.pk).exists()
    assert EventoAuditoria.objects.filter(acao='categoria_dado_arquivada').exists()


def test_arquivar_nao_quebra_concessao_que_ja_usa_a_categoria(cenario, admin, conceder_direto, fabrica_pessoa, geral):
    tecnico = fabrica_pessoa('Técnico com dado')
    concessao = conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1, categorias=[geral])
    servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    servico.arquivar_categoria_dado(admin, geral)
    assert ConcessaoCategoria.objects.filter(concessao=concessao, categoria=geral).exists()
    assert Concessao.objects.filter(pk=concessao.pk).exists()


def test_arquivar_sai_do_envio_novo_mas_nao_do_envio_ja_feito(cenario, admin, conceder_direto, geral):
    solo = servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    servico.arquivar_categoria_dado(admin, solo)
    _, dados = categorias_para_envio(admin, cenario.f1)
    assert [c.nome for c in dados] == ['Geral']


def test_arquivar_a_ultima_ativa_e_recusado(cenario, admin, geral):
    with pytest.raises(CategoriaDadoRecusada, match='ao menos uma'):
        servico.arquivar_categoria_dado(admin, geral)
    geral.refresh_from_db()
    assert geral.arquivada_em is None


def test_arquivar_duas_vezes_e_recusado(cenario, admin, geral):
    servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    servico.arquivar_categoria_dado(admin, geral)
    with pytest.raises(CategoriaDadoRecusada, match='já está arquivada'):
        servico.arquivar_categoria_dado(admin, geral)


def test_desarquivar_ativa_e_recusado(cenario, admin, geral):
    with pytest.raises(CategoriaDadoRecusada, match='já está ativa'):
        servico.desarquivar_categoria_dado(admin, geral)


def test_desarquivar_volta_a_opcao_nova(cenario, admin, geral):
    servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    servico.arquivar_categoria_dado(admin, geral)
    servico.desarquivar_categoria_dado(admin, geral)
    assert {c.nome for c in servico.ativas_para_nova_opcao(cenario.x)} == {'Geral', 'Solo'}
    assert EventoAuditoria.objects.filter(acao='categoria_dado_desarquivada').exists()


def test_nome_arquivado_nao_volta_a_ser_usado(cenario, admin, geral):
    # Restrição de nome único da empresa inclui as arquivadas (a 0016 não estreita a antiga): nome arquivado fica ocupado.
    servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    solo = CategoriaDado.objects.get(empresa=cenario.x, nome='Solo')
    servico.arquivar_categoria_dado(admin, solo)
    with pytest.raises(CategoriaDadoRecusada, match='Já existe'):
        servico.criar_categoria_dado(admin, cenario.x, 'Solo')


def test_arquivar_por_tecnico_nao_muda_nada(cenario, fabrica_pessoa, conceder_direto, admin, geral):
    servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    tecnico = _com_cargo(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.x, 'Técnico 2')
    with pytest.raises(PermissionDenied):
        servico.arquivar_categoria_dado(tecnico, geral)
    geral.refresh_from_db()
    assert geral.arquivada_em is None


def test_listar_sem_a_acao_devolve_lista_vazia(cenario, fabrica_pessoa, conceder_direto, geral):
    tecnico = _com_cargo(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.x, 'Técnico 3')
    assert servico.listar_categorias_dado(tecnico, cenario.x) == []
    assert [c.nome for c in servico.listar_categorias_dado(tecnico, cenario.x, incluir_arquivadas=True)] == []


def test_desarquivar_confere_arquivada_antes_e_as_tres_colunas_nulas_depois(cenario, admin, geral):
    solo = servico.criar_categoria_dado(admin, cenario.x, 'Solo')  # a `geral` fica ativa: arquivar a `solo` não é a última
    servico.arquivar_categoria_dado(admin, solo)
    solo.refresh_from_db()
    assert solo.arquivada_em is not None  # antes: arquivada
    servico.desarquivar_categoria_dado(admin, solo)
    solo.refresh_from_db()
    assert (solo.arquivada_em, solo.arquivada_por_id, solo.arquivamento) == (None, None, None)


# --- Coluna de arquivamento: o banco exige as três juntas (CHECK `categoria_dado_arquivamento_coerente`) -----------------------

def _colunas(nomes, admin):
    valores = {'arquivada_em': timezone.now(), 'arquivada_por_id': admin.pk, 'arquivamento': uuid.uuid4()}
    return {nome: valores[nome] for nome in nomes}


def _atualizar_em_savepoint(consulta, colunas):
    # savepoint: o erro do banco não quebra a transação do teste; função própria para o `raises` ter uma só chamada
    with transaction.atomic():
        consulta.update(**colunas)


@pytest.mark.parametrize('parciais', [
    ('arquivada_em',), ('arquivada_por_id',), ('arquivamento',),
    ('arquivada_em', 'arquivada_por_id'), ('arquivada_em', 'arquivamento'), ('arquivada_por_id', 'arquivamento'),
])
def test_escrita_direta_com_arquivamento_parcial_e_recusada_pelo_banco(cenario, admin, geral, parciais):
    colunas = _colunas(parciais, admin)  # fora do `raises`: só a escrita que o banco recusa fica dentro
    consulta = CategoriaDado.objects.filter(pk=geral.pk)
    with pytest.raises(IntegrityError):
        _atualizar_em_savepoint(consulta, colunas)
    geral.refresh_from_db()
    assert geral.arquivada_em is None


def test_escrita_direta_com_as_tres_colunas_ou_com_nenhuma_e_aceita(cenario, admin, geral):
    CategoriaDado.objects.filter(pk=geral.pk).update(**_colunas(('arquivada_em', 'arquivada_por_id', 'arquivamento'), admin))
    geral.refresh_from_db()
    assert geral.arquivada_em is not None
    assert geral.arquivada_por_id == admin.pk
    assert geral.arquivamento is not None
    CategoriaDado.objects.filter(pk=geral.pk).update(arquivada_em=None, arquivada_por_id=None, arquivamento=None)
    geral.refresh_from_db()
    assert geral.arquivada_em is None


# --- Concessão nova não usa categoria arquivada (D180; ponto único: `delegacao._gravar`) ------------------------------------

def test_concessao_nova_com_categoria_arquivada_e_recusada_no_servico(cenario, admin, fabrica_pessoa, geral):
    solo = servico.criar_categoria_dado(admin, cenario.x, 'Solo')
    servico.arquivar_categoria_dado(admin, solo)
    alvo = fabrica_pessoa('Técnico sem concessão')
    with pytest.raises(ValidationError) as erro:
        delegacao.conceder(admin, alvo, cenario.cargos_x['tecnico'], cenario.f1, categorias=[solo])
    assert erro.value.code == 'categoria_arquivada'
    assert not Concessao.objects.filter(pessoa=alvo).exists()


def test_concessao_nova_com_categoria_ativa_passa(cenario, admin, fabrica_pessoa, geral):
    alvo = fabrica_pessoa('Técnico com categoria ativa')
    concessao = delegacao.conceder(admin, alvo, cenario.cargos_x['tecnico'], cenario.f1, categorias=[geral])
    assert ConcessaoCategoria.objects.filter(concessao=concessao, categoria=geral).exists()


def test_carga_de_fabrica_legada_sem_chave_ganha_a_chave_e_recarga_depois_de_renomear_mantem_a_identidade(cenario):
    # Legada: 'Dado pessoal' criada sem chave. A carga dá a chave à mesma linha; renomeada, a recarga não cria outra.
    CategoriaDado.objects.filter(empresa=cenario.x, nome=servico.NOME_CATEGORIA_PESSOAL).delete()
    legada = CategoriaDado.objects.create(empresa=cenario.x, nome=servico.NOME_CATEGORIA_PESSOAL, chave=None)
    servico.carregar_categorias_de_fabrica(cenario.x)
    legada.refresh_from_db()
    assert legada.chave == servico.CHAVE_CATEGORIA_PESSOAL
    CategoriaDado.objects.filter(pk=legada.pk).update(nome='Dados sensíveis')
    servico.carregar_categorias_de_fabrica(cenario.x)
    assert list(CategoriaDado.objects.filter(empresa=cenario.x, chave=servico.CHAVE_CATEGORIA_PESSOAL).values_list('pk', 'nome')) == [
        (legada.pk, 'Dados sensíveis')]
    assert not CategoriaDado.objects.filter(empresa=cenario.x, nome=servico.NOME_CATEGORIA_PESSOAL).exists()
