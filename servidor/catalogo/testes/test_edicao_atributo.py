"""Edição de atributo por proposta, validação, conflito e histórico (spec 017, fase 7a; R36 a R40, C5, C6; T7.7). Dado sintético.

Caminho feliz: proposta de técnico, validação de curador com valor oficial sem tocar em `Feicao.valores`, valor exibido e
"não validado", reenvio com a mesma chave, conflito que não sobrescreve, decisão repetida, histórico, proveniência com
"estimativa" e rota de edição. Caminho infeliz: proposta sem a ação (404), validação própria (422), validação sem a ação
(404), atributo inexistente igual a restrito sem categoria (C5), valor fora do tipo, HTML, feição de outra fazenda, nó sem
concessão, recusa sem justificativa, geometria na rota (422) e histórico sem leitura (404).
"""

import json
import threading
import time
import uuid
from decimal import Decimal
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.db import IntegrityError, connection, transaction
from django.test import Client
from django.utils import timezone

from catalogo import atributos, regras
from catalogo.atributos import NAO_ENCONTRADO, NOME_INVALIDO, RecusaAtributo, TravaOcupada
from catalogo.exportacao_area import _feature
from catalogo.models import (AtributoEsperado, AtributoVersao, CamadaEsperada, EsquemaCamada, Feicao, LoteEdicao, PropostaAtributo,
                             Regra, RevisaoEstudo, ValorAtributoValidado)
from catalogo.padroes_pessoais import carregar_padroes_pessoais
from catalogo.testes.suporte_area import feicao as nova_feicao, item as nova_item, nova_camada, revisao as nova_revisao
from identidade import sessao
from permissao.categorias_dado import NOME_CATEGORIA_PESSOAL
from permissao.models import CategoriaDado
from territorio import cadastro

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

NOME_RESTRITO = 'cpf_titular'  # restrito pelo padrão de fábrica 'cpf' (decisão 28), sem categoria para quem não a tem


@pytest.fixture(autouse=True)
def _catalogo_recarregado(catalogo_da_corrida):
    """O teste transacional esvazia o catálogo de permissões; recarrega antes do `cenario` (conftest)."""


@pytest.fixture
def base(cenario, fabrica_pessoa, conceder_direto):
    """Camada da F1 com quatro atributos (numérico, texto restrito, booleano, data) e uma feição sem nó; pessoas com cada
    cargo de fábrica; um técnico com a categoria pessoal, um técnico só no nó G1 e um técnico só na F2."""
    m = SimpleNamespace(cenario=cenario, f1=cenario.f1, f2=cenario.f2, g1=cenario.g1, g2=cenario.g2)
    m.admin = fabrica_pessoa('Administradora de edição')
    conceder_direto(m.admin, cenario.cargos_x['administrador'], cenario.x)
    m.curador = fabrica_pessoa('Curadora de edição')
    conceder_direto(m.curador, cenario.cargos_x['curador'], cenario.x)
    m.tecnico = fabrica_pessoa('Técnica de edição')
    conceder_direto(m.tecnico, cenario.cargos_x['tecnico'], cenario.x)
    m.outra_tecnica = fabrica_pessoa('Outra técnica de edição')
    conceder_direto(m.outra_tecnica, cenario.cargos_x['tecnico'], cenario.x)
    m.usuario = fabrica_pessoa('Usuária sem ação de edição')
    conceder_direto(m.usuario, cenario.cargos_x['usuario'], cenario.x)
    m.tecnico_g1 = fabrica_pessoa('Técnico só do nó G1')
    conceder_direto(m.tecnico_g1, cenario.cargos_x['tecnico'], cenario.g1)
    m.tecnico_f2 = fabrica_pessoa('Técnico só da F2')
    conceder_direto(m.tecnico_f2, cenario.cargos_x['tecnico'], cenario.f2)
    carregar_padroes_pessoais(cenario.x)
    m.categoria = CategoriaDado.objects.get(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL)
    m.tecnica_com_categoria = fabrica_pessoa('Técnica com a categoria pessoal')
    conceder_direto(m.tecnica_com_categoria, cenario.cargos_x['tecnico'], cenario.x, categorias=(m.categoria,))
    m.estudo, m.camada, m.versao = nova_camada(cenario.f1, m.admin)
    # Histórico (achado 15/CodeRabbit): a versão precisa estar numa revisão consultável; sem ela, 404.
    nova_item(nova_revisao(m.estudo, m.admin), m.camada, m.versao)
    _atributo(m.versao, 'area_ha', 'numero', unidade='ha')
    _atributo(m.versao, NOME_RESTRITO, 'texto')
    _atributo(m.versao, 'ativo', 'booleano')
    _atributo(m.versao, 'data_vistoria', 'data')
    m.feicao = nova_feicao(m.versao, valores={'area_ha': 10, NOME_RESTRITO: 'sintetico'})
    m.valores_antes = dict(m.feicao.valores)
    return m


def _atributo(versao, nome, tipo, *, unidade='', derivado=False):
    return AtributoVersao.objects.create(versao=versao, empresa_id=versao.empresa_id, fazenda_id=versao.fazenda_id, nome=nome,
                                         tipo=tipo, unidade=unidade, derivado=derivado)


def _token(pessoa):
    return {'Authorization': f'Bearer {sessao.emitir_acesso(pessoa, "teste")}'}


def _url_propor(feicao):
    return f'/api/v1/feicoes/{feicao.pk}/propostas'


def _url_decidir(proposta):
    return f'/api/v1/propostas/{proposta.pk}/decisao'


def _url_historico(feicao, nome):
    # `nome` na consulta: nome de coluna pode ter barra (`area/ha`), que o segmento de caminho recusa com 404.
    return f'/api/v1/feicoes/{feicao.pk}/atributos/historico?{urlencode({"nome": nome})}'


def _post(url, pessoa, corpo):
    return Client().post(url, data=json.dumps(corpo), content_type='application/json', headers=_token(pessoa))


def _recarregada(feicao):
    return Feicao.objects.get(pk=feicao.pk)


def _xmins(feicao):
    """{proposta_id: xmin} das propostas da feição. O `xmin` da linha muda a cada UPDATE, mesmo com o mesmo valor."""
    with connection.cursor() as cursor:
        cursor.execute(f'SELECT id, xmin::text FROM {PropostaAtributo._meta.db_table} WHERE feicao_id = %s', [feicao.pk])
        return dict(cursor.fetchall())


def _pid_da_sessao():
    with connection.cursor() as cursor:
        cursor.execute('SELECT pg_backend_pid()')
        return cursor.fetchone()[0]


def _espera_pela_trava(pid_bloqueante, pid_bloqueada, limite_s=30):
    """Espera até a sessão `pid_bloqueada` estar bloqueada pela `pid_bloqueante` (`pg_blocking_pids`). Sinal do banco da
    sessão dada, não de qualquer sessão: outro teste pode ter bloqueio próprio em andamento."""
    fim = time.monotonic() + limite_s
    while time.monotonic() < fim:
        with connection.cursor() as cursor:
            cursor.execute('SELECT %s = ANY(pg_blocking_pids(%s))', [pid_bloqueante, pid_bloqueada])
            if cursor.fetchone()[0]:
                return True
        time.sleep(0.05)
    return False


def _espera_ate(condicao, limite_s=30):
    fim = time.monotonic() + limite_s
    while time.monotonic() < fim:
        if condicao():
            return True
        time.sleep(0.05)
    return False


def _lista(pessoa, base, filtros=''):
    return Client().get(f'/api/v1/camadas/{base.camada.publico_id}/versoes/1/feicoes{filtros}', headers=_token(pessoa))


# ---------------------------------------------------------------- caminho feliz (serviço)


def test_tecnico_propoe_valor_valido_e_a_feicao_nao_muda(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    assert proposta.estado == 'proposto'
    assert proposta.proposto_por_id == base.tecnico.pk
    assert _recarregada(base.feicao).valores == base.valores_antes


def test_curador_valida_grava_valor_oficial_e_nao_altera_valores_da_feicao(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    decidida = atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    assert decidida.estado == 'validado'
    assert decidida.decidido_por_id == base.curador.pk
    valor = ValorAtributoValidado.objects.get(proposta=proposta)
    assert valor.valor == 12.5
    assert valor.validado_por_id == base.curador.pk
    assert _recarregada(base.feicao).valores == base.valores_antes  # R38: validação não altera Feicao.valores


def test_valor_exibido_proposta_aberta_aparece_nao_validado_sem_valor_oficial(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    exibido = atributos.valor_exibido(base.feicao, 'area_ha')
    assert exibido == {'situacao': 'nao_validado', 'valor': None, 'valor_proposto': 12.5,
                       'proposta_aberta': {'proposta_id': proposta.pk, 'estado': 'proposto', 'valor_proposto': 12.5}}


def test_valor_exibido_depois_da_validacao_e_o_ultimo_validado(base):
    primeira = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, primeira.pk, aceitar=True)
    assert atributos.valor_exibido(base.feicao, 'area_ha')['situacao'] == 'validado'
    assert atributos.valor_exibido(base.feicao, 'area_ha')['valor'] == 12.5
    assert atributos.valor_exibido(base.feicao, 'area_ha')['proposta_aberta'] is None
    assert atributos.valor_exibido(base.feicao, 'ativo') == {'situacao': 'sem_valor_validado', 'valor': None,
                                                             'proposta_aberta': None}


def test_dois_validados_na_mesma_feicao_e_atributo_valor_exibido_devolve_o_segundo(base):
    primeira = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, primeira.pk, aceitar=True)
    segunda = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 20)
    atributos.decidir_proposta(base.curador, segunda.pk, aceitar=True)
    exibido = atributos.valor_exibido(base.feicao, 'area_ha')
    assert exibido['situacao'] == 'validado'
    assert exibido['valor'] == 20
    assert exibido['proposta_aberta'] is None


