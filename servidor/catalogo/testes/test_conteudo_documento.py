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
CONTENT_TYPES_XLSX = (b'<?xml version="1.0"?><Types><Default Extension="xml" ContentType="application/xml"/>'
                      b'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-'
                      b'officedocument.spreadsheetml.sheet.main+xml"/></Types>')
# Namespaces declarados como num DOCX real: o ElementTree recusa prefixo sem declaração (a análise é por elemento).
DOCUMENTO_DOCX = (b'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
                  b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                  b'<w:body><w:p><w:r><w:t>texto sintetico</w:t></w:r></w:p></w:body></w:document>')
SETTINGS_DOCX = (b'<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
                 b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                 b'<w:attachedTemplate r:id="rId8"/></w:settings>')
FOOTNOTES_DOCX = (b'<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
                  b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                  b'<w:footnote w:id="1"><w:altChunk r:id="rId9"/></w:footnote></w:footnotes>')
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
    entradas = {'[Content_Types].xml': CONTENT_TYPES_XLSX, 'xl/workbook.xml': WORKBOOK}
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
    pacote = _zip({'readme.txt': b'texto'})
    with pytest.raises(ConteudoRecusado, match='Formato de arquivo não aceito'):
        validar(pacote, 'pacote.docx')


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
    entrada = _docx(**extra)
    with pytest.raises(ConteudoRecusado, match='macro, objeto incorporado'):
        validar(entrada, 'contrato.docx')


def test_docx_com_macro_habilitada_no_content_types_e_recusado():
    habilitado = CONTENT_TYPES_DOCX.replace(b'wordprocessingml.document.main', b'ms-word.document.macroEnabled.main')
    entrada = _zip({'[Content_Types].xml': habilitado, 'word/document.xml': DOCUMENTO_DOCX})
    with pytest.raises(ConteudoRecusado, match='macro habilitada'):
        validar(entrada, 'contrato.docx')


def test_docx_com_macro_habilitada_utf16_sem_bom_e_recusada():
    """A análise é XML dos atributos `ContentType`: em UTF-16 a busca em bytes não acharia `macroEnabled` (016 R4)."""
    habilitado = CONTENT_TYPES_DOCX.replace(b'wordprocessingml.document.main', b'ms-word.document.macroEnabled.main')
    rels = habilitado.decode('utf-8').encode('utf-16-be')  # BE sem BOM: o parser descobre pelos bytes
    entrada = _zip({'[Content_Types].xml': rels, 'word/document.xml': DOCUMENTO_DOCX})
    with pytest.raises(ConteudoRecusado, match='macro habilitada'):
        validar(entrada, 'contrato.docx')


def test_docx_com_macro_habilitada_por_referencia_de_caractere_e_recusada():
    """`&#109;acroEnabled` vale `macroEnabled` depois da decodificação da entidade pelo parser (016 R4)."""
    habilitado = CONTENT_TYPES_DOCX.replace(b'wordprocessingml.document.main', b'ms-word.document.&#109;acroEnabled.main')
    entrada = _zip({'[Content_Types].xml': habilitado, 'word/document.xml': DOCUMENTO_DOCX})
    with pytest.raises(ConteudoRecusado, match='macro habilitada'):
        validar(entrada, 'contrato.docx')


def test_docx_com_altchunk_no_documento_e_recusado():
    documento = DOCUMENTO_DOCX.replace(b'</w:body>', b'<w:altChunk r:id="rId9"/></w:body>')
    entrada = _docx(**{'word/document.xml': documento})
    with pytest.raises(ConteudoRecusado, match='construção perigosa'):
        validar(entrada, 'contrato.docx')


def test_docx_com_attachedtemplate_no_settings_e_recusado():
    """Instrução em OUTRA parte XML (settings), não só no documento principal (016 R4)."""
    entrada = _docx(**{'word/settings.xml': SETTINGS_DOCX})
    with pytest.raises(ConteudoRecusado, match='construção perigosa'):
        validar(entrada, 'contrato.docx')


def test_docx_com_altchunk_no_footnotes_e_recusado():
    entrada = _docx(**{'word/footnotes.xml': FOOTNOTES_DOCX})
    with pytest.raises(ConteudoRecusado, match='construção perigosa'):
        validar(entrada, 'contrato.docx')


def test_palavra_perigosa_so_no_texto_e_aceita():
    """A análise é por nome de elemento: `altChunk`/`attachedTemplate` como texto comum não recusa (016 R4)."""
    documento = DOCUMENTO_DOCX.replace(b'texto sintetico', b'texto sobre altChunk e attachedTemplate')
    assert validar(_docx(**{'word/document.xml': documento}), 'contrato.docx').tipo == 'docx'


