import base64
import re
import runpy
from pathlib import Path

import pytest
from django.conf import settings
from django.core.exceptions import ImproperlyConfigured
from django.db import ProgrammingError, connections

CAMINHO = Path(settings.DIRETORIO_BASE) / 'projeto' / 'settings.py'

# `app` lê o que o dono migrou e já foi confirmado no banco de teste; sem dado novo, sem `transaction=True`.
usa_app = pytest.mark.django_db(databases=['default', 'app'])


def test_chave_secreta_ausente_falha_alto(monkeypatch):
    monkeypatch.delenv('PHATI_CHAVE_SECRETA')
    with pytest.raises(KeyError):
        runpy.run_path(str(CAMINHO))


def test_processo_web_sem_senha_do_dono_usa_o_papel_app_como_padrao(monkeypatch):
    monkeypatch.delenv('PHATI_BANCO_DONO_SENHA')
    bancos = runpy.run_path(str(CAMINHO))['DATABASES']
    assert bancos['default']['USER'] == bancos['app']['USER']
    assert bancos['default']['PASSWORD'] == bancos['app']['PASSWORD']


def test_conexao_com_o_banco_tem_prazo_para_abrir():
    # Sem prazo, banco sem resposta prenderia um worker por requisição (CodeRabbit, PR #45).
    assert {alias: banco['OPTIONS']['connect_timeout'] for alias, banco in settings.DATABASES.items()} == {'default': 5, 'app': 5}


def test_dois_papeis_distintos():
    assert settings.DATABASES['default']['USER'] != settings.DATABASES['app']['USER']


def _um(alias, sql):
    with connections[alias].cursor() as consulta:
        consulta.execute(sql)
        return consulta.fetchone()


@usa_app
def test_papel_app_nao_e_super_nem_ignora_rls_nem_cria():
    sql = 'SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user'
    assert _um('app', sql) == (False, False, False, False)


@usa_app
def test_papel_app_nao_e_dono_e_papel_dono_e():
    donas = "SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user"
    assert _um('app', donas) == (0,)
    assert _um('default', donas)[0] > 0


@usa_app
def test_papel_app_le_tabela_do_dono_mas_nao_cria_tabela():
    # O catálogo vive nas migrations (sem lista em runtime): o papel `app` tem de ler as mesmas linhas que o dono.
    assert _um('app', 'SELECT count(*) FROM permissao') == _um('default', 'SELECT count(*) FROM permissao')
    assert _um('app', 'SELECT count(*) FROM permissao')[0] > 0
    with pytest.raises(ProgrammingError, match='permission denied'), connections['app'].cursor() as consulta:
        consulta.execute('CREATE TABLE intrusa (id int)')


def test_compose_repassa_toda_variavel_que_o_settings_le():
    # Achado do Codex (PR #1): variável do shell só chega ao contêiner se o compose a listar.
    lidas = set(re.findall(r'PHATI_[A-Z_]+', CAMINHO.read_text(encoding='utf-8')))
    listadas = set(re.findall(r'PHATI_[A-Z_]+', (CAMINHO.parents[1] / 'compose.yaml').read_text(encoding='utf-8')))
    assert lidas - listadas == set()


@pytest.mark.parametrize('valor', [None, ''])
def test_pacotes_e_ferramentas_usam_o_padrao_com_variavel_ausente_ou_vazia(monkeypatch, valor):
    # CodeRabbit, PR #50: o `.env.exemplo` traz as três vazias; vazio não pode virar `Path('')` nem comando vazio.
    for nome in ('PHATI_PACOTES_DIR', 'PHATI_PMTILES_BIN', 'PHATI_RIO_BIN'):
        if valor is None:
            monkeypatch.delenv(nome, raising=False)
        else:
            monkeypatch.setenv(nome, valor)
    configuracao = runpy.run_path(str(CAMINHO))
    assert configuracao['PACOTES_DIR'] == Path('/pacotes')
    assert configuracao['PMTILES_BIN'] == 'pmtiles'
    assert configuracao['RIO_BIN'] == 'rio'


def test_pacotes_e_ferramentas_preservam_o_valor_explicito(monkeypatch):
    monkeypatch.setenv('PHATI_PACOTES_DIR', '/dados/pacotes')
    monkeypatch.setenv('PHATI_PMTILES_BIN', '/opt/pmtiles')
    monkeypatch.setenv('PHATI_RIO_BIN', '/opt/rio')
    configuracao = runpy.run_path(str(CAMINHO))
    assert configuracao['PACOTES_DIR'] == Path('/dados/pacotes')
    assert configuracao['PMTILES_BIN'] == '/opt/pmtiles'
    assert configuracao['RIO_BIN'] == '/opt/rio'


def test_volume_dos_pacotes_monta_no_mesmo_caminho_que_o_settings_usa():
    # CodeRabbit, PR #50: com `PHATI_PACOTES_DIR` diferente de `/pacotes` o volume tem de acompanhar, senão a geração gravaria
    # no sistema de arquivos efêmero do contêiner e perderia os pacotes ao recriá-lo.
    compose = (CAMINHO.parents[1] / 'compose.yaml').read_text(encoding='utf-8')
    assert 'pacotes:${PHATI_PACOTES_DIR:-/pacotes}' in compose
    assert 'PHATI_PACOTES_DIR: ${PHATI_PACOTES_DIR:-/pacotes}' in compose