def test_proposta_aberta_depois_de_validado_fica_separada_e_o_valor_oficial_segue(base):
    primeira = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, primeira.pk, aceitar=True)
    pendente = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 30)
    exibido = atributos.valor_exibido(base.feicao, 'area_ha')
    assert exibido['situacao'] == 'validado'
    assert exibido['valor'] == 12.5  # o pendente nunca vira o oficial
    assert exibido['proposta_aberta'] == {'proposta_id': pendente.pk, 'estado': 'proposto', 'valor_proposto': 30}


def test_reenvio_com_a_mesma_chave_devolve_a_mesma_proposta(base):
    chave = uuid.uuid4()
    primeira = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5, chave_envio=chave)
    segunda = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5, chave_envio=chave)
    assert segunda.pk == primeira.pk
    assert PropostaAtributo.objects.filter(feicao=base.feicao).count() == 1


def test_duas_propostas_no_mesmo_atributo_viram_conflito_e_nenhuma_sobrescreve(base):
    primeira = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    segunda = atributos.propor_valor(base.outra_tecnica, base.feicao.pk, 'area_ha', 13)
    primeira.refresh_from_db()
    assert primeira.estado == 'conflito'
    assert segunda.estado == 'conflito'
    assert PropostaAtributo.objects.filter(feicao=base.feicao, estado='conflito').count() == 2


def test_validar_uma_proposta_do_conflito_recusa_a_outra(base):
    primeira = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    segunda = atributos.propor_valor(base.outra_tecnica, base.feicao.pk, 'area_ha', 13)
    atributos.decidir_proposta(base.curador, segunda.pk, aceitar=True)
    primeira.refresh_from_db()
    assert primeira.estado == 'recusado'
    assert primeira.decidido_por_id == base.curador.pk
    assert ValorAtributoValidado.objects.get(feicao=base.feicao).valor == 13


