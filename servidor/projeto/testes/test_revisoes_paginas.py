"""Telas do histórico e da revisão do estudo (spec 015, R11, R23, R25, R27; T5.1 e T5.6).

Caminho feliz e infeliz: a revisão em análise e a arquivada somem para quem não tem `ver_revisao_em_analise` (404 por
URL direta); Curador vê e confere, mas não torna vigente nem edita; o CSRF é obrigatório; `<script>` na justificativa sai
escapado. Dado sintético.
"""

import re
import uuid
from datetime import datetime
from types import SimpleNamespace

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.test import Client
from django.urls import reverse
from django.utils import timezone

from catalogo.models import (
    AtributoVersao, Camada, CamadaEsperada, Estudo, ExcecaoRegra, Feicao, ItemRevisao, Regra, RevisaoEstudo, Tema, VersaoCamada,
)
from catalogo.regras import hash_da_entrada_atual
from identidade.models import Pessoa
from projeto.testes.conftest import SENHA

pytestmark = pytest.mark.django_db
QUADRADO = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)


@pytest.fixture
def entrar_no_sistema(cpf_novo):
    def entrar(base, escopo, cenario, conceder_direto):
        cpf = cpf_novo()
        pessoa = Pessoa.objects.criar(nome=f'Pessoa {base}', email='fulana@exemplo.test', cpf=cpf)
        pessoa.set_password(SENHA)
        pessoa.save()
        conceder_direto(pessoa, cenario.cargos_x[base], escopo)
        cliente = Client()
        resposta = cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA})
        assert resposta.status_code == 302
        return SimpleNamespace(pessoa=pessoa, cliente=cliente, cpf=cpf, senha=SENHA)
    return entrar


@pytest.fixture
def admin(entrar_no_sistema, cenario, conceder_direto):
    return entrar_no_sistema('administrador', cenario.x, cenario, conceder_direto)


@pytest.fixture
def curador(entrar_no_sistema, cenario, conceder_direto):
    return entrar_no_sistema('curador', cenario.x, cenario, conceder_direto)


@pytest.fixture
def tecnico(entrar_no_sistema, cenario, conceder_direto):
    return entrar_no_sistema('tecnico', cenario.f1, cenario, conceder_direto)


@pytest.fixture
def usuario(entrar_no_sistema, cenario, conceder_direto):
    return entrar_no_sistema('usuario', cenario.f1, cenario, conceder_direto)


@pytest.fixture
def estudo(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome='Uso do Solo')
    return Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo F1')


def _camada(estudo, nome='Camada A', esperada=None):
    return Camada.objects.create(estudo=estudo, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                                 nome=nome, camada_esperada=esperada)


def _versao(camada, pessoa, numero=1):
    return VersaoCamada.objects.create(camada=camada, empresa_id=camada.empresa_id, fazenda_id=camada.fazenda_id,
                                       numero=numero, sistema_original='EPSG:4674', origem='Levantamento sintetico',
                                       hash_original='a' * 64, caminho_original='x.bin', enviada_por=pessoa,
                                       estudo_id=camada.estudo_id)


def _feicao(versao, *, no=None):
    return Feicao.objects.create(versao=versao, empresa_id=versao.empresa_id, fazenda_id=versao.fazenda_id,
                                 geometria=QUADRADO, sub_area=no, valores={})


def _revisao(estudo, pessoa, numero=1, estado='em_analise', **campos):
    return RevisaoEstudo.objects.create(empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, estudo=estudo,
                                        numero=numero, estado=estado, criada_por=pessoa, edicao=1, **campos)


def _item(revisao, camada, versao, **marcas):
    return ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=versao, estudo_id=revisao.estudo_id,
                                      empresa_id=revisao.empresa_id, fazenda_id=revisao.fazenda_id, **marcas)


def _vigente(estudo, pessoa, numero=1, **campos):
    return _revisao(estudo, pessoa, numero=numero, estado='vigente', resumo_mudanca='Resumo sintético',
                    decidida_por=pessoa, decidida_em=timezone.now(), justificativa='Aprovação sintética', **campos)


def _analise(estudo, pessoa, numero=2, *, precedente=None, resumo='Resumo sintético', **campos):
    return _revisao(estudo, pessoa, numero=numero, estado='em_analise', precedente=precedente, resumo_mudanca=resumo,
                    **campos)


def _substituida(estudo, pessoa, numero=1, **campos):
    return _revisao(estudo, pessoa, numero=numero, estado='substituida', resumo_mudanca='Resumo sintético',
                    decidida_por=pessoa, decidida_em=timezone.now(), justificativa='Aprovação sintética',
                    substituida_em=timezone.now(), **campos)


def _arquivada(estudo, pessoa, numero=1, justificativa='Motivo sintético'):
    return _revisao(estudo, pessoa, numero=numero, estado='arquivada', decidida_por=pessoa,
                    decidida_em=timezone.now(), justificativa=justificativa)


def _url_historico(cenario, estudo):
    return reverse('estudo_historico', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk})


def _url_revisao(cenario, estudo, revisao):
    return reverse('estudo_revisao', kwargs={
        'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk, 'numero': revisao.numero,
    })


def _url_acao(cenario, estudo, revisao, sufixo, **extras):
    return reverse(f'estudo_revisao_{sufixo}', kwargs={
        'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': estudo.pk, 'numero': revisao.numero, **extras,
    })


