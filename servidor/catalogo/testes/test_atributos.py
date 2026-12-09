"""`atributos_visiveis` (spec 017, T05.1 e T05.3; R33, R34; C1 a C3; A23, A25). Dado sintético.

Os casos de C1 (categoria efetiva ausente) são os que um `permite()` com categoria `None` deixaria passar: técnico e usuário
precisam ficar de fora mesmo quando o chamador não passa categoria.
"""

from types import SimpleNamespace

import pytest
from django.contrib.auth.models import AnonymousUser

from catalogo.atributos import atributos_visiveis, lidos_por_no
from catalogo.models import AtributoVersao, Camada, CamadaEsperada, Estudo, MarcaAtributo, Regra, Tema, VersaoCamada
from catalogo.padroes_pessoais import carregar_padroes_pessoais
from catalogo.testes.suporte_area import feicao
from permissao import categorias_dado
from permissao.categorias_dado import NOME_CATEGORIA_PESSOAL
from permissao.models import CategoriaDado

COLUNA_PESSOAL = 'CPF do titular'
COLUNA_COMUM = 'Produtividade'


@pytest.fixture
def acervo(cenario, fabrica_pessoa):
    """Uma versão de camada esperada (APR) na fazenda F1 da empresa X, com colunas sintéticas."""
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    esperada = CamadaEsperada.objects.create(
        tema=tema, empresa=cenario.x, sigla='APR', nome='APR', geometrias=['poligono'], obrigatoriedade='opcional',
        ordem_cadastro=1, ordem_desenho=1,
    )
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo')
    camada = Camada.objects.create(
        estudo=estudo, empresa=cenario.x, fazenda=cenario.f1, nome='Camada', camada_esperada=esperada,
    )
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='a' * 64, caminho_original='originais/x.bin',
        enviada_por=fabrica_pessoa('Quem envia'),
    )
    for nome in (COLUNA_PESSOAL, COLUNA_COMUM, 'Area'):
        AtributoVersao.objects.create(versao=versao, empresa=cenario.x, fazenda=cenario.f1, nome=nome)
    return SimpleNamespace(versao=versao, esperada=esperada)


@pytest.fixture
def padrao_sem_categoria(cenario):
    """Padrão vivo `cpf` sem a categoria "Dado pessoal" na empresa: a coluna fica restrita e sem categoria efetiva."""
    Regra.objects.create(empresa=cenario.x, codigo='pessoal_cpf', versao=1, tipo='classificacao', parametros={'padrao': 'cpf'})


@pytest.fixture
def padroes_de_fabrica(cenario):
    carregar_padroes_pessoais(cenario.x)
    return CategoriaDado.objects.get(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL)


def _nomes(pessoa, versao):
    return [atributo.nome for atributo in atributos_visiveis(pessoa, versao)]


def test_tecnico_sem_categoria_nao_le_coluna_pessoal_quando_a_categoria_nao_existe(acervo, cenario, fabrica_pessoa, conceder_direto, padrao_sem_categoria):
    # C1: sem categoria efetiva, o técnico não lê atributo restrito; `permite()` com categoria None deixaria passar.
    tecnico = fabrica_pessoa('Técnica')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    assert _nomes(tecnico, acervo.versao) == [COLUNA_COMUM, 'Area']


def test_usuario_sem_categoria_nao_le_coluna_pessoal(acervo, cenario, fabrica_pessoa, conceder_direto, padrao_sem_categoria):
    usuario = fabrica_pessoa('Usuária')
    conceder_direto(usuario, cenario.cargos_x['usuario'], cenario.f1)
    assert _nomes(usuario, acervo.versao) == [COLUNA_COMUM, 'Area']


def test_administrador_e_curador_leem_coluna_pessoal_sem_categoria(acervo, cenario, fabrica_pessoa, conceder_direto, padrao_sem_categoria):
    # R33: Administrador e Curador leem sempre, por base do vínculo.
    administrador = fabrica_pessoa('Administradora')
    conceder_direto(administrador, cenario.cargos_x['administrador'], cenario.f1)
    curador = fabrica_pessoa('Curador')
    conceder_direto(curador, cenario.cargos_x['curador'], cenario.f1)
    todos = [COLUNA_PESSOAL, COLUNA_COMUM, 'Area']
    assert _nomes(administrador, acervo.versao) == todos
    assert _nomes(curador, acervo.versao) == todos


