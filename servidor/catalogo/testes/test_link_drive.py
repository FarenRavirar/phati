"""Validador do link do Google Drive (016 T7B.2, R30, A27): caso feliz e cada caso infeliz da tabela A27.

Sem rede: o socket é bloqueado no teste, então o validador não pode buscar o link (E27). Dado sintético: IDs inventados."""

import socket

import pytest

from catalogo.link_drive import (
    MENSAGEM_LINK_CARACTERE, MENSAGEM_LINK_ESQUEMA, MENSAGEM_LINK_HOST, MENSAGENS_DE_LINK, TAMANHO_MAXIMO, LinkDriveInvalido,
    validar_link_drive,
)

PREFIXO = 'https://drive.google.com/'


@pytest.fixture(autouse=True)
def sem_rede(monkeypatch):
    """Qualquer tentativa de abrir conexão falha: a validação é só texto (E27)."""

    def bloqueado(*_argumentos, **_opcoes):
        raise AssertionError('o validador não pode abrir conexão')

    monkeypatch.setattr(socket, 'socket', bloqueado)
    monkeypatch.setattr(socket, 'create_connection', bloqueado)


# --- Caminho feliz -------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize('link', [
    'https://drive.google.com/file/d/ID_SINTETICO/view',
    'https://docs.google.com/document/d/ID_SINTETICO/edit',
    'https://drive.google.com/drive/folders/ID_SINTETICO',  # pasta do Drive: o mesmo host
    'https://docs.google.com/spreadsheets/d/ID_SINTETICO/edit',  # planilha (mantenedor, 2026-12-07)
    'https://docs.google.com/presentation/d/ID_SINTETICO/edit',  # apresentação
    'https://docs.google.com/forms/d/ID_SINTETICO/viewform',  # formulário
    'https://docs.google.com/forms/d/e/ID_SINTETICO/viewform',  # formulário publicado
    'https://forms.gle/ID_SINTETICO',  # encurtador de formulário (mantenedor, 2026-12-07)
    'https://drive.google.com/' + 'a' * (TAMANHO_MAXIMO - len(PREFIXO)),  # exatamente no limite
])
def test_link_do_drive_valido_devolve_o_mesmo_texto(link):
    assert validar_link_drive(link) == link


# --- Caminho infeliz: A27 ------------------------------------------------------------------------------------------------


@pytest.mark.parametrize('link', [
    'http://drive.google.com/x',  # esquema http
    'http://forms.gle/x',  # esquema http no encurtador
    'https://forms.gle.evil.com/x',  # host por sufixo no encurtador
    'javascript:alert(1)',
    'data:text/html,x',
    'ftp://drive.google.com/x',
    'https://drive.google.com.evil.com/x',  # host por sufixo
    'https://evil.com/drive.google.com/x',  # o nome do Drive só no caminho
    'https://drive.google.com./x',  # ponto final no host
    'https://usuario@drive.google.com/x',  # userinfo
    'https://drive.google.com:8443/x',  # porta
    'https://drive.google.com:443/x',  # porta explícita, mesmo a padrão
    'https://drive.google.com/x\r\nSet-Cookie: a=b',  # CR/LF: injeção de cabeçalho
    'https://drive.google.com/x y',  # espaço
    'https://drive.google.com/x ',  # espaço Unicode
    'https://drive.google.com/x\t',  # controle
    '',  # vazio
    '   ',  # só espaços
    'https:///x',  # sem host
    PREFIXO + 'a' * (TAMANHO_MAXIMO + 1 - len(PREFIXO)),  # 2049 caracteres
])
def test_link_invalido_e_recusado(link):
    with pytest.raises(LinkDriveInvalido):
        validar_link_drive(link)


@pytest.mark.parametrize('valor', [None, 123, b'https://drive.google.com/x'])
def test_valor_que_nao_e_texto_e_recusado(valor):
    with pytest.raises(LinkDriveInvalido):
        validar_link_drive(valor)


# --- Maiúsculas: a CHECK do banco é case-sensitive (achado 6); `urlsplit` põe o esquema e o host em minúsculas ----------------