def test_historico_lista_revisoes_com_situacao_periodo_e_decisao(admin, cenario, estudo):
    _substituida(estudo, admin.pessoa, numero=1)
    _vigente(estudo, admin.pessoa, numero=2)
    _analise(estudo, admin.pessoa, numero=3)
    html = admin.cliente.get(_url_historico(cenario, estudo)).content.decode()
    assert 'Revisão 3' in html
    assert 'Em análise' in html
    assert 'Revisão 2' in html
    assert 'Vigente' in html
    assert 'Revisão 1' in html
    assert 'Substituída' in html
    assert 'Aberta em' in html
    assert 'Aprovação sintética' in html
    assert _url_revisao(cenario, estudo, RevisaoEstudo.objects.get(estudo=estudo, numero=3)) in html


def test_historico_mostra_o_periodo_com_a_data_de_substituicao(admin, cenario, estudo):
    # R11: o período da revisão inclui a data em que ela deixou de valer (`substituida_em`).
    substituida = _substituida(estudo, admin.pessoa, numero=1)
    quando = timezone.make_aware(datetime(2027, 2, 3, 10, 30))
    RevisaoEstudo.objects.filter(pk=substituida.pk).update(substituida_em=quando)

    html = admin.cliente.get(_url_historico(cenario, estudo)).content.decode()

    assert 'Período' in html
    assert '03/02/2027' in html


def test_historico_e_paginado(admin, cenario, estudo, monkeypatch):
    monkeypatch.setattr('catalogo.historico.ITENS_POR_PAGINA', 2)
    _arquivada(estudo, admin.pessoa, numero=1)
    _substituida(estudo, admin.pessoa, numero=2)
    _vigente(estudo, admin.pessoa, numero=3)
    html = admin.cliente.get(_url_historico(cenario, estudo)).content.decode()
    assert 'Página 1 de 2' in html
    assert 'Próxima' in html
    assert 'Revisão 3' in html
    assert 'Revisão 2' in html
    html2 = admin.cliente.get(_url_historico(cenario, estudo) + '?pagina=2').content.decode()
    assert 'Página 2 de 2' in html2
    assert 'Revisão 1' in html2


def test_revisao_em_analise_mostra_motivacao_referencia_e_o_que_mudou(admin, cenario, estudo):
    camada_a = _camada(estudo, 'Camada A')
    camada_b = _camada(estudo, 'Camada B')
    camada_c = _camada(estudo, 'Camada C')
    versao_a1 = _versao(camada_a, admin.pessoa, 1)
    _feicao(versao_a1)
    versao_b1 = _versao(camada_b, admin.pessoa, 1)
    _feicao(versao_b1)
    versao_a2 = _versao(camada_a, admin.pessoa, 2)
    _feicao(versao_a2)
    versao_c1 = _versao(camada_c, admin.pessoa, 1)
    _feicao(versao_c1)
    anterior = _vigente(estudo, admin.pessoa, numero=1)
    _item(anterior, camada_a, versao_a1)
    _item(anterior, camada_b, versao_b1)
    atual = _analise(estudo, admin.pessoa, numero=2, precedente=anterior,
                     motivacao='Motivo sintético', referencia_autorizacao='Referência 123')
    _item(atual, camada_a, versao_a2)
    _item(atual, camada_c, versao_c1)

    html = admin.cliente.get(_url_revisao(cenario, estudo, atual)).content.decode()
    assert 'Motivo sintético' in html
    assert 'Referência 123' in html
    assert 'Trocada' in html
    assert 'Acrescentada' in html
    assert 'Retirada' in html
    assert 'Camada A' in html
    assert 'Camada B' in html
    assert 'Camada C' in html
    assert '>1</td>' in html
    assert '>2</td>' in html


