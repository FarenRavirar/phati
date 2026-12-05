"""Validação do conteúdo de um anexo antes de qualquer chamada externa (016 R4, T3.1).

Confere a assinatura do começo do arquivo (PDF, JPEG, PNG) e a estrutura de DOCX/XLSX pela lista de entradas do ZIP,
sem extrair nada para o disco. Recusa ZIP comum, HTML, SVG, `.docm`/`.xlsm`, macro, embeddings, OLE, `altChunk`,
`attachedTemplate` e relationship externa. Foto é guardada como veio: EXIF e GPS não são removidos (decisão de produto).
"""

import hashlib
import io
import re
import zipfile
import zlib
from dataclasses import dataclass

from catalogo.envios import CARACTERE_PROIBIDO, COMPONENTE_DE_CAMINHO, LIMITE_NOME_ORIGINAL

# shortcut: teto técnico de entradas e de bytes descompactados de um OOXML (zip-bomb), valor inicial não medido;
# subir só com medição de um DOCX/XLSX real da operação.
LIMITE_DE_ENTRADAS = 1000
TAMANHO_DESCOMPACTADO_MAXIMO = 50_000_000
RECURSO_IMAGEM = 'image'  # PDF, JPEG e PNG: a Cloudinary trata como imagem
RECURSO_BRUTO = 'raw'  # DOCX e XLSX: a Cloudinary exige a extensão no public_id
# Extensão aceita -> (tipo canônico, mime, recurso). `jpeg` vira `jpg` (formato que a Cloudinary devolve).
TIPOS = {
    'pdf': ('pdf', 'application/pdf', RECURSO_IMAGEM),
    'jpg': ('jpg', 'image/jpeg', RECURSO_IMAGEM),
    'jpeg': ('jpg', 'image/jpeg', RECURSO_IMAGEM),
    'png': ('png', 'image/png', RECURSO_IMAGEM),
    'docx': ('docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', RECURSO_BRUTO),
    'xlsx': ('xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', RECURSO_BRUTO),
}
_ASSINATURAS = (
    (b'%PDF-', 'pdf'),
    (b'\xff\xd8\xff', 'jpg'),
    (b'\x89PNG\r\n\x1a\n', 'png'),
)
_PREFIXO_ZIP = b'PK\x03\x04'
_ENTRADA_DOCX = 'word/document.xml'
_ENTRADA_XLSX = 'xl/workbook.xml'
_RELS_EXTERNA = re.compile(rb'TargetMode\s*=\s*"External"', re.IGNORECASE)
_MACRO = re.compile(rb'macroEnabled', re.IGNORECASE)
_CONSTRUCAO_PERIGOSA = (b'altChunk', b'attachedTemplate')
_NOME_PERIGOSO = re.compile(r'(?i)(vbaproject\.bin$|/embeddings/|^embeddings/|oleobject|activex)')
_MARCADORES_DE_HTML_OU_SVG = re.compile(rb'^\s*(<!doctype|<\?xml|<html|<svg|<script)', re.IGNORECASE)
MENSAGEM_NAO_ACEITO = 'Formato de arquivo não aceito.'


class ConteudoRecusado(ValueError):
    """Arquivo recusado antes de qualquer chamada externa. A mensagem diz o motivo, nunca o conteúdo."""


@dataclass(frozen=True)
class Conteudo:
    tipo: str  # pdf, jpg, png, docx ou xlsx
    mime: str
    recurso: str  # `image` ou `raw`
    extensao: str  # igual a `tipo`: é o que entra no public_id de `raw` e no formato
    sha256: str
    nome_exibicao: str
    tamanho_bytes: int


def nome_sanitizado(bruto):
    """Último componente do nome, sem controle, nulo nem `<>`, cortado em 255 (molde de `catalogo/envios.py:31-36`).
    Vazio, `.` ou `..` devolve None: quem chama usa `documento.<ext>`."""
    if not isinstance(bruto, str):
        return None
    limpo = CARACTERE_PROIBIDO.sub('', COMPONENTE_DE_CAMINHO.split(bruto)[-1]).strip()[:LIMITE_NOME_ORIGINAL].strip()
    return None if limpo in ('', '.', '..') else limpo


