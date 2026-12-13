import base64
import os
from pathlib import Path
from urllib.parse import urlsplit

from django.core.exceptions import ImproperlyConfigured
from django.utils.csp import CSP

DIRETORIO_BASE = Path(__file__).resolve().parent.parent

# Configuração só por variável de ambiente (nomes em .env.exemplo); nenhum segredo no repositório.
SECRET_KEY = os.environ['PHATI_CHAVE_SECRETA']
DEBUG = os.environ.get('PHATI_DEPURACAO') == '1'
ALLOWED_HOSTS = [h for h in os.environ.get('PHATI_HOSTS_PERMITIDOS', '').split(',') if h]

INSTALLED_APPS = [
    'comum',
    # contenttypes e auth: `django.contrib.auth.get_user` importa auth.models (AnonymousUser); sessions: sessão
    # de navegador com revogação no servidor (R15). Os três migram depois de `comum` (run_before em comum/0001).
    'django.contrib.contenttypes',
    'django.contrib.auth',
    'django.contrib.sessions',
    # Painel (T5.2): `ConfiguracaoDoPainel` no lugar de `django.contrib.admin`, para o site ser o `PainelSite`.
    'projeto.apps.ConfiguracaoDoPainel',
    'django.contrib.messages',
    'django.contrib.gis',  # D114 (b): GeoDjango (GEOS, GDAL e PROJ do sistema na imagem)
    # Registra o lookup `unaccent` (busca sem acento, spec 012 T4.0); a extensão no banco vem da migração do território.
    'django.contrib.postgres',
    'projeto.apps.ConfiguracaoDosEstaticos',  # `django.contrib.staticfiles` sem publicar os testes de JS
    # API JSON `/api/v1/` (T5.1); precisa estar aqui para o comando `export_openapi_schema` existir.
    'ninja',
    'identidade',
    'territorio',
    'permissao',
    'pacote',
    'catalogo',  # spec 008: estudo, camada, versão (em análise) e feição
]

# Sessão e CSRF só para a API (cookie de navegador); a ordem é a que o Django exige: sessão antes de autenticação.
MIDDLEWARE = [
    'django.middleware.security.SecurityMiddleware',
    'django.middleware.csp.ContentSecurityPolicyMiddleware',
    # Chama get_host(): Host fora de ALLOWED_HOSTS vira 400 em toda rota (spec 011 R8). Fica logo após a CSP, que o teste de ordem exige colada ao Security.
    'django.middleware.common.CommonMiddleware',
    # Envio de camada acima do limite é recusado antes do parse do multipart (008 R16): ver projeto/limite_corpo.py.
    'projeto.limite_corpo.LimiteDeCorpoDoEnvio',
    'django.contrib.sessions.middleware.SessionMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.contrib.auth.middleware.AuthenticationMiddleware',
    'django.contrib.messages.middleware.MessageMiddleware',
    # `X-Frame-Options: DENY` (padrão do Django): o painel não pode ser embutido em outro site (Qodo, PR #16).
    'django.middleware.clickjacking.XFrameOptionsMiddleware',
]
# Sem redirecionamento de barra final: a rota inexistente continua 404, como antes do CommonMiddleware (spec 011 R8).
APPEND_SLASH = False
# A senha temporária criada no painel vai numa mensagem: na sessão do servidor, nunca no cookie `messages`, que o
# navegador lê e o proxy pode registrar (Qodo, PR #16).
MESSAGE_STORAGE = 'django.contrib.messages.storage.session.SessionStorage'