def test_docx_com_attachedtemplate_no_documento_e_recusado():
    documento = DOCUMENTO_DOCX.replace(b'</w:body>', b'<w:attachedTemplate r:id="rId8"/></w:body>')
    entrada = _docx(**{'word/document.xml': documento})
    with pytest.raises(ConteudoRecusado, match='construção perigosa'):
        validar(entrada, 'contrato.docx')


def test_relacao_externa_em_rels_e_recusada():
    rels = b'<Relationships><Relationship Id="r1" Type="x" Target="http://exemplo.invalido/a" TargetMode="External"/></Relationships>'
    entrada = _docx(**{'word/_rels/document.xml.rels': rels})
    with pytest.raises(ConteudoRecusado, match='relação externa'):
        validar(entrada, 'contrato.docx')


def test_relacao_externa_com_aspas_simples_e_referencia_de_caractere_e_recusada():
    """O regex antigo só pegava aspas duplas e o texto literal; a análise XML pega aspas simples e `&#69;`."""
    rels = (b"<Relationships><Relationship Id='r1' Type='x' Target='http://exemplo.invalido/a' "
            b"TargetMode='Exter&#110;al'/></Relationships>")
    entrada = _docx(**{'word/_rels/document.xml.rels': rels})
    with pytest.raises(ConteudoRecusado, match='relação externa'):
        validar(entrada, 'contrato.docx')


def test_relacao_externa_em_rels_utf16_e_recusada():
    rels = ('<?xml version="1.0" encoding="UTF-16"?><Relationships><Relationship Id="r1" Type="x" '
            'Target="http://exemplo.invalido/a" TargetMode="External"/></Relationships>').encode('utf-16')
    entrada = _docx(**{'word/_rels/document.xml.rels': rels})
    with pytest.raises(ConteudoRecusado, match='relação externa'):
        validar(entrada, 'contrato.docx')


def test_relacao_interna_em_rels_e_aceita_como_controle():
    rels = (b'<Relationships><Relationship Id="r1" Type="x" Target="media/imagem.png"/>'
            b'<Relationship Id="r2" Type="y" Target="settings.xml"/></Relationships>')
    assert validar(_docx(**{'word/_rels/document.xml.rels': rels}), 'contrato.docx').tipo == 'docx'


def test_relacao_com_dtd_ou_entidade_e_recusada():
    rels = (b'<!DOCTYPE Relationships [<!ENTITY x "External">]><Relationships>'
            b'<Relationship Id="r1" Type="x" Target="a" TargetMode="&x;"/></Relationships>')
    entrada = _docx(**{'word/_rels/document.xml.rels': rels})
    with pytest.raises(ConteudoRecusado, match='DTD ou entidade'):
        validar(entrada, 'contrato.docx')


@pytest.mark.parametrize('codec', ['utf-16', 'utf-16-le', 'utf-16-be'])
def test_dtd_ou_entidade_em_utf16_com_e_sem_bom_e_recusada(codec):
    """UTF-16 LE/BE, com BOM (`utf-16`) e sem BOM: a recusa vem do parser do expat, não de decodificar o texto (016 R4)."""
    rels = ('<!DOCTYPE Relationships [<!ENTITY x "External">]><Relationships>'
            '<Relationship Id="r1" Type="x" Target="a" TargetMode="&x;"/></Relationships>').encode(codec)
    entrada = _docx(**{'word/_rels/document.xml.rels': rels})
    with pytest.raises(ConteudoRecusado, match='DTD ou entidade'):
        validar(entrada, 'contrato.docx')


@pytest.mark.parametrize('codec', ['utf-16-le', 'utf-16-be'])
def test_relacao_externa_utf16_sem_bom_e_recusada(codec):
    rels = ('<?xml version="1.0" encoding="UTF-16"?><Relationships><Relationship Id="r1" Type="x" '
            'Target="http://exemplo.invalido/a" TargetMode="External"/></Relationships>').encode(codec)
    entrada = _docx(**{'word/_rels/document.xml.rels': rels})
    with pytest.raises(ConteudoRecusado, match='relação externa'):
        validar(entrada, 'contrato.docx')


def test_rels_com_codificacao_desconhecida_vira_conteudo_recusado():
    """`LookupError` do parser (codificação que ele não conhece) vira `ConteudoRecusado`, não vaza para o chamador."""
    rels = b'<?xml version="1.0" encoding="X-NAO-EXISTE"?><Relationships/>'
    entrada = _docx(**{'word/_rels/document.xml.rels': rels})
    with pytest.raises(ConteudoRecusado):
        validar(entrada, 'contrato.docx')


