"""Carga do modelo de acervo (spec 014, R4, A3): tipos 01 a 06 e camadas esperadas, idempotente, por empresa (RLS)."""

import uuid
from types import SimpleNamespace

import pytest
from django.utils import timezone

from catalogo.models import GEOMETRIAS, OBRIGATORIEDADES, CamadaEsperada, Tema
from catalogo.modelo_acervo import TIPOS, carregar_modelo_acervo
from permissao.pode import com_permissao
from territorio.cadastro import criar_empresa

NOMES_DOS_TIPOS = [
    'Cadastro Documental e Fundiário', 'Uso e Ocupação do Solo', 'Infraestrutura',
    'Caracterização Topográfica', 'Estudos Geoestatísticos', 'Prevenção e Combate a Incêndios',
]
SIGLAS_USO_DO_SOLO = [
    'SERV', 'HID', 'APP', 'ARLR', 'ARLS', 'ARLC', 'AVR', 'AEF', 'AEF Aberta', 'ARD', 'AUA Consolidada', 'AUA Antropizada',
    'TALH', 'AUA',
]
TOTAL_DE_CAMADAS = 39  # 5 + 14 + 9 + 5 + 3 + 3


def _uso_do_solo(empresa):
    return Tema.objects.get(empresa=empresa, nome__iexact='Uso e Ocupação do Solo')


def test_modelo_tem_os_seis_tipos_na_ordem_da_especificacao_sem_gestao_agricola():
    assert [nome for nome, _, _ in TIPOS] == NOMES_DOS_TIPOS
    assert all(descricao for _, descricao, _ in TIPOS)
    assert not any('Gestão Agrícola' in nome for nome, _, _ in TIPOS)


def test_uso_do_solo_tem_as_quatorze_camadas_na_ordem_da_especificacao():
    camadas = dict((nome, c) for nome, _, c in TIPOS)['Uso e Ocupação do Solo']
    assert [sigla for sigla, *_ in camadas] == SIGLAS_USO_DO_SOLO


@pytest.mark.parametrize('nome, camadas', [(nome, camadas) for nome, _, camadas in TIPOS], ids=NOMES_DOS_TIPOS)
def test_camadas_do_modelo_tem_geometria_conhecida_obrigatoriedade_valida_e_sigla_unica(nome, camadas):
    siglas = [sigla.lower() for sigla, *_ in camadas]
    assert len(set(siglas)) == len(siglas), nome  # sigla única no tipo (sem caixa), como no índice do banco
    for sigla, nome_camada, descricao, geometrias, obrigatoriedade in camadas:
        assert sigla
        assert nome_camada
        assert descricao
        assert geometrias  # nunca vazia
        assert set(geometrias) <= set(GEOMETRIAS)  # nunca fora da lista do banco
        assert len(set(geometrias)) == len(geometrias)
        assert obrigatoriedade in OBRIGATORIEDADES


@pytest.mark.django_db
def test_carregar_cria_os_seis_temas_e_as_camadas_com_ordem_da_especificacao(cenario):
    carregar_modelo_acervo(cenario.x)
    temas = Tema.objects.filter(empresa=cenario.x).order_by('id')
    assert [t.nome for t in temas] == NOMES_DOS_TIPOS
    camadas = CamadaEsperada.objects.filter(tema=_uso_do_solo(cenario.x)).order_by('ordem_cadastro')
    assert [c.sigla for c in camadas] == SIGLAS_USO_DO_SOLO
    assert [c.ordem_cadastro for c in camadas] == list(range(1, 15))
    assert [c.ordem_desenho for c in camadas] == list(range(1, 15))
    assert {c.empresa_id for c in camadas} == {cenario.x.pk}


@pytest.mark.django_db
def test_carregar_duas_vezes_nao_duplica(cenario):
    carregar_modelo_acervo(cenario.x)
    antes = (Tema.objects.count(), CamadaEsperada.objects.count())
    carregar_modelo_acervo(cenario.x)
    assert antes == (6, TOTAL_DE_CAMADAS)
    assert antes == (Tema.objects.count(), CamadaEsperada.objects.count())