def test_tecnico_com_categoria_efetiva_le_coluna_pessoal(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    tecnico = fabrica_pessoa('Técnica')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1, categorias=(padroes_de_fabrica,))
    assert _nomes(tecnico, acervo.versao) == [COLUNA_PESSOAL, COLUNA_COMUM, 'Area']


def test_tecnico_com_outra_categoria_nao_le_coluna_pessoal(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    # Negativo: a concessão tem a categoria "Geral", não "Dado pessoal".
    geral = CategoriaDado.objects.get(empresa=cenario.x, nome='Geral')
    tecnico = fabrica_pessoa('Técnica')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1, categorias=(geral,))
    assert _nomes(tecnico, acervo.versao) == [COLUNA_COMUM, 'Area']


def test_marca_com_categoria_prevalece_sobre_o_padrao(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    # Marca explícita de "Produtividade" com a categoria "Geral": vale a marca (passo 1), não a ausência de padrão.
    geral = CategoriaDado.objects.get(empresa=cenario.x, nome='Geral')
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=acervo.esperada, nome=COLUNA_COMUM, categoria_dado=geral)
    so_pessoal = fabrica_pessoa('Só dado pessoal')
    conceder_direto(so_pessoal, cenario.cargos_x['tecnico'], cenario.f1, categorias=(padroes_de_fabrica,))
    com_geral = fabrica_pessoa('Com Geral')
    conceder_direto(com_geral, cenario.cargos_x['tecnico'], cenario.f1, categorias=(geral,))
    assert _nomes(so_pessoal, acervo.versao) == [COLUNA_PESSOAL, 'Area']
    assert _nomes(com_geral, acervo.versao) == [COLUNA_COMUM, 'Area']


def test_marca_sem_categoria_nao_restringe(acervo, cenario, fabrica_pessoa, conceder_direto, padrao_sem_categoria):
    # Marca só de rótulo (categoria nula) não é restrição: a coluna segue livre para o técnico. A coluna pessoal fica
    # fora pelo padrão (sem categoria efetiva), para mostrar que a marca nula não é tratada como restrição nem como liberação.
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=acervo.esperada, nome=COLUNA_COMUM, rotulo_do_mapa=True)
    tecnico = fabrica_pessoa('Técnica')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    assert _nomes(tecnico, acervo.versao) == [COLUNA_COMUM, 'Area']


def test_pessoa_sem_vinculo_le_so_o_que_nao_e_restrito(acervo, fabrica_pessoa, padrao_sem_categoria):
    assert _nomes(fabrica_pessoa('Sem vínculo'), acervo.versao) == [COLUNA_COMUM, 'Area']


def test_pessoa_nao_autenticada_nao_le_nenhum_atributo(acervo):
    assert atributos_visiveis(AnonymousUser(), acervo.versao) == []


def test_visivel_falso_segue_oculto_para_o_administrador(acervo, cenario, fabrica_pessoa, conceder_direto):
    # A marca `visivel` de publicação continua valendo somada à restrição (plan §"Restrição de atributo", passo 4).
    AtributoVersao.objects.filter(versao=acervo.versao, nome='Area').update(visivel=False)
    administrador = fabrica_pessoa('Administradora')
    conceder_direto(administrador, cenario.cargos_x['administrador'], cenario.f1)
    assert _nomes(administrador, acervo.versao) == [COLUNA_PESSOAL, COLUNA_COMUM]


def test_plataforma_le_todos_os_atributos(acervo, plataforma, padrao_sem_categoria):
    assert _nomes(plataforma, acervo.versao) == [COLUNA_PESSOAL, COLUNA_COMUM, 'Area']