def test_revisao_arquivada_mostra_motivo_da_recusa_e_escapa_script(admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _arquivada(estudo, admin.pessoa, numero=1, justificativa='<script>alert("x")</script> motivo')
    _item(revisao, camada, versao)

    html = admin.cliente.get(_url_revisao(cenario, estudo, revisao)).content.decode()
    assert 'Motivo da recusa' in html
    assert '&lt;script&gt;' in html
    assert '<script>alert("x")</script>' not in html


@pytest.mark.parametrize('papel', ['tecnico', 'usuario'])
def test_tecnico_e_usuario_nao_veem_revisao_em_analise_nem_arquivada(papel, request, cenario, estudo):
    pessoa = request.getfixturevalue(papel)
    camada = _camada(estudo)
    versao = _versao(camada, pessoa.pessoa)
    vigente = _vigente(estudo, pessoa.pessoa, numero=1)
    _item(vigente, camada, versao)
    analise = _analise(estudo, pessoa.pessoa, numero=2, precedente=vigente)
    arquivada = _arquivada(estudo, pessoa.pessoa, numero=3)

    assert pessoa.cliente.get(_url_revisao(cenario, estudo, vigente)).status_code == 200
    assert pessoa.cliente.get(_url_revisao(cenario, estudo, analise)).status_code == 404
    assert pessoa.cliente.get(_url_revisao(cenario, estudo, arquivada)).status_code == 404
    historico = pessoa.cliente.get(_url_historico(cenario, estudo)).content.decode()
    assert 'Em análise' not in historico
    assert 'Revisão 3' not in historico


def test_curador_ve_em_analise_e_confere_mas_nao_torna_nem_recusa(curador, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, curador.pessoa)
    revisao = _analise(estudo, curador.pessoa, numero=1)
    _item(revisao, camada, versao)

    assert curador.cliente.get(_url_revisao(cenario, estudo, revisao)).status_code == 200
    dados = {'justificativa': 'Tentativa sintética', 'edicao': revisao.edicao}
    assert curador.cliente.post(_url_acao(cenario, estudo, revisao, 'tornar'), dados).status_code == 404
    assert curador.cliente.post(_url_acao(cenario, estudo, revisao, 'recusar'), dados).status_code == 404
    revisao.refresh_from_db()
    assert revisao.estado == 'em_analise'
    assert revisao.decidida_por_id is None

    resposta = curador.cliente.post(_url_acao(cenario, estudo, revisao, 'conferir'),
                                    {'observacao': 'Conferência sintética', 'edicao': revisao.edicao})
    assert resposta.status_code == 302
    revisao.refresh_from_db()
    assert revisao.conferida_por_id == curador.pessoa.pk
    assert revisao.observacao_conferencia == 'Conferência sintética'


def test_formulario_sem_js_de_tornar_vigente_mostra_conferencia_e_desatualizada(admin, cenario, estudo):
    # A24/R25: o formulário sem JS da aprovação mostra a conferência do Curador e avisa quando ela ficou desatualizada.
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    _item(revisao, camada, versao)
    RevisaoEstudo.objects.filter(pk=revisao.pk).update(
        conferida_por_id=admin.pessoa.pk, conferida_em=timezone.now(), edicao_conferida=revisao.edicao,
        observacao_conferencia='Conferência sintética',
    )
    url = _url_acao(cenario, estudo, revisao, 'tornar')

    html = admin.cliente.get(url).content.decode()
    assert 'Conferência do Curador' in html
    assert admin.pessoa.nome in html
    assert 'Conferência sintética' in html
    assert 'Conferência desatualizada' not in html

    RevisaoEstudo.objects.filter(pk=revisao.pk).update(edicao=revisao.edicao + 1)
    html = admin.cliente.get(url).content.decode()
    assert 'Conferência desatualizada' in html


def test_administrador_torna_vigente_pela_tela(admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    anterior = _vigente(estudo, admin.pessoa, numero=1)
    _item(anterior, camada, versao)
    nova = _analise(estudo, admin.pessoa, numero=2, precedente=anterior)
    _item(nova, camada, versao)

    resposta = admin.cliente.post(_url_acao(cenario, estudo, nova, 'tornar'),
                                  {'justificativa': 'Aprovação sintética', 'edicao': nova.edicao,
                                   'entrada_hash': _hash_visto(admin.pessoa, nova)})
    assert resposta.status_code == 302
    anterior.refresh_from_db()
    nova.refresh_from_db()
    assert anterior.estado == 'substituida'
    assert anterior.substituida_em is not None
    assert nova.estado == 'vigente'
    assert nova.justificativa == 'Aprovação sintética'


def _revisao_com_alerta(quem, cenario, estudo):
    """Revisão em análise com um alerta não verificado: regra de atributo numa camada sem feição (sintético)."""
    Regra.objects.create(empresa=cenario.x, codigo='atr_mat', versao=1, tipo='atributo',
                         parametros={'atributo': 'matricula', 'camada': 'MAT'}, severidade='alerta_de_regra')
    camada = _camada(estudo)
    versao = _versao(camada, quem.pessoa)
    revisao = _analise(estudo, quem.pessoa, numero=1)
    _item(revisao, camada, versao)
    return revisao


def test_administrador_torna_vigente_registrando_excecao_do_alerta_nao_verificado(admin, cenario, estudo):
    # Regressão (PR 163, Codex P1-a): alerta não verificado de regra de fábrica não bloqueia a aprovação quando a justificativa
    # da aprovação vira a exceção de cada alerta pendente (R10, R22), na mesma transação.
    revisao = _revisao_com_alerta(admin, cenario, estudo)
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'tornar'),
                                  {'justificativa': 'Aceito o alerta sintético', 'edicao': revisao.edicao,
                                   'entrada_hash': _hash_visto(admin.pessoa, revisao)})
    assert resposta.status_code == 302
    revisao.refresh_from_db()
    assert revisao.estado == 'vigente'
    excecao = ExcecaoRegra.objects.get(revisao=revisao)
    assert excecao.resultado.regra.codigo == 'atr_mat'
    assert excecao.justificativa == 'Aceito o alerta sintético'
    assert excecao.registrada_por_id == admin.pessoa.pk


def test_tornar_vigente_com_alerta_sem_justificativa_recusa_e_nao_grava_nada(admin, cenario, estudo):
    revisao = _revisao_com_alerta(admin, cenario, estudo)
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'tornar'),
                                  {'justificativa': '   ', 'edicao': revisao.edicao,
                                   'entrada_hash': _hash_visto(admin.pessoa, revisao)})
    assert resposta.status_code == 400
    revisao.refresh_from_db()
    assert revisao.estado == 'em_analise'


def _hash_visto(pessoa, revisao):
    """Hash das regras como a tela o mostra agora (`hash_da_entrada_atual`); vazio sem regra avaliável."""
    return hash_da_entrada_atual(pessoa, revisao) or ''


def test_formulario_de_aprovacao_leva_o_hash_das_regras_mostradas(admin, cenario, estudo):
    # ALTO-2 na tela: o hash das regras vai no formulário, como campo oculto, para o POST conferir a mesma entrada.
    revisao = _revisao_com_alerta(admin, cenario, estudo)
    hash_visto = _hash_visto(admin.pessoa, revisao)
    assert len(hash_visto) == 64
    html = admin.cliente.get(_url_acao(cenario, estudo, revisao, 'tornar')).content.decode()
    assert 'name="entrada_hash"' in html
    assert hash_visto in html