def test_dono_do_volume_dos_pacotes_e_acertado_no_caminho_configurado():
    # Greptile, PR #50: volume novo nasce de root; com `PHATI_PACOTES_DIR` fora de `/pacotes` o `aplicacao` não conseguiria gravar.
    compose = (CAMINHO.parents[1] / 'compose.yaml').read_text(encoding='utf-8')
    assert 'command: chown 10001 ${PHATI_PACOTES_DIR:-/pacotes}' in compose
    assert 'pacotes_dono: {condition: service_completed_successfully}' in compose
    dockerfile = (CAMINHO.parents[1] / 'Dockerfile').read_text(encoding='utf-8')
    assert 'useradd --system --uid 10001' in dockerfile


def test_gunicorn_sem_control_socket_no_cmd_do_dockerfile():
    # Gunicorn 27 tenta criar o control socket em `/home/aplicacao` (sem permissão) e loga erro a cada partida; o socket não é usado.
    dockerfile = (CAMINHO.parents[1] / 'Dockerfile').read_text(encoding='utf-8')
    cmd = [linha for linha in dockerfile.splitlines() if linha.startswith('CMD ["gunicorn"')]
    assert len(cmd) == 1
    assert '"--no-control-socket"' in cmd[0]


def test_estaticos_vao_para_o_volume_que_o_nginx_serve(monkeypatch):
    # D070 e spec 009: `collectstatic` grava no volume da pilha (`estaticos_azul`), que o nginx monta somente leitura.
    monkeypatch.delenv('PHATI_ESTATICOS', raising=False)
    assert runpy.run_path(str(CAMINHO))['STATIC_ROOT'] == '/estaticos'
    monkeypatch.setenv('PHATI_ESTATICOS', '/outro')
    assert runpy.run_path(str(CAMINHO))['STATIC_ROOT'] == '/outro'
    compose = (CAMINHO.parents[1] / 'compose.yaml').read_text(encoding='utf-8')
    assert 'estaticos_azul:/estaticos\n' in compose
    assert 'estaticos_azul:/estaticos_azul:ro' in compose


def test_healthcheck_do_banco_espera_o_servidor_tcp():
    # Achado do CodeRabbit (PR #1): sem `-h`, o pg_isready aceita o servidor temporário do initdb (só socket).
    compose = (CAMINHO.parents[1] / 'compose.yaml').read_text(encoding='utf-8')
    assert 'pg_isready -h 127.0.0.1' in compose


def test_smtp_tem_prazo_para_nao_prender_o_processo():
    # Achado do Qodo (PR #9): sem timeout, um SMTP mudo bloqueia o pedido de redefinição sem fim.
    # O pytest-django troca MAILERS por um backend em memória; por isso lê-se o arquivo, como nos testes acima.
    opcoes = runpy.run_path(str(CAMINHO))['MAILERS']['default']['OPTIONS']
    assert 0 < opcoes['timeout'] <= 30


@pytest.mark.parametrize('invalida', ['', 'curta', 'AAAA' * 8, 'A' * 43, 'não-ascii-é' * 4])
def test_chave_do_cpf_fora_do_formato_derruba_o_servidor(monkeypatch, invalida):
    # Achado do CodeRabbit (PR #9): chave truncada ou com lixo trocaria o HMAC e perderia os CPFs já cadastrados.
    monkeypatch.setenv('PHATI_CHAVE_CPF', invalida)
    with pytest.raises(ImproperlyConfigured):
        runpy.run_path(str(CAMINHO))


def test_chave_do_cpf_ausente_derruba_o_servidor(monkeypatch):
    monkeypatch.delenv('PHATI_CHAVE_CPF')
    with pytest.raises(ImproperlyConfigured):
        runpy.run_path(str(CAMINHO))


def test_chave_do_cpf_de_32_bytes_e_aceita(monkeypatch):
    bruta = bytes(range(32))
    monkeypatch.setenv('PHATI_CHAVE_CPF', base64.urlsafe_b64encode(bruta).decode())
    assert runpy.run_path(str(CAMINHO))['CHAVE_CPF'] == bruta


def test_chave_do_cpf_com_caractere_estranho_derruba_o_servidor(monkeypatch):
    # A decodificação tolerante do Python descarta o "!" e devolveria os mesmos 32 bytes; a forma canônica barra.
    monkeypatch.setenv('PHATI_CHAVE_CPF', base64.urlsafe_b64encode(bytes(range(32))).decode() + '!')
    with pytest.raises(ImproperlyConfigured):
        runpy.run_path(str(CAMINHO))