TEMPLATES = [
    {
        'BACKEND': 'django.template.backends.django.DjangoTemplates',
        # `projeto` não é app com `templates/` próprio (o app do painel é o do admin): a página de redefinição mora aqui.
        'DIRS': [Path(__file__).resolve().parent / 'templates'],
        'APP_DIRS': True,
        'OPTIONS': {
            # `{% icone %}` sem `{% load %}` em todo template (spec 012, R4): ver projeto/templatetags/icones.py.
            'builtins': ['projeto.templatetags.icones', 'projeto.templatetags.componentes'],
            'context_processors': [
                'django.template.context_processors.request',
                'django.contrib.auth.context_processors.auth',
                'django.contrib.messages.context_processors.messages',
                'django.template.context_processors.csp',
                'projeto.termos.disponiveis',
            ],
        },
    },
]
STATIC_URL = 'static/'  # `collectstatic` e o servidor dos arquivos entram no deploy (T6.5)
# `projeto` não é app instalado (o app do painel é o do admin): o `AppDirectoriesFinder` não acharia `static/projeto/`.
STATICFILES_DIRS = [Path(__file__).resolve().parent / 'static']
STATIC_ROOT = os.environ.get('PHATI_ESTATICOS', '/estaticos')  # volume que o nginx serve (D070)

# Política de conteúdo (R14): script só do próprio site ou com nonce, sem `unsafe-inline`. O nonce é preguiçoso: só sai
# no cabeçalho se um template o toca, e os moldes o tocam em `{% csp_nonce_attr %}`. `style-src` leva o nonce porque o
# `change_list.html` do admin do Django 6.1 tem um `<style>` com nonce; as páginas do phati não usam estilo inline.
SECURE_CSP = {
    'default-src': [CSP.SELF],
    'script-src': [CSP.SELF, CSP.NONCE],
    'style-src': [CSP.SELF, CSP.NONCE],
    'img-src': [CSP.SELF, 'data:'],
    'object-src': [CSP.NONE],
    'form-action': [CSP.SELF],
    'frame-ancestors': [CSP.NONE],
    'base-uri': [CSP.SELF],
}
# Ambiente (R21, spec 004): `producao` por padrão. Flag de teste só liga fora de produção; erro na partida, nunca em silêncio.
AMBIENTE = os.environ.get('PHATI_AMBIENTE', 'producao')
AMBIENTES_DE_TESTE = ('local', 'homologacao', 'teste')
MAPA_TESTE_ATIVO = os.environ.get('PHATI_MAPA_TESTE_ATIVO') == '1'
# Anexos (016 T7.1): `memoria` troca o Cloudinary por adaptador em memória; o guard fica em catalogo/armazenamento.py.
ARMAZENAMENTO_TESTE = os.environ.get('PHATI_ARMAZENAMENTO_TESTE', '')
if MAPA_TESTE_ATIVO and AMBIENTE not in AMBIENTES_DE_TESTE:
    raise ImproperlyConfigured(f'PHATI_MAPA_TESTE_ATIVO=1 só vale com PHATI_AMBIENTE em {", ".join(AMBIENTES_DE_TESTE)}.')
# Geometria da prévia sobre o mapa (008 R12): feições por resposta, padrão e teto. Passar o teto recusa com 422.
CATALOGO_GEOMETRIA_LIMITE_PADRAO = 500
CATALOGO_GEOMETRIA_LIMITE_MAXIMO = 2000
# Só a resposta da página do mapa usa esta política (R3): a doc do MapLibre 6.16 pede `img-src data: blob: 'self'`. `blob:` em
# `worker-src` só vale para o motor vindo de CDN; o nosso worker é arquivo do próprio site (T2.2: 0 violação sem ele).
SECURE_CSP_MAPA = {**SECURE_CSP, 'img-src': [CSP.SELF, 'data:', 'blob:']}
# Fundo Google (004 R17, R18, R21): flag e chave próprias. Só liga com o mapa de teste ligado e em ambiente de teste, e sem
# chave não sobe (erro na partida, nunca fundo vazio calado). A chave é lida do ambiente e nunca vai a log nem a repositório.
MAPA_FUNDO_GOOGLE_ATIVO = os.environ.get('PHATI_MAPA_FUNDO_GOOGLE_ATIVO') == '1'
MAPA_GOOGLE_CHAVE = os.environ.get('PHATI_MAPA_GOOGLE_CHAVE', '').strip()  # só espaços = ausente
if MAPA_FUNDO_GOOGLE_ATIVO:
    if not MAPA_TESTE_ATIVO:
        raise ImproperlyConfigured('PHATI_MAPA_FUNDO_GOOGLE_ATIVO=1 exige PHATI_MAPA_TESTE_ATIVO=1.')
    if not MAPA_GOOGLE_CHAVE:
        raise ImproperlyConfigured('PHATI_MAPA_FUNDO_GOOGLE_ATIVO=1 exige PHATI_MAPA_GOOGLE_CHAVE.')
