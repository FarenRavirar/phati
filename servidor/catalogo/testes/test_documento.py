"""Modelo de anexo e de cota (016 T2.1, R6, R21, R23, R24): CHECKs, estados, arquivamento, eliminação e chaves compostas.

Gravado pelo dono (conexão padrão). A RLS e os privilégios do papel `app` ficam em `test_rls.py` e
`test_migracoes_documento.py`. Dado sintético: nomes e hashes inventados, nenhum arquivo real."""

import uuid

import pytest
from django.db import IntegrityError, connection, transaction
from django.utils import timezone

from catalogo.link_drive import REGEX_LINK_HOST, LinkDriveInvalido, validar_link_drive
from catalogo.models import CategoriaDocumento, CotaArmazenamento, Documento, Estudo, RevisaoEstudo, Tema
from permissao.models import CategoriaDado
from territorio.models import Fazenda

pytestmark = pytest.mark.django_db

SHA = 'a' * 64


@pytest.fixture
def base(cenario, fabrica_pessoa):
    """Pessoa, categoria de documento e de dado, e um estudo na F1 (empresa X)."""
    pessoa = fabrica_pessoa('Pessoa Sintética')
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=30)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')
    return {'pessoa': pessoa, 'categoria': categoria, 'dado': dado, 'estudo': estudo, 'cenario': cenario}


def _documento(base, **campos):
    """Anexo ativo válido por padrão; cada teste troca só o campo que quer testar."""
    dados = {
        'empresa': base['cenario'].x, 'fazenda': base['cenario'].f1, 'categoria_documento': base['categoria'],
        'categoria_dado': base['dado'], 'nome_exibicao': 'Laudo sintético', 'extensao': 'pdf', 'mime': 'application/pdf',
        'tamanho_bytes': 1024, 'sha256': SHA, 'cloud_public_id': f'anexos/{uuid.uuid4()}', 'cloud_resource_type': 'image',
        'cloud_type': 'authenticated', 'cloud_format': 'pdf', 'estado': 'ativo', 'criado_por': base['pessoa'],
    }
    dados.update(campos)
    return Documento.objects.create(**dados)


def _recusa(campos_base, base):
    """Grava com `campos_base` e espera a recusa do banco, numa transação própria para não envenenar o teste."""
    with pytest.raises(IntegrityError), transaction.atomic():
        _documento(base, **campos_base)


# --- Caminho feliz ------------------------------------------------------------------------------------------------------


def test_documento_ativo_valido_e_gravado_com_estado_e_tipo_authenticated(base):
    documento = _documento(base)
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    assert documento.cloud_type == 'authenticated'
    assert documento.validade_em is None  # validade nula não é zero (A14)
    assert documento.cloud_tag == 'phati-anexo'


def test_documento_eliminado_so_com_registro_sombra_e_tamanho_zero(base):
    documento = _documento(base, estado='eliminado', tamanho_bytes=0, nome_exibicao='', extensao='', mime='',
                           sha256='', cloud_public_id=None, cloud_resource_type='', cloud_format='', cloud_type='',
                           eliminado_em=timezone.now(), eliminado_por=base['pessoa'], justificativa_eliminacao='Pedido do titular')
    assert documento.pk is not None


def test_categoria_valida_e_cota_nula_significa_sem_limite(base):
    assert CategoriaDocumento.objects.get(pk=base['categoria'].pk).validade_usual_dias == 30
    cota = CotaArmazenamento.objects.create(fazenda=base['cenario'].f1, empresa=base['cenario'].x,
                                            cota_bytes=None, ajustado_por=base['pessoa'])
    assert cota.cota_bytes is None  # nulo = sem limite; nunca zero
    cota.cota_bytes = 1
    cota.save()  # cota positiva também é aceita
    assert CotaArmazenamento.objects.get(pk=cota.pk).cota_bytes == 1


def test_categoria_sem_validade_usual_e_aceita_com_nulo(base):
    categoria = CategoriaDocumento.objects.create(empresa=base['cenario'].x, nome='Sem validade', validade_usual_dias=None)
    assert categoria.validade_usual_dias is None


# --- Caminho infeliz: CHECKs e chaves --------------------------------------------------------------------------------------


