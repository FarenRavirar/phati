"""Recusa de envio acima do limite antes do parse (008 R16; projeto/limite_corpo.py) e limite do nginx na rota de API."""

import importlib
import math
import re
from pathlib import Path

import pytest
from django.conf import settings
from django.http import HttpResponse
from django.test import Client, RequestFactory

from catalogo.ingestao import LIMITES_PADRAO
from identidade.models import Pessoa
from projeto import limite_corpo
from projeto.limite_corpo import FOLGA_MULTIPART, LimiteDeCorpoDoEnvio
from projeto.testes.conftest import SENHA

ROTA = '/api/v1/fazendas/1/envios'
ACIMA = LIMITES_PADRAO.tamanho_bytes + FOLGA_MULTIPART + 1


def _passa(requisicao):
    return LimiteDeCorpoDoEnvio(lambda _: HttpResponse('ok'))(requisicao)


def test_content_length_acima_do_limite_e_recusado_com_413_antes_do_parse():
    # O corpo é pequeno: a recusa vem do cabeçalho, sem ler nem parsear o multipart. Sem sessão: nem chega à autenticação.
    resposta = Client().post(ROTA, data=b'x', content_type='multipart/form-data; boundary=x', CONTENT_LENGTH=str(ACIMA))
    assert resposta.status_code == 413
    assert resposta.json()['detalhe'] == 'recusado'
    assert resposta.json()['erros'] == ['arquivo acima do limite de tamanho']


def test_corpo_normal_passa_o_middleware_e_chega_a_autenticacao():
    resposta = Client().post(ROTA, data=b'x', content_type='multipart/form-data; boundary=x', CONTENT_LENGTH='10')
    assert resposta.status_code == 401  # passou pelo middleware e parou na autenticação, como deve


def test_limite_exato_passa_e_um_byte_acima_e_recusado():
    no_limite = RequestFactory().post(ROTA, data=b'', content_type='application/octet-stream')
    no_limite.META['CONTENT_LENGTH'] = str(LIMITES_PADRAO.tamanho_bytes + FOLGA_MULTIPART)
    assert _passa(no_limite).content == b'ok'
    acima = RequestFactory().post(ROTA, data=b'', content_type='application/octet-stream')
    acima.META['CONTENT_LENGTH'] = str(LIMITES_PADRAO.tamanho_bytes + FOLGA_MULTIPART + 1)
    assert _passa(acima).status_code == 413


def test_sem_content_length_ou_com_valor_invalido_segue_para_o_django():
    sem = RequestFactory().post(ROTA, data=b'', content_type='application/octet-stream')
    sem.META.pop('CONTENT_LENGTH', None)
    assert _passa(sem).content == b'ok'
    invalido = RequestFactory().post(ROTA, data=b'', content_type='application/octet-stream')
    invalido.META['CONTENT_LENGTH'] = 'nao-e-numero'
    assert _passa(invalido).content == b'ok'


def test_outras_rotas_e_metodos_nao_sao_afetados():
    grande = RequestFactory().get('/api/v1/fazendas/1/envios')
    grande.META['CONTENT_LENGTH'] = str(ACIMA)
    assert _passa(grande).content == b'ok'
    outra = RequestFactory().post('/api/v1/envios/x/publicar', data=b'', content_type='application/octet-stream')
    outra.META['CONTENT_LENGTH'] = str(ACIMA)
    assert _passa(outra).content == b'ok'


ROTAS_DE_DOCUMENTO = (
    '/empresa/1/fazenda/2/documentos',
    '/empresa/1/fazenda/2/estudo/3/documentos',
    '/empresa/1/fazenda/2/estudo/3/revisao/4/documentos',
)


def _acima_do_documento():
    return settings.ANEXO_TAMANHO_MAXIMO_BYTES + FOLGA_MULTIPART + 1


def test_rota_de_documento_acima_do_teto_e_413_antes_do_parse(settings):
    # O corpo é pequeno: a recusa vem do Content-Length, sem ler nem parsear o multipart (016 R13, A13).
    for rota in ROTAS_DE_DOCUMENTO:
        resposta = Client().post(rota, data=b'x', content_type='multipart/form-data; boundary=x',
                                 CONTENT_LENGTH=str(_acima_do_documento()))
        assert (rota, resposta.status_code) == (rota, 413)
        assert 'limite de anexo' in resposta.content.decode()


def test_rota_de_documento_no_teto_passa_o_middleware(settings):
    # Exatamente `ANEXO_TAMANHO_MAXIMO_BYTES + FOLGA_MULTIPART` passa: o arquivo em si é conferido na rota/serviço.
    for rota in ROTAS_DE_DOCUMENTO:
        requisicao = RequestFactory().post(rota, data=b'', content_type='application/octet-stream')
        requisicao.META['CONTENT_LENGTH'] = str(settings.ANEXO_TAMANHO_MAXIMO_BYTES + FOLGA_MULTIPART)
        assert _passa(requisicao).content == b'ok'


