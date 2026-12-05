"""Validação de conteúdo de anexo (016 R4, T3.1): assinatura, OOXML sem extrair, recusa hostil e nome sanitizado.

Dado sintético: os arquivos são montados em memória, sem nada de cliente e sem rede. Caminho feliz e infeliz."""

import hashlib
import io
import zipfile

import pytest

from catalogo import conteudo_documento
from catalogo.conteudo_documento import ConteudoRecusado, nome_sanitizado, validar

PDF = b'%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n'
PNG = b'\x89PNG\r\n\x1a\n' + b'\x00\x00\x00\rIHDR' + b'\x00' * 20
JPEG_COM_EXIF = b'\xff\xd8\xff\xe1\x00\x16Exif\x00\x00GPS-SINTETICO-10.0,-20.0\xff\xd9'
CONTENT_TYPES_DOCX = (b'<?xml version="1.0"?><Types><Default Extension="xml" ContentType="application/xml"/>'
                      b'<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-'
                      b'officedocument.wordprocessingml.document.main+xml"/></Types>')
DOCUMENTO_DOCX = b'<w:document><w:body><w:p><w:r><w:t>texto sintetico</w:t></w:r></w:p></w:body></w:document>'
WORKBOOK = b'<workbook><sheets><sheet name="Plan1" sheetId="1"/></sheets></workbook>'


def _zip(entradas):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as zf:
        for nome, conteudo in entradas.items():
            zf.writestr(nome, conteudo)
    return buffer.getvalue()


def _docx(**extra):
    entradas = {'[Content_Types].xml': CONTENT_TYPES_DOCX, 'word/document.xml': DOCUMENTO_DOCX}
    entradas.update(extra)
    return _zip(entradas)


def _xlsx(**extra):
    entradas = {'[Content_Types].xml': b'<Types/>', 'xl/workbook.xml': WORKBOOK}
    entradas.update(extra)
    return _zip(entradas)


# --- Caminho feliz ----------------------------------------------------------------------------------------------------


def test_pdf_valido_e_aceito_com_sha256_do_original():
    conteudo = validar(PDF, 'laudo.pdf')
    assert (conteudo.tipo, conteudo.mime, conteudo.recurso) == ('pdf', 'application/pdf', 'image')
    assert conteudo.sha256 == hashlib.sha256(PDF).hexdigest()
    assert conteudo.nome_exibicao == 'laudo.pdf'
    assert conteudo.tamanho_bytes == len(PDF)


def test_png_valido_e_aceito():
    assert validar(PNG, 'foto.PNG').tipo == 'png'


def test_jpeg_com_exif_e_gps_e_guardado_sem_remover_metadado():
    conteudo = validar(JPEG_COM_EXIF, 'campo.jpeg')
    assert conteudo.tipo == 'jpg'  # jpeg vira jpg, o formato que a Cloudinary devolve
    assert conteudo.sha256 == hashlib.sha256(JPEG_COM_EXIF).hexdigest()  # o hash é do arquivo como veio (sem reescrita)


def test_docx_valido_e_aceito_como_raw():
    conteudo = validar(_docx(), 'contrato.docx')
    assert (conteudo.tipo, conteudo.recurso) == ('docx', 'raw')


def test_xlsx_valido_e_aceito_como_raw():
    assert validar(_xlsx(), 'planilha.xlsx').recurso == 'raw'


def test_nome_sem_extensao_usa_a_extensao_do_conteudo():
    assert validar(PDF).nome_exibicao == 'documento.pdf'


# --- Caminho infeliz: formato, vazio e recusa hostil ------------------------------------------------------------------


@pytest.mark.parametrize('dados', [b'', None, 'texto em str', 42])
def test_vazio_ou_fora_de_bytes_e_recusado(dados):
    with pytest.raises(ConteudoRecusado, match='Arquivo vazio'):
        validar(dados, 'x.pdf')


@pytest.mark.parametrize('dados', [
    b'<!doctype html><html><script>alert(1)</script></html>',
    b'  <html><body>x</body></html>',
    b'<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script/></svg>',
])
def test_html_e_svg_sao_recusados_como_anexo(dados):
    with pytest.raises(ConteudoRecusado, match='HTML e SVG'):
        validar(dados, 'pagina.pdf')


def test_zip_comum_sem_ooxml_e_recusado():
    with pytest.raises(ConteudoRecusado, match='Formato de arquivo não aceito'):
        validar(_zip({'readme.txt': b'texto'}), 'pacote.docx')


def test_zip_quebrado_com_cabecalho_de_zip_e_recusado_sem_detalhe():
    with pytest.raises(ConteudoRecusado, match='Formato de arquivo não aceito'):
        validar(b'PK\x03\x04' + b'\x00' * 40, 'quebrado.docx')


def test_binario_desconhecido_e_recusado():
    with pytest.raises(ConteudoRecusado, match='Formato de arquivo não aceito'):
        validar(b'\x7fELF\x02\x01\x01' + b'\x00' * 20, 'programa.pdf')