def test_restricao_e_lida_viva_da_marca_e_a_versao_publicada_nao_muda(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    # C3 (A25): a restrição vem da marca atual, não de cópia na versão. Restringir depois da publicação muda a leitura
    # da mesma versão no mesmo dia; soltar a restrição devolve a coluna.
    tecnico = fabrica_pessoa('Técnica')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    # Antes da restrição: a coluna pessoal some pelo padrão; a de produtividade segue livre.
    assert _nomes(tecnico, acervo.versao) == [COLUNA_COMUM, 'Area']
    marca = MarcaAtributo.objects.create(
        empresa=cenario.x, camada_esperada=acervo.esperada, nome=COLUNA_COMUM, categoria_dado=padroes_de_fabrica,
    )
    # Restringida depois da publicação: a mesma versão passa a esconder a coluna no mesmo dia.
    assert _nomes(tecnico, acervo.versao) == ['Area']
    marca.categoria_dado = None
    marca.save(update_fields=['categoria_dado'])
    # Restrição solta: a coluna volta, sem nenhuma alteração na versão.
    assert _nomes(tecnico, acervo.versao) == [COLUNA_COMUM, 'Area']


def test_subarea_le_a_coluna_comum_da_versao_onde_tem_feicao(acervo, cenario, fabrica_pessoa, conceder_direto, padrao_sem_categoria):
    # Regressão (PR 149, achado 3): concessão só em sub-área lê os atributos da versão onde ela tem feição (pode() por nó).
    feicao(acervo.versao, sub_area=cenario.t1)
    talhao = fabrica_pessoa('Tecnica de talhao')
    conceder_direto(talhao, cenario.cargos_x['tecnico'], cenario.t1)
    # Sem categoria, a coluna pessoal segue de fora; a comum e a área saem pela sub-área.
    assert _nomes(talhao, acervo.versao) == [COLUNA_COMUM, 'Area']


def test_subarea_com_categoria_le_a_coluna_restrita_na_sua_sub_area(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    feicao(acervo.versao, sub_area=cenario.t1)
    talhao = fabrica_pessoa('Tecnica de talhao com categoria')
    conceder_direto(talhao, cenario.cargos_x['tecnico'], cenario.t1, categorias=(padroes_de_fabrica,))
    assert _nomes(talhao, acervo.versao) == [COLUNA_PESSOAL, COLUNA_COMUM, 'Area']


def test_subarea_irma_sem_feicao_na_versao_nao_le_coluna_restrita(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    # Negativo: a irmã G2 não tem feição desta versão (a feição está em T1). Com categoria, não lê a coluna restrita: a
    # sub-área alheia não entra no alvo. Atributo sem restrição não tem checagem de escopo aqui (o alcance é da versão).
    feicao(acervo.versao, sub_area=cenario.t1)
    irma = fabrica_pessoa('Tecnica da irma com categoria')
    conceder_direto(irma, cenario.cargos_x['tecnico'], cenario.g2, categorias=(padroes_de_fabrica,))
    assert _nomes(irma, acervo.versao) == [COLUNA_COMUM, 'Area']


def test_categoria_de_um_no_nao_libera_coluna_em_feicao_de_outro_no(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    # PR 149, P1: técnico com `ver` na fazenda por concessão sem categoria, e categoria pessoal só na sub-área T1. A coluna
    # pessoal sai na feição de T1 e fica de fora na feição de G2, que a categoria não cobre. Nome da coluna: vale em algum nó (união).
    feicao(acervo.versao, sub_area=cenario.t1)
    feicao(acervo.versao, sub_area=cenario.g2)
    tecnico = fabrica_pessoa('Tecnica da fazenda, categoria so no talhao')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.t1, categorias=(padroes_de_fabrica,))
    lidos = lidos_por_no(tecnico, acervo.versao)
    assert COLUNA_PESSOAL in lidos[cenario.t1.pk]
    assert COLUNA_PESSOAL not in lidos[cenario.g2.pk]
    assert COLUNA_COMUM in lidos[cenario.g2.pk]
    # Nome da coluna vale se lida em algum nó; o valor sai só por feição (`lidos_por_no`).
    assert _nomes(tecnico, acervo.versao) == [COLUNA_PESSOAL, COLUNA_COMUM, 'Area']


def test_feicao_sem_no_usa_so_a_concessao_da_fazenda(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    # Caminho da feição sem sub-área: a concessão só do T1 não cobre a feição da fazenda (alvo sem nó).
    feicao(acervo.versao)
    tecnico = fabrica_pessoa('Tecnica so no talhao com categoria')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.t1, categorias=(padroes_de_fabrica,))
    assert COLUNA_PESSOAL not in lidos_por_no(tecnico, acervo.versao)[None]


def test_lidos_por_no_sem_identidade_le_nada_e_mantem_os_nos(acervo, cenario):
    feicao(acervo.versao, sub_area=cenario.t1)
    assert lidos_por_no(AnonymousUser(), acervo.versao) == {cenario.t1.pk: frozenset()}


def test_renomear_a_categoria_pessoal_nao_tira_o_acesso_de_quem_a_tem(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    # PR 149, P2: a categoria pessoal é achada pela chave estável, não pelo nome editável. Renomear não muda a leitura.
    admin = fabrica_pessoa('Administradora do acervo')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    tecnico = fabrica_pessoa('Tecnica com a categoria pessoal')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1, categorias=(padroes_de_fabrica,))
    assert COLUNA_PESSOAL in _nomes(tecnico, acervo.versao)
    categorias_dado.renomear_categoria_dado(admin, padroes_de_fabrica, 'Dados pessoais', nome_visto=NOME_CATEGORIA_PESSOAL)
    assert COLUNA_PESSOAL in _nomes(tecnico, acervo.versao)


def test_categoria_nova_com_o_nome_antigo_nao_libera_a_coluna_pessoal(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    # Negativo (P2): depois da renomeação, outra categoria com o nome "Dado pessoal" não é a categoria pessoal da fábrica.
    admin = fabrica_pessoa('Administradora do acervo')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    categorias_dado.renomear_categoria_dado(admin, padroes_de_fabrica, 'Dados pessoais', nome_visto=NOME_CATEGORIA_PESSOAL)
    nova = categorias_dado.criar_categoria_dado(admin, cenario.x, NOME_CATEGORIA_PESSOAL)
    tecnico = fabrica_pessoa('Tecnica com a categoria de nome antigo')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1, categorias=(nova,))
    assert COLUNA_PESSOAL not in _nomes(tecnico, acervo.versao)


def _segunda_camada_esperada_na_versao(acervo, cenario, fabrica_pessoa):
    """Um segundo vínculo de camada esperada para a mesma versão, por um item de revisão (vínculo novo ou antigo)."""
    from catalogo.testes.suporte_area import item, revisao
    esperada = CamadaEsperada.objects.create(
        tema=acervo.esperada.tema, empresa=cenario.x, sigla='AEF', nome='AEF', geometrias=['poligono'],
        obrigatoriedade='opcional', ordem_cadastro=2, ordem_desenho=2,
    )
    estudo = acervo.versao.camada.estudo
    item(revisao(estudo, fabrica_pessoa('Revisora'), estado='em_analise'), acervo.versao.camada, acervo.versao,
         camada_esperada=esperada)
    return esperada


def test_marcas_de_vinculos_diferentes_exigem_todas_as_categorias(acervo, cenario, fabrica_pessoa, conceder_direto,
                                                                  padroes_de_fabrica):
    # PR 149 (P1 de 500549e): a mesma coluna marcada "Geral" num vínculo e "Dado pessoal" noutro. Quem tem só "Geral" não lê;
    # quem tem as duas lê (regra mais restritiva, fail-closed).
    geral = CategoriaDado.objects.get(empresa=cenario.x, nome='Geral')
    outra = _segunda_camada_esperada_na_versao(acervo, cenario, fabrica_pessoa)
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=acervo.esperada, nome=COLUNA_COMUM, categoria_dado=geral)
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=outra, nome=COLUNA_COMUM, categoria_dado=padroes_de_fabrica)
    so_geral = fabrica_pessoa('Tecnica so com Geral')
    conceder_direto(so_geral, cenario.cargos_x['tecnico'], cenario.f1, categorias=(geral,))
    so_pessoal = fabrica_pessoa('Tecnica so com Dado pessoal')
    conceder_direto(so_pessoal, cenario.cargos_x['tecnico'], cenario.f1, categorias=(padroes_de_fabrica,))
    as_duas = fabrica_pessoa('Tecnica com as duas')
    conceder_direto(as_duas, cenario.cargos_x['tecnico'], cenario.f1, categorias=(geral, padroes_de_fabrica))
    assert COLUNA_COMUM not in _nomes(so_geral, acervo.versao)
    assert COLUNA_COMUM not in _nomes(so_pessoal, acervo.versao)
    assert COLUNA_COMUM in _nomes(as_duas, acervo.versao)
    administradora = fabrica_pessoa('Administradora')
    conceder_direto(administradora, cenario.cargos_x['administrador'], cenario.x)
    assert COLUNA_COMUM in _nomes(administradora, acervo.versao)


def test_marca_com_categoria_nula_em_outro_vinculo_nao_libera_nem_restringe(acervo, cenario, fabrica_pessoa, conceder_direto,
                                                                            padroes_de_fabrica):
    # Caminho infeliz: marca só de rótulo (categoria nula) num vínculo não conta como restrição nem some com a outra.
    geral = CategoriaDado.objects.get(empresa=cenario.x, nome='Geral')
    outra = _segunda_camada_esperada_na_versao(acervo, cenario, fabrica_pessoa)
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=acervo.esperada, nome=COLUNA_COMUM, categoria_dado=geral)
    MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=outra, nome=COLUNA_COMUM, rotulo_do_mapa=True)
    tecnica = fabrica_pessoa('Tecnica sem Geral')
    conceder_direto(tecnica, cenario.cargos_x['tecnico'], cenario.f1)
    assert COLUNA_COMUM not in _nomes(tecnica, acervo.versao)


