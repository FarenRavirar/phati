"""RLS e chave composta do catálogo (008 R11, R13): o papel `app` lê só o escopo assinado; FK composta recusa divergência.

Gravado pelo dono (conexão padrão), lido pelo papel `app` (conexão `app`), como em `permissao/testes/test_rls.py`."""

from types import SimpleNamespace

import pytest
from django.db import DatabaseError, IntegrityError, connections, transaction

from catalogo.models import (
    AtributoVersao, Camada, CamadaEsperada, CategoriaDocumento, CertificacaoFundiaria, CotaArmazenamento, CruzamentoGeometria,
    Documento, EnvioCamada, Estudo, Feicao, ItemRevisao, RevisaoEstudo, Tema, VersaoCamada,
)
from django.contrib.gis.geos import GEOSGeometry
from identidade.models import Pessoa
from permissao.contexto import fixar_contexto
from permissao.models import CategoriaDado
from territorio.models import Empresa, Fazenda

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

TABELAS = ('catalogo_estudo', 'catalogo_camada', 'catalogo_versao_camada', 'catalogo_atributo_versao',
           'catalogo_feicao', 'catalogo_envio_camada', 'catalogo_certificacao_fundiaria', 'catalogo_cruzamento_geometria')
POLIGONO = GEOSGeometry('POLYGON((-48.30 -10.70,-48.29 -10.70,-48.29 -10.69,-48.30 -10.69,-48.30 -10.70))', srid=4674)


@pytest.fixture
def mundo(cpf_novo):
    m = SimpleNamespace()
    m.x, m.y = Empresa.objects.create(nome='Empresa X'), Empresa.objects.create(nome='Empresa Y')
    m.f1 = Fazenda.objects.create(empresa=m.x, nome='F1')
    m.f2 = Fazenda.objects.create(empresa=m.x, nome='F2')
    m.fy = Fazenda.objects.create(empresa=m.y, nome='FY')
    m.pessoa = Pessoa.objects.criar('Sintética', 's@exemplo.test', cpf_novo(), empresa_origem=m.x)
    m.tema_x = Tema.objects.create(empresa=m.x, nome='Solo')
    m.tema_y = Tema.objects.create(empresa=m.y, nome='Solo')
    m.estudo_x1 = _estudo(m.x, m.f1, m.tema_x)
    m.estudo_x2 = _estudo(m.x, m.f2, m.tema_x)
    m.estudo_y = _estudo(m.y, m.fy, m.tema_y)
    for estudo in (m.estudo_x1, m.estudo_x2, m.estudo_y):
        camada = Camada.objects.create(estudo=estudo, empresa=estudo.empresa, fazenda=estudo.fazenda, nome='C')
        versao = VersaoCamada.objects.create(
            camada=camada, empresa=estudo.empresa, fazenda=estudo.fazenda, numero=1, sistema_original='EPSG:4674', origem='Levantamento sintético',
            hash_original='a' * 64, caminho_original='originais/x.bin', enviada_por=m.pessoa)
        AtributoVersao.objects.create(versao=versao, empresa=estudo.empresa, fazenda=estudo.fazenda, nome='area')
        feicao = Feicao.objects.create(versao=versao, empresa=estudo.empresa, fazenda=estudo.fazenda, geometria=POLIGONO)
        EnvioCamada.objects.create(criado_por=m.pessoa, empresa=estudo.empresa, fazenda=estudo.fazenda,
                                   arquivo_temporario='envios/x', hash_original='0' * 64, expira_em='2030-01-01T00:00:00Z')
        # Fase 4 (PR 168): certificação e cruzamento da feição, com o mesmo escopo de fazenda.
        CertificacaoFundiaria.objects.create(empresa=estudo.empresa, fazenda=estudo.fazenda, feicao=feicao,
                                             sistema='SIGEF', situacao='pendente_verificacao')
        CruzamentoGeometria.objects.create(empresa=estudo.empresa, fazenda=estudo.fazenda, feicao=feicao, sistema='SIGEF',
                                           arquivo_interno='0' * 32 + '.bin', sha256='0' * 64, resultado={})
    return m


