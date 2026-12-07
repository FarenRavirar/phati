"""Tela de armazenamento da empresa (016 R24, R25; telas §9; T6.4). Caso feliz, infeliz e as mutações da cota.

Dado sintético; o armazenamento é o falso em memória de `catalogo/testes/suporte_anexos.py`. Quem vê a tela é o Administrador da
empresa inteira (ou da plataforma); os demais recebem 404 por URL direta, sem texto que revele a empresa."""

import re
import uuid
from types import SimpleNamespace

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client
from django.urls import reverse
from django.utils import timezone

from catalogo import documentos
from catalogo.models import CategoriaDocumento, CotaArmazenamento, Documento
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
from identidade.models import Pessoa
from permissao.models import CategoriaDado
from projeto.documentos_paginas import _mb_texto
from projeto.testes.conftest import SENHA

pytestmark = pytest.mark.django_db

PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40
PDF_GRANDE = b'%PDF-1.4\n% sintetico ' + b'x' * 1_000_000  # acima de 1 MB: a cota de 1 MB fica abaixo do uso
MB = 1_000_000
CAMPO_COTA = re.compile(r'name="cota_mb"[^>]*value="[0-9]')  # campo de ajuste com valor pré-preenchido (proibido)


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def categorias(cenario):
    return SimpleNamespace(documento=CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=30),
                           dado=CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético'))


def _entrar(cpf_novo, conceder_direto, cargo, escopo, **campos):
    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Pessoa sintética', email='fulana@exemplo.test', cpf=cpf)
    pessoa.set_password(SENHA)
    pessoa.save()
    conceder_direto(pessoa, cargo, escopo, **campos)
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    return SimpleNamespace(pessoa=pessoa, cliente=cliente)


@pytest.fixture
def admin(cenario, cpf_novo, conceder_direto):
    """Administrador da empresa inteira de X: é quem ajusta a cota."""
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.x)


@pytest.fixture
def admin_so_fazenda(cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.f1)


@pytest.fixture
def curador_f1(cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['curador'], cenario.f1)


@pytest.fixture
def admin_de_y(cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_y['administrador'], cenario.y)


def _url_tela(cenario):
    return reverse('empresa_armazenamento', kwargs={'empresa_id': cenario.x.pk})


def _url_ajuste(cenario, fazenda):
    return reverse('empresa_armazenamento_fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': fazenda.pk})


def _enviar(cliente, cenario, categorias, dados=PDF):
    url = reverse('documentos_fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    return cliente.post(url, {'arquivo': SimpleUploadedFile('laudo.pdf', dados),
                              'categoria_documento_id': categorias.documento.pk, 'categoria_dado_id': categorias.dado.pk})


def _conteudo(resposta):
    """Só o `<main>` da página: a casca repete nomes e menus fora dele, e os scripts da casca vêm depois do `</main>`."""
    return resposta.content.decode().split('<main')[1].split('</main>')[0]


# --- Caso feliz: uso medido, cota, ajuste e aviso na casca --------------------------------------------------------------


def test_tela_mostra_uso_medido_por_fazenda_e_sem_limite_sem_cota(cenario, admin, categorias, arm):
    assert _enviar(admin.cliente, cenario, categorias).status_code == 302
    resposta = admin.cliente.get(_url_tela(cenario))
    assert resposta.status_code == 200
    uso = {linha['fazenda'].nome: linha['uso_bytes'] for linha in resposta.context['linhas']}
    assert uso == {'F1': len(PDF), 'F2': 0}  # uso medido na F1 e zero real na F2, nunca um zero por padrão
    html = _conteudo(resposta)
    assert 'Sem limite' in html
    assert 'Sem cota definida: uso atual 0 MB' in html  # F2 sem cota e sem uso


def test_ajuste_define_a_cota_e_mostra_o_aviso_de_sucesso_na_casca(cenario, admin):
    resposta = admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': '2'})
    assert resposta.status_code == 302
    assert 'feito=cota_atualizada' in resposta['Location']
    assert CotaArmazenamento.objects.get(fazenda=cenario.f1).cota_bytes == 2 * MB
    html = _conteudo(admin.cliente.get(resposta['Location']))
    assert 'Cota de armazenamento atualizada.' in html
    assert 'Dentro da cota' in html


def test_campo_vazio_limpa_a_cota_e_volta_a_sem_limite(cenario, admin):
    admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': '2'})
    assert admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': ''}).status_code == 302
    assert CotaArmazenamento.objects.get(fazenda=cenario.f1).cota_bytes is None
    assert 'Sem cota definida: uso atual 0 MB' in _conteudo(admin.cliente.get(_url_tela(cenario)))