def test_aprovacao_com_hash_diferente_do_visto_recusa_e_nao_grava_nada(admin, cenario, estudo):
    # Regra mudou entre o GET e o POST (alterar_regra): a aprovação é recusada, sem exceção nem vigência.
    revisao = _revisao_com_alerta(admin, cenario, estudo)
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'tornar'),
                                  {'justificativa': 'Aceito o alerta sintético', 'edicao': revisao.edicao,
                                   'entrada_hash': '0' * 64})
    assert resposta.status_code == 400
    assert 'as regras mudaram' in resposta.content.decode()
    revisao.refresh_from_db()
    assert revisao.estado == 'em_analise'
    assert not ExcecaoRegra.objects.filter(revisao=revisao).exists()


def test_aprovacao_sem_o_campo_de_hash_e_recusada_quando_ha_regra(admin, cenario, estudo):
    # Fail-closed: POST sem `entrada_hash` não prova que a entrada foi vista; com regra avaliável, recusa.
    revisao = _revisao_com_alerta(admin, cenario, estudo)
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'tornar'),
                                  {'justificativa': 'Aceito o alerta sintético', 'edicao': revisao.edicao})
    assert resposta.status_code == 400
    revisao.refresh_from_db()
    assert revisao.estado == 'em_analise'
    assert not ExcecaoRegra.objects.filter(revisao=revisao).exists()
    assert not ExcecaoRegra.objects.filter(revisao=revisao).exists()


def _secao_do_dialogo(html, id_dialogo, proximo):
    """Trecho do HTML do diálogo `id_dialogo` até o próximo diálogo: o formulário que o navegador (com JS) envia."""
    return html.split(f'id="{id_dialogo}"', 1)[1].split(f'id="{proximo}"', 1)[0]


def test_dialogo_tornar_vigente_da_revisao_leva_o_hash_das_regras(admin, cenario, estudo):
    # Regressão (CI navegador, revisao.spec.js): o diálogo "Tornar vigente" da página da revisão não tinha `entrada_hash`.
    # Com JS, o navegador envia só edicao e justificativa, e a aprovação recusava com "as regras mudaram". Mesmo fluxo do
    # navegador: o HTML da página da revisão (não o da tela de decisão sem JS) traz o hash que o POST confere.
    revisao = _revisao_com_alerta(admin, cenario, estudo)
    html = admin.cliente.get(_url_revisao(cenario, estudo, revisao)).content.decode()
    secao = _secao_do_dialogo(html, 'dialogo-tornar', 'dialogo-recusar')
    hash_visto = _campo_oculto(secao, 'entrada_hash')
    assert hash_visto == _hash_visto(admin.pessoa, revisao)
    dados = {'entrada_hash': hash_visto, 'edicao': _campo_oculto(secao, 'edicao')}
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'tornar'),
                                  {**dados, 'justificativa': 'Aceito o alerta sintético'})
    assert resposta.status_code == 302, resposta.content.decode()[:300]
    revisao.refresh_from_db()
    assert revisao.estado == 'vigente'


def test_pagina_da_revisao_sem_permissao_de_aprovar_nao_traz_hash_das_regras(curador, cenario, estudo):
    # Quem não aprova não recebe o hash nem o diálogo de decisão: o campo só existe onde a aprovação é possível.
    revisao = _revisao_com_alerta(curador, cenario, estudo)
    html = curador.cliente.get(_url_revisao(cenario, estudo, revisao)).content.decode()
    assert 'name="entrada_hash"' not in html


def _campo_oculto(html, nome):
    """Valor do campo oculto como o navegador o envia: lido do HTML devolvido pelo GET (não recalculado)."""
    achado = re.search(rf'name="{nome}" value="([^"]*)"', html)
    assert achado is not None, f'campo oculto {nome} ausente no formulário'
    return achado.group(1)


def _post_do_formulario(cliente, url):
    """GET da tela de decisão, POST com os campos ocultos que o GET devolveu (fluxo do navegador)."""
    html = cliente.get(url).content.decode()
    return {'entrada_hash': _campo_oculto(html, 'entrada_hash'), 'edicao': _campo_oculto(html, 'edicao')}


def test_navegador_sem_regra_avaliavel_torna_vigente_com_o_campo_oculto(admin, cenario, estudo):
    # Regressão (CI navegador, revisao.spec.js): sem regra avaliável o GET põe `entrada_hash` vazio; o POST com esse valor vigora.
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    _item(revisao, camada, versao)
    url = _url_acao(cenario, estudo, revisao, 'tornar')
    dados = _post_do_formulario(admin.cliente, url)
    resposta = admin.cliente.post(url, {**dados, 'justificativa': 'Aprovação sintética'})
    assert resposta.status_code == 302, resposta.content.decode()[:300]
    revisao.refresh_from_db()
    assert revisao.estado == 'vigente'


def test_navegador_com_regra_avaliavel_torna_vigente_com_o_campo_oculto(admin, cenario, estudo):
    # Mesmo fluxo com regra avaliável: o hash lido do HTML é o da entrada atual, então a aprovação passa e grava a exceção.
    revisao = _revisao_com_alerta(admin, cenario, estudo)
    url = _url_acao(cenario, estudo, revisao, 'tornar')
    dados = _post_do_formulario(admin.cliente, url)
    assert len(dados['entrada_hash']) == 64
    resposta = admin.cliente.post(url, {**dados, 'justificativa': 'Aceito o alerta sintético'})
    assert resposta.status_code == 302, resposta.content.decode()[:300]
    revisao.refresh_from_db()
    assert revisao.estado == 'vigente'
    assert ExcecaoRegra.objects.filter(revisao=revisao).exists()


