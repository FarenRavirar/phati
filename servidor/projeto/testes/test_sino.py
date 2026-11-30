"""Sino do topo (spec 012, R32, Q14): convites e camadas aguardando publicação, a mesma lista do contador, sem marcar como lido."""

from datetime import timedelta

import pytest
from django.test import Client
from django.urls import reverse
from django.utils import timezone

from catalogo.models import EnvioCamada
from catalogo.pendencias import contar_pendencias, pendencias_da_pessoa
from permissao.models import Cargo, CargoPermissao, Convite
from projeto.sino import LIMITE_DE_PENDENCIAS

NENHUMA = 'Nenhuma notificação.'
HOSTIL = '<img src=x onerror=alert(1)>"'
ESCAPADO = '&lt;img src=x onerror=alert(1)&gt;&quot;'  # o que o Django emite para HOSTIL no HTML


@pytest.fixture
def publicador_da_x(conta, cenario, conceder_direto):
    """Cargo com `ver` e `publicar_camada` na empresa X inteira: vê os envios das fazendas dela."""
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Publicador do sino', base='curador')
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'publicar_camada'))
    conceder_direto(conta.pessoa, cargo, cenario.x)
    return conta.pessoa


def _envio(pessoa, fazenda, nome, horas=1):
    return EnvioCamada.objects.create(
        criado_por=pessoa, empresa=fazenda.empresa, fazenda=fazenda, arquivo_temporario=f'{nome}.bin', hash_original='0' * 64,
        expira_em=timezone.now() + timedelta(hours=horas), nome_camada=nome,
    )


# --- acesso ---


def test_sem_login_vai_para_entrar(cenario):
    resposta = Client().get(reverse('sino'))
    assert resposta.status_code == 302
    assert resposta['Location'].startswith('/entrar')


def test_post_e_recusado_com_405(cliente_logado):
    assert cliente_logado.post(reverse('sino')).status_code == 405


def test_fragmento_nao_e_pagina_inteira(cliente_logado):
    html = cliente_logado.get(reverse('sino')).content.decode()
    assert '<html' not in html
    assert 'class="ag-casca"' not in html


# --- o que aparece ---


def test_sem_convite_nem_envio_diz_nenhuma_notificacao(cliente_logado):
    html = cliente_logado.get(reverse('sino')).content.decode()
    assert NENHUMA in html
    assert 'Convites para você' not in html


def test_convite_aparece_com_cargo_empresa_e_leva_ao_inicio_sem_botao_de_resposta(cliente_logado, convite_pendente, cenario):
    html = cliente_logado.get(reverse('sino')).content.decode()
    assert 'Convites para você' in html
    assert 'Usuário em Empresa X, vale até' in html
    assert 'href="/"' in html  # responder é no Início
    assert f'/convites/{convite_pendente.pk}/aceitar' not in html  # negativo: nada de aceitar ou recusar aqui
    assert 'csrfmiddlewaretoken' not in html


def test_convite_nao_e_marcado_como_lido_pelo_sino(cliente_logado, convite_pendente):
    cliente_logado.get(reverse('sino'))
    convite_pendente.refresh_from_db()
    assert convite_pendente.aceito_em is None
    assert convite_pendente.recusado_em is None
    assert Convite.objects.filter(pk=convite_pendente.pk).exists()


def test_camada_aguardando_aparece_com_nome_fazenda_e_previa(cliente_logado, publicador_da_x, cenario):
    envio = _envio(publicador_da_x, cenario.f1, 'APP sintetica 2026')
    html = cliente_logado.get(reverse('sino')).content.decode()
    assert 'Camadas aguardando publicação' in html
    assert 'APP sintetica 2026' in html
    assert cenario.f1.nome in html
    assert f'/camadas/envio/{envio.publico_id}' in html
    assert 'Ver todas' in html
    assert reverse('camadas_pendencias') in html


def test_o_sino_mostra_a_mesma_lista_do_contador(cliente_logado, publicador_da_x, cenario):
    _envio(publicador_da_x, cenario.f1, 'Camada A')
    _envio(publicador_da_x, cenario.f2, 'Camada B')
    html = cliente_logado.get(reverse('sino')).content.decode()
    lista = pendencias_da_pessoa(publicador_da_x)
    assert contar_pendencias(publicador_da_x) == len(lista) == 2
    assert all(envio.nome_camada in html for envio in lista)


def test_envio_vencido_ou_publicado_sai_do_sino(cliente_logado, publicador_da_x, cenario):
    _envio(publicador_da_x, cenario.f1, 'Vencida', horas=-1)
    html = cliente_logado.get(reverse('sino')).content.decode()
    assert 'Vencida' not in html
    assert NENHUMA in html