@pytest.mark.parametrize('invalido', ['', 'curta', 'AAAA' * 8, 'A' * 43])
def test_segredo_da_rls_fora_do_formato_derruba_o_servidor(monkeypatch, invalido):
    # Segredo errado trocaria a assinatura do contexto de RLS: o banco negaria todo acesso sem aviso.
    monkeypatch.setenv('PHATI_SEGREDO_RLS', invalido)
    with pytest.raises(ImproperlyConfigured, match='PHATI_SEGREDO_RLS'):
        runpy.run_path(str(CAMINHO))


def test_segredo_da_rls_ausente_derruba_o_servidor(monkeypatch):
    monkeypatch.delenv('PHATI_SEGREDO_RLS')
    with pytest.raises(ImproperlyConfigured, match='PHATI_SEGREDO_RLS'):
        runpy.run_path(str(CAMINHO))


def test_segredo_da_rls_de_32_bytes_e_aceito(monkeypatch):
    bruto = bytes(range(32, 64))
    monkeypatch.setenv('PHATI_SEGREDO_RLS', base64.urlsafe_b64encode(bruto).decode())
    assert runpy.run_path(str(CAMINHO))['SEGREDO_RLS'] == bruto


def test_variaveis_de_email_chegam_ao_smtp_com_a_porta_inteira(monkeypatch):
    # Achado do CodeRabbit (PR #9): nada provava que o ambiente configura o SMTP.
    monkeypatch.setenv('PHATI_EMAIL_HOST', 'smtp.exemplo.test')
    monkeypatch.setenv('PHATI_EMAIL_PORTA', '2525')
    monkeypatch.setenv('PHATI_EMAIL_USUARIO', 'usuario-de-teste')
    monkeypatch.setenv('PHATI_EMAIL_SENHA', 'valor-de-teste')
    monkeypatch.setenv('PHATI_EMAIL_REMETENTE', 'remetente@exemplo.test')
    configuracao = runpy.run_path(str(CAMINHO))
    opcoes = configuracao['MAILERS']['default']['OPTIONS']
    assert opcoes['host'] == 'smtp.exemplo.test'
    assert opcoes['port'] == 2525
    assert opcoes['username'] == 'usuario-de-teste'
    assert opcoes['password'] == 'valor-de-teste'
    assert configuracao['DEFAULT_FROM_EMAIL'] == 'remetente@exemplo.test'


def test_remetente_padrao_e_o_da_agrion_sem_variavel(monkeypatch):
    # Spec 012, R5: sem `PHATI_EMAIL_REMETENTE`, o remetente é o da marca (caso feliz do padrão).
    monkeypatch.delenv('PHATI_EMAIL_REMETENTE', raising=False)
    assert runpy.run_path(str(CAMINHO))['DEFAULT_FROM_EMAIL'] == 'agrion@localhost'


def test_politica_de_conteudo_so_aceita_script_do_proprio_site_ou_com_nonce():
    politica = runpy.run_path(str(CAMINHO))['SECURE_CSP']
    todos = [valor for valores in politica.values() for valor in valores]
    assert "'unsafe-inline'" not in todos
    assert "'unsafe-eval'" not in todos
    assert politica['script-src'] == ["'self'", '<CSP_NONCE_SENTINEL>']
    assert politica['object-src'] == ["'none'"]
    assert politica['frame-ancestors'] == ["'none'"]


def test_middleware_e_processador_da_politica_estao_ligados_e_na_ordem():
    antes_do_resto = settings.MIDDLEWARE.index('django.middleware.csp.ContentSecurityPolicyMiddleware')
    assert antes_do_resto == settings.MIDDLEWARE.index('django.middleware.security.SecurityMiddleware') + 1
    assert 'django.template.context_processors.csp' in settings.TEMPLATES[0]['OPTIONS']['context_processors']
    assert settings.CSRF_FAILURE_VIEW == 'projeto.paginas.falha_csrf'


def test_estaticos_do_projeto_sao_achados_sem_ser_app_instalado():
    from django.contrib.staticfiles import finders

    assert finders.find('projeto/agrion/tokens/colors.css')
    assert finders.find('projeto/agrion-proprio.css')


def test_collectstatic_nao_publica_testes_de_js():
    from django.apps import apps
    from django.contrib.staticfiles import finders

    ignorar = getattr(apps.get_app_config('staticfiles'), 'ignore_patterns')  # atributo do StaticFilesConfig, não do AppConfig
    assert '*.test.js' in ignorar
    publicados = [caminho.replace('\\', '/') for achador in finders.get_finders() for caminho, _ in achador.list(ignorar)]
    assert 'projeto/casca.js' in publicados
    assert 'projeto/casca.test.js' not in publicados


def _com_ambiente(monkeypatch, ambiente, flag):
    for nome, valor in (('PHATI_AMBIENTE', ambiente), ('PHATI_MAPA_TESTE_ATIVO', flag)):
        if valor is None:
            monkeypatch.delenv(nome, raising=False)
        else:
            monkeypatch.setenv(nome, valor)
    return runpy.run_path(str(CAMINHO))


def test_sem_variaveis_o_ambiente_e_producao_e_o_mapa_esta_desligado(monkeypatch):
    configuracao = _com_ambiente(monkeypatch, None, None)
    assert configuracao['AMBIENTE'] == 'producao'
    assert configuracao['MAPA_TESTE_ATIVO'] is False


