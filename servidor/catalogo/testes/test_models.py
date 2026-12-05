"""Modelos do catálogo (008 R1, R2, R10): identificador público, versão só em análise, número único, ausente ≠ zero."""

import uuid

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.db import IntegrityError, transaction
from django.db.models import ProtectedError
from django.utils import timezone

from catalogo.models import (
    GEOMETRIAS, AtributoVersao, Camada, CamadaEsperada, EnvioCamada, Estudo, Feicao, ItemRevisao, RevisaoEstudo, Tema,
    VersaoCamada,
)
from identidade.models import Pessoa

POLIGONO = 'POLYGON((-48.30 -10.70,-48.29 -10.70,-48.29 -10.69,-48.30 -10.69,-48.30 -10.70))'


@pytest.fixture
def camada(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')
    return Camada.objects.create(estudo=estudo, empresa=cenario.x, fazenda=cenario.f1, nome='Camada sintética')


@pytest.fixture
def pessoa(cenario, cpf_novo):
    return Pessoa.objects.criar('Pessoa Sintética', 'p@exemplo.test', cpf_novo(), empresa_origem=cenario.x)


def _versao(camada, pessoa, numero=1, **extra):
    extra.setdefault('origem', 'Levantamento sintético')
    return VersaoCamada.objects.create(
        camada=camada, empresa=camada.empresa, fazenda=camada.fazenda, numero=numero, sistema_original='EPSG:4674', hash_original='a' * 64,
        caminho_original='originais/x.bin', enviada_por=pessoa, **extra,
    )


def test_versao_nasce_em_analise(camada, pessoa):
    assert _versao(camada, pessoa).estado == 'em_analise'


def test_estado_diferente_de_em_analise_e_recusado_pelo_banco(camada, pessoa):
    # R2: esta spec nunca torna versão vigente; o banco recusa o estado, não só o código.
    with pytest.raises(IntegrityError), transaction.atomic():
        _versao(camada, pessoa, estado='vigente')


def test_numero_repetido_na_mesma_camada_e_recusado(camada, pessoa):
    _versao(camada, pessoa, numero=1)
    with pytest.raises(IntegrityError), transaction.atomic():
        _versao(camada, pessoa, numero=1)


def test_mesmo_numero_em_camada_diferente_e_aceito(cenario, camada, pessoa):
    outra = Camada.objects.create(estudo=camada.estudo, empresa=camada.empresa, fazenda=camada.fazenda, nome='Outra camada')
    _versao(camada, pessoa, numero=1)
    assert _versao(outra, pessoa, numero=1).numero == 1


def test_numero_zero_e_recusado(camada, pessoa):
    with pytest.raises(IntegrityError), transaction.atomic():
        _versao(camada, pessoa, numero=0)


def test_identificador_publico_e_uuid_opaco_e_diferente_do_interno(cenario, camada):
    assert isinstance(camada.publico_id, uuid.UUID)
    assert camada.publico_id != camada.pk
    outra = Camada.objects.create(estudo=camada.estudo, empresa=camada.empresa, fazenda=camada.fazenda, nome='Outra')
    assert outra.publico_id != camada.publico_id


def test_ausente_nao_vira_zero_nos_valores_da_feicao(camada, pessoa):
    versao = _versao(camada, pessoa)
    feicao = Feicao.objects.create(
        versao=versao, empresa=versao.empresa, fazenda=versao.fazenda, geometria=GEOSGeometry(POLIGONO, srid=4674),
        valores={'area_ha': None, 'codigo': 0, 'texto': ''},
    )
    feicao.refresh_from_db()
    assert feicao.valores['area_ha'] is None  # ausente guardado como ausente
    assert feicao.valores['codigo'] == 0  # zero e vazio continuam distintos de ausente
    assert feicao.valores['texto'] == ''
    assert 'nao_informado' not in feicao.valores


def test_feicao_sem_geometria_e_recusada(camada, pessoa):
    versao = _versao(camada, pessoa)
    with pytest.raises(IntegrityError), transaction.atomic():
        Feicao.objects.create(versao=versao, empresa=versao.empresa, fazenda=versao.fazenda, geometria=None, valores={})


def test_geometria_guardada_em_sirgas_2000(camada, pessoa):
    versao = _versao(camada, pessoa)
    feicao = Feicao.objects.create(versao=versao, empresa=versao.empresa, fazenda=versao.fazenda, geometria=GEOSGeometry(POLIGONO, srid=4674), valores={})
    feicao.refresh_from_db()
    assert feicao.geometria.srid == 4674


def test_atributo_repetido_na_versao_e_recusado(camada, pessoa):
    versao = _versao(camada, pessoa)
    AtributoVersao.objects.create(versao=versao, empresa=versao.empresa, fazenda=versao.fazenda, nome='area_ha', rotulo='Área', unidade='ha')
    with pytest.raises(IntegrityError), transaction.atomic():
        AtributoVersao.objects.create(versao=versao, empresa=versao.empresa, fazenda=versao.fazenda, nome='area_ha')


def test_feicao_com_sub_area_de_outra_fazenda_e_recusada(cenario, camada, pessoa):
    # Regressão (008 T1.3, pendência fechada): a sub-área tem de ser da mesma fazenda da feição; o banco recusa.
    from territorio.models import SubArea
    sub_area_de_outra = SubArea.objects.create(empresa=cenario.x, fazenda=cenario.f2, nivel=1, nome='De outra fazenda')
    versao = _versao(camada, pessoa)
    with pytest.raises(IntegrityError), transaction.atomic():
        Feicao.objects.create(versao=versao, empresa=versao.empresa, fazenda=versao.fazenda, sub_area=sub_area_de_outra,
                              geometria=GEOSGeometry(POLIGONO, srid=4674), valores={})


def test_feicao_com_sub_area_da_mesma_fazenda_e_sem_sub_area_sao_aceitas(cenario, camada, pessoa):
    from territorio.models import SubArea
    sub_area = SubArea.objects.create(empresa=cenario.x, fazenda=cenario.f1, nivel=1, nome='Da fazenda')
    versao = _versao(camada, pessoa)
    da_fazenda = Feicao.objects.create(versao=versao, empresa=versao.empresa, fazenda=versao.fazenda, sub_area=sub_area,
                                       geometria=GEOSGeometry(POLIGONO, srid=4674), valores={})
    inteira = Feicao.objects.create(versao=versao, empresa=versao.empresa, fazenda=versao.fazenda, sub_area=None,
                                    geometria=GEOSGeometry(POLIGONO, srid=4674), valores={})
    assert da_fazenda.pk  # sub_area nulo = fazenda inteira (R7)
    assert inteira.pk


def test_tema_com_nome_repetido_na_empresa_e_recusado(cenario):
    # Revisão PR #66: nome de tema único por empresa; desde a spec 014, só entre os ativos (catalogo_tema_nome_ativo_unico).
    Tema.objects.create(empresa=cenario.x, nome='Repetido')
    with pytest.raises(IntegrityError), transaction.atomic():
        Tema.objects.create(empresa=cenario.x, nome='Repetido')


def test_tema_com_mesmo_nome_em_outra_empresa_e_aceito(cenario):
    Tema.objects.create(empresa=cenario.x, nome='Solo')
    assert Tema.objects.create(empresa=cenario.y, nome='Solo').pk is not None


def test_camada_com_nome_repetido_no_estudo_e_recusada(camada):
    # Revisão PR #66: nome de camada único por estudo (camada_nome_unico_no_estudo).
    with pytest.raises(IntegrityError), transaction.atomic():
        Camada.objects.create(estudo=camada.estudo, empresa=camada.empresa, fazenda=camada.fazenda, nome='Camada sintética')


def test_camada_com_mesmo_nome_em_outro_estudo_e_aceita(cenario, camada):
    outro = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=camada.estudo.tema, nome='Outro estudo')
    assert Camada.objects.create(estudo=outro, empresa=cenario.x, fazenda=cenario.f1, nome='Camada sintética').pk is not None