def test_sem_acesso_de_publicar_nao_ve_envio_de_outra_pessoa(cliente_logado, conta, cenario, fabrica_pessoa, conceder_direto):
    _envio(fabrica_pessoa('Outra Autora'), cenario.f1, 'Camada alheia')
    html = cliente_logado.get(reverse('sino')).content.decode()
    assert 'Camada alheia' not in html  # negativo: sem `publicar_camada` na fazenda, a lista não entra
    assert NENHUMA in html


def test_limite_do_sino_corta_as_camadas_e_o_resto_fica_em_ver_todas(cliente_logado, publicador_da_x, cenario):
    for n in range(LIMITE_DE_PENDENCIAS + 2):
        _envio(publicador_da_x, cenario.f1, f'Camada {n:02d}')
    html = cliente_logado.get(reverse('sino')).content.decode()
    assert html.count('/camadas/envio/') == LIMITE_DE_PENDENCIAS
    assert 'Ver todas' in html


# --- papel `app`, com RLS: fazenda e autor são lidos dentro do contexto ---


@pytest.fixture
def camada_antes_do_app(publicador_da_x, cenario):
    """O envio é gravado como dono: depois de `como_app` a escrita passaria pela RLS (mesmo molde de test_camadas_paginas)."""
    return _envio(publicador_da_x, cenario.f1, 'Camada sob RLS')


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_sino_sob_o_papel_app_mostra_a_camada_e_a_fazenda(catalogo, cliente_logado, camada_antes_do_app, cenario, como_app):
    resposta = cliente_logado.get(reverse('sino'))
    assert resposta.status_code == 200
    html = resposta.content.decode()
    assert 'Camada sob RLS' in html
    assert cenario.f1.nome in html


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_sino_sob_o_papel_app_com_convite_mostra_o_convite(catalogo, cliente_logado, convite_pendente, como_app):
    resposta = cliente_logado.get(reverse('sino'))
    assert resposta.status_code == 200
    assert 'Usuário em Empresa X, vale até' in resposta.content.decode()


# --- dado hostil gravado no banco: nome da camada, da fazenda, do cargo e da empresa saem escapados ---


def _grupo(html, titulo):
    """Trecho do grupo `titulo`: do cabeçalho dele até o próximo cabeçalho de grupo (ou o fim). Falta o grupo: falha."""
    inicio = html.index(f'>{titulo}</h3>')
    fim = html.find('<h3 ', inicio + 1)
    return html[inicio:] if fim == -1 else html[inicio:fim]


def test_dado_hostil_gravado_no_banco_sai_escapado_no_sino(cliente_logado, publicador_da_x, cenario, convite_pendente):
    from catalogo.models import EnvioCamada
    from permissao.models import Convite
    from territorio.models import Fazenda

    # Valor hostil gravado no banco: cargo e empresa do convite (colunas-snapshot), fazenda e nome da camada.
    Convite.objects.filter(pk=convite_pendente.pk).update(empresa_nome=f'Empresa {HOSTIL}', cargo_nome=f'Cargo {HOSTIL}')
    Fazenda.objects.filter(pk=cenario.f1.pk).update(nome=f'Fazenda {HOSTIL}')
    envio = _envio(publicador_da_x, cenario.f1, 'Camada sintetica')
    EnvioCamada.objects.filter(pk=envio.pk).update(nome_camada=f'Camada {HOSTIL}')
    html = cliente_logado.get(reverse('sino')).content.decode()
    assert '<img' not in html  # o HTML cru nunca sai
    assert f'Cargo {ESCAPADO} em Empresa {ESCAPADO}, vale até' in _grupo(html, 'Convites para você')  # cargo e empresa do convite
    assert f'>Camada {ESCAPADO}</a>' in _grupo(html, 'Camadas aguardando publicação')  # nome da camada
    assert f'<span class="ag-celula-sub">Fazenda {ESCAPADO}</span>' in _grupo(html, 'Camadas aguardando publicação')  # nome da fazenda


def test_dado_hostil_gravado_no_banco_nao_vaza_sem_notificacao(cliente_logado, cenario):
    # Negativo: dado hostil gravado numa fazenda sem envio nem convite: o sino diz "Nenhuma notificação." e não mostra o dado.
    from territorio.models import Fazenda

    Fazenda.objects.filter(pk=cenario.f1.pk).update(nome=f'Fazenda {HOSTIL}')
    html = cliente_logado.get(reverse('sino')).content.decode()
    assert '<img' not in html
    assert NENHUMA in html
