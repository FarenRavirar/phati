"""Map `$chave_anexos` do nginx (016 R13): só o POST das três formas de envio de documento cai na zona de limite de taxa.

Lê o texto de `nginx/taxa.conf.template` (o `map` e a zona) e de `nginx/default.conf` (a `location`), e avalia o `map` como o nginx: entradas na ordem, a primeira regex que casa vence,
senão `default`. Não sobe o nginx (o `nginx -t` real fica em `test_nginx_alvo.py`, com marcador `docker`)."""

import re
from pathlib import Path

import pytest
from django.conf import settings

NGINX = Path(settings.DIRETORIO_BASE) / 'nginx' / 'default.conf'
TAXA = Path(settings.DIRETORIO_BASE) / 'nginx' / 'taxa.conf.template'
CHAVE = '$binary_remote_addr'
ENVIO_BASE = '/empresa/1/fazenda/2/documentos'
ENVIO_ESTUDO = '/empresa/1/fazenda/2/estudo/3/documentos'
ENVIO_REVISAO = '/empresa/1/fazenda/2/estudo/3/revisao/4/documentos'


def _entradas_do_map():
    texto = TAXA.read_text(encoding='utf-8')
    bloco = re.search(r'map "\$request_method \$uri" \$chave_anexos \{(.*?)\n\}', texto, re.DOTALL)
    assert bloco, 'map $chave_anexos não encontrado no template do nginx'
    entradas = []
    for linha in bloco.group(1).splitlines():
        casada = re.match(r'\s*("[^"]*"|\S+)\s+("[^"]*"|\S+);\s*$', linha)
        if casada:
            entradas.append((casada.group(1).strip('"'), casada.group(2).strip('"')))
    assert entradas, 'map $chave_anexos sem entradas'
    return entradas


def _chave_para(metodo, uri):
    """Valor que o nginx atribui a `$chave_anexos` para `$request_method $uri`."""
    alvo = f'{metodo} {uri}'
    for padrao, valor in _entradas_do_map():
        if padrao == 'default':
            continue
        assert padrao.startswith('~'), padrao
        if re.search(padrao[1:], alvo):
            return valor
    return next(valor for padrao, valor in _entradas_do_map() if padrao == 'default')


@pytest.mark.parametrize('uri', [ENVIO_BASE, ENVIO_ESTUDO, ENVIO_REVISAO])
def test_post_nas_tres_formas_de_envio_seleciona_a_chave(uri):
    assert _chave_para('POST', uri) == CHAVE


@pytest.mark.parametrize('uri', [ENVIO_BASE, ENVIO_ESTUDO, ENVIO_REVISAO])
def test_get_nas_tres_formas_nao_entra_na_zona(uri):
    # Caso negativo: a zona conta só POST; o GET da página de envio não gasta a cota.
    assert _chave_para('GET', uri) == ''


@pytest.mark.parametrize('uri', [
    '/empresa/1/fazenda/2/documentos/x',  # sufixo: a regex é ancorada até o fim
    '/empresa/1/fazenda/2/estudo/3/revisao/4/documentos/x',
    '/empresa/1/fazenda/2',
    '/api/v1/fazendas/2/envios',  # envio de camada: outra rota, fora desta zona
    '/entrar',
])
def test_caminhos_externos_nao_entram_na_zona(uri):
    assert _chave_para('POST', uri) == ''


def test_post_sem_numero_de_empresa_ou_fazenda_nao_entra_na_zona():
    # Caso negativo: o molde exige `[0-9]+` nos ids; letras não casam e a chave fica vazia.
    assert _chave_para('POST', '/empresa/x/fazenda/2/documentos') == ''


def _bloco(texto, cabecalho):
    """Corpo do bloco que começa em `cabecalho` (até a chave de fechamento de 4 espaços, como no arquivo)."""
    casado = re.search(re.escape(cabecalho) + r'\s*\{(.*?)\n    \}', texto, re.DOTALL)
    assert casado, f'bloco não encontrado: {cabecalho}'
    return casado.group(1)


def test_envio_recusado_pelo_limite_de_taxa_usa_a_pagina_de_texto_da_r12():
    # Feliz: o `location` do envio manda o 429 para o `@taxa_anexo`, não para a página HTML das rotas públicas.
    texto = NGINX.read_text(encoding='utf-8')
    envio = _bloco(texto, 'location ~ ^/empresa/[0-9]+/fazenda/[0-9]+(/estudo/[0-9]+(/revisao/[0-9]+)?)?/documentos$')
    assert 'error_page 429 @taxa_anexo;' in envio
    assert 'error_page 429 @taxa_pagina;' not in envio
    resposta = _bloco(texto, 'location @taxa_anexo')
    assert 'return 429 \'Não foi possível concluir a operação de anexo agora. Tente de novo.\';' in resposta
    assert 'default_type "text/plain; charset=utf-8";' in resposta


def test_pagina_de_taxa_do_envio_nao_traz_url_nem_dado():
    # Negativo: o texto do 429 do envio não tem endereço nem host (sem URL da Cloudinary, sem dado do servidor).
    resposta = _bloco(NGINX.read_text(encoding='utf-8'), 'location @taxa_anexo')
    for proibido in ('http', 'www', 'cloudinary', '.com', '/anexos/'):
        assert proibido not in resposta, proibido
