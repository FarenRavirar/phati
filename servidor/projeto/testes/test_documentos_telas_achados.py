"""Telas de anexos (016, achados 4, 5, 7, 8, 12 e 13): reapresentação do envio com as escolhas, validade por categoria,
ações da linha com revisão não gravável, hora da ficha no fuso local, e links e formulários de armazenamento.

Dado sintético; o armazenamento é o falso em memória. Cada caso tem o feliz e o que segue negado. Os fixtures de acesso
vêm de `test_documentos_paginas` (mesmo cenário e mesmos cargos).
"""

import re
import uuid
from datetime import date, datetime, timezone as fuso

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from catalogo import documentos
from catalogo.models import ESTADO_ARQUIVADA, CategoriaDocumento, RevisaoEstudo
from comum.models import EventoAuditoria
from permissao.models import CategoriaDado
from projeto.documentos_paginas import _acoes_da_linha, _permissoes_da_lista
from projeto.testes.test_documentos_paginas import (  # noqa: F401  fixtures de acesso do mesmo cenário
    _cargo, _entrar, admin, arm, base, plataforma_logada,
)
from territorio.models import Empresa, Fazenda

pytestmark = pytest.mark.django_db

AGORA = datetime(2026, 12, 5, 12, 0, tzinfo=fuso.utc)
PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40


