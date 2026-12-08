"""Verificação real de anexos (016 T5.1 e T5.3, R3, R18, R19, A18): comando, quatro formatos e falhas, sem rede.

Armazenamento falso (`ArmazenamentoEmMemoria`) e download falso; nenhum dado real. Cada falha de upload, download e delete
é checada nos quatro formatos. O caso de interrupção prova que o `apagar` roda no `finally`.
"""

import http.client
import io
import re
import urllib.error
import urllib.parse

import pytest
from django.conf import settings
from django.core.management import call_command
from django.core.management.base import CommandError

from catalogo.armazenamento import MENSAGEM_ANEXOS_DESLIGADOS, TAG_ANEXO, FalhaDeArmazenamento
from catalogo.management.commands import verificar_anexos as comando
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria

IDS = [formato[0] for formato in comando.FORMATOS]
SUCESSO = 'envio ok; download ok; apagar ok'


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(comando, 'armazenamento_atual', lambda: falso)
    return falso


def _baixar_do(arm):
    """Baixa do armazenamento falso pela URL que ele devolve; confere que a URL traz `expires_at`."""
    def baixar(url):
        partes = urllib.parse.urlsplit(url)
        assert 'expires_at' in urllib.parse.parse_qs(partes.query)
        rt, _, public_id = partes.path.lstrip('/').partition('/')
        objeto = arm.objetos.get((public_id, rt))
        if objeto is None:
            raise FalhaDeArmazenamento('objeto ausente no armazenamento falso.')
        return objeto['dados']
    return baixar


def _falha_no_download(url):
    raise FalhaDeArmazenamento('download recusado pelo armazenamento (HTTP 403)', codigo=403)


def _proibido(url):
    raise AssertionError('download chamado sem armazenamento disponível')


def _conferir_estrutura_pdf(pdf):
    """Confere a estrutura mínima que o provedor exige: cabeçalho, catálogo, Pages, MediaBox, xref com offsets reais."""
    assert pdf.startswith(b'%PDF-1.')
    assert b'/Type /Catalog' in pdf
    assert b'/Type /Pages' in pdf
    assert b'/MediaBox' in pdf
    marca = re.search(rb'startxref\n(\d+)\n%%EOF\n\Z', pdf)
    assert marca is not None, 'sem startxref seguido de %%EOF no fim'
    inicio = int(marca.group(1))
    assert pdf[inicio:inicio + 5] == b'xref\n', 'startxref não aponta para xref'
    cabecalho = re.match(rb'xref\n0 (\d+)\n', pdf[inicio:])
    assert cabecalho is not None, 'xref sem subseção 0 N'
    total = int(cabecalho.group(1))
    assert f'/Size {total}'.encode() in pdf
    entradas = pdf[inicio + cabecalho.end():]
    corpos = {}
    for numero in range(1, total):
        entrada = entradas[numero * 20:(numero + 1) * 20]
        assert re.fullmatch(rb'\d{10} \d{5} [nf] \n', entrada), f'entrada {numero} do xref malformada'
        assert entrada[17:18] == b'n', f'objeto {numero} marcado como livre'
        offset = int(entrada[:10])
        assert pdf[offset:].startswith(f'{numero} 0 obj'.encode()), f'offset do objeto {numero} não aponta para ele'
        corpos[numero] = pdf[offset:].split(b'endobj', 1)[0]
    # Grafo de páginas: trailer -> /Root (Catalog) -> /Pages (Pages) -> /Kids (Page) -> /Parent volta à Pages.
    raiz = re.search(rb'trailer\n<< /Size \d+ /Root (\d+) 0 R', pdf)
    assert raiz is not None, 'trailer sem /Root'
    catalogo = corpos.get(int(raiz.group(1)), b'')
    assert b'/Type /Catalog' in catalogo, '/Root não aponta para o Catalog'
    paginas_ref = re.search(rb'/Pages (\d+) 0 R', catalogo)
    assert paginas_ref is not None, 'Catalog sem /Pages'
    paginas = corpos.get(int(paginas_ref.group(1)), b'')
    assert b'/Type /Pages ' in paginas, '/Pages do Catalog não aponta para um Pages'
    kids = re.search(rb'/Kids \[(\d+) 0 R\]', paginas)
    assert kids is not None, 'Pages sem /Kids'
    pagina = corpos.get(int(kids.group(1)), b'')
    assert b'/Type /Page /' in pagina, '/Kids não aponta para uma Page'
    pai = re.search(rb'/Parent (\d+) 0 R', pagina)
    assert pai is not None, 'Page sem /Parent'
    assert pai.group(1) == paginas_ref.group(1), 'Page /Parent não aponta para a Pages'
    # Página sem /Resources: o provedor recusa o PDF sem o dicionário de recursos da página (achado de review, PR 139).
    assert re.search(rb'/Type /Page /[^\n]*/Resources << >>', pdf), 'página sem /Resources'
    assert b'trailer' in pdf
    assert b'/Root' in pdf


