"""Modelo de anexo e de cota (016 T2.1, R6, R21, R23, R24): CHECKs, estados, arquivamento, eliminação e chaves compostas.

Gravado pelo dono (conexão padrão). A RLS e os privilégios do papel `app` ficam em `test_rls.py` e
`test_migracoes_documento.py`. Dado sintético: nomes e hashes inventados, nenhum arquivo real."""

import uuid

import pytest
from django.db import IntegrityError, transaction
from django.utils import timezone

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