def _url_envio(cenario):
    return reverse('documentos_fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})


def _url_anexo(nome, documento):
    return reverse(nome, kwargs={'publico_id': documento.publico_id})


# --- Achado 4: reapresentação do envio preserva as escolhas -------------------------------------------------------------


def _marcadas(html, id_select):
    """Valores marcados (`selected`) dentro do `<select>` de id `id_select`. Escopo por select: os pks dos dois selects
    podem coincidir, e um `value="N" selected` no outro select não prova a escolha deste."""
    bloco = re.search(rf'<select[^>]*id="{id_select}"[^>]*>(.*?)</select>', html, re.S)
    assert bloco is not None, f'select {id_select} não está na página'
    return re.findall(r'value="(\d+)" selected', bloco.group(1))


def test_reapresentacao_sem_arquivo_mantem_categorias_escolhidas_e_validade_digitada(admin, base, cenario, arm):
    outra = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Outra', validade_usual_dias=None)
    outro_dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Outro dado')
    resposta = admin.cliente.post(_url_envio(cenario), {
        'categoria_documento_id': outra.pk, 'categoria_dado_id': outro_dado.pk,
        'validade_em': '2027-02-01', 'chave_envio': str(uuid.uuid4()),
    })
    html = resposta.content.decode()
    assert resposta.status_code == 400  # sem arquivo: recusa na própria página
    assert _marcadas(html, 'categoria_documento_id') == [str(outra.pk)]  # a escolhida, e não a primeira opção
    assert _marcadas(html, 'categoria_dado_id') == [str(outro_dado.pk)]
    assert 'value="2027-02-01"' in html


def test_reapresentacao_nao_ecoa_validade_invalida_no_campo(admin, base, cenario, arm):
    """Infeliz: validade que não é data não volta ao campo, nem como HTML."""
    resposta = admin.cliente.post(_url_envio(cenario), {
        'categoria_documento_id': base['categoria'].pk, 'categoria_dado_id': base['dado'].pk,
        'validade_em': '<script>x</script>',
    })
    html = resposta.content.decode()
    assert resposta.status_code == 400
    assert '<script>x</script>' not in html
    assert 'name="validade_em"' in html


# --- Achado 5: validade usual por categoria de documento, quem define por categoria de dado -----------------------------


def test_opcoes_do_envio_trazem_a_validade_usual_e_quem_define(admin, base, cenario, arm):
    html = admin.cliente.get(_url_envio(cenario)).content.decode()
    sugerida = documentos.validade_sugerida(base['categoria'])
    assert sugerida is not None
    esperada = sugerida.isoformat()
    assert f'data-validade-sugerida="{esperada}"' in html
    assert 'data-pode-definir-validade="1"' in html


def test_categoria_de_documento_sem_validade_usual_traz_sugestao_vazia(admin, base, cenario, arm):
    """Negativo: sem validade usual a opção sai com sugestão vazia (não informado), nunca com uma data."""
    sem_validade = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Sem validade', validade_usual_dias=None)
    html = admin.cliente.get(_url_envio(cenario)).content.decode()
    assert f'value="{sem_validade.pk}" data-validade-sugerida=""' in html


def test_validade_travada_segue_a_categoria_de_dado_escolhida(base, cenario, cpf_novo, conceder_direto, arm, monkeypatch):
    """Quem define validade na categoria A e só sobe na categoria B: escolhida B, o servidor impõe a usual (readonly).
    Data local fixa (05/12/2026): a categoria tem 30 dias, então a sugestão é 04/01/2027. Quem não define vê a sugestão."""
    monkeypatch.setattr(timezone, 'localdate', lambda *args, **kwargs: date(2026, 12, 5))
    dado_b = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado B')
    define = _cargo(cenario, 'Define validade A', 'tecnico', ('ver', 'subir_documento', 'definir_validade_documento'))
    sobe = _cargo(cenario, 'Sobe sem definir', 'tecnico', ('ver', 'subir_documento'))
    pessoa = _entrar(cpf_novo, conceder_direto, cenario, define, cenario.x, categorias=(base['dado'],))
    conceder_direto(pessoa.pessoa, sobe, cenario.x, categorias=(dado_b,))
    url = _url_envio(cenario)
    html_get = pessoa.cliente.get(url).content.decode()
    assert 'data-pode-definir-validade="1"' in html_get
    assert 'data-pode-definir-validade=""' in html_get

    escolhida_b = pessoa.cliente.post(url, {
        'categoria_documento_id': base['categoria'].pk, 'categoria_dado_id': dado_b.pk, 'validade_em': '2027-02-01'})
    html_b = escolhida_b.content.decode()
    assert escolhida_b.status_code == 400
    assert 'value="2027-02-01"' not in html_b  # quem não define na categoria escolhida: o digitado não entra na tela
    assert 'value="2027-01-04"' in html_b  # ...e o campo mostra a sugestão da categoria (hoje + 30 dias)
    assert 'readonly' in html_b

    escolhida_a = pessoa.cliente.post(url, {
        'categoria_documento_id': base['categoria'].pk, 'categoria_dado_id': base['dado'].pk, 'validade_em': '2027-02-01'})
    html_a = escolhida_a.content.decode()
    assert 'value="2027-02-01"' in html_a  # quem define na categoria escolhida: a data digitada volta ao campo
    assert 'readonly' not in html_a


# --- Achado 7: ações de escrita só com revisão gravável --------------------------------------------------------------------


def test_acoes_de_escrita_somem_com_revisao_arquivada(admin, base, cenario, arm):
    documento = documentos.enviar_documento(
        admin.pessoa, cenario.f1, PDF, 'laudo.pdf', base['categoria'], base['dado'], revisao=base['revisao'], agora=AGORA)

    def linha():
        atual = next(d for d in documentos.listar_documentos(admin.pessoa, cenario.f1) if d.pk == documento.pk)
        permissoes = _permissoes_da_lista(admin.pessoa, cenario.f1, [atual.categoria_dado])
        return [acao['rotulo'] for acao in _acoes_da_linha(atual, permissoes)]

    assert {'Editar validade', 'Arquivar'} <= set(linha())  # controle: revisão gravável mostra as três
    RevisaoEstudo.objects.filter(pk=base['revisao'].pk).update(
        estado=ESTADO_ARQUIVADA, decidida_em=AGORA, decidida_por=admin.pessoa, justificativa='Justificativa sintética')
    assert linha() == ['Baixar', 'Eliminar']  # Baixar e Eliminar mantêm as próprias permissões


def test_contagem_de_consultas_da_lista_nao_cresce_com_os_anexos(admin, base, cenario, arm):
    """Achado 2: as ações de revisão e de permissão saem uma vez por lista. Um anexo e quatro anexos (todos numa revisão
    gravável, na mesma categoria) pedem o mesmo número de consultas à página."""
    def enviar(nome):
        documentos.enviar_documento(admin.pessoa, cenario.f1, PDF, nome, base['categoria'], base['dado'],
                                    revisao=base['revisao'], agora=AGORA)

    url = reverse('fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    enviar('um.pdf')
    with CaptureQueriesContext(connection) as com_um:
        assert admin.cliente.get(url).status_code == 200
    for indice in range(4):
        enviar(f'extra-{indice}.pdf')
    with CaptureQueriesContext(connection) as com_cinco:
        resposta = admin.cliente.get(url)
    assert resposta.status_code == 200
    html = resposta.content.decode()
    assert html.count('>Editar validade<') == 5  # os cinco anexos têm a ação
    assert '<caption class="so-leitor">Anexos</caption>' in html  # legenda da lista: escopo serve fazenda, estudo e revisão
    assert len(com_cinco) == len(com_um)


def test_revisao_em_analise_so_e_gravavel_com_ver_revisao_em_analise(admin, base, cenario, arm, cpf_novo, conceder_direto):
    """Achado 2 (negativo): a revisão em análise não entra no conjunto gravável de quem não tem `ver_revisao_em_analise`;
    quem tem entra. Revisão arquivada sai nos dois casos (`revisoes_gravaveis` só traz a vigente e a em análise)."""
    sem_analise = _cargo(cenario, 'Sobe sem ver em análise', 'tecnico', ('ver', 'subir_documento', 'baixar_documento'))
    pessoa = _entrar(cpf_novo, conceder_direto, cenario, sem_analise, cenario.x, categorias=(base['dado'],))
    assert base['revisao'].pk in documentos.revisoes_gravaveis(admin.pessoa, cenario.f1)  # controle: o administrador grava
    assert base['revisao'].pk not in documentos.revisoes_gravaveis(pessoa.pessoa, cenario.f1)


# --- Achado 8: hora da ficha no fuso local -------------------------------------------------------------------------------


def test_historico_da_ficha_mostra_a_hora_local_perto_da_virada_do_dia(admin, base, cenario, arm):
    """02h30 UTC de 06/12 é 23h30 de 05/12 em São Paulo: a ficha mostra a data local, não a do banco."""
    documento = documentos.enviar_documento(
        admin.pessoa, cenario.f1, PDF, 'laudo.pdf', base['categoria'], base['dado'], agora=AGORA)
    EventoAuditoria.objects.filter(acao='documento_enviado', alvo_id=documento.pk).update(
        hora_servidor=datetime(2026, 12, 6, 2, 30, tzinfo=fuso.utc))
    html = admin.cliente.get(_url_anexo('anexo_ficha', documento)).content.decode()
    assert '05/12/2026 23:30' in html
    assert '06/12/2026 02:30' not in html


# --- Achados 12 e 13: links e formulários de armazenamento ---------------------------------------------------------------


def test_link_para_armazenamento_da_empresa_so_quando_a_rota_aceita(plataforma_logada, cenario):
    """Empresa arquivada: a rota de cota nega, então a linha segue (nome) sem o link."""
    Empresa.objects.filter(pk=cenario.x.pk).update(arquivada_em=AGORA, arquivada_por=plataforma_logada.pessoa, arquivamento=uuid.uuid4())
    html = plataforma_logada.cliente.get(reverse('armazenamento_plataforma')).content.decode()
    link_x = reverse('empresa_armazenamento', kwargs={'empresa_id': cenario.x.pk})
    link_y = reverse('empresa_armazenamento', kwargs={'empresa_id': cenario.y.pk})
    assert f'href="{link_x}"' not in html
    assert f'href="{link_y}"' in html  # empresa não arquivada mantém o link
    assert 'Empresa X' in html  # a linha e os valores ficam


def test_formulario_de_cota_some_so_na_fazenda_arquivada(admin, cenario):
    Fazenda.objects.filter(pk=cenario.f2.pk).update(arquivada_em=AGORA, arquivada_por=admin.pessoa, arquivamento=uuid.uuid4())
    html = admin.cliente.get(reverse('empresa_armazenamento', kwargs={'empresa_id': cenario.x.pk})).content.decode()
    assert html.count('name="cota_mb"') == 1  # só a F1 (ativa) tem formulário
    assert 'Somente leitura: fazenda arquivada' in html  # a F2 mostra a linha e a cota em leitura


# --- Achado 11: erro do ajuste de cota volta com o valor enviado, só na linha da fazenda com erro --------------------------

def _valor_do_campo(html, fazenda):
    """Valor do campo `cota_<pk>` da fazenda; o campo sai com `id` antes de `value` (componentes/campo.html)."""
    casamento = re.search(rf'id="cota_{fazenda.pk}"[^>]*?value="([^"]*)"', html)
    assert casamento is not None, f'campo da fazenda {fazenda.pk} não está na página'
    return casamento.group(1)


def test_erro_de_ajuste_volta_o_valor_so_na_linha_da_fazenda_com_erro(admin, cenario):
    url_tela = reverse('empresa_armazenamento', kwargs={'empresa_id': cenario.x.pk})
    url_f1 = reverse('empresa_armazenamento_fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    assert _valor_do_campo(admin.cliente.get(url_tela).content.decode(), cenario.f1) == ''  # GET: vazio
    resposta = admin.cliente.post(url_f1, {'cota_mb': '0'})
    html = resposta.content.decode()
    assert resposta.status_code == 400
    assert _valor_do_campo(html, cenario.f1) == '0'  # o valor submetido volta na linha com erro
    assert _valor_do_campo(html, cenario.f2) == ''  # as outras linhas saem vazias


def test_erro_de_ajuste_escapa_o_valor_hostil(admin, cenario):
    url_f1 = reverse('empresa_armazenamento_fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    resposta = admin.cliente.post(url_f1, {'cota_mb': '"><script>x</script>'})
    html = resposta.content.decode()
    assert resposta.status_code == 400
    assert '<script>x</script>' not in html  # valor que não é número volta escapado, nunca como HTML
    assert '&lt;script&gt;x&lt;/script&gt;' in html


def test_erro_de_ajuste_com_campo_vazio_continua_vazio(admin, cenario):
    """Vazio é o caso válido (sem limite): nunca vira erro nem ecoa valor."""
    url_f1 = reverse('empresa_armazenamento_fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    resposta = admin.cliente.post(url_f1, {'cota_mb': ''})
    assert resposta.status_code == 302