def test_xlsx_com_vbaproject_e_recusado():
    entrada = _xlsx(**{'xl/vbaProject.bin': b'macro'})
    with pytest.raises(ConteudoRecusado, match='macro, objeto incorporado'):
        validar(entrada, 'planilha.xlsx')


# --- Caminho infeliz: manifesto [Content_Types].xml e raiz da parte principal (R4) ---------------------------------------


def test_ooxml_so_com_os_nomes_sem_override_da_parte_principal_e_recusado():
    """Ter as entradas `word/document.xml`/`xl/workbook.xml` não basta: o manifesto precisa declarar o Override."""
    docx = _zip({'[Content_Types].xml': b'<Types/>', 'word/document.xml': DOCUMENTO_DOCX})
    xlsx = _zip({'[Content_Types].xml': b'<Types/>', 'xl/workbook.xml': WORKBOOK})
    for entrada, nome in ((docx, 'contrato.docx'), (xlsx, 'planilha.xlsx')):
        with pytest.raises(ConteudoRecusado, match='Formato de arquivo não aceito'):
            validar(entrada, nome)


def test_docx_com_raiz_que_nao_e_document_e_recusado():
    principal = b'<x:outra xmlns:x="http://exemplo.invalido/x"/>'
    with pytest.raises(ConteudoRecusado, match='Formato de arquivo não aceito'):
        validar(_docx(**{'word/document.xml': principal}), 'contrato.docx')


def test_xlsx_com_raiz_que_nao_e_workbook_e_recusado():
    principal = b'<outra/>'
    with pytest.raises(ConteudoRecusado, match='Formato de arquivo não aceito'):
        validar(_xlsx(**{'xl/workbook.xml': principal}), 'planilha.xlsx')


def test_docx_com_override_de_content_type_errado_e_recusado():
    manifesto = CONTENT_TYPES_DOCX.replace(b'wordprocessingml.document.main', b'wordprocessingml.template.main')
    entrada = _zip({'[Content_Types].xml': manifesto, 'word/document.xml': DOCUMENTO_DOCX})
    with pytest.raises(ConteudoRecusado, match='Formato de arquivo não aceito'):
        validar(entrada, 'contrato.docx')


def _corromper_nome_central(dados):
    """Marca o nome no diretório central como UTF-8 e grava bytes inválidos: o `ZipFile` levanta `UnicodeDecodeError`."""
    data = bytearray(dados)
    pos = data.find(b'PK\x01\x02')
    assert pos != -1
    comprimento = int.from_bytes(data[pos + 28:pos + 30], 'little')
    data[pos + 8:pos + 10] = (int.from_bytes(data[pos + 8:pos + 10], 'little') | 0x800).to_bytes(2, 'little')
    data[pos + 46:pos + 46 + comprimento] = b'\xff' * comprimento
    return bytes(data)


def _corromper_nome_local(dados, alvo):
    """Marca o nome no cabeçalho local como UTF-8 e grava bytes inválidos: ler a entrada levanta `UnicodeDecodeError`."""
    data = bytearray(dados)
    pos = 0
    while (pos := data.find(b'PK\x01\x02', pos)) != -1:
        comprimento = int.from_bytes(data[pos + 28:pos + 30], 'little')
        if bytes(data[pos + 46:pos + 46 + comprimento]) == alvo.encode():
            inicio_local = int.from_bytes(data[pos + 42:pos + 46], 'little')
            comprimento_local = int.from_bytes(data[inicio_local + 26:inicio_local + 28], 'little')
            data[inicio_local + 6:inicio_local + 8] = (
                int.from_bytes(data[inicio_local + 6:inicio_local + 8], 'little') | 0x800).to_bytes(2, 'little')
            data[inicio_local + 30:inicio_local + 30 + comprimento_local] = b'\xff' * comprimento_local
            return bytes(data)
        pos += 4
    raise AssertionError('entrada não encontrada')


def test_zip_com_nome_invalido_no_diretorio_central_vira_conteudo_recusado():
    with pytest.raises(ConteudoRecusado, match='Formato de arquivo não aceito'):
        validar(_corromper_nome_central(_docx()), 'contrato.docx')


def test_zip_com_nome_invalido_no_cabecalho_local_vira_conteudo_recusado():
    with pytest.raises(ConteudoRecusado, match='Formato de arquivo não aceito'):
        validar(_corromper_nome_local(_docx(), 'word/document.xml'), 'contrato.docx')


# --- Caminho infeliz: extensão, zip-bomb e limites --------------------------------------------------------------------