def test_sistema_original_aceita_nome_longo_sem_teto_de_50(camada, pessoa):
    # Revisão PR #66: sistema de origem é TextField; o antigo CharField(50) recusava nomes longos.
    longo = 'Sistema de referência ' + 'x' * 180
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=camada.empresa, fazenda=camada.fazenda, numero=1, sistema_original=longo,
        origem='Levantamento sintético', hash_original='a' * 64, caminho_original='originais/x.bin', enviada_por=pessoa,
    )
    versao.refresh_from_db()
    assert versao.sistema_original == longo


# Metadados de §6.2 na versão (T2.3; R8): origem obrigatória no banco, opcionais NULL, datas como data


@pytest.mark.parametrize('origem', ['', '   ', '\t\n'])
def test_origem_vazia_ou_so_espacos_e_recusada_pelo_banco(camada, pessoa, origem):
    with pytest.raises(IntegrityError), transaction.atomic():
        _versao(camada, pessoa, origem=origem)


def test_origem_preenchida_e_aceita(camada, pessoa):
    assert _versao(camada, pessoa, origem='Levantamento sintético').origem == 'Levantamento sintético'


def test_opcional_nulo_e_sem_dados_e_nao_vira_texto_vazio(camada, pessoa):
    versao = _versao(camada, pessoa)
    versao.refresh_from_db()
    assert versao.metodo is None  # NULL é "Sem dados", não ''
    assert versao.data_coleta is None
    assert versao.escala_resolucao is None