def _estudo(empresa, fazenda, tema):
    return Estudo.objects.create(empresa=empresa, fazenda=fazenda, tema=tema, nome=f'Estudo {fazenda.nome}')


def _ids_visiveis(tabela, *, empresas='', fazendas='', plataforma='', assinado=True):
    """Ids que o papel `app` enxerga na tabela, com as variáveis dadas. `assinado=False` fixa só as variáveis soltas."""
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        consulta.execute("SELECT set_config('app.plataforma', %s, true), set_config('app.empresas', %s, true), "
                         "set_config('app.empresas_de_fazendas', '', true), set_config('app.fazendas', %s, true)",
                         [plataforma, empresas, fazendas])
        if assinado:
            fixar_contexto(consulta, plataforma, empresas, '', fazendas)
        consulta.execute(f'SELECT id FROM {tabela}')
        return {linha[0] for linha in consulta.fetchall()}


def _ids_do_dono(tabela, **filtro):
    with connections['default'].cursor() as consulta:
        consulta.execute(f'SELECT id FROM {tabela} WHERE ' + ' AND '.join(f'{k} = %s' for k in filtro),
                         list(filtro.values()))
        return {linha[0] for linha in consulta.fetchall()}


@pytest.mark.parametrize('tabela', TABELAS)
def test_sem_assinatura_o_papel_app_le_zero_linhas(mundo, tabela):
    # Variável solta, sem `app_contexto` assinado (0004): a RLS nega, mesmo com o escopo certo na variável.
    assert _ids_visiveis(tabela, empresas=str(mundo.x.pk), assinado=False) == set()


@pytest.mark.parametrize('tabela', TABELAS)
def test_escopo_de_empresa_le_as_linhas_dela_e_so_elas(mundo, tabela):
    esperado = _ids_do_dono(tabela, empresa_id=mundo.x.pk)
    assert esperado  # o teste não passa vazio por acaso
    assert _ids_visiveis(tabela, empresas=str(mundo.x.pk)) == esperado


@pytest.mark.parametrize('tabela', TABELAS)
def test_escopo_de_outra_empresa_le_zero_linhas_dela(mundo, tabela):
    # Caso negativo: o escopo de Y não vê nada de X.
    assert not (_ids_visiveis(tabela, empresas=str(mundo.y.pk)) & _ids_do_dono(tabela, empresa_id=mundo.x.pk))


@pytest.mark.parametrize('tabela', TABELAS)
def test_escopo_de_fazenda_nao_ve_a_irma_da_mesma_empresa(mundo, tabela):
    visiveis = _ids_visiveis(tabela, fazendas=str(mundo.f1.pk))
    assert visiveis == _ids_do_dono(tabela, fazenda_id=mundo.f1.pk)
    assert not (visiveis & _ids_do_dono(tabela, fazenda_id=mundo.f2.pk))


def test_fk_composta_recusa_empresa_divergente_da_fazenda(mundo):
    # Camada com a empresa de Y, mas estudo e fazenda de X: o banco recusa, sem gatilho.
    with pytest.raises(IntegrityError), transaction.atomic():
        Camada.objects.create(estudo=mundo.estudo_x1, empresa=mundo.y, fazenda=mundo.f1, nome='divergente')


def test_fk_composta_recusa_fazenda_divergente_do_estudo(mundo):
    with pytest.raises(IntegrityError), transaction.atomic():
        Camada.objects.create(estudo=mundo.estudo_x1, empresa=mundo.x, fazenda=mundo.f2, nome='divergente')