@pytest.mark.django_db
def test_tema_ativo_com_o_mesmo_nome_em_outra_caixa_e_reaproveitado_sem_mexer_na_descricao(cenario):
    Tema.objects.create(empresa=cenario.x, nome='uso e ocupação do SOLO', descricao='Descrição da empresa')
    carregar_modelo_acervo(cenario.x)
    assert Tema.objects.filter(empresa=cenario.x, nome__iexact='Uso e Ocupação do Solo').count() == 1
    assert _uso_do_solo(cenario.x).descricao == 'Descrição da empresa'
    assert CamadaEsperada.objects.filter(tema=_uso_do_solo(cenario.x)).count() == 14


@pytest.mark.django_db
def test_tema_arquivado_com_o_mesmo_nome_nao_bloqueia_a_carga(cenario, plataforma):
    arquivado = Tema.objects.create(
        empresa=cenario.x, nome='Infraestrutura', arquivada_em=timezone.now(), arquivada_por=plataforma, arquivamento=uuid.uuid4(),
    )
    carregar_modelo_acervo(cenario.x)
    ativos = Tema.objects.filter(empresa=cenario.x, nome='Infraestrutura', arquivada_em__isnull=True)
    assert ativos.count() == 1
    assert ativos.get().pk != arquivado.pk  # o arquivado segue como estava


@pytest.mark.django_db
def test_carga_de_uma_empresa_nao_toca_a_outra(cenario):
    carregar_modelo_acervo(cenario.x)
    assert not Tema.objects.filter(empresa=cenario.y).exists()


@pytest.fixture
def duas_empresas(plataforma, cpf_novo):
    """Criadas como dono, antes de `como_app`: o papel `app` só enxerga o que já foi gravado."""
    a, _, _ = criar_empresa(plataforma, 'Empresa A', 'Ana Administradora', 'ana@exemplo.test', cpf_novo())
    b, admin_b, _ = criar_empresa(plataforma, 'Empresa B', 'Bia Administradora', 'bia@exemplo.test', cpf_novo())
    return SimpleNamespace(a=a, b=b, admin_b=admin_b)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
# O teste transacional esvazia o catálogo de permissões (`Permissao`): a fixture o recarrega antes.
def test_sob_o_papel_app_empresa_b_recebe_e_ve_so_o_seu_acervo(catalogo_da_corrida, duas_empresas, como_app):
    assert Tema.objects.count() == 0  # sem contexto, o papel app não vê linha alguma (RLS)
    with com_permissao(duas_empresas.admin_b, usando='app'):
        assert set(Tema.objects.values_list('empresa_id', flat=True)) == {duas_empresas.b.pk}
        assert Tema.objects.filter(empresa=duas_empresas.b).count() == 6
        assert Tema.objects.filter(empresa=duas_empresas.a).count() == 0  # o tema da empresa A não aparece para B


@pytest.mark.django_db
def test_carga_do_esquema_rev06_nao_cria_nem_altera_camada_dos_tipos_01_a_06(cenario):
    """Spec 017, T1.5 (R3): o esquema da MAT é aditivo; camadas e temas existentes ficam como estão."""
    from catalogo.modelo_acervo import carregar_esquema_rev06
    from catalogo.padroes_pessoais import carregar_padroes_pessoais
    from permissao.categorias_dado import carregar_categorias_de_fabrica
    carregar_modelo_acervo(cenario.x)
    carregar_categorias_de_fabrica(cenario.x)
    carregar_padroes_pessoais(cenario.x)
    antes = sorted(CamadaEsperada.objects.filter(empresa=cenario.x).values_list('id', 'sigla', 'obrigatoriedade', 'ordem_cadastro'))
    carregar_esquema_rev06(cenario.x)
    depois = sorted(CamadaEsperada.objects.filter(empresa=cenario.x).values_list('id', 'sigla', 'obrigatoriedade', 'ordem_cadastro'))
    assert antes == depois
    assert CamadaEsperada.objects.filter(empresa=cenario.x).count() == TOTAL_DE_CAMADAS