def test_data_de_metadado_e_gravada_como_data(camada, pessoa):
    from datetime import date

    versao = _versao(camada, pessoa, data_coleta=date(2026, 5, 2))
    versao.refresh_from_db()
    assert versao.data_coleta == date(2026, 5, 2)


def test_todo_opcional_da_lista_e_campo_do_modelo():
    from catalogo.metadados import OPCIONAIS

    campos = {campo.name for campo in VersaoCamada._meta.get_fields()}
    assert set(OPCIONAIS) <= campos


@pytest.mark.parametrize('hash_original', ['', 'xyz', 'A' * 64, 'a' * 63, 'g' * 64])
def test_hash_de_envio_fora_do_formato_e_recusado_pelo_banco(cenario, pessoa, hash_original):
    from django.utils import timezone

    with pytest.raises(IntegrityError), transaction.atomic():
        EnvioCamada.objects.create(criado_por=pessoa, empresa=cenario.x, fazenda=cenario.f1, arquivo_temporario='a' * 32 + '.bin',
                                   hash_original=hash_original, expira_em=timezone.now())


def test_hash_sha256_de_envio_e_aceito(cenario, pessoa):
    from django.utils import timezone

    envio = EnvioCamada.objects.create(criado_por=pessoa, empresa=cenario.x, fazenda=cenario.f1, arquivo_temporario='a' * 32 + '.bin',
                                       hash_original='0' * 64, expira_em=timezone.now())
    assert envio.hash_original == '0' * 64


def test_camada_divisao_unica_por_fazenda_e_recusada_pelo_banco(cenario, camada):
    # D119: uma camada marcada com coluna_no por fazenda; o índice único parcial recusa a segunda, de outro estudo.
    outro = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=camada.estudo.tema, nome='Outro')
    camada.coluna_no = 'no'
    camada.save(update_fields=['coluna_no'])
    Camada.objects.create(estudo=camada.estudo, empresa=cenario.x, fazenda=cenario.f1, nome='sem marca')  # sem marca: sem limite
    with pytest.raises(IntegrityError), transaction.atomic():
        Camada.objects.create(estudo=outro, empresa=cenario.x, fazenda=cenario.f1, nome='segunda divisao', coluna_no='no')


def test_camada_divisao_de_outra_fazenda_e_aceita(cenario, camada):
    camada.coluna_no = 'no'
    camada.save(update_fields=['coluna_no'])
    tema = camada.estudo.tema
    estudo_f2 = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f2, tema=tema, nome='F2')
    segunda = Camada.objects.create(estudo=estudo_f2, empresa=cenario.x, fazenda=cenario.f2, nome='divisao F2', coluna_no='no')
    assert segunda.pk is not None


def _envio_com(cenario, pessoa, **campos):
    from django.utils import timezone

    return EnvioCamada.objects.create(criado_por=pessoa, empresa=cenario.x, fazenda=cenario.f1, arquivo_temporario='a' * 32 + '.bin',
                                      hash_original='0' * 64, expira_em=timezone.now(), **campos)


def test_campos_novos_do_envio_aceitam_nulo_e_os_valores_validos(cenario, pessoa):
    # Envio antigo: os dois nomes e o contexto do estudo ficam nulos. Valor válido: nome sem espaço sobrando.
    envio = _envio_com(cenario, pessoa)
    assert (envio.nome_camada, envio.estudo_id, envio.camada_esperada_id) == (None, None, None)
    assert _envio_com(cenario, pessoa, nome_original='a.kml', nome_camada='APP').nome_camada == 'APP'


