"""Envio com categoria de dado arquivada (spec 016, D180): recusado antes de gravar, nos dois caminhos (arquivo e link).

Caminho feliz (categoria ativa passa), infeliz (arquivada recusada sem linha nova e sem upload) e existente (documento
enviado antes do arquivamento segue com a categoria). Armazenamento falso sem rede. Dado sintético.
"""

import uuid
from datetime import datetime, timezone as fuso

import pytest

from catalogo import documentos
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
from catalogo.models import CategoriaDocumento, Documento, Estudo, Tema
from permissao import categorias_dado as servico_dado
from permissao.models import CategoriaDado

pytestmark = pytest.mark.django_db

AGORA = datetime(2026, 12, 5, 12, 0, tzinfo=fuso.utc)
PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40
LINK = 'https://drive.google.com/file/d/ID_SINTETICO/view'


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def mundo(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Administrador sintético')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=None)
    geral = CategoriaDado.objects.create(empresa=cenario.x, nome='Geral')
    solo = servico_dado.criar_categoria_dado(admin, cenario.x, 'Solo')
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo técnico')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')
    return {'admin': admin, 'categoria': categoria, 'geral': geral, 'solo': solo, 'estudo': estudo, 'cenario': cenario}


def _arquivo(mundo, dado):
    return documentos.enviar_documento(
        mundo['admin'], mundo['cenario'].f1, PDF, 'laudo.pdf', mundo['categoria'], dado, estudo=mundo['estudo'], agora=AGORA)


def test_envio_com_categoria_de_dado_ativa_passa(mundo, arm):
    documento = _arquivo(mundo, mundo['geral'])
    assert documento.estado == 'ativo'
    assert documento.categoria_dado_id == mundo['geral'].pk


def test_envio_de_arquivo_com_categoria_de_dado_arquivada_e_recusado_sem_linha_nem_upload(mundo, arm):
    servico_dado.arquivar_categoria_dado(mundo['admin'], mundo['solo'])
    with pytest.raises(documentos.DocumentoRecusado):
        _arquivo(mundo, mundo['solo'])
    assert not Documento.objects.exists()
    assert arm.objetos == {}


def test_envio_de_link_com_categoria_de_dado_arquivada_e_recusado_sem_linha(mundo):
    servico_dado.arquivar_categoria_dado(mundo['admin'], mundo['solo'])
    with pytest.raises(documentos.DocumentoRecusado):
        documentos.enviar_link(mundo['admin'], mundo['cenario'].f1, LINK, 'Laudo', mundo['categoria'], mundo['solo'],
                               estudo=mundo['estudo'], agora=AGORA)
    assert not Documento.objects.exists()


def test_link_com_categoria_de_dado_ativa_passa(mundo):
    documento = documentos.enviar_link(mundo['admin'], mundo['cenario'].f1, LINK, 'Laudo', mundo['categoria'], mundo['geral'],
                                       estudo=mundo['estudo'], agora=AGORA)
    assert documento.estado == 'ativo'


def test_documento_enviado_antes_do_arquivamento_segue_com_a_categoria(mundo, arm):
    documento = _arquivo(mundo, mundo['solo'])
    servico_dado.arquivar_categoria_dado(mundo['admin'], mundo['solo'])
    documento.refresh_from_db()
    assert documento.estado == 'ativo'  # o que já foi enviado não some nem muda de categoria
    assert documento.categoria_dado_id == mundo['solo'].pk


def test_repetido_com_chave_devolve_o_documento_mesmo_com_categoria_de_dado_arquivada_depois(mundo, arm):
    # CodeRabbit (PR 141): chave de reserva já usada devolve o documento antes de recusar categoria arquivada.
    chave = uuid.uuid4()
    primeiro = documentos.enviar_documento(mundo['admin'], mundo['cenario'].f1, PDF, 'laudo.pdf', mundo['categoria'],
                                           mundo['solo'], estudo=mundo['estudo'], agora=AGORA, chave_envio=chave)
    servico_dado.arquivar_categoria_dado(mundo['admin'], mundo['solo'])
    repetido = documentos.enviar_documento(mundo['admin'], mundo['cenario'].f1, PDF, 'laudo.pdf', mundo['categoria'],
                                           mundo['solo'], estudo=mundo['estudo'], agora=AGORA, chave_envio=chave)
    assert repetido.pk == primeiro.pk
    assert Documento.objects.count() == 1
    assert len(arm.objetos) == 1  # sem upload novo


def test_repetido_de_link_com_chave_devolve_o_documento_mesmo_com_categoria_de_dado_arquivada_depois(mundo):
    chave = uuid.uuid4()
    primeiro = documentos.enviar_link(mundo['admin'], mundo['cenario'].f1, LINK, 'Laudo', mundo['categoria'], mundo['solo'],
                                      estudo=mundo['estudo'], agora=AGORA, chave_envio=chave)
    servico_dado.arquivar_categoria_dado(mundo['admin'], mundo['solo'])
    repetido = documentos.enviar_link(mundo['admin'], mundo['cenario'].f1, LINK, 'Laudo', mundo['categoria'], mundo['solo'],
                                      estudo=mundo['estudo'], agora=AGORA, chave_envio=chave)
    assert repetido.pk == primeiro.pk
    assert Documento.objects.count() == 1


def test_chave_nova_com_categoria_de_dado_arquivada_continua_recusada(mundo, arm):
    servico_dado.arquivar_categoria_dado(mundo['admin'], mundo['solo'])
    chave = uuid.uuid4()  # fora do `raises`: só o envio recusado fica dentro
    with pytest.raises(documentos.DocumentoRecusado):
        documentos.enviar_documento(mundo['admin'], mundo['cenario'].f1, PDF, 'laudo.pdf', mundo['categoria'], mundo['solo'],
                                    estudo=mundo['estudo'], agora=AGORA, chave_envio=chave)
    assert not Documento.objects.exists()
    assert arm.objetos == {}