def test_decisao_repetida_devolve_a_decisao_gravada_sem_linha_nova(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    repetida = atributos.decidir_proposta(base.admin, proposta.pk, aceitar=False, justificativa='tarde')
    assert repetida.estado == 'validado'
    assert ValorAtributoValidado.objects.filter(proposta=proposta).count() == 1


def test_duas_decisoes_simultaneas_gravam_um_valor_so(base, monkeypatch, settings):
    """ALTO-3 (T7.3): a primeira decisão trava a feição e pausa antes de gravar; a segunda espera a trava e, ao entrar, vê a
    proposta já validada e não grava outro valor. Sem o `select_for_update` da feição, as duas gravariam um valor cada."""
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 5000  # folga para a espera da segunda; o teste não depende do valor do ambiente
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    original = atributos._le_na_feicao
    dentro = threading.Event()
    liberar = threading.Event()
    chamadas = []

    def pausar_na_primeira(pessoa, feicao, nome):
        chamadas.append(pessoa.pk)
        if len(chamadas) == 1:  # só a primeira decisão pausa, com a trava da feição já tomada
            dentro.set()
            liberar.wait(timeout=30)
        return original(pessoa, feicao, nome)

    monkeypatch.setattr(atributos, '_le_na_feicao', pausar_na_primeira)
    resultado = {}
    pids = {}

    def decidir(nome):
        try:
            pids[nome] = _pid_da_sessao()
            resultado[nome] = atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
        except Exception as erro:  # o erro aparece na asserção, não some na thread
            resultado[nome] = erro
        finally:
            connection.close()

    primeira = threading.Thread(target=decidir, args=('primeira',))
    primeira.start()
    segunda = None
    try:
        assert dentro.wait(timeout=30)
        segunda = threading.Thread(target=decidir, args=('segunda',))
        segunda.start()
        # Sinal no banco, não tempo fixo: a sessão da segunda está bloqueada pela da primeira na trava da feição.
        assert _espera_ate(lambda: 'segunda' in pids), 'a segunda decisão não abriu sessão'
        assert _espera_pela_trava(pids['primeira'], pids['segunda']), 'a segunda decisão não esperou a trava da feição'
    finally:
        liberar.set()
        primeira.join(timeout=60)
        if segunda is not None:
            segunda.join(timeout=60)
    assert len(resultado) == 2, resultado
    assert all(isinstance(v, PropostaAtributo) and v.estado == 'validado' for v in resultado.values()), resultado
    assert ValorAtributoValidado.objects.filter(proposta=proposta).count() == 1


def test_recusa_com_justificativa_nao_grava_valor_oficial(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    recusada = atributos.decidir_proposta(base.curador, proposta.pk, aceitar=False, justificativa='Medição não confere')
    assert recusada.estado == 'recusado'
    assert not ValorAtributoValidado.objects.filter(proposta=proposta).exists()


def test_historico_traz_propostas_valor_exibido_e_proveniencia(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    dados = atributos.historico(base.curador, base.feicao.pk, 'area_ha')
    assert dados['atributo'] == 'area_ha'
    assert dados['valor_exibido']['situacao'] == 'validado'
    assert [item['estado'] for item in dados['historico']] == ['validado']
    assert dados['proveniencia']['unidade'] == 'ha'
    assert dados['proveniencia']['rotulo'] is None


def test_proveniencia_de_derivado_leva_estimativa_e_ausente_sai_none(base):
    derivado = _atributo(base.versao, 'ndvi_medio', 'numero', derivado=True)
    medido = _atributo(base.versao, 'altitude', 'numero')
    assert atributos.proveniencia(derivado)['rotulo'] == 'estimativa'
    assert atributos.proveniencia(medido)['rotulo'] is None
    # Ausente não vira vazio nem zero: sem esquema, fonte e método são None.
    assert atributos.proveniencia(medido) == {'fonte': None, 'metodo': None, 'unidade': None, 'data': None, 'rotulo': None}


def test_rota_propoe_201_com_a_permissao(base):
    resposta = _post(_url_propor(base.feicao), base.tecnico, {'nome': 'area_ha', 'valor': 12.5})
    assert resposta.status_code == 201
    assert resposta.json()['estado'] == 'proposto'


def test_rota_decide_e_historico_responde_com_o_estado(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    decisao = _post(_url_decidir(proposta), base.curador, {'aceitar': True})
    assert decisao.status_code == 200
    assert decisao.json() == {'proposta_id': proposta.pk, 'estado': 'validado'}
    resposta = Client().get(_url_historico(base.feicao, 'area_ha'), headers=_token(base.curador))
    assert resposta.status_code == 200
    assert resposta.json()['valor_exibido']['valor'] == 12.5


def test_tecnico_com_categoria_le_o_atributo_restrito_e_pode_propor(base):
    proposta = atributos.propor_valor(base.tecnica_com_categoria, base.feicao.pk, NOME_RESTRITO, 'sintetico novo')
    assert proposta.estado == 'proposto'


def test_concessao_de_no_propoe_so_na_feicao_do_proprio_no(base):
    no_g1 = nova_feicao(base.versao, sub_area=base.g1, valores={'area_ha': 1})
    no_g2 = nova_feicao(base.versao, sub_area=base.g2, valores={'area_ha': 1})
    assert atributos.propor_valor(base.tecnico_g1, no_g1.pk, 'area_ha', 2).estado == 'proposto'
    with pytest.raises(Feicao.DoesNotExist):
        atributos.propor_valor(base.tecnico_g1, no_g2.pk, 'area_ha', 2)


# ---------------------------------------------------------------- caminho infeliz (serviço)


def test_usuario_sem_propor_recebe_404_e_nada_e_gravado(base):
    with pytest.raises(Feicao.DoesNotExist):
        atributos.propor_valor(base.usuario, base.feicao.pk, 'area_ha', 12.5)
    assert not PropostaAtributo.objects.exists()


def test_tecnico_sem_validar_recebe_404_ao_decidir(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    with pytest.raises(Feicao.DoesNotExist):
        atributos.decidir_proposta(base.tecnico, proposta.pk, aceitar=True)
    proposta.refresh_from_db()
    assert proposta.estado == 'proposto'


def test_quem_propos_nao_valida_a_propria_proposta(base):
    proposta = atributos.propor_valor(base.curador, base.feicao.pk, 'area_ha', 12.5)
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    assert recusa.value.erros == ['quem propôs não valida a própria proposta']
    assert not ValorAtributoValidado.objects.exists()


def test_atributo_inexistente_e_restrito_sem_categoria_respondem_igual(base):
    with pytest.raises(RecusaAtributo) as inexistente:
        atributos.propor_valor(base.tecnico, base.feicao.pk, 'nao_existe', 1)
    with pytest.raises(RecusaAtributo) as restrito:
        atributos.propor_valor(base.tecnico, base.feicao.pk, NOME_RESTRITO, 'sintetico')
    assert inexistente.value.erros == restrito.value.erros == [NAO_ENCONTRADO]


def test_historico_de_restrito_sem_categoria_e_404_igual_ao_inexistente(base):
    for nome in (NOME_RESTRITO, 'nao_existe'):
        with pytest.raises(AtributoVersao.DoesNotExist):
            atributos.historico(base.tecnico, base.feicao.pk, nome)
    assert atributos.historico(base.tecnica_com_categoria, base.feicao.pk, NOME_RESTRITO)['atributo'] == NOME_RESTRITO


@pytest.mark.parametrize(('nome', 'valor', 'erro'), [
    ('area_ha', 'abc', 'número fora do tipo'),
    ('area_ha', True, 'número fora do tipo'),
    ('area_ha', None, 'valor não informado'),
    ('area_ha', float('nan'), 'número fora do tipo'),
    ('ativo', 'sim', 'booleano fora do tipo'),
    ('data_vistoria', '31/12/2026', 'data fora do tipo: use AAAA-MM-DD'),
    ('data_vistoria', 20261231, 'data fora do tipo: use AAAA-MM-DD'),
    (NOME_RESTRITO, '<script>alert(1)</script>', 'texto com caractere não permitido'),
    (NOME_RESTRITO, '   ', 'texto vazio ou fora do tipo'),
    (NOME_RESTRITO, 'x' * 2001, 'texto longo demais'),
], ids=['numero_texto', 'numero_bool', 'ausente', 'numero_nan', 'booleano_texto', 'data_formato', 'data_numero',
        'html', 'texto_vazio', 'texto_longo'])
def test_valor_fora_do_tipo_e_recusado_e_nada_e_gravado(base, nome, valor, erro):
    # A técnica com a categoria pessoal lê o atributo restrito; sem ela, a resposta seria a de inexistente (C5), não a de tipo.
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_valor(base.tecnica_com_categoria, base.feicao.pk, nome, valor)
    assert recusa.value.erros == [erro]
    assert not PropostaAtributo.objects.exists()


def test_escolha_sem_dominio_definido_e_recusada(base):
    _atributo(base.versao, 'cultura', 'escolha')
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_valor(base.tecnico, base.feicao.pk, 'cultura', 'soja')
    assert recusa.value.erros == ['escolha sem domínio definido']


def test_feicao_de_outra_fazenda_recebe_404_para_quem_so_tem_a_outra(base):
    versao_f2 = nova_camada(base.f2, base.admin)[2]
    _atributo(versao_f2, 'area_ha', 'numero')
    feicao_f2 = nova_feicao(versao_f2, valores={})
    assert atributos.propor_valor(base.tecnico_f2, feicao_f2.pk, 'area_ha', 1).estado == 'proposto'
    with pytest.raises(Feicao.DoesNotExist):
        atributos.propor_valor(base.tecnico_f2, base.feicao.pk, 'area_ha', 12.5)
    assert PropostaAtributo.objects.count() == 1


def test_concessao_de_no_nao_propoe_na_feicao_sem_no(base):
    with pytest.raises(Feicao.DoesNotExist):
        atributos.propor_valor(base.tecnico_g1, base.feicao.pk, 'area_ha', 12.5)


def test_recusa_sem_justificativa_e_com_html_nao_decide(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    with pytest.raises(RecusaAtributo) as sem:
        atributos.decidir_proposta(base.curador, proposta.pk, aceitar=False, justificativa='  ')
    assert sem.value.erros == ['recusa exige justificativa']
    with pytest.raises(RecusaAtributo) as html:
        atributos.decidir_proposta(base.curador, proposta.pk, aceitar=False, justificativa='<b>não</b>')
    assert html.value.erros == ['justificativa com caractere não permitido']
    proposta.refresh_from_db()
    assert proposta.estado == 'proposto'


@pytest.mark.parametrize(('campos', 'constraint'), [
    ({'estado': 'inventado'}, None),
    # Achado 12 da PR 172: só `decidido_por_id` nulo (com data válida), para a constraint de quem decidiu ser a que dispara.
    ({'estado': 'validado', 'decidido_por_id': None, 'decidido_em': timezone.now()}, 'proposta_decidida_tem_quem_decidiu'),
    # Caso separado: só `decidido_em` nulo (com decidido_por_id), para a constraint de quando decidiu.
    ({'estado': 'validado', 'decidido_em': None}, 'proposta_decidida_tem_quando'),
], ids=['estado_desconhecido', 'decidida_sem_quem_decidiu', 'decidida_sem_quando'])
def test_check_do_banco_recusa_estado_desconhecido_e_decisao_sem_quem_decidiu(base, campos, constraint):
    # T7.1: os CHECK de `catalogo_proposta_atributo` recusam o que o serviço também recusa; o banco é a segunda barreira.
    dados = {'empresa': base.cenario.x, 'fazenda': base.f1, 'feicao': base.feicao, 'nome_atributo': 'area_ha',
             'valor_proposto': 1, 'proposto_por_id': base.tecnico.pk, 'decidido_por_id': base.curador.pk}
    dados.update(campos)
    with pytest.raises(IntegrityError) as erro, transaction.atomic():
        PropostaAtributo.objects.create(**dados)
    if constraint is not None:  # a recusa veio da constraint certa, não de outra
        assert constraint in str(erro.value)


def test_proposta_inexistente_recebe_404(base):
    with pytest.raises(PropostaAtributo.DoesNotExist):
        atributos.decidir_proposta(base.curador, 999999, aceitar=True)


# ---------------------------------------------------------------- caminho infeliz (rotas, R11 e R39)


def test_rota_propor_sem_permissao_responde_404_igual_ao_inexistente(base):
    resposta = _post(_url_propor(base.feicao), base.usuario, {'nome': 'area_ha', 'valor': 12.5})
    assert resposta.status_code == 404
    assert not PropostaAtributo.objects.exists()


def test_rota_recusa_geometria_com_422(base):
    corpo = {'nome': 'area_ha', 'valor': 12.5, 'geometria': {'type': 'Point', 'coordinates': [0, 0]}}
    resposta = _post(_url_propor(base.feicao), base.tecnico, corpo)
    assert resposta.status_code == 422
    assert not PropostaAtributo.objects.exists()


def test_rota_recusa_valor_ausente_no_corpo_com_422(base):
    resposta = _post(_url_propor(base.feicao), base.tecnico, {'nome': 'area_ha'})
    assert resposta.status_code == 422


def test_rota_decidir_sem_validar_responde_404(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    resposta = _post(_url_decidir(proposta), base.tecnico, {'aceitar': True})
    assert resposta.status_code == 404
    # Negada não altera nada: a proposta segue aberta, sem decisão gravada (achado Sourcery, 410).
    assert _recarregada_proposta(proposta).estado == 'proposto'
    assert _recarregada_proposta(proposta).decidido_por_id is None


def test_rota_historico_de_restrito_sem_categoria_responde_404(base):
    resposta = Client().get(_url_historico(base.feicao, NOME_RESTRITO), headers=_token(base.tecnico))
    assert resposta.status_code == 404


def test_rota_historico_de_feicao_de_outra_fazenda_responde_404(base):
    resposta = Client().get(_url_historico(base.feicao, 'area_ha'), headers=_token(base.tecnico_f2))
    assert resposta.status_code == 404


# ---------------------------------------------------------------- limites, trava, chave de envio e leitura do valor oficial


def _somente_leitura(base, nome):
    """Atributo da versão com esquema somente leitura (`AtributoEsperado.somente_leitura`), ligado ao atributo da versão."""
    esperada = CamadaEsperada.objects.create(tema=base.estudo.tema, empresa=base.cenario.x, sigla='SLE', nome='Somente leitura',
                                             geometrias=['poligono'], obrigatoriedade='opcional', ordem_cadastro=7, ordem_desenho=7)
    esquema = EsquemaCamada.objects.create(empresa=base.cenario.x, camada_esperada=esperada, versao=1)
    esperado = AtributoEsperado.objects.create(esquema=esquema, empresa=base.cenario.x, nome=nome, rotulo='Somente leitura',
                                               tipo='numero', somente_leitura=True)
    base.versao.atributos.filter(nome=nome).update(esquema_atributo=esperado)


def _com_formato(base, nome, formato):
    """Atributo de texto da versão ligado a um `AtributoEsperado` com máscara (`formato`), para a regra do esquema valer."""
    esperada = CamadaEsperada.objects.create(tema=base.estudo.tema, empresa=base.cenario.x, sigla='FMT', nome='Formato',
                                             geometrias=['poligono'], obrigatoriedade='opcional', ordem_cadastro=8, ordem_desenho=8)
    esquema = EsquemaCamada.objects.create(empresa=base.cenario.x, camada_esperada=esperada, versao=1)
    esperado = AtributoEsperado.objects.create(esquema=esquema, empresa=base.cenario.x, nome=nome, rotulo='Formato',
                                               tipo='texto', formato=formato)
    base.versao.atributos.filter(nome=nome).update(esquema_atributo=esperado)


def test_formato_do_esquema_e_conferido_na_edicao_individual(base):
    # Achado: o formato AA-000 do esquema não era conferido na proposta, e qualquer texto entrava. A edição usa a validação
    # do esquema (`esquema._erros_de_atributo`), a mesma da importação; o valor fora da máscara recusa sem gravar.
    _atributo(base.versao, 'codigo', 'texto')
    _com_formato(base, 'codigo', 'AA-000')
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_valor(base.tecnico, base.feicao.pk, 'codigo', 'invalido')
    assert recusa.value.erros == ['linha 1: codigo: formato diferente do esquema']
    assert not PropostaAtributo.objects.exists()
    assert atributos.propor_valor(base.tecnico, base.feicao.pk, 'codigo', 'AB-123').valor_proposto == 'AB-123'


def test_atributo_somente_leitura_recusa_a_proposta_antes_de_olhar_o_valor(base):
    _somente_leitura(base, 'area_ha')
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    assert recusa.value.erros == [atributos.ATRIBUTO_SOMENTE_LEITURA]
    # Valor ausente também recusa pela mesma regra: a checagem do atributo vem antes da do valor.
    with pytest.raises(RecusaAtributo) as sem_valor:
        atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', None)
    assert sem_valor.value.erros == [atributos.ATRIBUTO_SOMENTE_LEITURA]
    assert PropostaAtributo.objects.filter(feicao=base.feicao).count() == 0


def test_somente_leitura_e_recusado_na_rota_com_422(base):
    _somente_leitura(base, 'area_ha')
    resposta = _post(_url_propor(base.feicao), base.tecnico, {'nome': 'area_ha', 'valor': 12.5})
    assert resposta.status_code == 422
    assert atributos.ATRIBUTO_SOMENTE_LEITURA in resposta.json()['erros']


def test_texto_com_nul_e_recusado_na_proposta_e_na_justificativa(base):
    _atributo(base.versao, 'observacao', 'texto')
    with pytest.raises(RecusaAtributo) as proposta:
        atributos.propor_valor(base.tecnico, base.feicao.pk, 'observacao', 'ab\x00c')
    assert proposta.value.erros == ['texto com caractere não permitido']
    valida = atributos.propor_valor(base.tecnico, base.feicao.pk, 'observacao', 'ok')
    with pytest.raises(RecusaAtributo) as justificativa:
        atributos.decidir_proposta(base.curador, valida.pk, aceitar=False, justificativa='motivo\x00')
    assert justificativa.value.erros == ['justificativa com caractere não permitido']
    assert _recarregada_proposta(valida).estado == 'proposto'  # a recusa com NUL não decidiu a proposta


def _recarregada_proposta(proposta):
    return PropostaAtributo.objects.get(pk=proposta.pk)


def test_numero_grande_booleano_texto_e_infinito_sao_recusados_sem_erro_interno(base):
    for valor in (2**60, True, 'doze', float('inf'), float('nan')):
        with pytest.raises(RecusaAtributo):
            atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', valor)
    # Limite inclusivo: 2**53 - 1 passa, 2**53 não passa (faixa segura do JSON e do front).
    aceito = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 2**53 - 1)
    assert aceito.valor_proposto == 2**53 - 1
    with pytest.raises(RecusaAtributo):
        atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 2**53)


def test_rota_responde_422_para_inteiro_grande_nao_500(base):
    resposta = _post(_url_propor(base.feicao), base.tecnico, {'nome': 'area_ha', 'valor': 10**400})
    assert resposta.status_code == 422


def test_trava_ocupada_responde_409_e_nao_500(base, monkeypatch, settings):
    """Achado 7: a segunda decisão espera a trava da feição, estoura o `lock_timeout` e vira `TravaOcupada` (409)."""
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 200
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    original = atributos._le_na_feicao
    dentro = threading.Event()
    liberar = threading.Event()
    chamadas = []

    def pausar_na_primeira(pessoa, feicao, nome):
        chamadas.append(pessoa.pk)
        if len(chamadas) == 1:
            dentro.set()
            liberar.wait(timeout=30)
        return original(pessoa, feicao, nome)

    monkeypatch.setattr(atributos, '_le_na_feicao', pausar_na_primeira)
    resultado = {}

    def propor():
        try:
            resultado['segunda'] = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 20)
        except Exception as erro:
            resultado['segunda'] = erro
        finally:
            connection.close()

    def decidir():
        try:
            atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
        finally:
            connection.close()

    primeira = threading.Thread(target=decidir)
    primeira.start()
    segunda = None
    try:
        assert dentro.wait(timeout=30)
        segunda = threading.Thread(target=propor)
        segunda.start()
        segunda.join(timeout=30)
    finally:
        liberar.set()
        primeira.join(timeout=60)
        if segunda is not None:
            segunda.join(timeout=60)  # a thread da segunda acaba antes de o teste ler o resultado
    assert isinstance(resultado.get('segunda'), atributos.TravaOcupada), resultado
    assert resultado['segunda'].status == 409
    assert resultado['segunda'].erros == [atributos.TRAVA_OCUPADA]


def test_estado_decidido_exige_quando_no_banco(base):
    # Achado Sourcery (1043): um estado validado ou recusado sem `decidido_em` é recusado pelo CHECK; aberta sem data passa.
    pendente = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    with transaction.atomic():
        PropostaAtributo.objects.filter(pk=pendente.pk).update(decidido_em=None)  # aberta sem data: permitido
    decidida = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 13)
    atributos.decidir_proposta(base.curador, decidida.pk, aceitar=True)
    consulta = PropostaAtributo.objects.filter(pk=decidida.pk)
    with transaction.atomic():
        with pytest.raises(IntegrityError):
            consulta.update(decidido_em=None)


def test_chave_de_envio_por_proponente_e_colisao_recusa_sem_erro_interno(base):
    chave = uuid.uuid4()
    primeira = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5, chave_envio=chave)
    # Reenvio idêntico da mesma pessoa devolve a gravada, sem linha nova.
    assert atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5, chave_envio=chave).pk == primeira.pk
    # Mesma pessoa, mesma chave, outro valor: recusa de cliente, não erro interno.
    with pytest.raises(RecusaAtributo) as valor_diferente:
        atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 13, chave_envio=chave)
    assert valor_diferente.value.erros == [atributos.CHAVE_EM_USO]
    # Mesma pessoa, mesma chave, outra feição: recusa.
    outra = nova_feicao(base.versao, valores={'area_ha': 1})
    with pytest.raises(RecusaAtributo) as outra_feicao:
        atributos.propor_valor(base.tecnico, outra.pk, 'area_ha', 12.5, chave_envio=chave)
    assert outra_feicao.value.erros == [atributos.CHAVE_EM_USO]
    # Outra pessoa com a mesma chave não colide: a unicidade é por proponente.
    segunda = atributos.propor_valor(base.outra_tecnica, base.feicao.pk, 'area_ha', 12.5, chave_envio=chave)
    assert segunda.pk != primeira.pk
    assert segunda.proposto_por_id == base.outra_tecnica.pk