# Totais do monitor (004b R13): iguais aos do console do Google, que o mantenedor confere. Padrões da doc oficial
# (15.000 tiles 2D por dia e por projeto; franquia de 100.000 eventos por mês, 2026-11-06). Valor inválido não sobe.
def _total_do_monitor(nome, padrao):
    bruto = os.environ.get(nome, '').strip()
    if not bruto:
        return padrao
    if not (bruto.isascii() and bruto.isdigit()):  # `isdigit` sozinho aceita '²', que `int` recusa
        raise ImproperlyConfigured(f'{nome} deve ser um inteiro não negativo.')
    return int(bruto)


# Chave da conta de serviço do Cloud Monitoring (004b T3.1): caminho de arquivo fora do Git; sem ela o monitor mostra "não medido".
GOOGLE_MONITORING_CREDENCIAL = os.environ.get('PHATI_GOOGLE_MONITORING_CREDENCIAL', '').strip()
# Projeto Google cobrado pela chave de mapas, onde o monitor lê as métricas. Vazio: o `project_id` da própria chave da conta de serviço.
GOOGLE_PROJETO_MONITORADO = os.environ.get('PHATI_GOOGLE_PROJETO_MONITORADO', '').strip()
# Arquivo local, fora do Git, com o texto dos termos e da política (004b R15).
TERMOS_ARQUIVO = os.environ.get('PHATI_TERMOS_ARQUIVO', '').strip()
MAPA_GOOGLE_COTA_DIARIA = _total_do_monitor('PHATI_MAPA_GOOGLE_COTA_DIARIA', 15000)
MAPA_GOOGLE_GRATIS_MENSAL = _total_do_monitor('PHATI_MAPA_GOOGLE_GRATIS_MENSAL', 100000)
# Anexos no Cloudinary (016 R2, R3, R9, R12). Ausente ou vazia desliga o recurso sem erro na partida; a forma da URL é
# conferida pelo adaptador (catalogo/armazenamento.py), que desliga com aviso sem imprimir o valor.
CLOUDINARY_URL = os.environ.get('CLOUDINARY_URL', '').strip()


def _inteiro_positivo(nome, padrao, maximo=10**12, minimo=1):
    # Teto abaixo do limite de `timedelta` (999999999 dias): valor maior estoura `timedelta` na carga, não na configuração.
    bruto = os.environ.get(nome, '').strip()
    if not bruto:
        return padrao
    if not (bruto.isascii() and bruto.isdigit()) or int(bruto) == 0:  # `isdigit` sozinho aceita '²', que `int` recusa
        raise ImproperlyConfigured(f'{nome} deve ser um inteiro positivo.')
    if int(bruto) > maximo:
        raise ImproperlyConfigured(f'{nome} deve ser um inteiro positivo de no máximo {maximo}.')
    if int(bruto) < minimo:
        raise ImproperlyConfigured(f'{nome} deve ser um inteiro de pelo menos {minimo}.')
    return int(bruto)