@pytest.mark.parametrize('modelo', [CertificacaoFundiaria, CruzamentoGeometria], ids=['certificacao', 'cruzamento'])
def test_fk_composta_recusa_feicao_de_outra_fazenda(mundo, modelo):
    # Fase 4 (PR 168): a feição de F2 com a fazenda F1 é recusada pelo banco, como nas tabelas anteriores.
    feicao_f2 = Feicao.objects.get(fazenda=mundo.f2)
    with pytest.raises(IntegrityError), transaction.atomic():
        modelo.objects.create(empresa=mundo.x, fazenda=mundo.f1, feicao=feicao_f2, sistema='SIGEF',
                              **({'situacao': 'pendente_verificacao'} if modelo is CertificacaoFundiaria
                                 else {'arquivo_interno': '1' * 32 + '.bin', 'sha256': '1' * 64, 'resultado': {}}))


def test_fk_composta_aceita_a_combinacao_coerente(mundo):
    camada = Camada.objects.create(estudo=mundo.estudo_x1, empresa=mundo.x, fazenda=mundo.f1, nome='coerente')
    assert camada.pk is not None


def test_insert_com_empresa_fora_do_escopo_falha_no_papel_app(mundo):
    # Escrita fora do escopo: a política também vale para INSERT (WITH CHECK implícito).
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        consulta.execute("SELECT set_config('app.plataforma', '', true), set_config('app.empresas', %s, true), "
                         "set_config('app.empresas_de_fazendas', '', true), set_config('app.fazendas', '', true)",
                         [str(mundo.x.pk)])
        fixar_contexto(consulta, '', str(mundo.x.pk), '', '')
        with pytest.raises(DatabaseError, match='row-level security'), transaction.atomic(using='app'):
            consulta.execute('INSERT INTO catalogo_tema (empresa_id, nome) VALUES (%s, %s)', [mundo.y.pk, 'fora'])


def test_estudo_com_tema_de_outra_empresa_e_recusado(mundo):
    # Revisão PR #66: o tema do estudo tem de ser da mesma empresa; FK composta (tema_id, empresa_id), sem gatilho.
    with pytest.raises(IntegrityError), transaction.atomic():
        Estudo.objects.create(empresa=mundo.x, fazenda=mundo.f1, tema=mundo.tema_y, nome='tema de outra empresa')


def test_estudo_com_fazenda_de_outra_empresa_e_recusado(mundo):
    with pytest.raises(IntegrityError), transaction.atomic():
        Estudo.objects.create(empresa=mundo.x, fazenda=mundo.fy, tema=mundo.tema_x, nome='fazenda de outra empresa')


def test_estudo_com_tema_e_fazenda_da_mesma_empresa_e_aceito(mundo):
    estudo = Estudo.objects.create(empresa=mundo.x, fazenda=mundo.f2, tema=mundo.tema_x, nome='coerente')
    assert estudo.pk is not None


def test_escopo_so_de_fazenda_le_o_tema_da_empresa(mundo):
    # Revisão PR #66: `leitura_por_fazenda` no tema. Quem tem fazenda da empresa lê o tema dela.
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', str(mundo.x.pk), str(mundo.f1.pk))
        consulta.execute('SELECT id FROM catalogo_tema')
        visiveis = {linha[0] for linha in consulta.fetchall()}
    assert visiveis == {mundo.tema_x.pk}


def test_escopo_so_de_fazenda_nao_altera_nem_cria_tema(mundo):
    # Só a leitura é por fazenda: a escrita segue a empresa. UPDATE some sem erro (0 linhas); INSERT é recusado.
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', str(mundo.x.pk), str(mundo.f1.pk))
        consulta.execute("UPDATE catalogo_tema SET nome = 'mudado' WHERE id = %s", [mundo.tema_x.pk])
        assert consulta.rowcount == 0
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', str(mundo.x.pk), str(mundo.f1.pk))
        with pytest.raises(DatabaseError, match='row-level security'), transaction.atomic(using='app'):
            consulta.execute('INSERT INTO catalogo_tema (empresa_id, nome) VALUES (%s, %s)', [mundo.x.pk, 'novo'])
    with connections['default'].cursor() as consulta:
        consulta.execute('SELECT nome FROM catalogo_tema WHERE id = %s', [mundo.tema_x.pk])
        assert consulta.fetchone()[0] == 'Solo'