def test_mesmo_valor_com_1e23_e_inteiro_vindo_do_jsonb_nao_colapsa_no_float(base, settings):
    # Regressão: 1e23 enviado como float é gravado no JSONB e volta como inteiro (10**23). A comparação do reenvio é decimal:
    # 1e23 e 10**23 são o mesmo valor, mas 10**23 + 1 não é. Mutação: converter o inteiro para float em `_forma_canonica`
    # colapsa 10**23 e 10**23 + 1 no mesmo float 1e23, e a recusa do valor diferente deixa de acontecer.
    settings.LOTE_EDICAO_MAXIMO = 10
    assert atributos._mesmo_valor(1e23, 10**23) is True
    assert atributos._mesmo_valor(10**23, 1e23) is True
    assert atributos._mesmo_valor(1e23, 10**23 - 1) is False  # 10**23 - 1 colapsa em float 1e23
    assert atributos._mesmo_valor(Decimal('1e23'), 10**23) is True
    chave = uuid.uuid4()
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 1e23, chave_envio=chave)
    gravado = PropostaAtributo.objects.get(lote_id=lote.pk).valor_proposto
    assert gravado == 10**23  # o JSONB devolveu o inteiro do 1e23 enviado
    assert atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 1e23, chave_envio=chave).pk == lote.pk
    PropostaAtributo.objects.filter(lote_id=lote.pk).update(valor_proposto=10**23 - 1)  # outro inteiro, exato no JSONB
    with pytest.raises(RecusaAtributo) as outro:
        atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 1e23, chave_envio=chave)
    assert outro.value.erros == [atributos.CHAVE_EM_USO]


def test_historico_de_versao_em_analise_sem_a_acao_responde_como_inexistente(base):
    estudo, camada, versao = nova_camada(base.f1, base.admin)
    em_analise = nova_revisao(estudo, base.admin, estado='em_analise')
    nova_item(em_analise, camada, versao)
    _atributo(versao, 'area_ha', 'numero', unidade='ha')
    feicao = nova_feicao(versao, valores={'area_ha': 3})
    with pytest.raises(Feicao.DoesNotExist):
        atributos.historico(base.tecnico, feicao.pk, 'area_ha')
    assert _post_historico_status(base.tecnico, feicao) == 404
    # Com a ação (administrador, que lê arquivada e em análise), a mesma feição sai.
    assert atributos.historico(base.admin, feicao.pk, 'area_ha')['atributo'] == 'area_ha'