@pytest.mark.parametrize('campos', [
    {'nome_original': ''},
    {'nome_original': '   '},
    {'nome_camada': ''},
    {'nome_camada': '  '},
])
def test_campos_novos_fora_da_regra_sao_recusados_pelo_banco(cenario, pessoa, campos):
    # Vazio vira NULL: o banco recusa o que o serviço deixaria passar por engano.
    with pytest.raises(IntegrityError), transaction.atomic():
        _envio_com(cenario, pessoa, **campos)


# Spec 014 (T1.1 a T1.3): tipo de estudo arquivável, camada esperada e estudo com nome único entre os ativos.


def _arquivar(modelo, objeto, pessoa):
    # Arquivamento direto no banco: as três colunas andam juntas (`*_arquivamento_coerente`).
    modelo.objects.filter(pk=objeto.pk).update(arquivada_em=timezone.now(), arquivada_por=pessoa, arquivamento=uuid.uuid4())


def _camada_esperada(tema, **extra):
    campos = {'sigla': 'APP', 'nome': 'Área de preservação permanente', 'geometrias': ['poligono'],
              'obrigatoriedade': 'obrigatoria', 'ordem_cadastro': 1, 'ordem_desenho': 1}
    campos.update(extra)
    return CamadaEsperada.objects.create(tema=tema, empresa=tema.empresa, **campos)


def test_tema_nasce_com_descricao_vazia(cenario):
    assert Tema.objects.create(empresa=cenario.x, nome='Solo').descricao == ''


def test_tema_com_nome_repetido_com_outra_caixa_na_empresa_e_recusado(cenario):
    Tema.objects.create(empresa=cenario.x, nome='Solo')
    with pytest.raises(IntegrityError), transaction.atomic():
        Tema.objects.create(empresa=cenario.x, nome='SOLO')


def test_tema_arquivado_libera_o_nome(cenario, pessoa):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    _arquivar(Tema, tema, pessoa)
    assert Tema.objects.create(empresa=cenario.x, nome='Solo').pk is not None


def test_tema_com_arquivamento_incompleto_e_recusado(cenario):
    with pytest.raises(IntegrityError), transaction.atomic():
        Tema.objects.create(empresa=cenario.x, nome='Solo', arquivada_em=timezone.now())