@pytest.mark.parametrize('nome', ['planilha.docm', 'planilha.xlsm', 'pagina.html', 'arquivo.svg', 'pacote.zip'])
def test_extensao_perigosa_ou_que_nao_bate_com_o_conteudo_e_recusada(nome):
    entrada = _docx()
    with pytest.raises(ConteudoRecusado, match='Extensão não corresponde'):
        validar(entrada, nome)


def test_pdf_com_nome_de_docx_e_recusado():
    with pytest.raises(ConteudoRecusado, match='Extensão não corresponde'):
        validar(PDF, 'laudo.docx')


def test_ooxml_com_entradas_demais_e_recusado(monkeypatch):
    monkeypatch.setattr(conteudo_documento, 'LIMITE_DE_ENTRADAS', 3)
    entrada = _docx(**{'extra/1.xml': b'a', 'extra/2.xml': b'b'})
    with pytest.raises(ConteudoRecusado, match='entradas demais'):
        validar(entrada, 'contrato.docx')


def test_ooxml_com_tamanho_descompactado_acima_do_teto_e_recusado(monkeypatch):
    # Teto acima das duas partes de controle e abaixo da mídia: a recusa vem da mídia, não de [Content_Types].xml.
    monkeypatch.setattr(conteudo_documento, 'TAMANHO_DESCOMPACTADO_MAXIMO', len(CONTENT_TYPES_DOCX) + len(DOCUMENTO_DOCX))
    entrada = _docx(**{'word/media/grande.bin': b'0' * 5000})
    with pytest.raises(ConteudoRecusado, match='descompactado grande demais'):
        validar(entrada, 'contrato.docx')


def _adulterar_tamanho_declarado(dados, nome, tamanho):
    """Reduz o `file_size` (central directory) da entrada `nome`, sem mexer nos bytes comprimidos."""
    data = bytearray(dados)
    pos = 0
    while (pos := data.find(b'PK\x01\x02', pos)) != -1:
        comprimento = int.from_bytes(data[pos + 28:pos + 30], 'little')
        if bytes(data[pos + 46:pos + 46 + comprimento]).decode() == nome:
            data[pos + 24:pos + 28] = tamanho.to_bytes(4, 'little')
            return bytes(data)
        pos += 4
    raise AssertionError('entrada não encontrada')


def test_ooxml_com_tamanho_declarado_adulterado_e_recusado():
    """Não confia no `file_size`: a entrada real é grande, o declarado diz 1, e a leitura confere bytes de verdade
    (a fraude do CRC é recusada em vez de o arquivo passar)."""
    adulterado = _adulterar_tamanho_declarado(_docx(**{'word/media/grande.bin': b'0' * 5000}),
                                              'word/media/grande.bin', 1)
    with pytest.raises(ConteudoRecusado):
        validar(adulterado, 'contrato.docx')


def _adulterar_metodo_de_compressao(dados, nome, metodo):
    """Troca o método de compressão na central directory da entrada, sem recomprimir (o leitor confere antes de abrir)."""
    data = bytearray(dados)
    pos = 0
    while (pos := data.find(b'PK\x01\x02', pos)) != -1:
        comprimento = int.from_bytes(data[pos + 28:pos + 30], 'little')
        if bytes(data[pos + 46:pos + 46 + comprimento]).decode() == nome:
            data[pos + 10:pos + 12] = metodo.to_bytes(2, 'little')
            return bytes(data)
        pos += 4
    raise AssertionError('entrada não encontrada')


def test_ooxml_com_metodo_de_compressao_nao_aceito_e_recusado():
    """Método fora de stored/deflated é recusado antes de descomprimir, sem depender do módulo bz2 do Python."""
    adulterado = _adulterar_metodo_de_compressao(_docx(), 'word/document.xml', 99)
    with pytest.raises(ConteudoRecusado, match='compressão'):
        validar(adulterado, 'contrato.docx')


def test_ooxml_com_nome_de_entrada_duplicado_e_recusado():
    """ZIP com o mesmo nome duas vezes: o dict guarda por nome e a cópia perigosa escaparia da inspeção, então recusa."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as zf:
        zf.writestr('[Content_Types].xml', CONTENT_TYPES_DOCX)
        # perigosa primeiro, benigna depois: sem a recusa de duplicado, o dict ficaria com a benigna e o altChunk passaria
        zf.writestr('word/document.xml', DOCUMENTO_DOCX.replace(b'</w:body>', b'<w:altChunk r:id="rId9"/></w:body>'))
        zf.writestr('word/document.xml', DOCUMENTO_DOCX)
    dados = buffer.getvalue()
    with pytest.raises(ConteudoRecusado, match='duplicado'):
        validar(dados, 'contrato.docx')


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
    assert cortado is not None
    assert len(cortado) == 255
