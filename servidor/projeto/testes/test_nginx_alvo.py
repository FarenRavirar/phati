"""Troca de pilha no nginx (spec 009, R2, A1): destino em `alvo.conf`, resolvido em tempo de requisição.

Os testes de texto não sobem nada. `test_nginx_t_*` roda a imagem com o diretório `nginx/` montado em `conf.d` (o envsubst oficial
renderiza `taxa.conf.template` em `gerado/` ao subir) e roda `nginx -t` num contêiner descartável (`--rm`, nome com prefixo `phati009h-`). Precisa do
daemon Docker e da imagem local: marcador `docker`, deselecionável com `-m "not docker"`.
"""

import re
import shutil
import subprocess
import uuid
from pathlib import Path

import pytest
from django.conf import settings

RAIZ = Path(settings.DIRETORIO_BASE)
NGINX = RAIZ / 'nginx'
TEMPLATE = NGINX / 'default.conf'


def _imagem_nginx(texto):
    # Única fonte: a linha `image:` do nginx em compose.yaml. Zero ou duas linhas é erro, não chute.
    casadas = re.findall(r'^\s*image:\s*(nginx:\S+)\s*$', texto, re.MULTILINE)
    assert len(casadas) == 1, casadas
    return casadas[0]


IMAGEM_NGINX = _imagem_nginx((RAIZ / 'compose.yaml').read_text(encoding='utf-8'))


def _ativas(caminho):
    return [linha.strip() for linha in caminho.read_text(encoding='utf-8').splitlines() if not linha.strip().startswith('#')]


def _sets(caminho):
    return {m.group(1): m.group(2) for m in (re.match(r'set \$(\w+) (\S+);', linha) for linha in _ativas(caminho)) if m}


def test_default_conf_resolve_o_destino_pelo_docker_com_ttl_curto():
    ativas = _ativas(TEMPLATE)
    assert 'resolver 127.0.0.11 valid=1s;' in ativas


def test_default_conf_inclui_o_alvo_no_server_e_nao_tem_app_fixo():
    ativas = _ativas(TEMPLATE)
    assert 'include /etc/nginx/alvo/alvo.conf;' in ativas
    # Três destinos: `/api/`, `/` e a `location` do envio de documento (016 R13); todos resolvem `$alvo`.
    assert ativas.count('proxy_pass http://$alvo:8000;') == 3
    assert not any('proxy_pass http://app:' in linha for linha in ativas)


def test_static_le_a_pilha_do_alvo_e_nao_o_volume_unico():
    ativas = _ativas(TEMPLATE)
    assert 'alias /estaticos_$pilha/;' in ativas
    assert not any(linha == 'alias /estaticos/;' for linha in ativas)


def test_mime_mjs_continua_no_location_de_estaticos():
    # O comentário original sobre `.mjs` (PR #35) segue: o `types` acrescenta `mjs` à tabela do `mime.types`.
    ativas = _ativas(TEMPLATE)
    assert 'include mime.types;' in ativas
    assert 'types { text/javascript mjs; }' in ativas


def test_alvo_conf_define_o_serviço_e_a_pilha_coerentes():
    sets = _sets(NGINX / 'alvo' / 'alvo.conf')
    assert set(sets) == {'alvo', 'pilha'}
    assert sets['alvo'] == f"app_{sets['pilha']}"  # caso negativo: `app_verde` com `pilha azul` trocaria app e estáticos separados
    assert sets == {'alvo': 'app_azul', 'pilha': 'azul'}


def test_imagem_nginx_vem_do_compose_fixada_por_digest():
    assert IMAGEM_NGINX.startswith('nginx:1.31-alpine@sha256:')


def test_imagem_nginx_recusa_zero_ou_duas_linhas_de_imagem():
    # Caso negativo: sem linha de nginx, ou com duas, a referência não pode ser escolhida em silêncio.
    with pytest.raises(AssertionError):
        _imagem_nginx('services:\n  app:\n    image: python:3.12\n')
    with pytest.raises(AssertionError):
        _imagem_nginx('    image: nginx:1.31-alpine\n    image: nginx:1.30\n')