# Teto por arquivo: 10 MB do plano Free (medido em 2026-12-04). Prazo e link: valores iniciais técnicos, não medidos.
# Teto do `client_max_body_size` da location de envio de documento em `servidor/nginx/default.conf` (11m). Acima dele o
# nginx recusa antes do app; por isso o limite configurado não passa do teto menos a folga do multipart (PR 139, 016 achado 5).
ANEXO_TETO_CORPO_NGINX_BYTES = 11 * 1024 * 1024
ANEXO_FOLGA_MULTIPART_BYTES = 64 * 1024
ANEXO_TAMANHO_MAXIMO_BYTES = _inteiro_positivo(
    'PHATI_ANEXO_TAMANHO_MAXIMO_BYTES', 10_000_000, maximo=ANEXO_TETO_CORPO_NGINX_BYTES - ANEXO_FOLGA_MULTIPART_BYTES)
ANEXO_LINK_SEGUNDOS = _inteiro_positivo('PHATI_ANEXO_LINK_SEGUNDOS', 300)
ANEXO_PRAZO_SEGUNDOS = _inteiro_positivo('PHATI_ANEXO_PRAZO_SEGUNDOS', 15)
# Idade mínima do órfão para a limpeza (016 R11): valor inicial técnico, não medido, nunca menor que o prazo do upload.
ANEXO_IDADE_MINIMA_SEGUNDOS = _inteiro_positivo('PHATI_ANEXO_IDADE_MINIMA_SEGUNDOS', 3600)
# Máximo de feições por lote de edição em massa (017 R47, ALTO-4): validado na aplicação antes de gravar. Valor inicial
# técnico, não medido (decisão de 2026-12-11, Portão: sem medição de volume de fazenda; configurável por ambiente).
LOTE_EDICAO_MAXIMO = _inteiro_positivo('PHATI_LOTE_EDICAO_MAXIMO', 200)
# Espera máxima pela trava consultiva de fazenda e de categoria antes de recusar (016, PR 138 G3), em milissegundos.
# Decisão: 5000 ms, valor inicial não medido · fonte: https://www.postgresql.org/docs/18/runtime-config-client.html
# (lock_timeout, consultado em 2026-12-08: sem unidade é ms; o limite vale por tentativa de trava; 0 é sem limite;
# prática de mercado não pesquisada nesta rodada) · escalável: uma variável no molde PHATI_ANEXO_* · robusto: inteiro
# positivo, acima do teto recusa na partida · dinâmico: lido do ambiente a cada subida.
# Teto derivado do timeout do worker (PR 139, 016 achado 5): o gunicorn 27.0.1 mata o worker após `timeout` segundos, padrão
# 30 (`default = 30` em gunicorn/config.py, tag 27.0.1, https://raw.githubusercontent.com/benoitc/gunicorn/27.0.1/gunicorn/config.py);
# o Dockerfile não passa `--timeout`. Um envio adquire três travas em sequência (categoria de documento, categoria de dado e
# cota, documentos.enviar_documento e enviar_link), então cada espera é `(timeout - margem) / 3`. A margem de 10 s para o resto da requisição é valor inicial
# não medido. Teste em projeto/testes/test_settings.py liga este teto ao Dockerfile.
GUNICORN_TIMEOUT_S = 30
TRAVAS_POR_ENVIO = 3
MARGEM_DA_REQUISICAO_MS = 10_000
ANEXO_ESPERA_TRAVA_TETO_MS = (GUNICORN_TIMEOUT_S * 1000 - MARGEM_DA_REQUISICAO_MS) // TRAVAS_POR_ENVIO
ANEXO_ESPERA_TRAVA_MS = _inteiro_positivo('PHATI_ANEXO_ESPERA_TRAVA_MS', 5000, maximo=ANEXO_ESPERA_TRAVA_TETO_MS)
# Espera máxima por trava de feição na edição de atributo (017 fase 7a e 7b, achado 7 da PR 172), em milissegundos. Valor inicial
# técnico, não medido. Vale como `lock_timeout` (por aquisição de trava) e `statement_timeout` (o comando inteiro, porque o lote
# trava uma linha por vez). Teto: o timeout do gunicorn menos a margem da requisição. Fonte do timeout: a mesma do bloco acima.
# Piso: o lote de decisão reserva uma margem para gravar e responder, e a espera precisa passar dessa margem. A margem é
# `min(MARGEM_PRAZO_LOTE_MS, orçamento // 2)` (`atributos._margem_do_prazo`): o teto configurado, mas nunca mais que metade
# do orçamento, para o menor valor aceito (501 ms) ainda deixar ~251 ms para a primeira trava sem contenção. Por isso a
# partida recusa o valor até 500 ms e o menor aceito é 501 ms (testes em test_settings.py e test_edicao_atributo.py). Valor
# da margem: inicial técnico, não medido.
MARGEM_PRAZO_LOTE_MS = 500
ATRIBUTO_ESPERA_TRAVA_MS = _inteiro_positivo('PHATI_ATRIBUTO_ESPERA_TRAVA_MS', 5000, maximo=GUNICORN_TIMEOUT_S * 1000 - MARGEM_DA_REQUISICAO_MS,
                                             minimo=MARGEM_PRAZO_LOTE_MS + 1)