@pytest.mark.parametrize('flag', [None, '', '0', '2', 'true', 'sim', ' 1'])
def test_so_o_valor_1_liga_o_mapa(monkeypatch, flag):
    assert _com_ambiente(monkeypatch, 'teste', flag)['MAPA_TESTE_ATIVO'] is False


@pytest.mark.parametrize('ambiente', ['local', 'homologacao', 'teste'])
def test_flag_ligada_nos_tres_ambientes_de_teste_sobe(monkeypatch, ambiente):
    configuracao = _com_ambiente(monkeypatch, ambiente, '1')
    assert configuracao['MAPA_TESTE_ATIVO'] is True
    assert configuracao['AMBIENTE'] == ambiente


@pytest.mark.parametrize('ambiente', [None, 'producao', 'Local', '', 'qualquer'])
def test_flag_ligada_fora_dos_ambientes_de_teste_derruba_o_servidor(monkeypatch, ambiente):
    with pytest.raises(ImproperlyConfigured, match='PHATI_MAPA_TESTE_ATIVO'):
        _com_ambiente(monkeypatch, ambiente, '1')


@pytest.mark.parametrize('ambiente', [None, 'producao', 'qualquer'])
def test_flag_desligada_em_qualquer_ambiente_sobe(monkeypatch, ambiente):
    assert _com_ambiente(monkeypatch, ambiente, '0')['MAPA_TESTE_ATIVO'] is False


def test_politica_do_mapa_e_a_da_002_mais_blob_so_no_img():
    configuracao = runpy.run_path(str(CAMINHO))
    base, mapa = configuracao['SECURE_CSP'], configuracao['SECURE_CSP_MAPA']
    assert {k: v for k, v in mapa.items() if k != 'img-src'} == {k: v for k, v in base.items() if k != 'img-src'}
    assert mapa['img-src'] == base['img-src'] + ['blob:']
    assert 'worker-src' not in mapa  # worker do próprio site: herda de `script-src` (doc 6.16, T2.2)
    assert "'unsafe-inline'" not in [v for valores in mapa.values() for v in valores]
    assert "'unsafe-eval'" not in [v for valores in mapa.values() for v in valores]


def _com_google(monkeypatch, ambiente, mapa, google, chave):
    for nome, valor in (('PHATI_AMBIENTE', ambiente), ('PHATI_MAPA_TESTE_ATIVO', mapa), ('PHATI_MAPA_FUNDO_GOOGLE_ATIVO', google), ('PHATI_MAPA_GOOGLE_CHAVE', chave)):
        if valor is None:
            monkeypatch.delenv(nome, raising=False)
        else:
            monkeypatch.setenv(nome, valor)
    return runpy.run_path(str(CAMINHO))


def test_google_desligado_e_o_padrao_e_nao_expoe_chave_sobrando(monkeypatch):
    configuracao = _com_google(monkeypatch, None, None, None, None)
    assert configuracao['MAPA_FUNDO_GOOGLE_ATIVO'] is False
    assert configuracao['MAPA_GOOGLE_CHAVE'] == ''


@pytest.mark.parametrize('flag', [None, '', '0', '2', 'true', ' 1'])
def test_so_o_valor_1_liga_o_google(monkeypatch, flag):
    assert _com_google(monkeypatch, 'teste', '1', flag, 'k')['MAPA_FUNDO_GOOGLE_ATIVO'] is False


@pytest.mark.parametrize('ambiente', ['local', 'homologacao', 'teste'])
def test_google_ligado_com_mapa_e_chave_nos_ambientes_de_teste_sobe(monkeypatch, ambiente):
    configuracao = _com_google(monkeypatch, ambiente, '1', '1', 'k')
    assert configuracao['MAPA_FUNDO_GOOGLE_ATIVO'] is True
    assert configuracao['MAPA_GOOGLE_CHAVE'] == 'k'


@pytest.mark.parametrize('chave', [None, '', '   ', '\t\n'])
def test_google_ligado_sem_chave_derruba_o_servidor(monkeypatch, chave):
    with pytest.raises(ImproperlyConfigured, match='PHATI_MAPA_GOOGLE_CHAVE'):
        _com_google(monkeypatch, 'teste', '1', '1', chave)


@pytest.mark.parametrize('mapa', [None, '0'])
def test_google_ligado_sem_o_mapa_de_teste_derruba_o_servidor(monkeypatch, mapa):
    with pytest.raises(ImproperlyConfigured, match='PHATI_MAPA_TESTE_ATIVO'):
        _com_google(monkeypatch, 'teste', mapa, '1', 'k')


@pytest.mark.parametrize('ambiente', [None, 'producao', 'qualquer'])
def test_google_ligado_fora_dos_ambientes_de_teste_derruba_o_servidor(monkeypatch, ambiente):
    # Cai na trava do mapa de teste, que vem antes: o Google nunca chega a ligar em produção.
    with pytest.raises(ImproperlyConfigured):
        _com_google(monkeypatch, ambiente, '1', '1', 'k')