def test_camada_esperada_com_sigla_repetida_no_tema_e_recusada(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    _camada_esperada(tema)
    with pytest.raises(IntegrityError), transaction.atomic():
        _camada_esperada(tema, sigla='app')  # sem diferenciar maiúscula (`Lower('sigla')`)


def test_mesma_sigla_em_outro_tema_e_aceita(cenario):
    _camada_esperada(Tema.objects.create(empresa=cenario.x, nome='Solo'))
    assert _camada_esperada(Tema.objects.create(empresa=cenario.x, nome='Água')).pk is not None


def test_sigla_de_camada_arquivada_libera_a_sigla_no_tema(cenario, pessoa):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    _arquivar(CamadaEsperada, _camada_esperada(tema), pessoa)
    assert _camada_esperada(tema).pk is not None


def test_camada_esperada_aceita_todas_as_geometrias_conhecidas(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    camada = _camada_esperada(tema, geometrias=list(GEOMETRIAS))
    camada.refresh_from_db()
    assert camada.geometrias == ['ponto', 'linha', 'poligono', 'raster']


@pytest.mark.parametrize('geometrias', [[], ['superficie'], ['ponto', 'superficie'], ['Ponto']],
                         ids=['vazia', 'desconhecida', 'mista_com_desconhecida', 'caixa_diferente'])
def test_geometria_vazia_ou_fora_da_lista_e_recusada_pelo_banco(cenario, geometrias):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    with pytest.raises(IntegrityError), transaction.atomic():
        _camada_esperada(tema, geometrias=geometrias)


@pytest.mark.parametrize('obrigatoriedade', ['talvez', 'Obrigatoria', ''])
def test_obrigatoriedade_fora_da_lista_e_recusada_pelo_banco(cenario, obrigatoriedade):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    with pytest.raises(IntegrityError), transaction.atomic():
        _camada_esperada(tema, obrigatoriedade=obrigatoriedade)


@pytest.mark.parametrize('campo', ['ordem_cadastro', 'ordem_desenho'])
def test_ordem_zero_e_recusada_pelo_banco(cenario, campo):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    with pytest.raises(IntegrityError), transaction.atomic():
        _camada_esperada(tema, **{campo: 0})


def test_camada_esperada_com_empresa_diferente_da_do_tema_e_recusada_pelo_banco(cenario):
    tema_x = Tema.objects.create(empresa=cenario.x, nome='Solo')
    with pytest.raises(IntegrityError), transaction.atomic():
        CamadaEsperada.objects.create(tema=tema_x, empresa=cenario.y, sigla='APP', nome='Divergente', geometrias=['poligono'],
                                      obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1)


def test_camada_esperada_com_arquivamento_incompleto_e_recusada(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    with pytest.raises(IntegrityError), transaction.atomic():
        _camada_esperada(tema, arquivada_em=timezone.now())


def test_camada_sem_camada_esperada_e_aceita_como_nao_prevista(camada):
    camada.refresh_from_db()
    assert camada.camada_esperada_id is None


def test_camada_ligada_a_camada_esperada_do_tema_e_aceita(camada):
    esperada = _camada_esperada(camada.estudo.tema)
    camada.camada_esperada = esperada
    camada.save(update_fields=['camada_esperada'])
    camada.refresh_from_db()
    assert camada.camada_esperada_id == esperada.pk


def test_camada_com_camada_esperada_de_outra_empresa_e_recusada_pelo_banco(camada, cenario):
    esperada_de_y = _camada_esperada(Tema.objects.create(empresa=cenario.y, nome='Solo'))
    camada.camada_esperada = esperada_de_y
    with pytest.raises(IntegrityError), transaction.atomic():
        camada.save(update_fields=['camada_esperada'])


def test_camada_esperada_em_uso_nao_pode_ser_apagada(camada):
    esperada = _camada_esperada(camada.estudo.tema)
    camada.camada_esperada = esperada
    camada.save(update_fields=['camada_esperada'])
    with pytest.raises(ProtectedError):
        esperada.delete()


def test_dois_estudos_do_mesmo_tema_na_fazenda_sao_aceitos(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Uso do solo 1')
    assert Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Uso do solo 2').pk is not None


@pytest.mark.parametrize('nome', ['Uso do solo', 'USO DO SOLO'])
def test_estudo_com_nome_repetido_na_fazenda_e_recusado(cenario, nome):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Uso do solo')
    with pytest.raises(IntegrityError), transaction.atomic():
        Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome=nome)


def test_estudo_com_nome_repetido_em_outra_fazenda_e_aceito(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Uso do solo')
    assert Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f2, tema=tema, nome='Uso do solo').pk is not None


def test_estudo_arquivado_libera_o_nome_na_fazenda(cenario, pessoa):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    antigo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Uso do solo')
    _arquivar(Estudo, antigo, pessoa)
    assert Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Uso do solo').pk is not None


def test_estudo_com_arquivamento_incompleto_e_recusado(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    with pytest.raises(IntegrityError), transaction.atomic():
        Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Uso do solo', arquivada_em=timezone.now())


# Spec 015 (T1.1, R1, R2): revisão numerada, item e `revisao_de_entrada` na versão.


def _revisao(camada, pessoa, numero=1, **extra):
    return RevisaoEstudo.objects.create(
        empresa=camada.empresa, fazenda=camada.fazenda, estudo=camada.estudo, numero=numero,
        criada_por=pessoa, **extra,
    )


def test_revisao_nasce_em_analise_com_edicao_um(camada, pessoa):
    revisao = _revisao(camada, pessoa)
    assert revisao.estado == 'em_analise'
    assert revisao.edicao == 1
    assert revisao.publico_id != revisao.pk
    assert isinstance(revisao.publico_id, uuid.UUID)


def test_revisao_tem_identificador_publico_opaco_e_unico(cenario, camada, pessoa):
    uma = _revisao(camada, pessoa, numero=1)
    outro = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=camada.estudo.tema, nome='Estudo da outra revisão')
    outra_camada = Camada.objects.create(estudo=outro, empresa=cenario.x, fazenda=cenario.f1, nome='Camada da outra revisão')
    outra = _revisao(outra_camada, pessoa, numero=1)
    assert uma.publico_id != outra.publico_id
    assert isinstance(uma.publico_id, uuid.UUID)


def test_numero_de_revisao_e_unico_no_estudo(camada, pessoa):
    _revisao(camada, pessoa, numero=1)
    # A segunda entra em estado válido (arquivada, com decisão) para que o número seja a única causa da recusa;
    # duas em análise cairia no índice parcial antes de chegar ao número.
    with pytest.raises(IntegrityError), transaction.atomic():
        _revisao(camada, pessoa, numero=1, estado='arquivada', decidida_por=pessoa,
                 decidida_em=timezone.now(), justificativa='Decisão sintética')


def test_mesmo_numero_de_revisao_em_outro_estudo_e_aceito(cenario, camada, pessoa):
    outro = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=camada.estudo.tema, nome='Outro estudo')
    outra_camada = Camada.objects.create(estudo=outro, empresa=cenario.x, fazenda=cenario.f1, nome='Outra camada')
    _revisao(camada, pessoa, numero=1)
    assert _revisao(outra_camada, pessoa, numero=1).numero == 1


def test_versao_nasce_sem_revisao_de_entrada_e_recebe_a_revisao(camada, pessoa):
    versao = _versao(camada, pessoa)
    assert versao.revisao_de_entrada_id is None
    revisao = _revisao(camada, pessoa)
    VersaoCamada.objects.filter(pk=versao.pk).update(revisao_de_entrada=revisao, estudo=camada.estudo)
    versao.refresh_from_db()
    assert versao.revisao_de_entrada_id == revisao.pk


def test_segunda_revisao_em_analise_no_mesmo_estudo_e_recusada(camada, pessoa):
    _revisao(camada, pessoa, numero=1)
    with pytest.raises(IntegrityError), transaction.atomic():
        _revisao(camada, pessoa, numero=2)


def test_mesma_versao_pode_estar_em_duas_revisoes(camada, pessoa):
    # R2: camada não reenviada é herdada, então a versão aparece na revisão nova e na anterior.
    versao = _versao(camada, pessoa)
    em_analise = _revisao(camada, pessoa, numero=1)
    ItemRevisao.objects.create(revisao=em_analise, camada=camada, versao=versao, estudo=camada.estudo,
                               empresa=camada.empresa, fazenda=camada.fazenda)
    vigente = _revisao(camada, pessoa, numero=2, estado='vigente', decidida_por=pessoa,
                       decidida_em=timezone.now(), justificativa='Decisão sintética', resumo_mudanca='Resumo sintético')
    assert ItemRevisao.objects.create(revisao=vigente, camada=camada, versao=versao, estudo=camada.estudo,
                                      empresa=camada.empresa, fazenda=camada.fazenda).pk is not None


def test_item_repete_a_camada_na_revisao_e_e_recusado(camada, pessoa):
    revisao = _revisao(camada, pessoa)
    versao = _versao(camada, pessoa)
    ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=versao, estudo=camada.estudo, empresa=camada.empresa, fazenda=camada.fazenda)
    with pytest.raises(IntegrityError), transaction.atomic():
        ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=versao, estudo=camada.estudo, empresa=camada.empresa, fazenda=camada.fazenda)