# Só a resposta do mapa com a flag do Google usa esta política: a Map Tiles API serve sessão, viewport e tiles em
# `tile.googleapis.com`. O MapLibre busca o tile por fetch (`connect-src`) e o desenha como blob (`img-src blob:`, já na do mapa).
GOOGLE_TILES = 'https://tile.googleapis.com'
SECURE_CSP_MAPA_GOOGLE = {**SECURE_CSP_MAPA, 'connect-src': [CSP.SELF, GOOGLE_TILES], 'img-src': [*SECURE_CSP_MAPA['img-src'], GOOGLE_TILES]}
# As páginas de erro e de falha de CSRF recebem a requisição (o padrão do Django não a passa), para levar o nonce.
CSRF_FAILURE_VIEW = 'projeto.paginas.falha_csrf'

# O segredo do link de redefinição vai no fragmento da URL (nunca chega ao servidor) e, por garantia, nenhuma
# resposta deixa o navegador mandar a URL de origem a terceiros (T5.5a item 1; OWASP Forgot Password Cheat Sheet).
# `same-origin`, não `no-referrer`: com `no-referrer` o navegador manda `Origin: null` no POST de formulário e o Django
# recusa por CSRF (medido no Chromium em 2026-10-31: o login dava 403). `same-origin` não envia nada a terceiros.
SECURE_REFERRER_POLICY = 'same-origin'

ROOT_URLCONF = 'projeto.urls'

LANGUAGE_CODE = 'pt-br'
TIME_ZONE = 'America/Sao_Paulo'
USE_TZ = True
DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'


def _configuracao_banco(usuario, senha):
    return {
        'ENGINE': 'django.contrib.gis.db.backends.postgis',  # D114 (b): GeoDjango
        'NAME': os.environ.get('PHATI_BANCO_NOME', 'phati'),
        'HOST': os.environ.get('PHATI_BANCO_HOST', '127.0.0.1'),
        'PORT': os.environ.get('PHATI_BANCO_PORTA', '5432'),
        'USER': os.environ[usuario],
        'PASSWORD': os.environ[senha],
        # Sem prazo, banco sem resposta prenderia um worker do gunicorn por requisição (CodeRabbit, PR #45); a conexão é
        # nova a cada requisição. Sem `statement_timeout` global: cortaria migração e consulta longa legítimas.
        'OPTIONS': {'connect_timeout': 5},
    }


_banco_app = _configuracao_banco('PHATI_BANCO_APP_USUARIO', 'PHATI_BANCO_APP_SENHA')

# `app` é o papel da aplicação: não é dono das tabelas e não tem BYPASSRLS, então a RLS da Fase 4 vale
# para ele (plan.md §Camada de banco). O papel dono só entra no processo que recebe a senha dele
# (migração e testes); no processo web o `default` é o próprio `app`, e `.using()` omitido nunca roda como dono.
DATABASES = {
    'default': (
        _configuracao_banco('PHATI_BANCO_DONO_USUARIO', 'PHATI_BANCO_DONO_SENHA')
        if 'PHATI_BANCO_DONO_SENHA' in os.environ
        else _banco_app
    ),
    'app': {**_banco_app, 'TEST': {'MIRROR': 'default'}},
}