def test_politica_do_google_so_acrescenta_a_origem_dos_tiles_em_connect_e_img():
    configuracao = runpy.run_path(str(CAMINHO))
    mapa, google = configuracao['SECURE_CSP_MAPA'], configuracao['SECURE_CSP_MAPA_GOOGLE']
    origem = 'https://tile.googleapis.com'
    assert {k: v for k, v in google.items() if k not in ('connect-src', 'img-src')} == {k: v for k, v in mapa.items() if k != 'img-src'}
    assert google['connect-src'] == ["'self'", origem]
    assert google['img-src'] == mapa['img-src'] + [origem]
    assert all('unsafe-' not in v and v != '*' for valores in google.values() for v in valores)


def test_nginx_entrega_mjs_como_javascript_sem_perder_os_outros_tipos():
    # O mime.types do nginx (1.30 e 1.31.8) não tem `mjs`: sem a regra o MapLibre sai como octet-stream e o módulo é recusado (PR #35).
    # `types` dentro do location substitui o mapa herdado, por isso o bloco inclui o padrão e acrescenta `mjs` ao lado.
    conf = (CAMINHO.parents[1] / 'nginx' / 'default.conf').read_text(encoding='utf-8')
    bloco = re.search(r'location /static/ \{(.*?)\n    \}', conf, re.S)
    assert bloco, 'sem location /static/'
    assert re.search(r'^\s*include mime\.types;', bloco.group(1), re.M)
    assert re.search(r'^\s*types \{ text/javascript mjs; \}', bloco.group(1), re.M)
    # O `mime.types` do nginx já traz o próprio `types { }`: aninhar derruba o nginx na partida.
    assert not re.search(r'types \{[^}]*include', bloco.group(1))


def _com_totais(monkeypatch, diaria, mensal):
    for nome, valor in (('PHATI_MAPA_GOOGLE_COTA_DIARIA', diaria), ('PHATI_MAPA_GOOGLE_GRATIS_MENSAL', mensal)):
        if valor is None:
            monkeypatch.delenv(nome, raising=False)
        else:
            monkeypatch.setenv(nome, valor)
    return runpy.run_path(str(CAMINHO))


@pytest.mark.parametrize('valor', [None, '', '   '])
def test_totais_do_monitor_usam_o_padrao_da_doc_do_google_se_ausentes(monkeypatch, valor):
    configuracao = _com_totais(monkeypatch, valor, valor)
    assert (configuracao['MAPA_GOOGLE_COTA_DIARIA'], configuracao['MAPA_GOOGLE_GRATIS_MENSAL']) == (15000, 100000)


def test_totais_do_monitor_aceitam_o_valor_do_console_inclusive_zero(monkeypatch):
    configuracao = _com_totais(monkeypatch, '9000', '0')
    assert (configuracao['MAPA_GOOGLE_COTA_DIARIA'], configuracao['MAPA_GOOGLE_GRATIS_MENSAL']) == (9000, 0)


@pytest.mark.parametrize('valor', ['abc', '-1', '1.5', '1e3', '²'])
def test_total_do_monitor_invalido_derruba_o_servidor(monkeypatch, valor):
    with pytest.raises(ImproperlyConfigured, match='PHATI_MAPA_GOOGLE_COTA_DIARIA'):
        _com_totais(monkeypatch, valor, None)
    with pytest.raises(ImproperlyConfigured, match='PHATI_MAPA_GOOGLE_GRATIS_MENSAL'):
        _com_totais(monkeypatch, None, valor)


# Anexos (016 R2, R3, R9, R12): o boot não depende das variáveis; limite inválido não sobe.
_VARIAVEIS_ANEXO = ('CLOUDINARY_URL', 'PHATI_ANEXO_TAMANHO_MAXIMO_BYTES', 'PHATI_ANEXO_LINK_SEGUNDOS', 'PHATI_ANEXO_PRAZO_SEGUNDOS',
                    'PHATI_ANEXO_IDADE_MINIMA_SEGUNDOS', 'PHATI_ANEXO_ESPERA_TRAVA_MS')
# Variável de anexo -> (chave em settings, padrão). Única fonte para os testes de padrão e de limite inválido.
_CHAVES_ANEXO = {'PHATI_ANEXO_TAMANHO_MAXIMO_BYTES': ('ANEXO_TAMANHO_MAXIMO_BYTES', 10_000_000),
                 'PHATI_ANEXO_LINK_SEGUNDOS': ('ANEXO_LINK_SEGUNDOS', 300),
                 'PHATI_ANEXO_PRAZO_SEGUNDOS': ('ANEXO_PRAZO_SEGUNDOS', 15),
                 'PHATI_ANEXO_IDADE_MINIMA_SEGUNDOS': ('ANEXO_IDADE_MINIMA_SEGUNDOS', 3600),
                 'PHATI_ANEXO_ESPERA_TRAVA_MS': ('ANEXO_ESPERA_TRAVA_MS', 5000)}