def test_navegador_com_regra_avaliavel_e_hash_do_html_adulterado_recusa(admin, cenario, estudo):
    # Fail-closed com o mesmo fluxo: hash que não é o da entrada vista recusa, sem gravar nada.
    revisao = _revisao_com_alerta(admin, cenario, estudo)
    url = _url_acao(cenario, estudo, revisao, 'tornar')
    dados = _post_do_formulario(admin.cliente, url)
    resposta = admin.cliente.post(url, {**dados, 'entrada_hash': '0' * 64, 'justificativa': 'Aceito o alerta sintético'})
    assert resposta.status_code == 400
    revisao.refresh_from_db()
    assert revisao.estado == 'em_analise'


def test_navegador_recusar_sem_hash_nao_e_bloqueado_por_regra(admin, cenario, estudo):
    # Recusar não depende do hash das regras: com regra avaliável e sem o campo, a recusa passa.
    revisao = _revisao_com_alerta(admin, cenario, estudo)
    url = _url_acao(cenario, estudo, revisao, 'recusar')
    dados = _post_do_formulario(admin.cliente, url)
    resposta = admin.cliente.post(url, {'edicao': dados['edicao'], 'justificativa': 'Motivo da recusa'})
    assert resposta.status_code == 302, resposta.content.decode()[:300]
    revisao.refresh_from_db()
    assert revisao.estado == 'arquivada'


def test_tecnico_com_alerta_recebe_404_e_nao_registra_excecao(tecnico, cenario, estudo):
    revisao = _revisao_com_alerta(tecnico, cenario, estudo)
    resposta = tecnico.cliente.post(_url_acao(cenario, estudo, revisao, 'tornar'),
                                    {'justificativa': 'Tentativa', 'edicao': revisao.edicao})
    assert resposta.status_code == 404
    revisao.refresh_from_db()
    assert revisao.estado == 'em_analise'
    assert not ExcecaoRegra.objects.filter(revisao=revisao).exists()


def test_recusar_pela_tela_arquiva_com_motivo(admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    _item(revisao, camada, versao)

    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'recusar'),
                                  {'justificativa': 'Motivo da recusa', 'edicao': revisao.edicao})
    assert resposta.status_code == 302
    revisao.refresh_from_db()
    assert revisao.estado == 'arquivada'
    assert revisao.justificativa == 'Motivo da recusa'


@pytest.mark.parametrize('papel', ['tecnico', 'usuario'])
def test_tecnico_e_usuario_recebem_404_nas_acoes_por_url_direta(papel, request, cenario, estudo):
    pessoa = request.getfixturevalue(papel)
    camada = _camada(estudo)
    versao = _versao(camada, pessoa.pessoa)
    revisao = _analise(estudo, pessoa.pessoa, numero=1)
    item = _item(revisao, camada, versao)

    urls = [
        _url_acao(cenario, estudo, revisao, 'tornar'),
        _url_acao(cenario, estudo, revisao, 'recusar'),
        _url_acao(cenario, estudo, revisao, 'conferir'),
        _url_acao(cenario, estudo, revisao, 'editar'),
        _url_acao(cenario, estudo, revisao, 'nova'),
        _url_acao(cenario, estudo, revisao, 'item_editar', item_id=item.pk),
        _url_acao(cenario, estudo, revisao, 'item_retirar', item_id=item.pk),
    ]
    for url in urls:
        assert pessoa.cliente.get(url).status_code == 404, url
        assert pessoa.cliente.post(url, {'justificativa': 'Tentativa', 'edicao': revisao.edicao}).status_code == 404, url


def test_acoes_de_escrita_sem_a_acao_sao_404_por_url_direta(curador, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, curador.pessoa)
    revisao = _analise(estudo, curador.pessoa, numero=1)
    item = _item(revisao, camada, versao)
    dados = {'justificativa': 'Tentativa', 'edicao': revisao.edicao}
    urls = [
        ('get', _url_acao(cenario, estudo, revisao, 'editar')),
        ('post', _url_acao(cenario, estudo, revisao, 'editar'), dados),
        ('get', _url_acao(cenario, estudo, revisao, 'item_editar', item_id=item.pk)),
        ('post', _url_acao(cenario, estudo, revisao, 'item_editar', item_id=item.pk), dados),
        ('get', _url_acao(cenario, estudo, revisao, 'item_retirar', item_id=item.pk)),
        ('post', _url_acao(cenario, estudo, revisao, 'item_retirar', item_id=item.pk), dados),
        ('get', _url_acao(cenario, estudo, revisao, 'nova')),
        ('post', _url_acao(cenario, estudo, revisao, 'nova'), dados),
    ]
    for metodo, url, *corpo in urls:
        resposta = getattr(curador.cliente, metodo)(url, *corpo)
        assert resposta.status_code == 404, (metodo, url, resposta.status_code)


def test_retirar_camada_pela_tela(admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    item = _item(revisao, camada, versao)

    assert admin.cliente.get(_url_acao(cenario, estudo, revisao, 'item_retirar', item_id=item.pk)).status_code == 200
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'item_retirar', item_id=item.pk),
                                  {'edicao': revisao.edicao})
    assert resposta.status_code == 302
    assert not ItemRevisao.objects.filter(pk=item.pk).exists()
    revisao.refresh_from_db()
    assert revisao.edicao == 2