# Pessoa é o usuário do sistema (R1); a senha usa só Argon2id (R3; parâmetros e fonte em identidade/senha.py).
AUTH_USER_MODEL = 'identidade.Pessoa'
PASSWORD_HASHERS = ['identidade.senha.GeradorHashArgon2']
URL_BASE = os.environ.get('PHATI_URL_BASE', 'http://localhost:8000')  # link de redefinição nunca usa o cabeçalho Host (R5)

# Implantação atrás de proxy com TLS (spec 006 R3): o túnel entrega HTTPS ao nginx e este repassa `X-Forwarded-Proto`
# ao app. Só é seguro porque nenhum serviço do compose de implantação publica porta: o único caminho até o app é o túnel.
# Sem a flag (CI, desenvolvimento) nada disto vale. Partida recusada, nunca configuração calada pela metade.
IMPLANTACAO = os.environ.get('PHATI_IMPLANTACAO') == '1'
if IMPLANTACAO:
    _origem = urlsplit(URL_BASE)
    if _origem.scheme != 'https' or not _origem.hostname:
        raise ImproperlyConfigured('PHATI_IMPLANTACAO=1 exige PHATI_URL_BASE com https e host.')
    if _origem.hostname not in ALLOWED_HOSTS:
        raise ImproperlyConfigured('PHATI_IMPLANTACAO=1 exige o host de PHATI_URL_BASE em PHATI_HOSTS_PERMITIDOS.')
    SECURE_PROXY_SSL_HEADER = ('HTTP_X_FORWARDED_PROTO', 'https')
    # Defesa em profundidade além do "Sempre HTTPS" da Cloudflare (CodeRabbit, PR #45): pedido que chegue como http é
    # redirecionado antes de qualquer credencial ser aceita. A sonda fica isenta porque o healthcheck chama o app direto, sem proxy.
    SECURE_SSL_REDIRECT = True
    SECURE_REDIRECT_EXEMPT = [r'^saude$']
    CSRF_TRUSTED_ORIGINS = [f'https://{_origem.netloc}']
    # shortcut: 30 dias sem `includeSubDomains` nem `preload`; subir para 1 ano quando o domínio estiver estável.
    SECURE_HSTS_SECONDS = 30 * 24 * 3600

# Raiz da chave do CPF (plan.md §Autenticação): 32 bytes em base64 urlsafe; as subchaves de busca e de cifra saem
# dela por HKDF (identidade/cpf.py). Gerar: python -c "import base64,os;print(base64.urlsafe_b64encode(os.urandom(32)).decode())"
def _chave_de_32_bytes(nome):
    try:
        bruta = base64.urlsafe_b64decode(os.environ[nome].encode('ascii'))
        # Decodificação tolerante descarta caractere inválido sem avisar; a recodificação confere a forma canônica.
        if len(bruta) != 32 or base64.urlsafe_b64encode(bruta).decode() != os.environ[nome]:
            raise ValueError
    except (KeyError, ValueError) as erro:
        raise ImproperlyConfigured(f'{nome} ausente ou fora do formato base64 urlsafe de 32 bytes.') from erro
    return bruta


CHAVE_CPF = _chave_de_32_bytes('PHATI_CHAVE_CPF')
# Segredo da assinatura do contexto de RLS (permissao/contexto.py): a migração 0004 grava uma cópia em `rls_segredo`,
# que o papel `app` não lê. Mesmo formato da chave do CPF; gerar com o mesmo comando.
SEGREDO_RLS = _chave_de_32_bytes('PHATI_SEGREDO_RLS')