@pytest.mark.parametrize('campos', [
    {'estado': 'desconhecido'},
    {'cloud_type': 'private'},
    {'cloud_resource_type': 'auto'},
    {'sha256': 'XYZ'},
    {'tamanho_bytes': 0},  # tamanho zero só na sombra eliminada
    {'nome_exibicao': '   '},
    {'arquivado_em': timezone.now(), 'arquivado_por': None},  # arquivamento sem quem arquivou
    {'estado': 'arquivado'},  # arquivado exige a data
])
def test_documento_recusa_valor_invalido(base, campos):
    _recusa(campos, base)


@pytest.mark.parametrize('campo', ['nome_exibicao', 'extensao', 'mime', 'sha256', 'cloud_resource_type', 'cloud_type',
                                   'cloud_format'])
def test_documento_fora_de_eliminado_recusa_identidade_vazia(base, campo):
    # Fora da sombra a identidade é obrigatória e não vazia: '' só vale em `eliminado`.
    _recusa({campo: ''}, base)


def test_documento_fora_de_eliminado_recusa_justificativa_preenchida(base):
    _recusa({'justificativa_eliminacao': 'Motivo'}, base)


def test_arquivamento_preenchido_fora_de_arquivado_ou_eliminado_e_recusado(base):
    """#18: `arquivado_em`/`arquivado_por` só existem em `arquivado` (ou depois, em `eliminado`)."""
    _recusa({'arquivado_em': timezone.now(), 'arquivado_por': base['pessoa']}, base)  # estado ativo


def test_eliminado_pode_manter_arquivamento_de_quando_foi_arquivado(base):
    documento = _documento(base, estado='eliminado', tamanho_bytes=0, nome_exibicao='', extensao='', mime='',
                           sha256='', cloud_public_id=None, cloud_resource_type='', cloud_format='', cloud_type='',
                           eliminado_em=timezone.now(), eliminado_por=base['pessoa'], justificativa_eliminacao='Pedido',
                           arquivado_em=timezone.now(), arquivado_por=base['pessoa'])
    assert documento.pk is not None  # arquivado antes de eliminar: a sombra guarda as duas marcas


def test_eliminado_com_identidade_preenchida_e_recusado(base):
    _recusa({'estado': 'eliminado', 'tamanho_bytes': 0, 'eliminado_em': timezone.now(), 'eliminado_por': base['pessoa'],
             'justificativa_eliminacao': 'Pedido'}, base)  # sombra com nome, hash e URL preenchidos


def test_eliminado_sem_justificativa_e_recusado(base):
    _recusa({'estado': 'eliminado', 'tamanho_bytes': 0, 'eliminado_em': timezone.now(), 'eliminado_por': base['pessoa'],
             'justificativa_eliminacao': '', 'nome_exibicao': '', 'extensao': '', 'mime': '', 'sha256': '',
             'cloud_public_id': None, 'cloud_resource_type': '', 'cloud_format': '', 'cloud_type': ''}, base)


def test_revisao_sem_estudo_e_recusada(base):
    revisao = RevisaoEstudo.objects.create(empresa=base['cenario'].x, fazenda=base['cenario'].f1, estudo=base['estudo'],
                                           numero=1, criada_por=base['pessoa'])
    _recusa({'revisao': revisao, 'estudo': None}, base)


def test_categoria_com_validade_zero_ou_nome_vazio_e_recusada(base):
    with pytest.raises(IntegrityError), transaction.atomic():
        CategoriaDocumento.objects.create(empresa=base['cenario'].x, nome='Zero', validade_usual_dias=0)
    with pytest.raises(IntegrityError), transaction.atomic():
        CategoriaDocumento.objects.create(empresa=base['cenario'].x, nome='   ', validade_usual_dias=None)


def test_categoria_ativa_com_mesmo_nome_na_empresa_e_recusada_mas_arquivada_libera(base):
    with pytest.raises(IntegrityError), transaction.atomic():
        CategoriaDocumento.objects.create(empresa=base['cenario'].x, nome='laudo')  # sem diferenciar maiúscula
    antiga = CategoriaDocumento.objects.get(nome='Laudo')
    antiga.arquivada_em = timezone.now()
    antiga.arquivada_por = base['pessoa']
    antiga.arquivamento = uuid.uuid4()
    antiga.save()
    nova = CategoriaDocumento.objects.create(empresa=base['cenario'].x, nome='Laudo')  # arquivada libera o nome
    assert nova.pk is not None