def _tipo_pelo_comeco(dados):
    if _MARCADORES_DE_HTML_OU_SVG.match(dados[:512]):
        raise ConteudoRecusado('HTML e SVG não são aceitos como anexo.')
    for assinatura, tipo in _ASSINATURAS:
        if dados.startswith(assinatura):
            return tipo
    return None


def _zip_aberto(dados):
    if not dados.startswith(_PREFIXO_ZIP):
        return None
    try:
        return zipfile.ZipFile(io.BytesIO(dados))
    except zipfile.BadZipFile:
        raise ConteudoRecusado(MENSAGEM_NAO_ACEITO) from None


def _inspecionar_ooxml(zf):
    """DOCX ou XLSX pela lista de entradas e pelo conteúdo dos poucos XML de controle, sem extrair (R4)."""
    infos = zf.infolist()
    if len(infos) > LIMITE_DE_ENTRADAS:
        raise ConteudoRecusado('Arquivo com entradas demais.')
    if sum(info.file_size for info in infos) > TAMANHO_DESCOMPACTADO_MAXIMO:
        raise ConteudoRecusado('Arquivo descompactado grande demais.')
    nomes = {info.filename for info in infos}
    if any(_NOME_PERIGOSO.search(nome) for nome in nomes):
        raise ConteudoRecusado('Arquivo com macro, objeto incorporado ou embeddings.')
    if _ENTRADA_DOCX in nomes:
        tipo, principal = 'docx', _ENTRADA_DOCX
    elif _ENTRADA_XLSX in nomes:
        tipo, principal = 'xlsx', _ENTRADA_XLSX
    else:
        raise ConteudoRecusado(MENSAGEM_NAO_ACEITO)
    try:
        for nome in nomes:
            if nome.endswith('.rels') and _RELS_EXTERNA.search(zf.read(nome)):
                raise ConteudoRecusado('Arquivo com relação externa.')
        if _MACRO.search(zf.read('[Content_Types].xml')):
            raise ConteudoRecusado('Arquivo com macro habilitada.')
        xml_principal = zf.read(principal)
        if any(marca in xml_principal for marca in _CONSTRUCAO_PERIGOSA):
            raise ConteudoRecusado('Arquivo com construção perigosa.')
    except (zipfile.BadZipFile, zlib.error, KeyError, RuntimeError, NotImplementedError):
        raise ConteudoRecusado(MENSAGEM_NAO_ACEITO) from None
    return tipo


def validar(dados, nome=None):
    """Confere o conteúdo e o nome e devolve o `Conteudo`. Qualquer recusa levanta `ConteudoRecusado` antes de gravar."""
    if not isinstance(dados, (bytes, bytearray)) or not dados:
        raise ConteudoRecusado('Arquivo vazio.')
    dados = bytes(dados)
    tipo = _tipo_pelo_comeco(dados)
    if tipo is None:
        zf = _zip_aberto(dados)
        if zf is None:
            raise ConteudoRecusado(MENSAGEM_NAO_ACEITO)
        with zf:
            tipo = _inspecionar_ooxml(zf)
    sem_caminho = nome_sanitizado(nome)
    extensao_do_nome = sem_caminho.rsplit('.', 1)[-1].lower() if sem_caminho and '.' in sem_caminho else None
    if extensao_do_nome is not None and TIPOS.get(extensao_do_nome, (None,))[0] != tipo:
        # `.docm`/`.xlsm` caem aqui: a extensão não bate com o conteúdo aceito, e não existe em TIPOS.
        raise ConteudoRecusado('Extensão não corresponde ao conteúdo do arquivo.')
    canonico, mime, recurso = TIPOS[tipo if extensao_do_nome is None else extensao_do_nome]
    nome_exibicao = sem_caminho or f'documento.{canonico}'
    return Conteudo(
        tipo=canonico, mime=mime, recurso=recurso, extensao=canonico,
        sha256=hashlib.sha256(dados).hexdigest(), nome_exibicao=nome_exibicao, tamanho_bytes=len(dados),
    )