def test_select_related_do_tema_no_escopo_de_fazenda(mundo):
    # O tema vem no mesmo JOIN do estudo: sem a leitura por fazenda, o INNER JOIN derrubaria o estudo.
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', str(mundo.x.pk), str(mundo.f1.pk))
        estudos = list(Estudo.objects.using('app').select_related('tema'))
    assert [e.pk for e in estudos] == [mundo.estudo_x1.pk]
    assert estudos[0].tema.nome == 'Solo'


# Camada esperada (spec 014, T1.2): não tem coluna de fazenda, então fica fora de TABELAS. Lê por empresa e, como o tema,
# por fazenda (`leitura_por_fazenda`); escreve só pela empresa.

TABELA_ESPERADA = 'catalogo_camada_esperada'


@pytest.fixture
def esperadas(mundo):
    campos = {'sigla': 'APP', 'nome': 'Área de preservação', 'geometrias': ['poligono'], 'obrigatoriedade': 'obrigatoria',
              'ordem_cadastro': 1, 'ordem_desenho': 1}
    mundo.ce_x = CamadaEsperada.objects.create(tema=mundo.tema_x, empresa=mundo.x, **campos)
    mundo.ce_y = CamadaEsperada.objects.create(tema=mundo.tema_y, empresa=mundo.y, **campos)
    return mundo


def test_camada_esperada_sem_assinatura_le_zero_linhas(esperadas):
    assert _ids_visiveis(TABELA_ESPERADA, empresas=str(esperadas.x.pk), assinado=False) == set()


def test_camada_esperada_do_escopo_de_empresa_le_a_dela_e_so_ela(esperadas):
    esperado = _ids_do_dono(TABELA_ESPERADA, empresa_id=esperadas.x.pk)
    assert esperado == {esperadas.ce_x.pk}
    assert _ids_visiveis(TABELA_ESPERADA, empresas=str(esperadas.x.pk)) == esperado


def test_empresa_b_nao_le_camada_esperada_da_empresa_a(esperadas):
    assert esperadas.ce_x.pk not in _ids_visiveis(TABELA_ESPERADA, empresas=str(esperadas.y.pk))


def test_escopo_so_de_fazenda_le_a_camada_esperada_da_empresa(esperadas):
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', str(esperadas.x.pk), str(esperadas.f1.pk))
        consulta.execute(f'SELECT id FROM {TABELA_ESPERADA}')
        visiveis = {linha[0] for linha in consulta.fetchall()}
    assert visiveis == {esperadas.ce_x.pk}


def test_escopo_so_de_fazenda_nao_cria_camada_esperada(esperadas):
    # Escrita segue a empresa: a leitura por fazenda não libera INSERT (negativo, RLS recusa).
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', str(esperadas.x.pk), str(esperadas.f1.pk))
        with pytest.raises(DatabaseError, match='row-level security'), transaction.atomic(using='app'):
            consulta.execute('INSERT INTO catalogo_camada_esperada (tema_id, empresa_id, sigla, nome, descricao, geometrias, '
                             'obrigatoriedade, ordem_cadastro, ordem_desenho) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)',
                             [esperadas.tema_x.pk, esperadas.x.pk, 'NOV', 'Nova', '', ['poligono'], 'opcional', 1, 1])


def test_camada_esperada_com_tema_de_outra_empresa_e_recusada(mundo):
    # FK composta (tema_id, empresa_id) da migração 0003: a empresa da camada esperada é a do tema, sem gatilho.
    with pytest.raises(IntegrityError), transaction.atomic():
        CamadaEsperada.objects.create(tema=mundo.tema_y, empresa=mundo.x, sigla='APP', nome='Divergente', geometrias=['poligono'],
                                      obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1)


# Revisão e item (spec 015, T1.1, T1.6): a política `escopo` vale para as duas tabelas novas.