def test_sem_content_length_na_rota_de_documento_e_recusado_com_411():
    # Sem o cabeçalho, o corpo não tem teto antes do parse: a rota de documento recusa (016 R13).
    for rota in ROTAS_DE_DOCUMENTO:
        requisicao = RequestFactory().post(rota, data=b'', content_type='application/octet-stream')
        requisicao.META.pop('CONTENT_LENGTH', None)
        resposta = _passa(requisicao)
        assert (rota, resposta.status_code) == (rota, 411)


def test_content_length_invalido_na_rota_de_documento_e_recusado():
    for rota in ROTAS_DE_DOCUMENTO:
        requisicao = RequestFactory().post(rota, data=b'', content_type='application/octet-stream')
        requisicao.META['CONTENT_LENGTH'] = 'nao-e-numero'
        assert _passa(requisicao).status_code == 411


def test_get_da_rota_de_documento_nao_e_afetado():
    grande = RequestFactory().get('/empresa/1/fazenda/2/documentos')
    grande.META['CONTENT_LENGTH'] = str(_acima_do_documento())
    assert _passa(grande).content == b'ok'


def test_o_teto_do_documento_vem_da_configuracao_nos_dois_sentidos(settings):
    # O app é a autoridade: com a variável menor, o que passava no padrão é recusado; com a variável maior, um corpo
    # acima do padrão antigo passa pelo app (o nginx é que precisa ser atualizado junto).
    abaixo = RequestFactory().post(ROTAS_DE_DOCUMENTO[0], data=b'', content_type='application/octet-stream')
    abaixo.META['CONTENT_LENGTH'] = str(settings.ANEXO_TAMANHO_MAXIMO_BYTES + FOLGA_MULTIPART)
    assert _passa(abaixo).content == b'ok'
    settings.ANEXO_TAMANHO_MAXIMO_BYTES = 1000
    assert _passa(abaixo).status_code == 413
    settings.ANEXO_TAMANHO_MAXIMO_BYTES = 20_000_000
    acima_do_padrao = RequestFactory().post(ROTAS_DE_DOCUMENTO[0], data=b'', content_type='application/octet-stream')
    acima_do_padrao.META['CONTENT_LENGTH'] = str(15_000_000)
    assert _passa(acima_do_padrao).content == b'ok'


def test_teto_da_rota_de_documento_acompanha_a_folga_da_configuracao(settings):
    """A folga vem de `ANEXO_FOLGA_MULTIPART_BYTES`, não de literal: com outra folga, o teto muda junto. O módulo lê a folga
    na importação, então é recarregado com a configuração de teste e de novo ao sair (sem vazar para os outros testes)."""
    folga_padrao = settings.ANEXO_FOLGA_MULTIPART_BYTES
    try:
        settings.ANEXO_FOLGA_MULTIPART_BYTES = 1000
        modulo = importlib.reload(limite_corpo)
        passa = modulo.LimiteDeCorpoDoEnvio(lambda _: HttpResponse('ok'))
        teto = settings.ANEXO_TAMANHO_MAXIMO_BYTES + 1000
        no_teto = RequestFactory().post(ROTAS_DE_DOCUMENTO[0], data=b'', content_type='application/octet-stream')
        no_teto.META['CONTENT_LENGTH'] = str(teto)
        assert passa(no_teto).content == b'ok'
        acima = RequestFactory().post(ROTAS_DE_DOCUMENTO[0], data=b'', content_type='application/octet-stream')
        acima.META['CONTENT_LENGTH'] = str(teto + 1)
        assert passa(acima).status_code == 413  # com a folga literal de 64 KB, este corpo passaria
    finally:
        settings.ANEXO_FOLGA_MULTIPART_BYTES = folga_padrao
        importlib.reload(limite_corpo)


def _bloco_da_location_documento():
    texto = (Path(settings.DIRETORIO_BASE) / 'nginx' / 'default.conf').read_text(encoding='utf-8')
    bloco = re.search(r'location ~ \^/empresa/.*?/documentos\$\s*\{(.*?)\n    \}', texto, re.DOTALL)
    assert bloco, 'location do envio de documento não encontrada'
    return bloco.group(1)


def test_nginx_tem_location_propria_para_o_envio_de_documento():
    bloco = _bloco_da_location_documento()
    assert 'limit_req zone=anexos' in bloco
    tamanho = re.search(r'client_max_body_size\s+(\d+)m;', bloco)
    assert tamanho, 'client_max_body_size não definido na location de documento'
    limite_mb = int(tamanho.group(1))
    assert limite_mb >= math.ceil((settings.ANEXO_TAMANHO_MAXIMO_BYTES + FOLGA_MULTIPART) / (1024 * 1024))
    # `limit_req_zone ... zone=anexos` está fora da location, no template da taxa (renderizado para `gerado/taxa.conf`).
    texto = (Path(settings.DIRETORIO_BASE) / 'nginx' / 'taxa.conf.template').read_text(encoding='utf-8')
    assert re.search(r'limit_req_zone \$chave_anexos zone=anexos:1m rate=\$\{PHATI_ANEXO_TAXA_POR_SEGUNDO\}r/s;', texto)
    # Caso negativo: o default.conf não declara a zona (só a usa) e inclui o `taxa.conf` que o envsubst renderiza.
    default = (Path(settings.DIRETORIO_BASE) / 'nginx' / 'default.conf').read_text(encoding='utf-8')
    assert 'limit_req_zone' not in default.replace('limit_req_zone $chave_rotas_publicas', '')
    assert 'include /etc/nginx/gerado/taxa.conf;' in default