# --- Sucesso e recusa do comando ----------------------------------------------------------------------------------------


def test_sucesso_nos_quatro_formatos_pelo_comando(arm, monkeypatch):
    monkeypatch.setattr(comando, '_baixar', _baixar_do(arm))
    saida = io.StringIO()
    call_command('verificar_anexos', stdout=saida)
    linhas = saida.getvalue().splitlines()
    assert len([linha for linha in linhas if SUCESSO in linha]) == 4
    for rotulo in IDS:
        assert any(linha.startswith(f'{rotulo} (') for linha in linhas)
    assert linhas[-1] == 'verificação de anexos ok: 4 de 4 formato(s)'
    assert arm.objetos == {}  # tudo apagado
    assert arm.chamadas == {'enviar': 4, 'url_de_download': 4, 'apagar': 4, 'listar': 0}


def test_sem_cloudinary_url_o_comando_recusa_sem_enviar_nada(settings, monkeypatch):
    settings.CLOUDINARY_URL = ''
    monkeypatch.setattr(comando, '_baixar', _proibido)
    with pytest.raises(CommandError, match=MENSAGEM_ANEXOS_DESLIGADOS):
        call_command('verificar_anexos', stdout=io.StringIO())


def test_falha_em_um_formato_faz_o_comando_sair_com_erro_sem_URL(arm, monkeypatch):
    monkeypatch.setattr(comando, '_baixar', _falha_no_download)
    saida = io.StringIO()
    with pytest.raises(CommandError) as erro:
        call_command('verificar_anexos', stdout=saida)
    assert str(erro.value) == 'verificação de anexos falhou em 4 de 4 formato(s)'
    assert len(saida.getvalue().splitlines()) == 4  # uma linha por formato, mesmo com falha
    assert arm.objetos == {}  # a falha de download não impediu o apagar de cada formato


def test_saida_nao_traz_segredo_url_nem_assinatura(arm, monkeypatch):
    monkeypatch.setattr(comando, '_baixar', _baixar_do(arm))
    saida = io.StringIO()
    call_command('verificar_anexos', stdout=saida)
    texto = saida.getvalue()
    for proibido in ('signature', 'api_key', 'https://', 'http', 'Location', 'expires_at', 'cloudinary://', 'falso.invalido'):
        assert proibido not in texto


# --- Falhas por formato: upload, download e delete (quatro formatos cada) ------------------------------------------------


@pytest.mark.parametrize('formato', comando.FORMATOS, ids=IDS)
def test_falha_de_upload_marca_envio_pula_download_e_apaga(arm, formato):
    arm.falhar_em = 'enviar'
    ok, linha = comando.verificar_anexos(arm, _baixar_do(arm), formatos=(formato,))[0]
    assert not ok
    assert 'envio falhou' in linha
    assert 'download não executado' in linha
    assert 'apagar ok' in linha  # apagar de asset inexistente é sucesso: idempotente
    assert arm.chamadas['url_de_download'] == 0


@pytest.mark.parametrize('formato', comando.FORMATOS, ids=IDS)
def test_falha_de_download_marca_download_e_apaga_mesmo_assim(arm, formato):
    ok, linha = comando.verificar_anexos(arm, _falha_no_download, formatos=(formato,))[0]
    assert not ok
    assert 'download falhou: download recusado pelo armazenamento (HTTP 403)' in linha
    assert 'apagar ok' in linha
    assert arm.objetos == {}
    assert arm.chamadas['apagar'] == 1