# --- Caminho infeliz: macro, embeddings, OLE, altChunk e relação externa -----------------------------------------------


@pytest.mark.parametrize('extra', [
    {'word/vbaProject.bin': b'macro'},
    {'word/embeddings/planilha.xlsx': b'x'},
    {'word/embeddings/oleObject1.bin': b'x'},
    {'xl/activeX/activeX1.bin': b'x'},
])
def test_docx_com_macro_embeddings_ole_ou_activex_e_recusado(extra):
    with pytest.raises(ConteudoRecusado, match='macro, objeto incorporado'):
        validar(_docx(**extra), 'contrato.docx')


def test_docx_com_macro_habilitada_no_content_types_e_recusado():
    habilitado = CONTENT_TYPES_DOCX.replace(b'wordprocessingml.document.main', b'ms-word.document.macroEnabled.main')
    with pytest.raises(ConteudoRecusado, match='macro habilitada'):
        validar(_zip({'[Content_Types].xml': habilitado, 'word/document.xml': DOCUMENTO_DOCX}), 'contrato.docx')


def test_docx_com_altchunk_no_documento_e_recusado():
    documento = DOCUMENTO_DOCX.replace(b'</w:body>', b'<w:altChunk r:id="rId9"/></w:body>')
    with pytest.raises(ConteudoRecusado, match='construção perigosa'):
        validar(_docx(**{'word/document.xml': documento}), 'contrato.docx')


def test_docx_com_attachedtemplate_no_documento_e_recusado():
    documento = DOCUMENTO_DOCX.replace(b'</w:body>', b'<w:attachedTemplate r:id="rId8"/></w:body>')
    with pytest.raises(ConteudoRecusado, match='construção perigosa'):
        validar(_docx(**{'word/document.xml': documento}), 'contrato.docx')


def test_relacao_externa_em_rels_e_recusada():
    rels = b'<Relationships><Relationship Id="r1" Type="x" Target="http://exemplo.invalido/a" TargetMode="External"/></Relationships>'
    with pytest.raises(ConteudoRecusado, match='relação externa'):
        validar(_docx(**{'word/_rels/document.xml.rels': rels}), 'contrato.docx')


def test_xlsx_com_vbaproject_e_recusado():
    with pytest.raises(ConteudoRecusado, match='macro, objeto incorporado'):
        validar(_xlsx(**{'xl/vbaProject.bin': b'macro'}), 'planilha.xlsx')


# --- Caminho infeliz: extensão, zip-bomb e limites --------------------------------------------------------------------


@pytest.mark.parametrize('nome', ['planilha.docm', 'planilha.xlsm', 'pagina.html', 'arquivo.svg', 'pacote.zip'])
def test_extensao_perigosa_ou_que_nao_bate_com_o_conteudo_e_recusada(nome):
    with pytest.raises(ConteudoRecusado, match='Extensão não corresponde'):
        validar(_docx(), nome)


def test_pdf_com_nome_de_docx_e_recusado():
    with pytest.raises(ConteudoRecusado, match='Extensão não corresponde'):
        validar(PDF, 'laudo.docx')


def test_ooxml_com_entradas_demais_e_recusado(monkeypatch):
    monkeypatch.setattr(conteudo_documento, 'LIMITE_DE_ENTRADAS', 3)
    with pytest.raises(ConteudoRecusado, match='entradas demais'):
        validar(_docx(**{'extra/1.xml': b'a', 'extra/2.xml': b'b'}), 'contrato.docx')


def test_ooxml_com_tamanho_descompactado_acima_do_teto_e_recusado(monkeypatch):
    monkeypatch.setattr(conteudo_documento, 'TAMANHO_DESCOMPACTADO_MAXIMO', 100)
    with pytest.raises(ConteudoRecusado, match='descompactado grande demais'):
        validar(_docx(**{'word/media/grande.bin': b'0' * 5000}), 'contrato.docx')


# --- Nome sanitizado ----------------------------------------------------------------------------------------------------


@pytest.mark.parametrize('bruto, esperado', [
    ('../../etc/laudo.pdf', 'laudo.pdf'),
    ('C:\\pasta\\laudo.pdf', 'laudo.pdf'),
    ('laudo\r\nSet-Cookie.pdf', 'laudoSet-Cookie.pdf'),
    ('<b>laudo</b>.pdf', 'b.pdf'),  # a barra separa o componente antes da limpeza: sobra `b>.pdf`, e `>` sai
    ('  .  ', None),
    ('..', None),
    (None, None),
    (12, None),
])
def test_nome_sanitizado_tira_caminho_controle_e_html(bruto, esperado):
    assert nome_sanitizado(bruto) == esperado


def test_nome_longo_e_cortado_no_limite_de_255():
    cortado = nome_sanitizado('a' * 400 + '.pdf')
    assert cortado is not None and len(cortado) == 255