def test_cultura_sem_divisao_e_recusada_pelo_banco(camada, pessoa):
    revisao = _revisao(camada, pessoa)
    versao = _versao(camada, pessoa)
    with pytest.raises(IntegrityError), transaction.atomic():
        ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=versao, estudo=camada.estudo, empresa=camada.empresa,
                                   fazenda=camada.fazenda, coluna_cultura='cultura')


def test_versao_nunca_nasce_vigente_e_identificador_e_numero_seguem_a_regra(camada, pessoa):
    # Fecha o teste de versão vigente pendente da 008 T1.5: a situação é da revisão, não da versão.
    versao = _versao(camada, pessoa)
    assert versao.estado == 'em_analise'
    assert isinstance(versao.camada.publico_id, uuid.UUID)
    with pytest.raises(IntegrityError), transaction.atomic():
        _versao(camada, pessoa, numero=versao.numero)


# Spec 015 (T1.2, R2): chaves compostas que prendem item, camada, versão e revisão ao mesmo estudo.


def _outro_estudo(cenario, camada, nome='Outro estudo'):
    return Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=camada.estudo.tema, nome=nome)


def test_item_de_camada_de_outro_estudo_e_recusado(cenario, camada, pessoa):
    # Mesma empresa e fazenda, estudo diferente: a FK composta com estudo_id recusa (R2).
    revisao = _revisao(camada, pessoa)
    outro = _outro_estudo(cenario, camada)
    outra_camada = Camada.objects.create(estudo=outro, empresa=cenario.x, fazenda=cenario.f1, nome='Camada do outro estudo')
    outra_versao = _versao(outra_camada, pessoa)
    with pytest.raises(IntegrityError), transaction.atomic():
        ItemRevisao.objects.create(revisao=revisao, camada=outra_camada, versao=outra_versao, estudo=camada.estudo,
                                   empresa=camada.empresa, fazenda=camada.fazenda)