@pytest.mark.parametrize('formato', comando.FORMATOS, ids=IDS)
def test_conteudo_baixado_diferente_do_enviado_falha(arm, formato):
    ok, linha = comando.verificar_anexos(arm, lambda url: b'outro conteudo', formatos=(formato,))[0]
    assert not ok
    assert 'download falhou: conteúdo baixado difere do enviado' in linha
    assert arm.objetos == {}


def _mesmo_tamanho_com_um_byte_trocado(dados):
    """Mesmo comprimento, um bit trocado no meio: só o sha256 vê a diferença (achado 4)."""
    alterado = bytearray(dados)
    alterado[len(alterado) // 2] ^= 0x01
    return bytes(alterado)


@pytest.mark.parametrize('formato', comando.FORMATOS, ids=IDS)
def test_mesmo_tamanho_com_um_byte_trocado_falha_e_apaga(arm, formato):
    dados = formato[3]
    baixado = _mesmo_tamanho_com_um_byte_trocado(dados)
    assert len(baixado) == len(dados)  # o caso é o de tamanho igual, sem outra causa de falha
    ok, linha = comando.verificar_anexos(arm, lambda url: baixado, formatos=(formato,))[0]
    assert not ok
    assert 'download falhou: conteúdo baixado difere do enviado' in linha
    assert arm.objetos == {}
    assert arm.chamadas['apagar'] == 1


@pytest.mark.parametrize('formato', comando.FORMATOS, ids=IDS)
def test_controle_conteudo_identico_ao_enviado_passa(arm, formato):
    dados = formato[3]
    ok, linha = comando.verificar_anexos(arm, lambda url: dados, formatos=(formato,))[0]
    assert ok
    assert SUCESSO in linha


@pytest.mark.parametrize('formato', comando.FORMATOS, ids=IDS)
def test_falha_de_delete_marca_apagar_e_o_asset_fica(arm, formato):
    arm.falhar_em = 'apagar'
    ok, linha = comando.verificar_anexos(arm, _baixar_do(arm), formatos=(formato,))[0]
    assert not ok
    assert 'envio ok; download ok; apagar falhou' in linha
    assert len(arm.objetos) == 1  # o provedor não apagou: o resíduo fica para a limpeza de órfãos


# --- O apagar roda no finally (guarda contra teste vacuoso) ---------------------------------------------------------------


def test_apaga_no_finally_mesmo_quando_uma_interrupcao_escapa(arm):
    """Exceção que não é `Exception` escapa do `_tentar`; só o `finally` garante o apagar do asset já enviado."""
    def interrompido(url):
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        comando.verificar_anexos(arm, interrompido, formatos=(comando.FORMATOS[0],))
    assert arm.objetos == {}
    assert arm.chamadas['apagar'] == 1


# --- Tipo de recurso e tag -----------------------------------------------------------------------------------------------


def test_docx_e_xlsx_usam_resource_type_raw_e_pdf_png_image(arm, monkeypatch):
    enviados = []
    original = arm.enviar

    def espiar(dados, *, public_id, resource_type, tags):
        enviados.append((public_id, resource_type, tags))
        return original(dados, public_id=public_id, resource_type=resource_type, tags=tags)

    monkeypatch.setattr(arm, 'enviar', espiar)
    comando.verificar_anexos(arm, _baixar_do(arm))
    raw = {pid.rsplit('.', 1)[-1]: rt for pid, rt, _ in enviados if '.' in pid.rsplit('/', 1)[-1]}
    imagens = [rt for pid, rt, _ in enviados if '.' not in pid.rsplit('/', 1)[-1]]
    assert raw == {'docx': 'raw', 'xlsx': 'raw'}
    assert imagens == ['image', 'image']
    assert all(pid.startswith('anexos/verificacao/') for pid, _, _ in enviados)
    assert all(TAG_ANEXO in tags for _, _, tags in enviados)


# --- Download real: erros sem URL e timeout ------------------------------------------------------------------------------


class _Resposta:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self):
        return b'conteudo'