def test_anexos_sem_variaveis_sobe_com_os_padroes(monkeypatch):
    for nome in _VARIAVEIS_ANEXO:
        monkeypatch.delenv(nome, raising=False)
    configuracao = runpy.run_path(str(CAMINHO))
    assert configuracao['CLOUDINARY_URL'] == ''
    assert configuracao['ANEXO_TAMANHO_MAXIMO_BYTES'] == 10_000_000
    assert configuracao['ANEXO_LINK_SEGUNDOS'] == 300
    assert configuracao['ANEXO_PRAZO_SEGUNDOS'] == 15
    assert configuracao['ANEXO_IDADE_MINIMA_SEGUNDOS'] == 3600
    assert configuracao['ANEXO_ESPERA_TRAVA_MS'] == 5000


@pytest.mark.parametrize('valor', ['', '   '])
def test_cloudinary_url_vazia_ou_so_espacos_fica_vazia_sem_erro(monkeypatch, valor):
    monkeypatch.setenv('CLOUDINARY_URL', valor)
    assert runpy.run_path(str(CAMINHO))['CLOUDINARY_URL'] == ''


def test_cloudinary_url_malformada_nao_derruba_a_partida(monkeypatch):
    # A forma da URL é conferida pelo adaptador, que desliga com aviso; o boot não pode cair por ela.
    monkeypatch.setenv('CLOUDINARY_URL', 'nao-e-uma-url')
    assert runpy.run_path(str(CAMINHO))['CLOUDINARY_URL'] == 'nao-e-uma-url'


def test_teto_link_e_prazo_vem_do_ambiente(monkeypatch):
    monkeypatch.setenv('PHATI_ANEXO_TAMANHO_MAXIMO_BYTES', '5000000')
    monkeypatch.setenv('PHATI_ANEXO_LINK_SEGUNDOS', '60')
    monkeypatch.setenv('PHATI_ANEXO_PRAZO_SEGUNDOS', '20')
    configuracao = runpy.run_path(str(CAMINHO))
    assert (configuracao['ANEXO_TAMANHO_MAXIMO_BYTES'], configuracao['ANEXO_LINK_SEGUNDOS'], configuracao['ANEXO_PRAZO_SEGUNDOS']) == (5_000_000, 60, 20)


@pytest.mark.parametrize('nome', _VARIAVEIS_ANEXO[1:])
def test_espacos_em_limite_de_anexo_usam_o_padrao(monkeypatch, nome):
    monkeypatch.setenv(nome, '   ')
    chave, padrao = _CHAVES_ANEXO[nome]
    assert runpy.run_path(str(CAMINHO))[chave] == padrao


@pytest.mark.parametrize('valor', ['abc', '0', '-1', '1.5', '1e3', '²', '10 MB'])
@pytest.mark.parametrize('nome', _VARIAVEIS_ANEXO[1:])
def test_limite_de_anexo_invalido_derruba_o_servidor(monkeypatch, nome, valor):
    monkeypatch.setenv(nome, valor)
    with pytest.raises(ImproperlyConfigured, match=nome):
        runpy.run_path(str(CAMINHO))


def test_cloudinary_so_vai_aos_conteineres_do_app():
    # Achado do Codex: o segredo do provedor não precisa chegar a `migracao` nem a `estaticos_*`, que não usam anexos.
    compose = (CAMINHO.parents[1] / 'compose.yaml').read_text(encoding='utf-8')
    ancora = compose.split('x-ambiente-app: &ambiente_app', 1)[1].split('# Definição comum das duas pilhas do app.', 1)[0]
    assert 'CLOUDINARY_URL' not in ancora
    app = compose.split('x-app: &app', 1)[1].split('\nservices:', 1)[0]
    # Repasse exato: a linha tem de ser `NOME: ${NOME:-}` (mesmo nome dos dois lados), não só o nome presente.
    for nome in _VARIAVEIS_ANEXO:
        assert f'\n    {nome}: ${{{nome}:-}}\n' in app


@pytest.mark.parametrize('nome', ['PHATI_ANEXO_IDADE_MINIMA_SEGUNDOS', 'PHATI_ANEXO_PRAZO_SEGUNDOS', 'PHATI_CONVITE_PISO_MS'])
def test_inteiro_gigante_recusa_na_configuracao_sem_estourar_timedelta(monkeypatch, nome):
    # Achado do Sourcery: 10**20 passava e estourava `timedelta` (OverflowError) só na carga. Agora recusa na settings.
    monkeypatch.setenv(nome, '9' * 20)
    with pytest.raises(ImproperlyConfigured, match=nome):
        runpy.run_path(str(CAMINHO))


def test_piso_do_convite_recusa_zero_e_acima_do_teto(monkeypatch):
    monkeypatch.setenv('PHATI_CONVITE_PISO_MS', '60001')
    with pytest.raises(ImproperlyConfigured):
        runpy.run_path(str(CAMINHO))
    monkeypatch.setenv('PHATI_CONVITE_PISO_MS', '0')
    with pytest.raises(ImproperlyConfigured):
        runpy.run_path(str(CAMINHO))