def _post_historico_status(pessoa, feicao):
    return Client().get(_url_historico(feicao, 'area_ha'), headers=_token(pessoa)).status_code


def test_lista_mostra_o_valor_validado_com_proveniencia_e_o_id_da_feicao(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    corpo = _lista(base.tecnico, base).json()
    item = next(item for item in corpo['itens'] if item['feicao_id'] == base.feicao.pk)
    assert item['valores']['area_ha'] == 12.5  # o validado, não o importado (10)
    assert item['proveniencia']['area_ha']['unidade'] == 'ha'
    assert item['proveniencia']['area_ha']['data'] is not None


def test_lista_sem_validado_mostra_o_importado_e_sem_proveniencia(base):
    corpo = _lista(base.tecnico, base).json()
    item = next(item for item in corpo['itens'] if item['feicao_id'] == base.feicao.pk)
    assert item['valores']['area_ha'] == 10
    assert 'area_ha' not in item['proveniencia']  # ausente de validado não vira proveniência zerada


def test_filtro_e_busca_casam_o_valor_validado(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    por_validado = _lista(base.tecnico, base, '?coluna=area_ha&valor=12.5').json()
    assert [item['feicao_id'] for item in por_validado['itens']] == [base.feicao.pk]
    por_importado = _lista(base.tecnico, base, '?coluna=area_ha&valor=10').json()
    assert por_importado['itens'] == []  # o importado antigo não casa mais
    assert [item['feicao_id'] for item in _lista(base.tecnico, base, '?busca=12.5').json()['itens']] == [base.feicao.pk]


def test_expressao_oficial_usa_o_validado_e_ausente_nao_vira_zero(base):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    valores = list(Feicao.objects.filter(pk=base.feicao.pk).annotate(
        _c=atributos.valor_oficial_json('area_ha'), _d=atributos.valor_oficial_json('ausente_em_lugar_nenhum')).values_list('_c', '_d'))
    assert valores == [(12.5, None)]


def test_expressoes_oficiais_zero_falso_e_texto_nao_viram_ausente(base):
    # Importado zero e falso são valores; ausente é NULL. Validado só vence quando existe.
    Feicao.objects.filter(pk=base.feicao.pk).update(valores={'area_ha': 0, 'ativo': False, 'nome': 'Campo', 'zero': 0, '2026': 7})
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    valores = list(Feicao.objects.filter(pk=base.feicao.pk).annotate(
        _validado=atributos.valor_oficial_json('area_ha'), _falso=atributos.valor_oficial_json('ativo'),
        _zero=atributos.valor_oficial_json('zero'), _ausente=atributos.valor_oficial_json('ausente'),
        _numerico=atributos.valor_oficial_json('2026'),
        _texto=atributos.valor_oficial_texto('nome'), _texto_ausente=atributos.valor_oficial_texto('ausente'),
    ).values_list('_validado', '_falso', '_zero', '_ausente', '_numerico', '_texto', '_texto_ausente'))
    assert valores == [(12.5, False, 0, None, 7, 'Campo', None)]  # chave "2026" é nome, não índice de array


def test_valores_validados_da_feicao_pega_o_mais_recente_e_vazio_sem_validado(base):
    vazio = list(Feicao.objects.filter(pk=base.feicao.pk).annotate(_v=atributos.valores_validados_da_feicao()).values_list('_v', flat=True))
    assert vazio == [{}]  # sem validado: objeto vazio, não ausente
    for valor in (12.5, 13):
        proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', valor)
        atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    mapa = list(Feicao.objects.filter(pk=base.feicao.pk).annotate(_v=atributos.valores_validados_da_feicao()).values_list('_v', flat=True))[0]
    assert set(mapa) == {'area_ha'}
    assert mapa['area_ha']['valor'] == 13  # o último validado, não o primeiro
    assert mapa['area_ha']['validado_em'] is not None


def test_valores_oficiais_sao_uma_consulta_por_pagina(base, django_assert_num_queries):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    with django_assert_num_queries(1):
        mapa = atributos.valores_oficiais(feicao_ids=[base.feicao.pk])
    assert mapa[base.feicao.pk]['area_ha'].valor == 12.5


def test_exportacao_usa_o_validado_sobre_o_importado():
    geometria = GEOSGeometry('POINT(-47 -15)', srid=4326)
    feicao = SimpleNamespace(geometria=geometria, valores={'area_ha': 10})
    assert _feature(feicao, {'area_ha'}, 'fonte', None, {'area_ha': 12.5})['properties']['area_ha'] == 12.5
    assert _feature(feicao, {'area_ha'}, 'fonte', None)['properties']['area_ha'] == 10


def test_historico_pela_rota_le_mesmo_com_a_feicao_travada_e_nao_responde_409(base, settings):
    """Achado 1 (rodada de 2026-12-11): leitura não trava. Com outra sessão segurando `FOR UPDATE` na feição, a rota responde 200
    com o último validado; com a trava de leitura de volta, esperaria o teto curto e responderia 409 (mutação)."""
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 200
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    dentro = threading.Event()
    liberar = threading.Event()

    def segurar_a_feicao():
        try:
            with transaction.atomic():
                Feicao.objects.select_for_update().filter(pk=base.feicao.pk).first()
                dentro.set()
                liberar.wait(timeout=30)
        finally:
            connection.close()

    segurando = threading.Thread(target=segurar_a_feicao)
    segurando.start()
    try:
        assert dentro.wait(timeout=30)
        resposta = Client().get(_url_historico(base.feicao, 'area_ha'), headers=_token(base.curador))
    finally:
        liberar.set()
        segurando.join(timeout=60)
    assert resposta.status_code == 200
    assert resposta.json()['valor_exibido'] == {'situacao': 'validado', 'valor': 12.5,
                                                'validado_em': resposta.json()['valor_exibido']['validado_em'],
                                                'proposta_aberta': None}


def test_historico_da_ultima_validada_e_a_de_maior_id_entre_as_validadas(base):
    primeira = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    atributos.decidir_proposta(base.curador, primeira.pk, aceitar=True)
    segunda = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 20)
    atributos.decidir_proposta(base.curador, segunda.pk, aceitar=True)
    dados = atributos.historico(base.curador, base.feicao.pk, 'area_ha')
    assert dados['valor_exibido']['valor'] == 20
    assert dados['proveniencia']['data'] is not None
    assert [item['estado'] for item in dados['historico']] == ['validado', 'validado']


def test_trava_restaura_o_timeout_anterior(base, settings):
    """Achado 4 (rodada de 2026-12-11): `_travar` devolve `lock_timeout` e `statement_timeout` ao valor anterior ao fim.
    Mutação: sem a restauração, o `current_setting` depois da trava mostra o teto curto e o teste falha."""
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 200
    with transaction.atomic():
        with connection.cursor() as cursor:
            cursor.execute("SELECT current_setting('lock_timeout'), current_setting('statement_timeout')")
            antes = cursor.fetchone()
        atributos._travar(Feicao.objects.select_for_update().filter(pk=base.feicao.pk))
        with connection.cursor() as cursor:
            cursor.execute("SELECT current_setting('lock_timeout'), current_setting('statement_timeout')")
            depois = cursor.fetchone()
    assert depois == antes


def test_indice_do_ultimo_validado_existe_no_banco(base):
    with connection.cursor() as cursor:
        cursor.execute("SELECT indexdef FROM pg_indexes WHERE tablename = 'catalogo_valor_atributo_validado'")
        definicoes = [linha[0] for linha in cursor.fetchall()]
    assert any('(feicao_id, nome_atributo, id DESC)' in definicao for definicao in definicoes), definicoes


def test_erro_de_outra_constraint_com_chave_preenchida_e_relancado_nao_vira_chave_em_uso(base):
    """Achado (rodada de 2026-12-11): só a colisão da `proposta_chave_envio_unica` vira CHAVE_EM_USO. Aqui a chave é nova e a
    violação é a FK composta `proposta_feicao_da_fazenda` (fazenda da feição divergente): tem de subir como IntegrityError."""
    feicao = Feicao.objects.get(pk=base.feicao.pk)
    feicao.fazenda_id = base.f2.pk  # divergente da fazenda da feição no banco
    with pytest.raises(IntegrityError):
        atributos._gravar_proposta(base.tecnico, feicao, 'area_ha', 12.5, chave_envio=uuid.uuid4())


def test_colisao_da_chave_de_envio_no_banco_vira_chave_em_uso(base):
    """O caminho do IntegrityError da chave: a pré-checagem é contornada chamando a gravação direta com a chave já usada."""
    chave = uuid.uuid4()
    atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5, chave_envio=chave)
    with pytest.raises(RecusaAtributo) as colisao:
        atributos._gravar_proposta(base.tecnico, base.feicao, 'area_ha', 13, chave_envio=chave)
    assert colisao.value.erros == [atributos.CHAVE_EM_USO]