def _revisao_com_item(mundo):
    camada = Camada.objects.filter(estudo=mundo.estudo_x1).first()
    versao = VersaoCamada.objects.filter(camada=camada).first()
    revisao = RevisaoEstudo.objects.create(
        empresa=mundo.x, fazenda=mundo.f1, estudo=mundo.estudo_x1, numero=1, criada_por=mundo.pessoa,
    )
    ItemRevisao.objects.create(
        revisao=revisao, camada=camada, versao=versao, estudo=mundo.estudo_x1, empresa=mundo.x, fazenda=mundo.f1,
    )
    return revisao


@pytest.mark.parametrize('tabela', ('catalogo_revisao_estudo', 'catalogo_item_revisao'))
def test_empresa_b_nao_le_revisao_nem_item_da_empresa_a(mundo, tabela):
    revisao = _revisao_com_item(mundo)
    da_empresa_y = _ids_visiveis(tabela, empresas=str(mundo.y.pk))
    assert not (da_empresa_y & {revisao.pk})
    assert not (da_empresa_y & _ids_do_dono(tabela, empresa_id=mundo.x.pk))


def test_escopo_de_empresa_le_a_revisao_e_o_item_dela(mundo):
    revisao = _revisao_com_item(mundo)
    assert _ids_visiveis('catalogo_revisao_estudo', empresas=str(mundo.x.pk)) == _ids_do_dono('catalogo_revisao_estudo', empresa_id=mundo.x.pk)
    assert _ids_visiveis('catalogo_item_revisao', empresas=str(mundo.x.pk)) == _ids_do_dono('catalogo_item_revisao', empresa_id=mundo.x.pk)
    assert revisao.pk in _ids_do_dono('catalogo_revisao_estudo', empresa_id=mundo.x.pk)


# Anexos (016 T2.5, R6, R22, R24): documento e cota da empresa A não são lidos pela empresa B, nem sem assinatura.


def _documento_e_cota_de_x(mundo):
    dado = CategoriaDado.objects.create(empresa=mundo.x, nome='Dado RLS')
    categoria = CategoriaDocumento.objects.create(empresa=mundo.x, nome='Categoria RLS')
    documento = Documento.objects.create(
        empresa=mundo.x, fazenda=mundo.f1, categoria_documento=categoria, categoria_dado=dado, estado='ativo',
        tamanho_bytes=10, nome_exibicao='Documento sintético', extensao='pdf', mime='application/pdf', sha256='c' * 64,
        cloud_public_id='anexos/rls-sintetico', cloud_resource_type='image', cloud_type='authenticated',
        cloud_format='pdf', criado_por=mundo.pessoa,
    )
    cota = CotaArmazenamento.objects.create(fazenda=mundo.f1, empresa=mundo.x, cota_bytes=100, ajustado_por=mundo.pessoa)
    return SimpleNamespace(documento=documento, cota=cota, categoria=categoria)


def test_empresa_b_nao_le_documento_nem_cota_da_a(mundo):
    anexos = _documento_e_cota_de_x(mundo)
    assert anexos.documento.pk in _ids_visiveis('catalogo_documento', empresas=str(mundo.x.pk))  # o caso positivo existe
    assert anexos.documento.pk not in _ids_visiveis('catalogo_documento', empresas=str(mundo.y.pk))
    assert anexos.cota.pk not in _ids_visiveis('catalogo_cota_armazenamento', empresas=str(mundo.y.pk))
    assert anexos.categoria.pk not in _ids_visiveis('catalogo_categoria_documento', empresas=str(mundo.y.pk))


def test_documento_e_cota_sem_assinatura_nao_sao_lidos(mundo):
    anexos = _documento_e_cota_de_x(mundo)
    assert _ids_visiveis('catalogo_documento', empresas=str(mundo.x.pk), assinado=False) == set()
    assert _ids_visiveis('catalogo_cota_armazenamento', empresas=str(mundo.x.pk), assinado=False) == set()
    assert anexos.documento.pk in _ids_do_dono('catalogo_documento', empresa_id=mundo.x.pk)  # a linha existe