def test_piso_do_convite_usa_padrao_quando_vazio_e_aceita_valor_no_teto(monkeypatch):
    monkeypatch.setenv('PHATI_CONVITE_PISO_MS', '')
    assert runpy.run_path(str(CAMINHO))['CONVITE_PISO_DE_TEMPO_MS'] == 500
    monkeypatch.setenv('PHATI_CONVITE_PISO_MS', '60000')
    assert runpy.run_path(str(CAMINHO))['CONVITE_PISO_DE_TEMPO_MS'] == 60000


def test_anexo_no_teto_do_timedelta_passa(monkeypatch):
    monkeypatch.setenv('PHATI_ANEXO_IDADE_MINIMA_SEGUNDOS', str(10**12))
    assert runpy.run_path(str(CAMINHO))['ANEXO_IDADE_MINIMA_SEGUNDOS'] == 10**12


# Teto do envio de documento (PR 139, 016 achado 5): o limite configurado não passa do `client_max_body_size` do nginx.
def test_limite_acima_do_teto_do_nginx_recusa_na_partida(monkeypatch):
    configuracao = runpy.run_path(str(CAMINHO))
    teto_do_app = configuracao['ANEXO_TETO_CORPO_NGINX_BYTES'] - configuracao['ANEXO_FOLGA_MULTIPART_BYTES']
    monkeypatch.setenv('PHATI_ANEXO_TAMANHO_MAXIMO_BYTES', str(teto_do_app + 1))
    with pytest.raises(ImproperlyConfigured, match='no máximo'):
        runpy.run_path(str(CAMINHO))


def test_limite_no_teto_do_nginx_sobe(monkeypatch):
    configuracao = runpy.run_path(str(CAMINHO))
    teto_do_app = configuracao['ANEXO_TETO_CORPO_NGINX_BYTES'] - configuracao['ANEXO_FOLGA_MULTIPART_BYTES']
    monkeypatch.setenv('PHATI_ANEXO_TAMANHO_MAXIMO_BYTES', str(teto_do_app))
    assert runpy.run_path(str(CAMINHO))['ANEXO_TAMANHO_MAXIMO_BYTES'] == teto_do_app


def _tamanho_do_nginx_em_mb(bloco):
    """`client_max_body_size` ativo do bloco (diretiva que começa a linha); diretiva comentada não conta. None se não houver."""
    achado = re.search(r'^[ \t]*client_max_body_size\s+(\d+)m;', bloco, re.MULTILINE)
    return int(achado.group(1)) if achado else None


def test_teto_do_settings_e_o_client_max_body_size_do_nginx_no_envio_de_documento():
    """Barreira: o número do settings e o `client_max_body_size` da location de documento são o mesmo teto (11m)."""
    configuracao = runpy.run_path(str(CAMINHO))
    texto = (CAMINHO.parents[1] / 'nginx' / 'default.conf').read_text(encoding='utf-8')
    bloco = texto.split('documentos$', 1)[1].split('}', 1)[0]
    mb = _tamanho_do_nginx_em_mb(bloco)
    assert mb is not None, 'client_max_body_size ativo ausente na location de documento'
    assert mb * 1024 * 1024 == configuracao['ANEXO_TETO_CORPO_NGINX_BYTES']


def test_diretiva_do_nginx_comentada_nao_conta_como_teto():
    """Caso negativo da barreira acima: a linha comentada não é a diretiva ativa; sem ela, não há teto (None)."""
    assert _tamanho_do_nginx_em_mb('    # client_max_body_size 11m;\n') is None
    assert _tamanho_do_nginx_em_mb('    client_max_body_size 11m;\n') == 11


def test_espera_da_trava_acima_do_teto_recusa_na_partida(monkeypatch):
    teto = runpy.run_path(str(CAMINHO))['ANEXO_ESPERA_TRAVA_TETO_MS']
    monkeypatch.setenv('PHATI_ANEXO_ESPERA_TRAVA_MS', str(teto + 1))
    with pytest.raises(ImproperlyConfigured, match='PHATI_ANEXO_ESPERA_TRAVA_MS'):
        runpy.run_path(str(CAMINHO))


def test_espera_da_trava_no_teto_sobe_e_vem_do_ambiente(monkeypatch):
    teto = runpy.run_path(str(CAMINHO))['ANEXO_ESPERA_TRAVA_TETO_MS']
    monkeypatch.setenv('PHATI_ANEXO_ESPERA_TRAVA_MS', str(teto))
    assert runpy.run_path(str(CAMINHO))['ANEXO_ESPERA_TRAVA_MS'] == teto


# Padrão do gunicorn 27.0.1 para `timeout` (gunicorn/config.py, `default = 30`), usado quando o CMD não passa `--timeout`.
_TIMEOUT_PADRAO_DO_GUNICORN_S = 30


def _timeout_do_cmd(linha):
    """Valor de `--timeout N`, `-t N` ou `--timeout=N` na linha CMD do gunicorn; None quando a linha não traz o timeout."""
    achado = re.search(r'"(?:--timeout|-t)",\s*"(\d+)"|--timeout=(\d+)', linha)
    if achado is None:
        return None
    return int(achado.group(1) or achado.group(2))