def test_valor_validado_de_coluna_restrita_so_aparece_para_quem_le_no_no(base):
    """AGENTS §Testes (caso negativo de acesso): valor validado de coluna restrita não sai para quem não lê a coluna no nó:
    nem na lista (`valores` e `proveniencia`), nem no filtro, nem na busca. Quem lê (técnica com categoria) vê."""
    proposta = atributos.propor_valor(base.tecnica_com_categoria, base.feicao.pk, NOME_RESTRITO, 'segredo-validado')
    atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    lendo = _lista(base.tecnica_com_categoria, base).json()
    item_lendo = next(item for item in lendo['itens'] if item['feicao_id'] == base.feicao.pk)
    assert item_lendo['valores'][NOME_RESTRITO] == 'segredo-validado'
    assert item_lendo['proveniencia'][NOME_RESTRITO]['data'] is not None
    assert _lista(base.tecnica_com_categoria, base, '?busca=segredo-validado').json()['itens']  # busca casa para quem lê
    # Técnico sem categoria: nenhum rastro do valor.
    sem_leitura = _lista(base.tecnico, base)
    assert sem_leitura.status_code == 200
    item_sem = next(item for item in sem_leitura.json()['itens'] if item['feicao_id'] == base.feicao.pk)
    assert NOME_RESTRITO not in item_sem['valores']
    assert NOME_RESTRITO not in item_sem['proveniencia']
    assert 'segredo-validado' not in sem_leitura.content.decode()
    filtrado = _lista(base.tecnico, base, f'?coluna={NOME_RESTRITO}&valor=segredo-validado')
    assert filtrado.status_code == 422  # coluna oculta no nó: filtro inválido, sem "sem resultado" (R9)
    assert 'segredo-validado' not in filtrado.content.decode()
    busca = _lista(base.tecnico, base, '?busca=segredo-validado')
    assert busca.json()['itens'] == []
    assert 'segredo-validado' not in busca.content.decode()


# ---------------------------------------------------------------- achados 1, 5 a 8, 10 e 11 da PR 172 (rodada 2026-12-12)


def test_edicao_validada_depois_da_conferencia_muda_a_entrada_do_motor_e_o_hash(base):
    # Achado 1 (Codex P1): o motor avaliava só o importado. Com validado, a feição que ele lê tem o valor oficial e a entrada
    # muda: a conferência não reaproveita a execução de antes. Mutação: sem `valores_validados_da_feicao` o hash não muda e falha.
    regra = Regra.objects.create(empresa=base.cenario.x, codigo='atr_area', versao=1, tipo='atributo',
                                        parametros={'atributo': 'area_ha'}, severidade='alerta_de_regra')
    revisao = RevisaoEstudo.objects.get(estudo=base.estudo, estado='vigente')
    antes = regras.hash_da_entrada_atual(base.admin, revisao)
    assert antes is not None
    assert regras.hash_da_entrada_atual(base.admin, revisao) == antes  # sem validado nada muda
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 99)
    atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    depois = regras.hash_da_entrada_atual(base.admin, revisao)
    assert depois != antes
    contexto = regras._preparar(base.admin, revisao, regras=[regra])[1]
    assert [f.valores['area_ha'] for f in contexto.feicoes if f.id == base.feicao.pk] == [99]


def test_expressao_do_motor_nao_inventa_valor_sem_validado(base):
    # Negativo do achado 1: feição sem validado segue com o importado (10), e a expressão devolve vazio, não zero.
    regra = Regra.objects.create(empresa=base.cenario.x, codigo='atr_area2', versao=1, tipo='atributo',
                                        parametros={'atributo': 'area_ha'}, severidade='alerta_de_regra')
    revisao = RevisaoEstudo.objects.get(estudo=base.estudo, estado='vigente')
    contexto = regras._preparar(base.admin, revisao, regras=[regra])[1]
    assert [f.valores['area_ha'] for f in contexto.feicoes if f.id == base.feicao.pk] == [10]


def test_valor_validado_da_outra_feicao_nao_entra_na_feicao(base):
    # Achado 10 (FK composta): proposta da 1ª feição não serve a um valor validado da 2ª, mesmo da mesma fazenda.
    outra = nova_feicao(base.versao, valores={'area_ha': 1})
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    with pytest.raises(IntegrityError) as erro, transaction.atomic():
        ValorAtributoValidado.objects.create(empresa_id=base.cenario.x.pk, fazenda_id=base.f1.pk, feicao=outra,
                                             nome_atributo='area_ha', valor=12.5, fonte='', metodo='', proposta=proposta,
                                             validado_por_id=base.curador.pk)
    assert 'valor_proposta_da_feicao' in str(erro.value)


def test_proposta_repetida_marca_so_as_proposto_e_nao_regrava_as_em_conflito(base):
    # Achado 6: a 3ª proposta vê duas abertas em conflito e não as regrava; as três ficam em conflito, como antes.
    primeira = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 1)
    segunda = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 2)
    xmin_antes = _xmins(base.feicao)
    terceira = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 3)
    xmin_depois = _xmins(base.feicao)
    # `xmin` muda a cada UPDATE da linha, mesmo com o mesmo valor: a terceira não pode regravar as duas já em conflito.
    assert xmin_depois[primeira.pk] == xmin_antes[primeira.pk]
    assert xmin_depois[segunda.pk] == xmin_antes[segunda.pk]
    estados = dict(PropostaAtributo.objects.filter(feicao=base.feicao).values_list('pk', 'estado'))
    assert estados == {primeira.pk: 'conflito', segunda.pk: 'conflito', terceira.pk: 'conflito'}
    assert terceira.estado == 'conflito'


def test_chave_do_lote_recupera_o_lote_mesmo_com_teto_reduzido(base, settings):
    # Achado 5: lote gravado com teto 2; reenvio da mesma chave com teto 1 devolve o lote, não 422 por teto.
    settings.LOTE_EDICAO_MAXIMO = 2
    segunda = nova_feicao(base.versao, valores={'area_ha': 1})
    chave = uuid.uuid4()
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk, segunda.pk], 'area_ha', 5, chave_envio=chave)
    settings.LOTE_EDICAO_MAXIMO = 1
    assert atributos.propor_em_massa(base.tecnico, [base.feicao.pk, segunda.pk], 'area_ha', 5, chave_envio=chave).pk == lote.pk
    # Lote novo acima do teto segue recusado; chave reutilizada com conteúdo diferente também.
    with pytest.raises(RecusaAtributo) as acima:
        atributos.propor_em_massa(base.tecnico, [base.feicao.pk, segunda.pk], 'area_ha', 5, chave_envio=uuid.uuid4())
    assert acima.value.erros == [atributos.LOTE_ACIMA.format(1)]
    with pytest.raises(RecusaAtributo) as diferente:
        atributos.propor_em_massa(base.tecnico, [base.feicao.pk, segunda.pk], 'area_ha', 6, chave_envio=chave)
    assert diferente.value.erros == [atributos.CHAVE_EM_USO]


def test_chave_do_lote_de_outra_pessoa_nao_recupera_o_lote(base):
    # Negativo do achado 5: a recuperação vale só para o proponente; outra pessoa com a mesma chave cria o lote dela.
    chave = uuid.uuid4()
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 5, chave_envio=chave)
    outro = atributos.propor_em_massa(base.outra_tecnica, [base.feicao.pk], 'area_ha', 5, chave_envio=chave)
    assert outro.pk != lote.pk


def test_feicao_fora_do_alcance_no_lote_responde_422_sem_travar(base, monkeypatch, settings):
    # Achado 8: a feição do lote fora do alcance da pessoa não é travada. Com outra sessão segurando a trava dela, a resposta é o
    # 422 do lote (como inexistente), e não 409. Mutação (travar antes de checar): 409 e o teste falha.
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 200
    dentro = threading.Event()
    liberar = threading.Event()

    def segurar():
        try:
            with transaction.atomic():
                Feicao.objects.select_for_update().filter(pk=base.feicao.pk).first()
                dentro.set()
                liberar.wait(timeout=30)
        finally:
            connection.close()

    segurando = threading.Thread(target=segurar)
    segurando.start()
    try:
        assert dentro.wait(timeout=30)
        with pytest.raises(RecusaAtributo) as fora:
            atributos.propor_em_massa(base.tecnico_g1, [base.feicao.pk], 'area_ha', 12.5)
        with pytest.raises(RecusaAtributo) as inexistente:
            atributos.propor_em_massa(base.tecnico_g1, [999999], 'area_ha', 12.5)
    finally:
        liberar.set()
        segurando.join(timeout=60)
    assert fora.value.erros == [atributos.FEICAO_NAO_ENCONTRADA]
    assert inexistente.value.erros == [atributos.FEICAO_NAO_ENCONTRADA]


def test_lote_com_feicao_autorizada_sob_contencao_responde_409(base, settings):
    # Achado 8, lado positivo: feição autorizada travada por outra sessão continua 409 (TravaOcupada) no lote.
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 200
    dentro = threading.Event()
    liberar = threading.Event()

    def segurar():
        try:
            with transaction.atomic():
                Feicao.objects.select_for_update().filter(pk=base.feicao.pk).first()
                dentro.set()
                liberar.wait(timeout=30)
        finally:
            connection.close()

    segurando = threading.Thread(target=segurar)
    segurando.start()
    try:
        assert dentro.wait(timeout=30)
        with pytest.raises(atributos.TravaOcupada):
            atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 12.5)
    finally:
        liberar.set()
        segurando.join(timeout=60)