def test_compose_nginx_renderiza_so_as_variaveis_do_app_com_padrao_2():
    # 016 R3: o envsubst só troca `PHATI_ANEXO_*`; sem o `:-2` do compose, variável ausente ou vazia quebra o `nginx -t`.
    compose = (RAIZ / 'compose.yaml').read_text(encoding='utf-8')
    assert 'NGINX_ENVSUBST_FILTER: ^PHATI_ANEXO_' in compose
    assert 'NGINX_ENVSUBST_TEMPLATE_DIR: /etc/nginx/conf.d' in compose
    assert 'NGINX_ENVSUBST_OUTPUT_DIR: /etc/nginx/gerado' in compose
    assert 'PHATI_ANEXO_TAXA_POR_SEGUNDO: ${PHATI_ANEXO_TAXA_POR_SEGUNDO:-2}' in compose
    # Caso negativo: o padrão em texto puro (sem `:-`) não existe no compose.
    assert 'PHATI_ANEXO_TAXA_POR_SEGUNDO: ${PHATI_ANEXO_TAXA_POR_SEGUNDO}' not in compose


def _nginx_t(alvo, taxa):
    if shutil.which('docker') is None:
        raise AssertionError('docker ausente no PATH: rode com -m "not docker" se não houver daemon')
    nome = f'phati009h-nginx-{uuid.uuid4().hex[:8]}'
    comando = [
        'docker', 'run', '--rm', '--pull', 'never', '--name', nome,
        '--mount', f'type=bind,source={NGINX.as_posix()},target=/etc/nginx/conf.d,readonly',
        '--mount', f'type=bind,source={alvo.as_posix()},target=/etc/nginx/alvo,readonly',
        '--mount', 'type=tmpfs,target=/etc/nginx/gerado',
        '-e', 'NGINX_ENVSUBST_TEMPLATE_DIR=/etc/nginx/conf.d',
        '-e', 'NGINX_ENVSUBST_OUTPUT_DIR=/etc/nginx/gerado',
        '-e', 'NGINX_ENVSUBST_FILTER=^PHATI_ANEXO_',
    ]
    if taxa is not None:
        comando += ['-e', f'PHATI_ANEXO_TAXA_POR_SEGUNDO={taxa}']
    comando += [IMAGEM_NGINX, 'nginx', '-t']
    rodado = subprocess.run(comando, capture_output=True, text=True, encoding='utf-8', check=False, timeout=120)
    return rodado.returncode, rodado.stderr


@pytest.mark.docker
def test_nginx_t_aceita_a_config_com_o_alvo_montado_como_diretorio():
    # O template renderizado (taxa 2, padrão do compose) e o `alvo/` montado: o `nginx -t` passa.
    rc, erro = _nginx_t(NGINX / 'alvo', '2')
    assert rc == 0, erro
    assert 'syntax is ok' in erro
    assert 'test is successful' in erro


@pytest.mark.docker
def test_nginx_t_recusa_a_config_quando_o_alvo_nao_existe(tmp_path):
    # Caso negativo: sem `alvo.conf` o `include` falha, e o reload não aceitaria o destino quebrado.
    rc, erro = _nginx_t(tmp_path, '2')
    assert rc != 0
    assert 'alvo.conf' in erro


@pytest.mark.docker
@pytest.mark.parametrize('taxa', ['abc', '0', '-1', '2.5', ''])
def test_nginx_t_recusa_taxa_invalida_na_variavel(taxa):
    # Caso negativo (medido em 2026-12-07): `invalid rate` e o nginx não sobe. O deploy valida antes, no descartável.
    rc, erro = _nginx_t(NGINX / 'alvo', taxa)
    assert rc != 0
    assert 'invalid rate' in erro


@pytest.mark.docker
def test_nginx_t_sem_a_variavel_reprova_porque_a_imagem_nao_tem_padrao():
    # Caso negativo: a imagem não define o padrão; o `:-2` fica no compose. Sem ele, o envsubst deixa `${...}` e o nginx reprova.
    rc, erro = _nginx_t(NGINX / 'alvo', None)
    assert rc != 0
    assert 'PHATI_ANEXO_TAXA_POR_SEGUNDO' in erro