def test_timeout_do_cmd_le_as_formas_de_linha_e_a_ausencia():
    assert _timeout_do_cmd('CMD ["gunicorn", "--timeout", "60"]') == 60
    assert _timeout_do_cmd('CMD ["gunicorn", "-t", "45"]') == 45
    assert _timeout_do_cmd('CMD ["gunicorn", "--timeout=20"]') == 20
    assert _timeout_do_cmd('CMD ["gunicorn", "projeto.wsgi"]') is None  # caso negativo: sem timeout na linha


def test_teto_da_espera_da_trava_cabe_no_timeout_efetivo_do_worker():
    """Barreira (016 achado 5): duas esperas de trava por envio mais a margem cabem no timeout efetivo do worker. O timeout
    vem do CMD do Dockerfile; sem `--timeout` nele, vale o padrão do gunicorn."""
    configuracao = runpy.run_path(str(CAMINHO))
    linhas_cmd = [linha for linha in (CAMINHO.parents[1] / 'Dockerfile').read_text(encoding='utf-8').splitlines()
                  if linha.startswith('CMD ["gunicorn"')]
    assert len(linhas_cmd) == 1
    timeout = _timeout_do_cmd(linhas_cmd[0])
    efetivo = _TIMEOUT_PADRAO_DO_GUNICORN_S if timeout is None else timeout
    assert configuracao['GUNICORN_TIMEOUT_S'] == efetivo
    gasto = configuracao['ANEXO_ESPERA_TRAVA_TETO_MS'] * configuracao['TRAVAS_POR_ENVIO'] + configuracao['MARGEM_DA_REQUISICAO_MS']
    assert gasto <= efetivo * 1000, 'as esperas das travas somadas mais a margem passam do timeout do worker'


@pytest.mark.parametrize(('nome', 'padrao'), [('PHATI_LOTE_EDICAO_MAXIMO', 200), ('PHATI_ATRIBUTO_ESPERA_TRAVA_MS', 5000)])
@pytest.mark.parametrize('valor', [None, ''])
def test_limite_de_lote_e_espera_usam_o_padrao_sem_variavel_ou_vazia(monkeypatch, nome, padrao, valor):
    # Padrão técnico, não medido (decisão de 2026-12-11): sem variável ou vazia, o valor é o padrão, nunca zero nem vazio.
    if valor is None:
        monkeypatch.delenv(nome, raising=False)
    else:
        monkeypatch.setenv(nome, valor)
    assert runpy.run_path(str(CAMINHO))[nome.replace('PHATI_', '', 1)] == padrao


def test_limite_de_lote_explicito_vale(monkeypatch):
    monkeypatch.setenv('PHATI_LOTE_EDICAO_MAXIMO', '50')
    assert runpy.run_path(str(CAMINHO))['LOTE_EDICAO_MAXIMO'] == 50


@pytest.mark.parametrize('valor', ['0', '-3', 'abc', '1.5'])
def test_limite_de_lote_invalido_recusa_na_partida(monkeypatch, valor):
    monkeypatch.setenv('PHATI_LOTE_EDICAO_MAXIMO', valor)
    with pytest.raises(ImproperlyConfigured):
        runpy.run_path(str(CAMINHO))


def test_espera_de_atributo_no_teto_passa_e_acima_recusa(monkeypatch):
    # Teto: timeout do gunicorn (30 s) menos a margem da requisição (10 s), em ms.
    monkeypatch.setenv('PHATI_ATRIBUTO_ESPERA_TRAVA_MS', '20000')
    assert runpy.run_path(str(CAMINHO))['ATRIBUTO_ESPERA_TRAVA_MS'] == 20000
    monkeypatch.setenv('PHATI_ATRIBUTO_ESPERA_TRAVA_MS', '20001')
    with pytest.raises(ImproperlyConfigured):
        runpy.run_path(str(CAMINHO))


@pytest.mark.parametrize('valor', ['1', '500'])
def test_espera_de_atributo_abaixo_do_piso_do_lote_recusa_na_partida(monkeypatch, valor):
    # Piso: acima da margem do lote (`MARGEM_PRAZO_LOTE_MS`, 500 ms). Com 500 ms ou menos, o primeiro item do lote estoura sem
    # contenção (achado do CodeRabbit na PR 172). Mutação (sem `minimo`): 500 passa e o teste falha.
    monkeypatch.setenv('PHATI_ATRIBUTO_ESPERA_TRAVA_MS', valor)
    with pytest.raises(ImproperlyConfigured):
        runpy.run_path(str(CAMINHO))


def test_espera_de_atributo_no_piso_do_lote_passa(monkeypatch):
    monkeypatch.setenv('PHATI_ATRIBUTO_ESPERA_TRAVA_MS', '501')
    configuracao = runpy.run_path(str(CAMINHO))
    assert configuracao['ATRIBUTO_ESPERA_TRAVA_MS'] == 501
    assert configuracao['MARGEM_PRAZO_LOTE_MS'] == 500