def test_cota_abaixo_do_uso_mostra_o_texto_de_r25_e_nao_apaga_o_documento(cenario, admin, categorias, arm):
    documento = _enviar(admin.cliente, cenario, categorias, dados=PDF_GRANDE)
    assert documento.status_code == 302
    assert admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': '1'}).status_code == 302
    html = _conteudo(admin.cliente.get(_url_tela(cenario)))
    # Uso de 1.000.021 bytes sai com 6 casas decimais (`_mb_texto`, 016 T7.1): "1,000021 MB".
    assert ('Cota (1 MB) abaixo do uso atual (1,000021 MB). Nada foi apagado; '
            'novos envios ficam bloqueados até o uso caber ou a cota subir.') in html
    assert Documento.objects.get().estado == 'ativo'  # reduzir a cota não apaga nada


def test_cota_igual_ao_uso_mostra_no_limite_e_bloqueia_o_envio(cenario, admin, categorias, arm):
    _enviar(admin.cliente, cenario, categorias)
    documentos.ajustar_cota(admin.pessoa, cenario.f1, Documento.objects.get().tamanho_bytes)  # cota igual ao uso
    html = _conteudo(admin.cliente.get(_url_tela(cenario)))
    # Uso igual à cota não é "excedida" (R25 reserva essa frase para o 409): é "no limite", com o envio bloqueado (telas §9).
    assert 'No limite (uso' in html
    assert 'Novos envios que excedam a cota são bloqueados.' in html
    assert 'Cota de armazenamento da fazenda excedida' not in html
    assert _enviar(admin.cliente, cenario, categorias).status_code == 409
    assert Documento.objects.count() == 1


def test_tela_diz_que_download_segue_permitido_com_envio_bloqueado(cenario, admin, arm):
    html = _conteudo(admin.cliente.get(_url_tela(cenario)))
    assert 'Download continua permitido mesmo quando o envio está bloqueado.' in html


def test_formulario_de_ajuste_marca_o_botao_para_salvando_e_carrega_o_js(cenario, admin):
    html = admin.cliente.get(_url_tela(cenario)).content.decode()
    assert 'data-ocupar-botao' in html
    assert 'data-mensagem-botao="Salvando…"' in html  # o JS troca o texto só com JS; sem JS o POST segue (telas §9)
    assert "projeto/anexos.js" in html


def test_envio_bloqueado_e_download_permitido_com_cota_abaixo_do_uso(cenario, admin, categorias, arm):
    assert _enviar(admin.cliente, cenario, categorias, dados=PDF_GRANDE).status_code == 302
    documento = Documento.objects.get()
    admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': '1'})
    assert _enviar(admin.cliente, cenario, categorias).status_code == 409  # envio bloqueado
    assert Documento.objects.count() == 1
    url = reverse('anexo_baixar', kwargs={'publico_id': documento.publico_id})
    assert admin.cliente.get(url).status_code == 302  # download segue, a cota não é consultada (R25)


def test_formulario_de_ajuste_tem_csrf_e_nao_pre_preenche_a_cota(cenario, admin):
    html = admin.cliente.get(_url_tela(cenario)).content.decode()
    assert 'name="csrfmiddlewaretoken"' in html
    assert 'name="cota_mb"' in html
    assert not CAMPO_COTA.search(html)  # sem valor padrão: campo vazio = sem limite (R24)


def test_tela_sem_style_inline_nem_script_no_conteudo(cenario, admin):
    conteudo = _conteudo(admin.cliente.get(_url_tela(cenario)))
    assert 'style=' not in conteudo
    assert '<script' not in conteudo