def test_editar_resumo_motivacao_e_referencia(admin, cenario, estudo):
    revisao = _analise(estudo, admin.pessoa, numero=1)
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'editar'), {
        'resumo': 'Resumo novo', 'motivacao': 'Motivo novo', 'referencia': 'Referência nova', 'edicao': revisao.edicao,
    })
    assert resposta.status_code == 302
    revisao.refresh_from_db()
    assert (revisao.resumo_mudanca, revisao.motivacao, revisao.referencia_autorizacao, revisao.edicao) == (
        'Resumo novo', 'Motivo novo', 'Referência nova', 2)


def test_editar_item_retira_divisao_limite_e_cultura(admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    AtributoVersao.objects.create(versao=versao, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                                  nome='NOME', rotulo='Nome')
    AtributoVersao.objects.create(versao=versao, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                                  nome='CULTURA', rotulo='Cultura')
    revisao = _analise(estudo, admin.pessoa, numero=1)
    item = _item(revisao, camada, versao, coluna_no='NOME', coluna_cultura='CULTURA', limite=True)

    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'item_editar', item_id=item.pk), {
        'camada_esperada_id': '', 'limite': 'nao', 'coluna_cultura': 'nenhuma', 'retirar_divisao': 'sim',
        'edicao': revisao.edicao,
    })
    assert resposta.status_code == 302
    novo = ItemRevisao.objects.get(revisao=revisao, camada=camada)
    assert (novo.coluna_no, novo.coluna_cultura, novo.limite) == ('', '', False)


def test_editar_item_com_vinculo_invalido_volta_erro_sem_gravar(admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    item = _item(revisao, camada, versao)
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'item_editar', item_id=item.pk), {
        'camada_esperada_id': 'nao-e-numero', 'limite': '', 'coluna_cultura': '', 'edicao': revisao.edicao,
    })
    assert resposta.status_code == 400
    assert 'Camada esperada não encontrada' in resposta.content.decode()
    assert ItemRevisao.objects.filter(pk=item.pk).exists()
    revisao.refresh_from_db()
    assert revisao.edicao == 1


def test_editar_item_com_vinculo_invalido_mantem_a_edicao_vista(admin, cenario, estudo):
    # R8: o 400 devolve o formulário com a edição que a pessoa viu, não a que está no banco depois da alteração concorrente.
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    item = _item(revisao, camada, versao)
    RevisaoEstudo.objects.filter(pk=revisao.pk).update(edicao=2)
    url = _url_acao(cenario, estudo, revisao, 'item_editar', item_id=item.pk)

    resposta = admin.cliente.post(url, {
        'camada_esperada_id': 'nao-e-numero', 'limite': '', 'coluna_cultura': '', 'edicao': 1,
    })
    assert resposta.status_code == 400
    html = resposta.content.decode()
    assert 'name="edicao" value="1"' in html
    assert 'name="edicao" value="2"' not in html

    retry = admin.cliente.post(url, {
        'camada_esperada_id': '', 'limite': '', 'coluna_cultura': '', 'edicao': 1,
    })
    assert retry.status_code == 302
    assert retry.url.endswith('?edicao=1')
    revisao.refresh_from_db()
    assert revisao.edicao == 2
    assert ItemRevisao.objects.filter(pk=item.pk).exists()


def test_editar_item_separa_o_comando_sem_cultura_da_coluna_chamada_nenhuma(admin, cenario, estudo):
    # R15: o comando "sem cultura" não pode colidir com uma coluna do arquivo chamada "nenhuma".
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    _feicao(versao)
    AtributoVersao.objects.create(versao=versao, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                                  nome='nenhuma', rotulo='Nenhuma')
    revisao = _analise(estudo, admin.pessoa, numero=1)
    item = _item(revisao, camada, versao, coluna_no='nenhuma')
    url = _url_acao(cenario, estudo, revisao, 'item_editar', item_id=item.pk)
    html = admin.cliente.get(url).content.decode()
    assert 'value="coluna:nenhuma"' in html  # a coluna vai prefixada, separada do comando

    resposta = admin.cliente.post(url, {
        'camada_esperada_id': '', 'limite': '', 'coluna_cultura': 'coluna:nenhuma', 'edicao': revisao.edicao,
    })
    assert resposta.status_code == 302
    novo = ItemRevisao.objects.get(revisao=revisao, camada=camada)
    assert novo.coluna_cultura == 'nenhuma'  # gravou a coluna, não o comando "sem coluna de cultura"


def test_nova_revisao_a_partir_da_vigente(admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    vigente = _vigente(estudo, admin.pessoa, numero=1)
    _item(vigente, camada, versao)

    assert admin.cliente.get(_url_acao(cenario, estudo, vigente, 'nova')).status_code == 200
    resposta = admin.cliente.post(_url_acao(cenario, estudo, vigente, 'nova'))
    assert resposta.status_code == 302
    nova = RevisaoEstudo.objects.get(estudo=estudo, estado='em_analise')
    assert (nova.numero, nova.base_id, nova.precedente_id) == (2, vigente.pk, vigente.pk)
    assert ItemRevisao.objects.filter(revisao=nova, camada=camada, versao=versao).exists()


def test_sem_csrf_a_decisao_e_recusada(admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    _item(revisao, camada, versao)
    admin.cliente.handler.enforce_csrf_checks = True
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'tornar'),
                                  {'justificativa': 'Aprovação sintética', 'edicao': revisao.edicao})
    assert resposta.status_code == 403
    revisao.refresh_from_db()
    assert revisao.estado == 'em_analise'