def test_decisao_em_lote_tem_prazo_total_e_estoura_em_409_sem_gravar(base, monkeypatch, settings):
    # Achado 7: cada trava espera o que sobra do prazo do lote. Orçamento 2000 ms, margem 500 ms, 500 ms gastos por trava (passo
    # exato em binário): esperas 1500, 1000, 500; no 4º item o restante é 0 e estoura, e nada é gravado. Mutação (prazo por trava,
    # ou sem o `restante_ms`): o 4º item tenta travar e o teste falha.
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 2000
    settings.LOTE_EDICAO_MAXIMO = 10  # o teto do ambiente não pode recusar a preparação; o prazo é o que se testa
    feicoes = [base.feicao] + [nova_feicao(base.versao, valores={'area_ha': 1}) for _ in range(4)]
    lote = atributos.propor_em_massa(base.tecnico, [f.pk for f in feicoes], 'area_ha', 7)
    itens = [{'proposta_id': p['proposta_id'], 'aceitar': True} for p in atributos.propostas_do_lote(lote)]
    relogio = {'t': 0.0}
    esperas = []
    real = atributos._travar

    def travar_gastando(consulta, espera_ms=None):
        if consulta.model is not Feicao:  # a cadeia de escopo (FOR SHARE) não entra na conta do prazo da feição
            return real(consulta, espera_ms)
        esperas.append(espera_ms)
        relogio['t'] += 0.5
        return real(consulta, espera_ms)

    monkeypatch.setattr(atributos, '_relogio_monotonico', lambda: relogio['t'])
    monkeypatch.setattr(atributos, '_travar', travar_gastando)
    with pytest.raises(atributos.TravaOcupada):
        atributos.decidir_lote(base.curador, lote.pk, itens)
    assert esperas == [1500, 1000, 500]
    assert PropostaAtributo.objects.filter(lote_id=lote.pk, estado='validado').count() == 0


def test_prazo_do_lote_recalcula_o_restante_entre_a_feicao_e_cada_trava_da_cadeia(base, monkeypatch, settings):
    # O orçamento é um prazo absoluto: cada aquisição (feição, empresa, fazenda) desconta o que as anteriores gastaram. Com
    # 2000 ms de orçamento, 500 ms de margem e 500 ms por trava, a feição espera 1500, a empresa 1000 e a fazenda 500; o
    # segundo item encontra o prazo vencido e recusa sem travar. Antes do recálculo, as três recebiam os mesmos 1500 ms.
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 2000
    settings.LOTE_EDICAO_MAXIMO = 10
    segunda = nova_feicao(base.versao, valores={'area_ha': 1})
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk, segunda.pk], 'area_ha', 7)
    itens = [{'proposta_id': p['proposta_id'], 'aceitar': True} for p in atributos.propostas_do_lote(lote)]
    relogio = {'t': 0.0}
    esperas = []

    def travar_gastando(consulta, espera_ms=None):
        esperas.append((consulta.model.__name__, espera_ms))
        relogio['t'] += 0.5
        return []

    monkeypatch.setattr(atributos, '_relogio_monotonico', lambda: relogio['t'])
    monkeypatch.setattr(atributos, '_travar', travar_gastando)
    with pytest.raises(TravaOcupada):
        atributos.decidir_lote(base.curador, lote.pk, itens)
    assert esperas == [('Feicao', 1500), ('Empresa', 1000), ('Fazenda', 500)]
    assert PropostaAtributo.objects.filter(lote_id=lote.pk, estado='validado').count() == 0


def test_decisao_em_lote_dentro_do_prazo_grava_tudo(base, monkeypatch, settings):
    # Caminho feliz do prazo: dois itens cabem no orçamento e o lote inteiro é validado.
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 2000
    settings.LOTE_EDICAO_MAXIMO = 10  # o teto do ambiente não pode recusar a preparação do lote
    segunda = nova_feicao(base.versao, valores={'area_ha': 1})
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk, segunda.pk], 'area_ha', 7)
    itens = [{'proposta_id': p['proposta_id'], 'aceitar': True} for p in atributos.propostas_do_lote(lote)]
    relogio = {'t': 0.0}
    monkeypatch.setattr(atributos, '_relogio_monotonico', lambda: relogio['t'])
    resultado = atributos.decidir_lote(base.curador, lote.pk, itens)
    assert [item['estado'] for item in resultado['itens']] == ['validado', 'validado']


def test_lote_de_decisao_com_item_fora_do_alcance_recusa_tudo(base):
    # Negativo: quem não valida na feição do item (técnico) não decide o lote; nada muda.
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 7)
    itens = [{'proposta_id': p['proposta_id'], 'aceitar': True} for p in atributos.propostas_do_lote(lote)]
    with pytest.raises(LoteEdicao.DoesNotExist):
        atributos.decidir_lote(base.tecnico_g1, lote.pk, itens)
    assert PropostaAtributo.objects.filter(lote_id=lote.pk, estado='validado').count() == 0


def test_concorrencia_pela_rota_responde_409_e_nao_grava_a_segunda_proposta(base, settings, monkeypatch):
    # Achado 11: a segunda proposta chega pela rota POST enquanto a primeira sessão segura a trava: 409 com o corpo de erro,
    # e o valor da segunda não é gravado.
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 200
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    original = atributos._le_na_feicao
    dentro = threading.Event()
    liberar = threading.Event()
    chamadas = []

    def pausar_na_primeira(pessoa, feicao, nome):
        chamadas.append(pessoa.pk)
        if len(chamadas) == 1:
            dentro.set()
            liberar.wait(timeout=30)
        return original(pessoa, feicao, nome)

    monkeypatch.setattr(atributos, '_le_na_feicao', pausar_na_primeira)
    resultado = {}

    def decidir():
        try:
            atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
        finally:
            connection.close()

    def propor_pela_rota():
        try:
            resultado['resposta'] = _post(_url_propor(base.feicao), base.tecnico, {'nome': 'area_ha', 'valor': 20})
        finally:
            connection.close()

    primeira = threading.Thread(target=decidir)
    primeira.start()
    segunda = None
    try:
        assert dentro.wait(timeout=30)
        segunda = threading.Thread(target=propor_pela_rota)
        segunda.start()
        segunda.join(timeout=30)
    finally:
        liberar.set()
        primeira.join(timeout=60)
        if segunda is not None:
            segunda.join(timeout=60)  # a thread da rota acaba antes de o teste ler a resposta (sem KeyError)
    resposta = resultado['resposta']
    assert resposta.status_code == 409
    assert resposta.json() == {'detalhe': 'recusado', 'erros': [atributos.TRAVA_OCUPADA]}
    assert not PropostaAtributo.objects.filter(feicao=base.feicao, valor_proposto=20).exists()


# ---------------------------------------------------------------- revisão do CodeRabbit na PR 172 (rodada 2026-12-12)


def _arquivar_na_primeira_trava(monkeypatch, admin, alvo):
    """Arquiva `alvo` logo antes da primeira trava de feição: a checagem anterior à trava já passou, e o alcance muda antes
    de a gravação travar. Mesma transação do teste, então o arquivamento vale para a leitura seguinte."""
    real = atributos._travar
    feitas = []

    def travar_depois_do_arquivamento(consulta, espera_ms=None):
        if consulta.model is Feicao and not feitas:
            feitas.append(True)
            cadastro.arquivar(admin, alvo)
        return real(consulta, espera_ms)

    monkeypatch.setattr(atributos, '_travar', travar_depois_do_arquivamento)


def test_proposta_que_esperou_o_arquivamento_da_fazenda_nao_grava(base, monkeypatch):
    # Achado Major: a autorização passou com o nó ativo; a fazenda é arquivada antes da trava. A gravação revalida e recusa.
    _arquivar_na_primeira_trava(monkeypatch, base.admin, base.f1)
    with pytest.raises(Feicao.DoesNotExist):
        atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    assert not PropostaAtributo.objects.filter(feicao=base.feicao).exists()


def test_decisao_que_esperou_o_arquivamento_da_fazenda_nao_grava(base, monkeypatch):
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    _arquivar_na_primeira_trava(monkeypatch, base.admin, base.f1)
    with pytest.raises(Feicao.DoesNotExist):
        atributos.decidir_proposta(base.curador, proposta.pk, aceitar=True)
    proposta.refresh_from_db()
    assert proposta.estado == 'proposto'
    assert not ValorAtributoValidado.objects.exists()


def test_controle_proposta_em_no_ativo_continua_gravando_com_a_revalidacao(base):
    # Controle do achado: sem arquivamento, a revalidação não bloqueia a edição de nó ativo.
    assert atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5).estado == 'proposto'