# Sessão de navegador (R15): ociosidade e duração absoluta; o cookie é emitido pela API (Fase 5).
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SECURE = True
SESSION_COOKIE_SAMESITE = 'Lax'
SESSION_COOKIE_AGE = 12 * 3600  # teto absoluto de 12 h; a ociosidade de 30 min vem em sessao.py
SESSAO_OCIOSIDADE_SEGUNDOS = 30 * 60
ACESSO_APLICATIVO_DIAS = 30  # deslizante e teto absoluto desde o login (NIST SP 800-63B-4, AAL1)
# Depois da rotação, o segredo antigo ainda troca por outro durante esta janela (resposta perdida, retry); passada
# a janela, usá-lo é reuso e derruba a sequência. Okta usa 30 s por padrão (0 a 60); Auth0 chama de overlap.
ACESSO_APLICATIVO_JANELA_SEGUNDOS = 30

# Bloqueio por conta (R2): após LIMITE falhas seguidas, BASE segundos, dobrando a cada falha até TETO.
AUTENTICACAO_FALHAS_LIMITE = 5
AUTENTICACAO_BLOQUEIO_BASE_SEGUNDOS = 30
AUTENTICACAO_BLOQUEIO_TETO_SEGUNDOS = 15 * 60

# `ModelBackend` fica porque `sessao.iniciar_sessao` grava o caminho dele; o do CPF vem antes (T5.5a item 2).
AUTHENTICATION_BACKENDS = ['identidade.backend.BackendCpf', 'django.contrib.auth.backends.ModelBackend']

# E-mail só para credenciais (R6); SMTP por configuração.
MAILERS = {
    'default': {
        'BACKEND': 'django.core.mail.backends.smtp.EmailBackend',
        'OPTIONS': {
            'host': os.environ.get('PHATI_EMAIL_HOST', 'localhost'),
            'port': int(os.environ.get('PHATI_EMAIL_PORTA', '587')),
            'username': os.environ.get('PHATI_EMAIL_USUARIO', ''),
            'password': os.environ.get('PHATI_EMAIL_SENHA', ''),
            'use_tls': True,
            'timeout': int(os.environ.get('PHATI_EMAIL_PRAZO', '10')),  # sem prazo, SMTP mudo prenderia o processo (achado do Qodo, PR #9)
        },
    },
}
DEFAULT_FROM_EMAIL = os.environ.get('PHATI_EMAIL_REMETENTE', 'agrion@localhost')

# Pacote offline por fazenda (004b). Diretório das versões gravadas por `gerar_pacote_fazenda`; `pmtiles` e `rio` (rio-pmtiles)
# são as ferramentas externas da geração, só no ambiente de quem gera.
# `or`: o `.env.exemplo` traz as três vazias, e variável vazia não pode virar `Path('')` (a pasta atual) nem comando vazio.
PACOTES_DIR = Path(os.environ.get('PHATI_PACOTES_DIR') or '/pacotes')
# Original e prévia de camada (D114 c): disco privado, no molde de PACOTES_DIR; nunca servido por rota.
CAMADAS_DIR = Path(os.environ.get('PHATI_CAMADAS_DIR') or '/camadas')
# Piso de tempo do convite por CPF, em ms (permissao/convite.py, `convidar_por_cpf`): CPF novo e existente só respondem
# depois dele. 500 ms passa do pior caso medido (396 ms na primeira chamada; 65 a 75 ms em regime, 2026-12-07, 15 rodadas
# por caso). Os testes da suíte põem 0 em `servidor/conftest.py`; o teste do tempo põe o valor de produção.
CONVITE_PISO_DE_TEMPO_MS = _inteiro_positivo('PHATI_CONVITE_PISO_MS', 500, maximo=60_000)  # 60 s: piso maior trava o convite
PMTILES_BIN = os.environ.get('PHATI_PMTILES_BIN') or 'pmtiles'
RIO_BIN = os.environ.get('PHATI_RIO_BIN') or 'rio'
