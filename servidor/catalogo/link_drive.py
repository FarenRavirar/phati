"""Validação do link do Google Drive (016 R30, decisões 25 e 26): só análise de texto, sem requisição ao link.

Ponto único de validação: o serviço de anexos chama `validar_link_drive` antes de gravar. A regra segue a igualdade de
host (não sufixo) e o `https` obrigatório, como em OWASP, *Unvalidated Redirects and Forwards Cheat Sheet*
(https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html, consultada na
spec 016). A lista de hosts foi confirmada pelo mantenedor em 2026-12-07 (Drive e Docs: documentos, planilhas,
apresentações e formulários; `forms.gle` aceito em 2026-12-07 por igualdade de host). Pastas do Drive têm o mesmo host.
O link nunca é seguido: sem requisição nem redirecionamento."""

import re
from urllib.parse import urlsplit

TAMANHO_MAXIMO = 2048  # valor inicial técnico, não medido (R30)
HOSTS_PERMITIDOS = frozenset({'drive.google.com', 'docs.google.com', 'forms.gle'})
# Única lista de hosts: a CHECK `documento_link_host` (0007) usa `REGEX_LINK_HOST`, e o teste confere que o banco recusa
# o que este validador recusa. Ordenada para o regex sair igual em todo run.
REGEX_LINK_HOST = '^https://(' + '|'.join(re.escape(host) for host in sorted(HOSTS_PERMITIDOS)) + ')([/?#]|$)'
# Espaço, tabulação, CR, LF e qualquer controle ASCII ou espaço Unicode: o link não pode ter nenhum deles.
# `\s` já cobre \x09-\x0d e \x1c-\x1f (espaços para `str`), então a classe lista só os controles restantes.
_CARACTERE_PROIBIDO = re.compile(r'[\s\x00-\x08\x0e-\x1b\x7f]')

# Mensagens fixas: o formulário mostra estas (a rota só repassa texto de `MENSAGENS_DE_RECUSA`, sem texto de exceção).
MENSAGEM_LINK_VAZIO = 'Informe o link do Google Drive.'
MENSAGEM_LINK_TAMANHO = f'O link passa de {TAMANHO_MAXIMO} caracteres.'
MENSAGEM_LINK_CARACTERE = 'O link não pode ter espaço nem caractere de controle.'
MENSAGEM_LINK_INVALIDO = 'O link não é uma URL válida.'
MENSAGEM_LINK_ESQUEMA = 'O link precisa começar por https://.'
MENSAGEM_LINK_USUARIO = 'O link não pode ter usuário.'
MENSAGEM_LINK_PORTA = 'O link não pode ter porta.'
# Mesmo texto do erro de link em `telas.md` (Erro: link inválido); mudar um exige mudar o outro.
MENSAGEM_LINK_HOST = ('Informe um link do Google Drive válido (https://drive.google.com, https://docs.google.com '
                      'ou https://forms.gle).')
MENSAGENS_DE_LINK = frozenset({
    MENSAGEM_LINK_VAZIO, MENSAGEM_LINK_TAMANHO, MENSAGEM_LINK_CARACTERE, MENSAGEM_LINK_INVALIDO, MENSAGEM_LINK_ESQUEMA,
    MENSAGEM_LINK_USUARIO, MENSAGEM_LINK_PORTA, MENSAGEM_LINK_HOST,
})


class LinkDriveInvalido(ValueError):
    """Link recusado; a mensagem vai ao campo do link no formulário (400), sem o valor digitado."""


def validar_link_drive(texto):
    """Devolve o próprio texto se for um link https de um host do Drive; senão levanta `LinkDriveInvalido`."""
    if not isinstance(texto, str) or texto == '':
        raise LinkDriveInvalido(MENSAGEM_LINK_VAZIO)
    if len(texto) > TAMANHO_MAXIMO:
        raise LinkDriveInvalido(MENSAGEM_LINK_TAMANHO)
    if _CARACTERE_PROIBIDO.search(texto):
        raise LinkDriveInvalido(MENSAGEM_LINK_CARACTERE)
    try:
        partes = urlsplit(texto)
    except ValueError as erro:  # IPv6 malformado etc.: recusa, não deixa estourar
        raise LinkDriveInvalido(MENSAGEM_LINK_INVALIDO) from erro
    # `urlsplit` põe o esquema em minúsculas: HTTPS:// passaria. A CHECK do banco é case-sensitive, então recusa aqui.
    if not texto.startswith('https://'):
        raise LinkDriveInvalido(MENSAGEM_LINK_ESQUEMA)
    if '@' in partes.netloc:
        raise LinkDriveInvalido(MENSAGEM_LINK_USUARIO)
    if ':' in partes.netloc:
        raise LinkDriveInvalido(MENSAGEM_LINK_PORTA)
    # `hostname` sai em minúsculas: a igualdade com `netloc` recusa host em maiúsculas (a CHECK também recusa).
    if partes.hostname not in HOSTS_PERMITIDOS or partes.netloc != partes.hostname:
        raise LinkDriveInvalido(MENSAGEM_LINK_HOST)
    return texto