def test_mais_acoes_da_ficha_da_fazenda_leva_ao_armazenamento_so_com_a_acao(cenario, admin, curador_f1):
    url_ficha = reverse('fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    assert _url_tela(cenario) in admin.cliente.get(url_ficha).content.decode()
    assert _url_tela(cenario) not in curador_f1.cliente.get(url_ficha).content.decode()


@pytest.fixture
def usuario_f1(cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['usuario'], cenario.f1)


def test_mais_acoes_leva_as_categorias_so_com_a_acao_na_empresa(cenario, admin, curador_f1, usuario_f1):
    # telas §8 e R21: a ação vale em qualquer escopo da empresa, então o Curador de uma fazenda vê o link e a tela.
    url_categorias = reverse('documentos_categorias', kwargs={'empresa_id': cenario.x.pk})
    url_ficha = reverse('fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    url_lista = reverse('empresa', kwargs={'empresa_id': cenario.x.pk})
    for pessoa in (admin, curador_f1):
        assert url_categorias in pessoa.cliente.get(url_ficha).content.decode()
        assert url_categorias in pessoa.cliente.get(url_lista).content.decode()
    assert curador_f1.cliente.get(url_categorias).status_code == 200
    # Usuário sem a ação: a ficha e a lista seguem abertas, sem o link, e a tela responde 404 por URL direta.
    assert usuario_f1.cliente.get(url_ficha).status_code == 200
    assert usuario_f1.cliente.get(url_lista).status_code == 200
    assert url_categorias not in usuario_f1.cliente.get(url_ficha).content.decode()
    assert url_categorias not in usuario_f1.cliente.get(url_lista).content.decode()
    assert usuario_f1.cliente.get(url_categorias).status_code == 404


# --- Caminho infeliz: valor inválido, 404 por URL direta e escopo arquivado ------------------------------------------------


@pytest.mark.parametrize('valor', ['0', '-1', '1.5', 'abc', '١'])
def test_valor_invalido_mostra_o_erro_no_campo_na_casca_e_nao_grava(cenario, admin, valor):
    resposta = admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': valor})
    assert resposta.status_code == 400
    html = _conteudo(resposta)
    assert 'Informe um inteiro positivo em MB, ou deixe vazio para sem limite.' in html
    assert 'ag-erro-texto' in html  # erro no campo, não texto puro
    assert not CotaArmazenamento.objects.exists()


# R24: o teto do campo é o que cabe em BigInteger, em bytes (`cota_bytes`): acima dele, recusa com a mensagem da tela;
# no teto, aceita. Sem o teto, o valor vai ao banco e estoura (ou vira 500).
MB_MAXIMO = 9_223_372_036_854  # = 9223372036854775807 // 1_000_000, o `_COTA_MB_MAXIMA` de documentos_paginas.py


def test_valor_acima_do_limite_do_campo_e_recusado_e_nao_grava(cenario, admin):
    assert admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': '2'}).status_code == 302  # cota anterior: 2 MB
    resposta = admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': str(MB_MAXIMO + 1)})
    assert resposta.status_code == 400
    html = _conteudo(resposta)
    assert 'Informe um inteiro positivo em MB, ou deixe vazio para sem limite.' in html
    assert 'ag-erro-texto' in html
    assert f'value="{MB_MAXIMO + 1}"' in html  # o valor enviado volta no campo, na linha da F1
    assert CotaArmazenamento.objects.get(fazenda=cenario.f1).cota_bytes == 2 * MB  # nada gravado: a cota anterior segue
    assert 'Dentro da cota' in _conteudo(admin.cliente.get(_url_tela(cenario)))  # a tela segue com a cota anterior


def test_limite_exato_do_campo_e_aceito(cenario, admin):
    resposta = admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': str(MB_MAXIMO)})
    assert resposta.status_code == 302
    assert CotaArmazenamento.objects.get(fazenda=cenario.f1).cota_bytes == MB_MAXIMO * MB


def test_valor_invalido_so_some_na_linha_da_fazenda_recusada(cenario, admin):
    resposta = admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': '0'})
    erros = [linha['fazenda'].nome for linha in resposta.context['linhas'] if linha['erro']]
    assert erros == ['F1']  # a F2 não recebe o erro da F1


@pytest.mark.parametrize('pessoa_nome', ['curador_f1', 'admin_so_fazenda', 'admin_de_y'])
def test_tela_e_ajuste_negados_sem_a_acao_ou_de_outra_empresa_sao_404(cenario, request, pessoa_nome):
    pessoa = request.getfixturevalue(pessoa_nome)
    assert pessoa.cliente.get(_url_tela(cenario)).status_code == 404
    assert pessoa.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': '1'}).status_code == 404
    assert not CotaArmazenamento.objects.exists()


def test_ajuste_de_fazenda_de_outra_empresa_pela_url_da_x_e_404(cenario, admin):
    # A fazenda Y chega pela URL da empresa X: `fazenda_com_acao` filtra pela empresa da URL, então sai 404.
    assert admin.cliente.post(_url_ajuste(cenario, cenario.fy), {'cota_mb': '1'}).status_code == 404
    assert not CotaArmazenamento.objects.exists()


def test_fazenda_arquivada_nao_recebe_ajuste_e_404(cenario, admin):
    cenario.f1.arquivada_em = timezone.now()
    cenario.f1.arquivada_por = admin.pessoa
    cenario.f1.arquivamento = uuid.uuid4()
    cenario.f1.save(update_fields=['arquivada_em', 'arquivada_por', 'arquivamento'])
    assert admin.cliente.post(_url_ajuste(cenario, cenario.f1), {'cota_mb': '1'}).status_code == 404
    assert not CotaArmazenamento.objects.exists()


# Regressão (016 T7.1): uso ou cota em bytes que não chegam a 1 MB liam "0 MB" no aviso, como se fossem zero.
# Medido no navegador: a cota de 1 byte da A3 saía "Cota (0 MB) abaixo do uso atual (0 MB)".
@pytest.mark.parametrize(('bytes_', 'texto'), [
    (0, '0'),
    (1, '0,000001'),
    (2048, '0,002048'),
    (1_000_000, '1'),
    (1_500_000, '1,5'),
])
def test_mb_texto_le_mb_exato_e_nao_arredonda_para_zero(bytes_, texto):
    assert _mb_texto(bytes_) == texto


def test_mb_texto_ausente_nao_vira_zero():
    assert _mb_texto(None) is None