def test_edicao_desatualizada_avisa_e_recusa_sem_gravar(admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    _item(revisao, camada, versao)

    html = admin.cliente.get(_url_revisao(cenario, estudo, revisao) + '?edicao=0').content.decode()
    assert 'A revisão mudou' in html
    assert 'Recarregue a página' in html
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'tornar'),
                                  {'justificativa': 'Aprovação sintética', 'edicao': 0})
    assert resposta.status_code == 302
    assert resposta.url.endswith('?edicao=0')
    revisao.refresh_from_db()
    assert revisao.estado == 'em_analise'
    html = admin.cliente.get(resposta.url).content.decode()
    assert 'A revisão mudou' in html
    assert 'Recarregue a página' in html


@pytest.mark.parametrize('acao', ['tornar', 'recusar', 'conferir', 'editar'])
def test_recusa_por_edicao_em_qualquer_decisao_leva_ao_aviso_de_releitura(acao, admin, cenario, estudo):
    # R8: a recusa por edição não vira mensagem paralela; leva ao mesmo aviso "A revisão mudou" do GET com ?edicao=.
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    _item(revisao, camada, versao)

    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, acao), {
        'justificativa': 'Texto sintético', 'observacao': 'Texto sintético', 'resumo': 'Texto sintético',
        'motivacao': '', 'referencia': '', 'edicao': 0,
    })

    assert resposta.status_code == 302, (acao, resposta.status_code)
    assert resposta.url.endswith('?edicao=0')
    revisao.refresh_from_db()
    assert revisao.estado == 'em_analise'


@pytest.mark.parametrize('acao', ['item_editar', 'item_retirar'])
def test_recusa_por_edicao_nas_acoes_de_item_leva_ao_aviso_de_releitura(acao, admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    item = _item(revisao, camada, versao)

    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, acao, item_id=item.pk), {
        'camada_esperada_id': '', 'limite': '', 'coluna_cultura': '', 'retirar_divisao': '', 'edicao': 0,
    })

    assert resposta.status_code == 302, (acao, resposta.status_code)
    assert resposta.url.endswith('?edicao=0')
    assert ItemRevisao.objects.filter(pk=item.pk).exists()


def test_revisao_de_estudo_arquivado_e_leitura_e_esconde_acoes(admin, cenario, estudo):
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    _item(revisao, camada, versao)
    estudo.arquivada_em = timezone.now()
    estudo.arquivada_por = admin.pessoa
    estudo.arquivamento = uuid.uuid4()
    estudo.save(update_fields=['arquivada_em', 'arquivada_por', 'arquivamento'])

    html = admin.cliente.get(_url_revisao(cenario, estudo, revisao)).content.decode()
    assert 'Estudo arquivado' in html
    assert 'Tornar vigente' not in html
    assert 'Recusar' not in html


def test_justificativa_acima_do_limite_e_recusada_sem_gravar(admin, cenario, estudo):
    # A35 (R27): texto acima de LIMITE_TEXTO é recusado, como o `<script>` e o POST sem CSRF (já cobertos acima).
    from catalogo.metadados import LIMITE_TEXTO

    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    _item(revisao, camada, versao)
    resposta = admin.cliente.post(_url_acao(cenario, estudo, revisao, 'tornar'),
                                  {'justificativa': 'x' * (LIMITE_TEXTO + 1), 'edicao': revisao.edicao})
    assert resposta.status_code == 400
    revisao.refresh_from_db()
    assert (revisao.estado, revisao.justificativa) == ('em_analise', '')


@pytest.mark.parametrize(
    ('acao', 'campo_invalido'),
    [('tornar', 'justificativa'), ('recusar', 'justificativa'), ('conferir', 'observacao'), ('editar', 'resumo')],
)
def test_erro_400_mantem_a_edicao_vista_e_a_nova_tentativa_recusa_a_concorrente(
        acao, campo_invalido, admin, cenario, estudo):
    # R8/R25: a validação vem antes da conferência de edição; o formulário de 400 tem de devolver a edição que a pessoa viu.
    from catalogo.metadados import LIMITE_TEXTO

    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    revisao = _analise(estudo, admin.pessoa, numero=1)
    _item(revisao, camada, versao)
    RevisaoEstudo.objects.filter(pk=revisao.pk).update(edicao=2)
    url = _url_acao(cenario, estudo, revisao, acao)
    invalidos = {'justificativa': '', 'observacao': '', 'resumo': '', 'motivacao': '', 'referencia': '', 'edicao': 1}
    invalidos[campo_invalido] = 'x' * (LIMITE_TEXTO + 1)

    resposta = admin.cliente.post(url, invalidos)
    assert resposta.status_code == 400
    html = resposta.content.decode()
    assert 'name="edicao" value="1"' in html
    assert 'name="edicao" value="2"' not in html

    # A nova tentativa parte da edição vista: recusa por releitura, sem gravar por cima da alteração concorrente.
    validos = {'justificativa': 'Justificativa sintética', 'observacao': 'Observação sintética',
               'resumo': 'Resumo sintético', 'motivacao': '', 'referencia': '', 'edicao': 1}
    retry = admin.cliente.post(url, validos)
    assert retry.status_code == 302
    assert retry.url.endswith('?edicao=1')
    revisao.refresh_from_db()
    assert revisao.edicao == 2
    assert revisao.estado == 'em_analise'


