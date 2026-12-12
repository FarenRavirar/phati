"""Validação do conteúdo de um anexo antes de qualquer chamada externa (016 R4, T3.1).

Confere a assinatura do começo do arquivo (PDF, JPEG, PNG) e a estrutura de DOCX/XLSX pela lista de entradas do ZIP,
sem extrair nada para o disco. Recusa ZIP comum, HTML, SVG, `.docm`/`.xlsm`, macro, embeddings, OLE, `altChunk`,
`attachedTemplate` e relationship externa. Foto é guardada como veio: EXIF e GPS não são removidos (decisão de produto).
"""

import hashlib
import io
import re
import xml.etree.ElementTree as ET
import zipfile
import zlib
from dataclasses import dataclass
from xml.parsers import expat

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
_CONTENT_TYPES = '[Content_Types].xml'
# Parte principal (R4): o manifesto declara o `Override` com o content type dela e a raiz do XML tem o nome esperado.
_PARTE_PRINCIPAL = {
    'docx': (_ENTRADA_DOCX, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml', 'document'),
    'xlsx': (_ENTRADA_XLSX, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', 'workbook'),
}
# Construções perigosas por nome qualificado de elemento (não substring): palavra só no texto é aceita (016 R4).
_CONSTRUCOES_PERIGOSAS = frozenset({'altChunk', 'attachedTemplate'})
# Só métodos de compressão sem código nativo/incomum: stored (0) e deflated (8). BZIP2/LZMA são recusados.
_METODOS_DE_COMPRESSAO = frozenset({zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED})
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
    except (zipfile.BadZipFile, UnicodeDecodeError):
        raise ConteudoRecusado(MENSAGEM_NAO_ACEITO) from None


def _inspecionar_ooxml(zf):
    """DOCX ou XLSX pela lista de entradas e pelo conteúdo dos XML de controle, sem extrair (R4)."""
    infos = zf.infolist()
    if len(infos) > LIMITE_DE_ENTRADAS:
        raise ConteudoRecusado('Arquivo com entradas demais.')
    nomes = {info.filename for info in infos}
    if any(_NOME_PERIGOSO.search(nome) for nome in nomes):
        raise ConteudoRecusado('Arquivo com macro, objeto incorporado ou embeddings.')
    if _ENTRADA_DOCX in nomes:
        tipo = 'docx'
    elif _ENTRADA_XLSX in nomes:
        tipo = 'xlsx'
    else:
        raise ConteudoRecusado(MENSAGEM_NAO_ACEITO)
    if _CONTENT_TYPES not in nomes:
        raise ConteudoRecusado(MENSAGEM_NAO_ACEITO)  # OOXML válido traz os tipos de conteúdo (R4)
    partes = _ler_partes(zf)
    manifesto = partes.get(_CONTENT_TYPES, b'')
    if _tem_macro_habilitada(manifesto):
        raise ConteudoRecusado('Arquivo com macro habilitada.')
    _conferir_parte_principal(tipo, partes)
    _conferir_relacoes(partes)
    for nome, dados in partes.items():
        if nome.endswith('.xml') and _tem_construcao_perigosa(_xml_seguro(dados)):
            raise ConteudoRecusado('Arquivo com construção perigosa.')
    return tipo


def _conferir_parte_principal(tipo, partes):
    """O manifesto declara o `Override` da parte principal com o content type certo e a raiz do XML é `document`/`workbook`;
    só ter os nomes das entradas não basta (R4)."""
    parte, content_type, raiz_esperada = _PARTE_PRINCIPAL[tipo]
    manifesto = _xml_seguro(partes[_CONTENT_TYPES])
    declara = any(
        _nome_local(elemento.tag) == 'Override' and elemento.get('PartName') == f'/{parte}'
        and elemento.get('ContentType') == content_type
        for elemento in manifesto.iter()
    )
    if not declara:
        raise ConteudoRecusado(MENSAGEM_NAO_ACEITO)
    principal = _xml_seguro(partes[parte])
    if _nome_local(principal.tag) != raiz_esperada:
        raise ConteudoRecusado(MENSAGEM_NAO_ACEITO)


def _recusar_dtd(*_):
    raise ConteudoRecusado('Arquivo com DTD ou entidade não aceito.')


def _xml_seguro(dados):
    """Analisa XML recusando DTD e entidade no próprio parser (expat), que descobre a codificação pelos bytes: UTF-16
    LE/BE, com ou sem BOM, e referência de caractere não escapam do handler. Só depois devolve a árvore do
    ElementTree. Sem dependência nova."""
    analisador = expat.ParserCreate()
    analisador.StartDoctypeDeclHandler = _recusar_dtd
    analisador.EntityDeclHandler = _recusar_dtd
    analisador.UnparsedEntityDeclHandler = _recusar_dtd
    try:
        analisador.Parse(dados, True)
        return ET.fromstring(dados)
    except ConteudoRecusado:
        raise
    except (expat.ExpatError, ET.ParseError, LookupError, ValueError):
        raise ConteudoRecusado(MENSAGEM_NAO_ACEITO) from None


def _tem_macro_habilitada(dados):
    """`macroEnabled` pela análise XML dos atributos `ContentType`, não por busca em bytes: vale UTF-16 e referência de
    caractere, e a palavra fora de `ContentType` não recusa (016 R4)."""
    raiz = _xml_seguro(dados)
    return any('macroenabled' in (elemento.get('ContentType') or '').lower() for elemento in raiz.iter())


def _nome_local(tag):
    return tag.rsplit('}', 1)[-1] if isinstance(tag, str) else ''


def _tem_construcao_perigosa(raiz):
    """`altChunk`/`attachedTemplate` pelo nome do elemento, em qualquer parte XML (document, settings, footnotes...)."""
    return any(_nome_local(elemento.tag) in _CONSTRUCOES_PERIGOSAS for elemento in raiz.iter())


def _conferir_relacoes(partes):
    """Relação externa (`.rels`) por análise XML de `Relationship/@TargetMode`, não por regex: aspas simples,
    referências de caractere e UTF-16 valem; relação interna é aceita."""
    for nome, dados in partes.items():
        if not nome.endswith('.rels'):
            continue
        for elemento in _xml_seguro(dados).iter():
            if _nome_local(elemento.tag) == 'Relationship' and elemento.get('TargetMode') == 'External':
                raise ConteudoRecusado('Arquivo com relação externa.')


def _ler_partes(zf):
    """Lê cada entrada conferindo os bytes REALMENTE descompactados (não `file_size`) e só métodos stored/deflated.
    Devolve o conteúdo de `.xml`/`.rels` para a inspeção; o resto é só contabilizado (zip-bomb)."""
    partes = {}
    total = 0
    vistos = set()
    for info in zf.infolist():
        if info.filename in vistos:  # nome repetido: uma cópia ficaria fora da inspeção (o dict guarda por nome)
            raise ConteudoRecusado('Arquivo com nome de entrada duplicado.')
        vistos.add(info.filename)
        if info.compress_type not in _METODOS_DE_COMPRESSAO:
            raise ConteudoRecusado('Método de compressão não aceito.')
        try:
            with zf.open(info) as arquivo:
                conteudo = bytearray()
                while bloco := arquivo.read(65536):
                    total += len(bloco)
                    if total > TAMANHO_DESCOMPACTADO_MAXIMO:
                        raise ConteudoRecusado('Arquivo descompactado grande demais.')
                    conteudo += bloco
        except (zipfile.BadZipFile, zlib.error, RuntimeError, EOFError, UnicodeDecodeError):
            raise ConteudoRecusado(MENSAGEM_NAO_ACEITO) from None
        if info.filename.endswith(('.xml', '.rels')):
            partes[info.filename] = bytes(conteudo)
    return partes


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


def zip_aberto(dados):
    """Chamada pública de `_zip_aberto` (T5.3, planilha do quadro): mesmo comportamento, sem mudar a inspeção."""
    return _zip_aberto(dados)


def inspecionar_ooxml(zf):
    """Chamada pública de `_inspecionar_ooxml` (T5.3, planilha do quadro): mesmo comportamento, sem mudar a inspeção."""
    return _inspecionar_ooxml(zf)