def test_dois_estudos_na_mesma_fazenda_tem_itens_proprios(cenario, camada, pessoa):
    # O caminho feliz: cada estudo tem a sua revisão e o seu item, mesmo com empresa e fazenda iguais.
    primeiro = _revisao(camada, pessoa)
    ItemRevisao.objects.create(revisao=primeiro, camada=camada, versao=_versao(camada, pessoa), estudo=camada.estudo,
                               empresa=camada.empresa, fazenda=camada.fazenda)
    outro = _outro_estudo(cenario, camada)
    outra_camada = Camada.objects.create(estudo=outro, empresa=cenario.x, fazenda=cenario.f1, nome='Camada do outro estudo')
    segundo = _revisao(outra_camada, pessoa)
    assert ItemRevisao.objects.create(
        revisao=segundo, camada=outra_camada, versao=_versao(outra_camada, pessoa), estudo=outro,
        empresa=cenario.x, fazenda=cenario.f1,
    ).pk is not None


def test_item_com_versao_de_outra_camada_do_mesmo_estudo_e_recusado(cenario, camada, pessoa):
    # A versão tem de ser da camada do item (FK composta id, camada_id), não só da mesma fazenda (R2).
    revisao = _revisao(camada, pessoa)
    outra_camada = Camada.objects.create(estudo=camada.estudo, empresa=camada.empresa, fazenda=camada.fazenda, nome='Camada 2')
    outra_versao = _versao(outra_camada, pessoa)
    with pytest.raises(IntegrityError), transaction.atomic():
        ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=outra_versao, estudo=camada.estudo,
                                   empresa=camada.empresa, fazenda=camada.fazenda)


def test_item_com_versao_da_propria_camada_e_aceito(cenario, camada, pessoa):
    revisao = _revisao(camada, pessoa)
    assert ItemRevisao.objects.create(
        revisao=revisao, camada=camada, versao=_versao(camada, pessoa), estudo=camada.estudo,
        empresa=camada.empresa, fazenda=camada.fazenda,
    ).pk is not None


def _atualizar_entrada_da_versao(versao_pk, revisao, estudo):
    with transaction.atomic():
        VersaoCamada.objects.filter(pk=versao_pk).update(revisao_de_entrada=revisao, estudo=estudo)


def test_versao_recusa_revisao_de_entrada_de_outro_estudo(cenario, camada, pessoa):
    # A revisão de entrada tem de ser do estudo da camada da versão (R2); a FK composta confere no banco.
    versao = _versao(camada, pessoa)
    outro = _outro_estudo(cenario, camada)
    outra_camada = Camada.objects.create(estudo=outro, empresa=cenario.x, fazenda=cenario.f1, nome='Camada do outro estudo')
    revisao_do_outro = _revisao(outra_camada, pessoa)
    with pytest.raises(IntegrityError):
        # O atomic fica na função auxiliar: dentro do `pytest.raises` só a chamada que deve falhar, e o erro desfaz o
        # savepoint antes de a exceção ser capturada (Sonar: uma única invocação que pode lançar).
        _atualizar_entrada_da_versao(versao.pk, revisao_do_outro, camada.estudo)


def test_versao_aceita_revisao_de_entrada_do_proprio_estudo_e_nula(camada, pessoa):
    versao = _versao(camada, pessoa)
    assert versao.revisao_de_entrada_id is None  # nulo permitido antes da reconciliação
    revisao = _revisao(camada, pessoa)
    VersaoCamada.objects.filter(pk=versao.pk).update(revisao_de_entrada=revisao, estudo=camada.estudo)
    versao.refresh_from_db()
    assert versao.revisao_de_entrada_id == revisao.pk