def test_cota_zero_negativa_e_recusada(base):
    for valor in (0, -5):
        fazenda = Fazenda.objects.create(empresa=base['cenario'].x, nome=f'Z{valor}')
        with pytest.raises(IntegrityError), transaction.atomic():
            CotaArmazenamento.objects.create(fazenda=fazenda, empresa=base['cenario'].x, cota_bytes=valor,
                                             ajustado_por=base['pessoa'])


def test_cota_duplicada_na_mesma_fazenda_e_recusada(base):
    CotaArmazenamento.objects.create(fazenda=base['cenario'].f1, empresa=base['cenario'].x, cota_bytes=None,
                                     ajustado_por=base['pessoa'])
    with pytest.raises(IntegrityError), transaction.atomic():
        CotaArmazenamento.objects.create(fazenda=base['cenario'].f1, empresa=base['cenario'].x, cota_bytes=10,
                                         ajustado_por=base['pessoa'])


def test_documento_com_fazenda_de_outra_empresa_e_recusado_pela_chave_composta(base):
    # `empresa` é X e a fazenda é FY (de Y): a FK composta (fazenda_id, empresa_id) recusa, mesmo com o ORM.
    with pytest.raises(IntegrityError), transaction.atomic():
        _documento(base, fazenda=base['cenario'].fy)


def test_documento_com_categoria_de_outra_empresa_e_recusado_pela_chave_composta(base):
    categoria_y = CategoriaDocumento.objects.create(empresa=base['cenario'].y, nome='Outra')
    with pytest.raises(IntegrityError), transaction.atomic():
        _documento(base, categoria_documento=categoria_y)


def test_documento_com_estudo_de_outra_fazenda_e_recusado_pela_chave_composta(base):
    # Estudo é da F1; o anexo aponta a F2 da mesma empresa: a FK (estudo_id, empresa_id, fazenda_id) recusa.
    with pytest.raises(IntegrityError), transaction.atomic():
        _documento(base, fazenda=base['cenario'].f2, estudo=base['estudo'])


# --- Anexo de link do Google Drive (016 T7B.1, R29, R30, R32, A26, A30) -------------------------------------------------

LINK = 'https://drive.google.com/file/d/ID_SINTETICO/view'


def _link(base, **campos):
    """Anexo de link ativo válido por padrão (sem arquivo, sem tamanho); cada teste troca só o campo que quer testar."""
    dados = {
        'origem': 'link_drive', 'link_url': LINK, 'nome_exibicao': 'Laudo por link', 'tamanho_bytes': None,
        'sha256': '', 'cloud_public_id': None, 'cloud_resource_type': '', 'cloud_type': '', 'cloud_format': '',
        'extensao': '', 'mime': '',
    }
    dados.update(campos)
    return _documento(base, **dados)


def _recusa_link(campos_base, base):
    """Grava link com `campos_base` e espera a recusa do banco, numa transação própria."""
    with pytest.raises(IntegrityError), transaction.atomic():
        _link(base, **campos_base)


SOMBRA_DE_LINK = {
    'estado': 'eliminado', 'tamanho_bytes': None, 'eliminado_em': timezone.now(), 'justificativa_eliminacao': 'Pedido',
    'nome_exibicao': '', 'link_url': '',
}


def test_link_drive_ativo_valido_sem_tamanho_nem_identidade_de_arquivo(base):
    link = _link(base)
    link.refresh_from_db()
    assert link.origem == 'link_drive'
    assert link.link_url == LINK
    assert link.estado == 'ativo'  # direto, sem pendente
    assert link.tamanho_bytes is None  # ausente, nunca zero (A26)
    assert link.sha256 == ''
    assert link.cloud_public_id is None


def test_arquivo_segue_com_origem_padrao_e_sem_link(base):
    documento = _documento(base)
    documento.refresh_from_db()
    assert documento.origem == 'arquivo'
    assert documento.link_url == ''
    assert documento.tamanho_bytes == 1024


def test_eliminar_link_deixa_sombra_sem_link_e_sem_tamanho(base):
    link = _link(base, estado='eliminado', eliminado_em=timezone.now(), eliminado_por=base['pessoa'],
                 justificativa_eliminacao='Pedido do titular', nome_exibicao='', link_url='', tamanho_bytes=None)
    assert link.pk is not None  # R32: a sombra guarda só o registro, sem o link