def test_versao_sem_feicao_decide_no_nivel_da_fazenda(acervo, cenario, fabrica_pessoa, conceder_direto, padroes_de_fabrica):
    # Nó sem feição: a versão sem feição tem a chave None (a fazenda), e a concessão de nó não lê a coluna restrita nela.
    tecnico = fabrica_pessoa('Tecnica so no talhao, versao sem feicao')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.t1, categorias=(padroes_de_fabrica,))
    assert lidos_por_no(tecnico, acervo.versao) == {None: frozenset({COLUNA_COMUM, 'Area'})}


def test_camada_sem_camada_esperada_segue_a_restricao_pelo_padrao(acervo, cenario, fabrica_pessoa, conceder_direto,
                                                               padrao_sem_categoria):
    # Camada sem vínculo com camada esperada: sem marca, o padrão pessoal vivo ainda restringe a coluna pessoal.
    Camada.objects.filter(pk=acervo.versao.camada_id).update(camada_esperada=None)
    tecnico = fabrica_pessoa('Tecnica de camada sem vinculo')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.f1)
    assert _nomes(tecnico, acervo.versao) == [COLUNA_COMUM, 'Area']


@pytest.mark.parametrize('primeira', ['geral', 'pessoal'])
def test_resultado_da_restricao_nao_depende_da_ordem_das_marcas(acervo, cenario, fabrica_pessoa, conceder_direto,
                                                               padroes_de_fabrica, primeira):
    # PR 149 (P1): a mesma coluna marcada com categorias diferentes em dois vínculos. A ordem em que as marcas entram não muda
    # quem lê: quem tem só "Geral" não lê; quem tem as duas lê.
    geral = CategoriaDado.objects.get(empresa=cenario.x, nome='Geral')
    outra = _segunda_camada_esperada_na_versao(acervo, cenario, fabrica_pessoa)
    pares = [(acervo.esperada, geral), (outra, padroes_de_fabrica)]
    if primeira == 'pessoal':
        pares.reverse()
    for esperada, categoria in pares:
        MarcaAtributo.objects.create(empresa=cenario.x, camada_esperada=esperada, nome=COLUNA_COMUM, categoria_dado=categoria)
    so_geral = fabrica_pessoa('Tecnica so com Geral na ordem')
    conceder_direto(so_geral, cenario.cargos_x['tecnico'], cenario.f1, categorias=(geral,))
    as_duas = fabrica_pessoa('Tecnica com as duas na ordem')
    conceder_direto(as_duas, cenario.cargos_x['tecnico'], cenario.f1, categorias=(geral, padroes_de_fabrica))
    assert COLUNA_COMUM not in _nomes(so_geral, acervo.versao)
    assert COLUNA_COMUM in _nomes(as_duas, acervo.versao)