def test_lote_que_esperou_o_arquivamento_recusa_e_nao_grava(base, monkeypatch, settings):
    settings.LOTE_EDICAO_MAXIMO = 10
    segunda = nova_feicao(base.versao, valores={'area_ha': 1})
    _arquivar_na_primeira_trava(monkeypatch, base.admin, base.f1)
    with pytest.raises(RecusaAtributo) as erro:
        atributos.propor_em_massa(base.tecnico, [base.feicao.pk, segunda.pk], 'area_ha', 5)
    assert erro.value.erros == [atributos.FEICAO_NAO_ENCONTRADA]
    assert not LoteEdicao.objects.exists()
    assert not PropostaAtributo.objects.filter(feicao__in=[base.feicao, segunda]).exists()


def test_concessao_so_em_fazenda_arquivada_nao_passa_a_guarda_do_corpo(base):
    # Achado: concessão só em escopo arquivado não conta como ação exercível; com corpo inválido a rota responde 404, não 422.
    assert atributos.age_exercivel(base.tecnico_f2, atributos.ACAO_PROPOR)
    cadastro.arquivar(base.admin, base.f2)
    assert not atributos.age_exercivel(base.tecnico_f2, atributos.ACAO_PROPOR)
    assert _post('/api/v1/lotes-edicao', base.tecnico_f2, {'corpo': 'invalido'}).status_code == 404
    assert atributos.age_exercivel(base.tecnico, atributos.ACAO_PROPOR)  # quem tem o escopo ativo segue no 422 do corpo
    assert _post('/api/v1/lotes-edicao', base.tecnico, {'corpo': 'invalido'}).status_code == 422


def test_trava_com_orcamento_abaixo_de_1_ms_recusa_sem_pedir_trava(base):
    # 0 no PostgreSQL é espera sem limite: o orçamento que sobra abaixo de 1 ms recusa antes de a trava ser pedida.
    consulta = Feicao.objects.select_for_update().filter(pk=base.feicao.pk)
    with transaction.atomic():
        with pytest.raises(TravaOcupada):
            atributos._travar(consulta, espera_ms=0)
    with transaction.atomic():  # controle: 1 ms é orçamento válido e a trava é pedida
        assert list(atributos._travar(consulta, espera_ms=1))


def test_decisao_em_lote_com_menos_de_1_ms_de_orcamento_recusa_sem_travar(base, monkeypatch, settings):
    # Gasto de 1499,5 ms de um orçamento de 2000 ms: sobram 0,5 ms depois da margem de 500 ms. O `int` dava 0, e 0 virava o
    # teto cheio (mutação: `espera_ms or ...`). Agora recusa antes de pedir a trava.
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 2000
    settings.LOTE_EDICAO_MAXIMO = 10
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 7)
    itens = [{'proposta_id': p['proposta_id'], 'aceitar': True} for p in atributos.propostas_do_lote(lote)]
    leituras = iter([0.0])
    monkeypatch.setattr(atributos, '_relogio_monotonico', lambda: next(leituras, 1.4995))
    pedidos = []
    real = atributos._travar
    monkeypatch.setattr(atributos, '_travar', lambda consulta, espera_ms=None: pedidos.append(espera_ms) or real(consulta, espera_ms))
    with pytest.raises(TravaOcupada):
        atributos.decidir_lote(base.curador, lote.pk, itens)
    assert pedidos == []
    assert PropostaAtributo.objects.filter(lote_id=lote.pk, estado='validado').count() == 0


def test_decisao_em_lote_sem_contencao_com_o_piso_de_501_ms_decide_o_primeiro_item(base, monkeypatch, settings):
    # Piso aceito pela configuração (`ATRIBUTO_ESPERA_TRAVA_MS` > `MARGEM_PRAZO_LOTE_MS`, 500 ms): o primeiro item sai decidido.
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 501
    settings.LOTE_EDICAO_MAXIMO = 10
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 7)
    itens = [{'proposta_id': p['proposta_id'], 'aceitar': True} for p in atributos.propostas_do_lote(lote)]
    monkeypatch.setattr(atributos, '_relogio_monotonico', lambda: 0.0)
    resultado = atributos.decidir_lote(base.curador, lote.pk, itens)
    assert [item['estado'] for item in resultado['itens']] == ['validado']


def test_piso_de_501_ms_com_relogio_avancando_decide_o_primeiro_item(base, monkeypatch, settings):
    # Piso aceito pela configuração com o relógio avançando entre o prazo e a primeira trava: a margem é `min(500, 501 // 2)`
    # = 250 ms, sobram 251 ms, e 100 ms de avanço deixam ~151 ms para a feição, e a decisão grava. Com a margem fixa de 500 ms
    # sobraria 1 ms, o avanço de 100 ms faria a primeira trava recusar e este teste falharia (mutação: `_margem_do_prazo` fixa).
    settings.ATRIBUTO_ESPERA_TRAVA_MS = 501
    settings.LOTE_EDICAO_MAXIMO = 10
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 7)
    itens = [{'proposta_id': p['proposta_id'], 'aceitar': True} for p in atributos.propostas_do_lote(lote)]
    leituras = iter([0.0, 0.0, 0.1])  # prazo, checagem do item e primeira trava; depois o relógio fica em 0.1
    monkeypatch.setattr(atributos, '_relogio_monotonico', lambda: next(leituras, 0.1))
    resultado = atributos.decidir_lote(base.curador, lote.pk, itens)
    assert [item['estado'] for item in resultado['itens']] == ['validado']
    assert ValorAtributoValidado.objects.count() == 1


def test_nome_com_nul_e_recusado_antes_da_consulta_nas_rotas_e_servicos(base):
    # Achado: NUL no `nome` chegava ao banco e virava 500 (ValueError do driver). Agora é 422 com a mesma forma de entrada inválida.
    with pytest.raises(RecusaAtributo) as proposta:
        atributos.propor_valor(base.tecnico, base.feicao.pk, 'area\x00', 1)
    assert proposta.value.erros == [NOME_INVALIDO]
    with pytest.raises(RecusaAtributo) as historico:
        atributos.historico(base.tecnico, base.feicao.pk, 'area\x00')
    assert historico.value.erros == [NOME_INVALIDO]
    resposta = _post(_url_propor(base.feicao), base.tecnico, {'nome': 'area\x00', 'valor': 1})
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == [NOME_INVALIDO]
    leitura = Client().get(_url_historico(base.feicao, 'area\x00'), headers=_token(base.curador))
    assert leitura.status_code == 422
    assert not PropostaAtributo.objects.exists()


def test_historico_aceita_nome_com_barra_e_o_nome_comum(base):
    # Achado: `area/ha` (nome preservado pela publicação) dava 404 no segmento de caminho. Na consulta, vale o nome de verdade.
    _atributo(base.versao, 'area/ha', 'numero', unidade='ha')
    for nome in ('area/ha', 'area_ha'):
        resposta = Client().get(_url_historico(base.feicao, nome), headers=_token(base.curador))
        assert resposta.status_code == 200, nome
        assert resposta.json()['atributo'] == nome
    inexistente = Client().get(_url_historico(base.feicao, 'nao_existe'), headers=_token(base.curador))
    assert inexistente.status_code == 404


def test_proposta_com_lote_de_outra_fazenda_e_recusada_pelo_banco(base):
    # Achado (migração 0009, FK `proposta_lote_da_fazenda`): lote da F2 não serve a proposta da F1 da mesma empresa.
    _estudo, _camada, versao_f2 = nova_camada(base.f2, base.admin)
    _atributo(versao_f2, 'area_ha', 'numero', unidade='ha')
    feicao_f2 = nova_feicao(versao_f2, valores={'area_ha': 1})
    lote_f2 = atributos.propor_em_massa(base.tecnico, [feicao_f2.pk], 'area_ha', 5)
    with pytest.raises(IntegrityError) as erro, transaction.atomic():
        PropostaAtributo.objects.create(empresa_id=base.cenario.x.pk, fazenda_id=base.f1.pk, feicao=base.feicao, nome_atributo='area_ha',
                                        valor_proposto=5, estado='proposto', proposto_por_id=base.tecnico.pk, lote_id=lote_f2.pk)
    assert 'proposta_lote_da_fazenda' in str(erro.value)
    # Controle: sem lote (`lote_id` nulo) a mesma proposta grava.
    avulsa = PropostaAtributo.objects.create(empresa_id=base.cenario.x.pk, fazenda_id=base.f1.pk, feicao=base.feicao,
                                             nome_atributo='area_ha', valor_proposto=5, estado='proposto',
                                             proposto_por_id=base.tecnico.pk, lote_id=None)
    assert avulsa.lote_id is None


def test_decisao_individual_recusa_aceitar_textual_e_aceita_booleano(base):
    # Achado: `aceitar` em modo normal do pydantic aceitava "yes" e 1. Booleano JSON é o único aceito.
    proposta = atributos.propor_valor(base.tecnico, base.feicao.pk, 'area_ha', 12.5)
    assert _post(_url_decidir(proposta), base.curador, {'aceitar': 'yes'}).status_code == 422
    assert _post(_url_decidir(proposta), base.curador, {'aceitar': 1}).status_code == 422
    proposta.refresh_from_db()
    assert proposta.estado == 'proposto'
    assert _post(_url_decidir(proposta), base.curador, {'aceitar': True}).status_code == 200