@pytest.mark.parametrize('campos', [
    {'link_url': 'http://drive.google.com/x'},  # sem https
    {'link_url': 'drive.google.com/x'},  # sem esquema
    {'link_url': ''},  # link ativo sem link
    {'sha256': SHA},  # link com hash: identidade de arquivo inventada
    {'tamanho_bytes': 0},  # zero fabricado
    {'tamanho_bytes': 1024},  # tamanho de arquivo em link
    {'cloud_public_id': 'anexos/00000000-0000-0000-0000-000000000002'},  # identidade de nuvem em link
    {'cloud_type': 'authenticated'},
    {'cloud_resource_type': 'image'},
    {'cloud_format': 'pdf'},
    {'mime': 'application/pdf'},
    {'extensao': 'pdf'},
    {'nome_exibicao': ''},  # link sem nome de exibição
    {'nome_exibicao': '   '},
    {'origem': 'desconhecida'},
])
def test_link_drive_recusa_campo_de_arquivo_ou_link_invalido(base, campos):
    _recusa_link(campos, base)


def test_arquivo_com_tamanho_nulo_e_recusado(base):
    # `NULL > 0` passaria na CHECK; o arquivo exige tamanho não nulo.
    _recusa({'tamanho_bytes': None}, base)


def test_arquivo_com_link_preenchido_e_recusado(base):
    _recusa({'link_url': LINK}, base)


def test_link_eliminado_com_link_preenchido_e_recusado(base):
    _recusa_link({**SOMBRA_DE_LINK, 'link_url': LINK, 'eliminado_por': base['pessoa'], 'cloud_public_id': None,
                  'mime': '', 'extensao': '', 'sha256': '', 'cloud_resource_type': '', 'cloud_format': '',
                  'cloud_type': ''}, base)


def test_link_eliminado_com_tamanho_zero_e_recusado(base):
    _recusa_link({**SOMBRA_DE_LINK, 'tamanho_bytes': 0, 'eliminado_por': base['pessoa'], 'mime': '', 'extensao': '',
                  'sha256': '', 'cloud_resource_type': '', 'cloud_format': '', 'cloud_type': ''}, base)


# --- Host e esquema do link: a CHECK do banco e o validador usam a mesma regra (achado 11) -----------------------------------

AMOSTRAS_DE_HOST = [
    'https://drive.google.com/x', 'https://docs.google.com/x', 'https://forms.gle/x', 'https://drive.google.com',
    'https://drive.google.com?x', 'https://drive.google.com#x', 'https://evil.com/x', 'https://drive.google.com.evil.com/x',
    'https://forms.gle.evil.com/x', 'https://DRIVE.google.com/x', 'https://drive.google.com./x',
    'https://drive.google.com:443/x', 'https://usuario@drive.google.com/x', 'http://drive.google.com/x', 'HTTPS://drive.google.com/x',
]


@pytest.mark.parametrize('link', ['HTTPS://drive.google.com/x', 'https://DRIVE.google.com/x'])
def test_banco_recusa_link_com_maiuscula_no_esquema_ou_no_host(link, base):
    # Regressão do achado 6: antes da CHECK de host, o banco aceitava o que o validador já recusa (a CHECK é case-sensitive).
    _recusa_link({'link_url': link}, base)


def test_check_de_host_existe_no_banco_com_o_regex_da_lista_unica():
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid "
            "WHERE t.relname = 'catalogo_documento' AND c.conname = 'documento_link_host'")
        definicao = cursor.fetchone()
    assert definicao is not None, 'CHECK documento_link_host ausente no banco'
    assert REGEX_LINK_HOST in definicao[0]


@pytest.mark.parametrize('link', AMOSTRAS_DE_HOST)
def test_regex_do_banco_aceita_exatamente_o_que_o_validador_aceita(link):
    try:
        validar_link_drive(link)
        validador_aceita = True
    except LinkDriveInvalido:
        validador_aceita = False
    with connection.cursor() as cursor:
        cursor.execute('SELECT %s ~ %s', [link, REGEX_LINK_HOST])
        banco_aceita = cursor.fetchone()[0]
    assert banco_aceita == validador_aceita