@pytest.mark.parametrize('link', ['HTTPS://drive.google.com/x', 'Https://drive.google.com/x'])
def test_esquema_em_maiusculas_e_recusado_com_mensagem_de_esquema(link):
    with pytest.raises(LinkDriveInvalido) as erro:
        validar_link_drive(link)
    assert str(erro.value) == MENSAGEM_LINK_ESQUEMA


@pytest.mark.parametrize('link', ['https://DRIVE.google.com/x', 'https://Docs.google.com/x', 'https://FORMS.GLE/x'])
def test_host_em_maiusculas_e_recusado_com_mensagem_de_host(link):
    with pytest.raises(LinkDriveInvalido) as erro:
        validar_link_drive(link)
    assert str(erro.value) == MENSAGEM_LINK_HOST


def test_caminho_mantem_maiusculas_porque_e_sensivel():
    # Só o esquema e o host são normalizados na regra; o caminho do Drive segue como o usuário digitou.
    assert validar_link_drive('https://drive.google.com/file/d/ID_SINTETICO_Abc/view') == (
        'https://drive.google.com/file/d/ID_SINTETICO_Abc/view')


@pytest.mark.parametrize('caractere', [chr(codigo) for codigo in range(0x20)] + ['\x7f', ' ', ' ', '　'])
def test_controle_e_espaco_unicode_no_link_sao_recusados(caractere):
    with pytest.raises(LinkDriveInvalido) as erro:
        validar_link_drive('https://drive.google.com/x' + caractere)
    assert str(erro.value) == MENSAGEM_LINK_CARACTERE


def test_classe_de_proibidos_bate_com_controle_ou_espaco_em_todo_codepoint():
    # Medido sobre todo o espaço Unicode (0x110000 pontos): o regex recusa exatamente os controles e os espaços de `str`.
    from catalogo.link_drive import _CARACTERE_PROIBIDO
    for codigo in range(0x110000):
        caractere = chr(codigo)
        esperado = codigo < 0x20 or codigo == 0x7f or caractere.isspace()
        assert bool(_CARACTERE_PROIBIDO.search(caractere)) == esperado, hex(codigo)


def test_colchete_mal_formado_e_recusado_sem_estourar():
    # `urlsplit` levanta ValueError para IPv6 malformado; o validador converte em recusa, não em erro 500.
    with pytest.raises(LinkDriveInvalido):
        validar_link_drive('https://[drive.google.com/x')


# --- Mensagens (mantenedor, 2026-12-07: forms.gle entra na mensagem de host recusado) -------------------------------------


@pytest.mark.parametrize('link', ['https://evil.com/x', 'https://drive.google.com.evil.com/x', 'https://forms.gle.evil.com/x'])
def test_host_recusado_cita_os_tres_hosts_permitidos(link):
    with pytest.raises(LinkDriveInvalido) as erro:
        validar_link_drive(link)
    assert str(erro.value) == MENSAGEM_LINK_HOST


def test_texto_da_mensagem_de_host_e_o_fixo():
    # Comparação com o texto inteiro (não por substring de URL): o formulário mostra exatamente esta frase.
    assert MENSAGEM_LINK_HOST == (
        'Informe um link do Google Drive válido (https://drive.google.com, https://docs.google.com ou https://forms.gle).')


@pytest.mark.parametrize('link', [
    '', '   ', 'http://drive.google.com/x', 'https://usuario@drive.google.com/x', 'https://drive.google.com:8443/x',
    'https://drive.google.com/x y', 'https://[drive.google.com/x', 'https://evil.com/x', 'x' * (TAMANHO_MAXIMO + 1),
])
def test_toda_recusa_usa_mensagem_que_a_rota_aceita(link):
    # A rota só repassa texto de `MENSAGENS_DE_RECUSA`; uma recusa fora do conjunto viraria mensagem genérica.
    with pytest.raises(LinkDriveInvalido) as erro:
        validar_link_drive(link)
    assert str(erro.value) in MENSAGENS_DE_LINK