def test_historico_e_revisao_sem_ver_sao_404_por_url_direta(cpf_novo, cenario, estudo):
    # T5.7 (a): as duas rotas de leitura declaram `ver`; sem a ação, 404 igual ao de alvo inexistente (R21).
    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Sem concessão', email='sem@exemplo.test', cpf=cpf)
    pessoa.set_password(SENHA)
    pessoa.save()
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    assert cliente.get(_url_historico(cenario, estudo)).status_code == 404
    revisao = _analise(estudo, pessoa, numero=1)
    assert cliente.get(_url_revisao(cenario, estudo, revisao)).status_code == 404


def test_checklist_de_aprovacao_nao_usa_o_rotulo_faltando_da_janela(admin, cenario, estudo):
    # R12: "faltando" é o estado do checklist da janela do estudo; a página da revisão não repete esse rótulo.
    revisao = _analise(estudo, admin.pessoa, numero=1)
    html = admin.cliente.get(_url_revisao(cenario, estudo, revisao)).content.decode()
    assert 'faltando' not in html.lower()


@pytest.fixture
def administrador_de_x_antes_do_app(conta, cenario, conceder_direto):
    """Concessão gravada como dono: depois de `como_app` a escrita passaria pela RLS."""
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)


@pytest.fixture
def revisao_vigente_e_analise_antes_do_app(cenario, estudo, conta):
    camada = _camada(estudo, 'Camada App')
    versao = _versao(camada, conta.pessoa, 1)
    _feicao(versao)
    vigente = _vigente(estudo, conta.pessoa, numero=1)
    _item(vigente, camada, versao)
    analise = _analise(estudo, conta.pessoa, numero=2, precedente=vigente)
    _item(analise, camada, versao)
    return analise


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_revisao_sob_o_papel_app_le_itens_contagem_e_precedente(
        catalogo, cliente_logado, administrador_de_x_antes_do_app, revisao_vigente_e_analise_antes_do_app,
        cenario, estudo, como_app):
    # Regressão de RLS (R9/R11): a página lia ItemRevisao e a precedente fora de `com_permissao`; com o papel `app`
    # do produção, os itens sumiam e a precedente estourava `RelatedObjectDoesNotExist`.
    html = cliente_logado.get(_url_revisao(cenario, estudo, revisao_vigente_e_analise_antes_do_app)).content.decode()
    assert 'Camada App' in html
    assert 'Sem itens' not in html
    assert '>1</td>' in html  # feições lidas do item
    assert 'Precedente:' in html
    assert 'Revisão 1' in html


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_historico_sob_o_papel_app_lista_as_revisoes(
        catalogo, cliente_logado, administrador_de_x_antes_do_app, revisao_vigente_e_analise_antes_do_app,
        cenario, estudo, como_app):
    html = cliente_logado.get(_url_historico(cenario, estudo)).content.decode()
    assert 'Revisão 1' in html
    assert 'Vigente' in html
    assert 'Revisão 2' in html
    assert 'Em análise' in html


@pytest.fixture
def item_para_editar_antes_do_app(cenario, estudo, conta):
    camada = _camada(estudo, 'Camada Item Edit')
    versao = _versao(camada, conta.pessoa, 1)
    AtributoVersao.objects.create(versao=versao, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
                                  nome='CULTURA', rotulo='Cultura')
    esperada = CamadaEsperada.objects.create(
        empresa=cenario.x, tema=estudo.tema, sigla='APP', nome='Área', geometrias=['poligono'],
        obrigatoriedade='obrigatoria', ordem_cadastro=1, ordem_desenho=1,
    )
    revisao = _analise(estudo, conta.pessoa, numero=1)
    item = _item(revisao, camada, versao, camada_esperada=esperada)
    return SimpleNamespace(revisao=revisao, item=item, esperada=esperada)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_editar_item_sob_o_papel_app_traz_vinculo_e_cultura(
        catalogo, cliente_logado, administrador_de_x_antes_do_app, item_para_editar_antes_do_app,
        cenario, estudo, como_app):
    # Regressão de RLS (R7/R15): o item, a camada esperada e a coluna de cultura eram lidos fora de `com_permissao`;
    # no papel `app` a rota caía em 404 e os selects nasciam vazios.
    dados = item_para_editar_antes_do_app
    resposta = cliente_logado.get(_url_acao(cenario, estudo, dados.revisao, 'item_editar', item_id=dados.item.pk))
    assert resposta.status_code == 200
    html = resposta.content.decode()
    assert 'APP · Área' in html
    assert 'CULTURA' in html


def test_marca_de_coluna_restrita_sai_sem_o_nome_para_quem_nao_le(admin, tecnico, cenario, estudo):
    # 017 R34 (PR 149, P-revisão): cultura restrita aparece como "Cultura por coluna" para quem não tem a categoria; quem
    # tem vê o nome. A divisão 'no' não é restrita e sai para os dois. O item gravado não muda. Dado sintético.
    from catalogo.models import ItemRevisao
    from catalogo.padroes_pessoais import carregar_padroes_pessoais
    from projeto.revisoes_paginas import _marcas_do_item
    carregar_padroes_pessoais(cenario.x)
    camada = _camada(estudo)
    versao = _versao(camada, admin.pessoa)
    item = ItemRevisao(versao=versao, camada=camada, coluna_no='no', coluna_cultura='CPF do titular', limite=False)
    assert _marcas_do_item(tecnico.pessoa, item) == ['Divisão: no', 'Cultura por coluna']
    assert _marcas_do_item(admin.pessoa, item) == ['Divisão: no', 'Cultura: CPF do titular']
    assert item.coluna_cultura == 'CPF do titular'  # só a tela esconde; a marca gravada segue