def test_nginx_nao_cobre_o_teto_do_app_quando_a_variavel_sobe(settings):
    # O nginx é fixo no padrão; subir `PHATI_ANEXO_TAMANHO_MAXIMO_BYTES` exige atualizar a `location` junto (A13). Este
    # teste mede o descompasso para o teste acima não passar por acaso.
    settings.ANEXO_TAMANHO_MAXIMO_BYTES = 20_000_000
    tamanho = re.search(r'client_max_body_size\s+(\d+)m;', _bloco_da_location_documento())
    assert tamanho, 'client_max_body_size não definido na location de documento'
    limite_nginx = int(tamanho.group(1)) * 1024 * 1024
    assert limite_nginx < settings.ANEXO_TAMANHO_MAXIMO_BYTES + FOLGA_MULTIPART


def test_nginx_aceita_na_rota_de_api_o_tamanho_do_envio_mais_a_folga():
    # Sem `client_max_body_size` o padrão do nginx é 1 MB e recusa o envio antes do app.
    texto = (Path(settings.DIRETORIO_BASE) / 'nginx' / 'default.conf').read_text(encoding='utf-8')
    bloco = re.search(r'location /api/ \{(.*?)\n    \}', texto, re.DOTALL)
    assert bloco, 'bloco location /api/ não encontrado'
    tamanho = re.search(r'client_max_body_size\s+(\d+)m;', bloco.group(1))
    assert tamanho, 'client_max_body_size não definido no bloco /api/'
    limite_mb = int(tamanho.group(1))
    assert limite_mb >= math.ceil((LIMITES_PADRAO.tamanho_bytes + FOLGA_MULTIPART) / (1024 * 1024))


def _nginx_cobre_o_padrao_do_app():
    """`client_max_body_size` da location de documento, em bytes, contra o teto do app (barreira; 016 R13)."""
    tamanho = re.search(r'client_max_body_size\s+(\d+)m;', _bloco_da_location_documento())
    assert tamanho, 'client_max_body_size não definido na location de documento'
    return int(tamanho.group(1)) * 1024 * 1024 >= settings.ANEXO_TAMANHO_MAXIMO_BYTES + FOLGA_MULTIPART


def test_barreira_nginx_cobre_o_padrao_do_app_em_bytes(settings):
    # Se o padrão do app subir sem o nginx acompanhar, esta barreira falha antes do deploy.
    assert _nginx_cobre_o_padrao_do_app()


def test_barreira_pega_o_padrao_que_sobe_sem_o_nginx(settings):
    settings.ANEXO_TAMANHO_MAXIMO_BYTES = 20_000_000  # padrão subiu, nginx fica em 11m: a barreira tem de recusar
    assert not _nginx_cobre_o_padrao_do_app()


def _logar(cpf_novo, concedido=None):
    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Pessoa sintética', email='fulana@exemplo.test', cpf=cpf)
    pessoa.set_password(SENHA)
    pessoa.save()
    if concedido is not None:
        concedido(pessoa)
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    return cliente


@pytest.fixture
def sem_permissao(cenario, cpf_novo):
    """Logada, sem cargo nem concessão: não tem `subir_documento` em lugar nenhum."""
    return _logar(cpf_novo)


@pytest.fixture
def autorizado(cenario, cpf_novo, conceder_direto):
    """Logada como administradora da empresa X: tem `subir_documento`."""
    return _logar(cpf_novo, lambda pessoa: conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x))


def test_sem_permissao_acima_do_teto_recebe_413_igual_ao_autorizado(sem_permissao, autorizado, settings):
    # Precedência (016): o middleware roda antes da autorização; a recusa de tamanho não depende de permissão.
    for cliente in (sem_permissao, autorizado):
        for rota in ROTAS_DE_DOCUMENTO:
            resposta = cliente.post(rota, data=b'x', content_type='multipart/form-data; boundary=x',
                                    CONTENT_LENGTH=str(_acima_do_documento()))
            assert (rota, resposta.status_code) == (rota, 413)


def test_sem_permissao_sem_content_length_recebe_411_igual_ao_autorizado(sem_permissao, autorizado):
    # `data` vazio não grava `Content-Length` no cliente de teste: a requisição chega sem o cabeçalho.
    for cliente in (sem_permissao, autorizado):
        for rota in ROTAS_DE_DOCUMENTO:
            resposta = cliente.post(rota, data=b'', content_type='application/octet-stream')
            assert (rota, resposta.status_code) == (rota, 411)
