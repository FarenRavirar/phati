import re
from pathlib import Path

from django.conf import settings

RAIZ = Path(settings.DIRETORIO_BASE)
COMPOSE = (RAIZ / 'compose.yaml').read_text(encoding='utf-8')
DOCKERFILE = (RAIZ / 'banco' / 'Dockerfile').read_text(encoding='utf-8')
SCRIPT = (RAIZ / 'banco' / 'criar-postgis.sh').read_text(encoding='utf-8')
CI = (RAIZ.parent / '.github' / 'workflows' / 'ci.yml').read_text(encoding='utf-8')
LIB_TESTES_PYTHON = (RAIZ.parent / 'scripts' / 'turbo' / 'lib.sh').read_text(encoding='utf-8')
ATUALIZAR = (RAIZ / 'banco' / 'atualizar-postgis.sh').read_text(encoding='utf-8')
# Versão pgdg do PostGIS (ex.: número+dfsg-N.pgdgN+N); o número antes do '+' não pode repetir em outro arquivo versionado.
VERSAO_PGDG = re.compile(r'^\d+\.\d+\.\d+\+dfsg-\d+\.pgdg\d+\+\d+$')


def arg_postgis(dockerfile):
    # Valores de todo `ARG POSTGIS_VERSAO=` do Dockerfile; lista vazia se não houver.
    return re.findall(r'^ARG\s+POSTGIS_VERSAO=(\S+)\s*$', dockerfile, re.M)


def test_compose_constroi_o_banco_pela_imagem_propria():
    # D048 e D114 (a): o serviço banco é build do Dockerfile do repositório, não imagem de terceiro.
    assert 'build: ./banco' in COMPOSE
    assert 'postgis/postgis' not in COMPOSE


def test_dockerfile_fixa_postgres_por_digest_e_postgis_por_versao():
    assert re.search(r'^FROM postgres:18@sha256:[0-9a-f]{64}$', DOCKERFILE, re.M)
    # Os dois pacotes puxam da mesma variável: a versão fica registrada num único lugar.
    assert 'postgresql-18-postgis-3="${POSTGIS_VERSAO}"' in DOCKERFILE
    # Sem o pacote de scripts fixado, o apt puxa outra versão e a extensão recusa a biblioteca (medido em 2026-11-19 com 3.6).
    assert 'postgresql-18-postgis-3-scripts="${POSTGIS_VERSAO}"' in DOCKERFILE
    # PostGIS 3.6.4 saiu da pilha: nenhuma linha do Dockerfile pode fixar a versão antiga.
    assert '3.6.4' not in DOCKERFILE


def test_postgis_tem_um_unico_arg_com_versao_pgdg():
    valores = arg_postgis(DOCKERFILE)
    assert len(valores) == 1
    assert VERSAO_PGDG.match(valores[0])
    assert len(re.findall(r'^ARG\s+POSTGIS_VERSAO\b', DOCKERFILE, re.M)) == 1


def test_numero_da_versao_postgis_nao_aparece_literal_fora_do_arg():
    # Só o ARG do Dockerfile guarda a versão; comentários e scripts apontam para ele, sem repetir o número.
    valores = arg_postgis(DOCKERFILE)
    assert len(valores) == 1
    numero = valores[0].split('+')[0]
    dockerfile_sem_arg = '\n'.join(
        linha for linha in DOCKERFILE.splitlines() if not linha.startswith('ARG POSTGIS_VERSAO=')
    )
    testes = [p.read_text(encoding='utf-8') for p in RAIZ.glob('*/testes/*.py')]
    for texto in [COMPOSE, CI, dockerfile_sem_arg, ATUALIZAR, *testes]:
        assert numero not in texto


def test_arg_postgis_acusa_ausencia_e_duplicado():
    # Caminho infeliz: o verificador precisa distinguir zero ARG e dois ARG, senão o teste de unicidade não vale.
    assert arg_postgis('FROM x\nRUN true\n') == []
    assert len(arg_postgis('FROM x\nARG POSTGIS_VERSAO=1.0.0+dfsg-1.pgdg1+1\nARG POSTGIS_VERSAO=2.0.0+dfsg-1.pgdg1+1\n')) == 2


def usuario_final(dockerfile):
    # Último USER do Dockerfile (o que vale para o processo do contêiner); None se não houver.
    usuarios = re.findall(r'^USER\s+(\S+)\s*$', dockerfile, re.M)
    return usuarios[-1] if usuarios else None


def test_dockerfile_termina_como_postgres_e_nao_root():
    # O apt-get precisa de root, então o USER vem depois dele: o banco não roda como root.
    assert usuario_final(DOCKERFILE) == 'postgres'
    assert DOCKERFILE.index('apt-get install') < DOCKERFILE.rindex('USER postgres')


def test_usuario_final_acusa_root_e_ausencia_de_user():
    # Caminho infeliz: o teste acima só vale se o verificador separar root e Dockerfile sem USER.
    assert usuario_final('FROM x\nUSER postgres\nUSER root\n') == 'root'
    assert usuario_final('FROM x\nRUN true\n') is None


def test_script_cria_postgis_em_template1_e_roda_no_init():
    # Bancos criados depois herdam a extensão de template1; o papel da aplicação não precisa de superusuário.
    assert 'COPY criar-postgis.sh /docker-entrypoint-initdb.d/' in DOCKERFILE
    assert '-d template1' in SCRIPT
    assert 'CREATE EXTENSION IF NOT EXISTS postgis;' in SCRIPT


def test_ci_nao_usa_imagem_de_terceiro_para_o_banco():
    # A pilha descartável do pytest é montada pelo script do Turborepo, mas continua sendo build do Dockerfile do
    # repositório (nunca `postgres:18` de terceiro).
    assert 'postgres:18@sha256' not in CI
    assert 'postgres:18@sha256' not in LIB_TESTES_PYTHON
    assert 'docker build' in LIB_TESTES_PYTHON
    assert '"$RAIZ/servidor/banco"' in LIB_TESTES_PYTHON


def test_ci_instala_gdal_geos_proj_do_sistema_para_geodjango():
    # D114 (b): GeoDjango precisa das mesmas bibliotecas de sistema que a imagem do app.
    assert 'libgdal34t64 libgeos-c1t64 libproj25' in CI