def test_baixar_real_usa_o_prazo_do_anexo_e_devolve_os_bytes(monkeypatch):
    usados = {}

    def abrir(alvo, timeout):
        usados['timeout'] = timeout
        return _Resposta()

    monkeypatch.setattr(comando.urllib.request, 'urlopen', abrir)
    assert comando._baixar('https://exemplo.invalido/x') == b'conteudo'
    assert usados['timeout'] == settings.ANEXO_PRAZO_SEGUNDOS


def test_baixar_real_converte_http_error_sem_vazar_a_url(monkeypatch):
    url = 'https://api.cloudinary.com/v1_1/nuvem/image/download?signature=abc&api_key=chave'

    def abrir(alvo, timeout):
        raise urllib.error.HTTPError(url, 403, 'Forbidden', http.client.HTTPMessage(), None)

    monkeypatch.setattr(comando.urllib.request, 'urlopen', abrir)
    with pytest.raises(FalhaDeArmazenamento) as erro:
        comando._baixar(url)
    assert erro.value.codigo == 403
    assert 'signature' not in str(erro.value)
    assert 'https' not in str(erro.value)


def test_baixar_real_converte_erro_de_rede_sem_vazar_a_url(monkeypatch):
    def abrir(alvo, timeout):
        raise urllib.error.URLError('timed out')

    monkeypatch.setattr(comando.urllib.request, 'urlopen', abrir)
    with pytest.raises(FalhaDeArmazenamento, match='rede ou prazo estourado') as erro:
        comando._baixar('https://api.cloudinary.com/v1_1/nuvem/image/download?signature=abc')
    assert erro.value.codigo is None
    assert 'signature' not in str(erro.value)


# --- Estrutura do PDF sintético (regressão: a Cloudinary recusou o PDF de 62 bytes com HTTP 400 "Invalid PDF file") ---


def test_pdf_sintetico_tem_estrutura_valida_para_o_provedor():
    _conferir_estrutura_pdf(comando._pdf())


def test_conferidor_pega_offset_do_xref_deslocado():
    """Controle negativo: o conferidor tem de falhar em PDF com offset errado, senão o teste acima não prova nada."""
    pdf = bytearray(comando._pdf())
    cabecalho = re.search(rb'xref\n0 \d+\n', pdf)
    assert cabecalho is not None
    entrada_1 = cabecalho.end() + 20
    pdf[entrada_1:entrada_1 + 10] = b'%010d' % (int(pdf[entrada_1:entrada_1 + 10]) + 1)
    alterado = bytes(pdf)
    with pytest.raises(AssertionError, match='offset do objeto 1'):
        _conferir_estrutura_pdf(alterado)


def test_conferidor_pega_pdf_sem_xref():
    """Mesmo PDF válido, cortado antes do xref: a falta de startxref tem de ser apontada."""
    pdf = comando._pdf()
    sem_xref = pdf[:pdf.index(b'xref\n')] + b'%%EOF\n'
    with pytest.raises(AssertionError, match='startxref'):
        _conferir_estrutura_pdf(sem_xref)


@pytest.mark.parametrize('de, para', [
    (b'/Root 1 0 R', b'/Root 2 0 R'),  # trailer aponta para a Pages, não para o Catalog
    (b'/Pages 2 0 R', b'/Pages 1 0 R'),  # Catalog aponta para o próprio Catalog
    (b'/Kids [3 0 R]', b'/Kids [2 0 R]'),  # Pages aponta para a própria Pages
    (b'/Parent 2 0 R', b'/Parent 1 0 R'),  # Page aponta o pai para o Catalog
])
def test_conferidor_pega_referencia_de_pagina_para_objeto_errado(de, para):
    """Controle negativo: referência trocada, com o mesmo tamanho (offsets do xref seguem válidos). O conferidor tem de falhar."""
    pdf = comando._pdf()
    assert pdf.count(de) == 1
    trocado = pdf.replace(de, para)
    assert len(trocado) == len(pdf)
    with pytest.raises(AssertionError):
        _conferir_estrutura_pdf(trocado)
