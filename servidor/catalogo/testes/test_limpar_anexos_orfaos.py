"""Limpeza de anexos órfãos (016 T3.3, R1, R11, R12): comando, idade, corrida com `pendente` e idempotência.

Armazenamento falso; o comando roda como o Administrador da plataforma. Nenhuma chamada de rede e nenhum dado real."""

from datetime import timedelta
import io

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.utils import timezone

from catalogo import documentos
from catalogo.armazenamento import ArmazenamentoDesligado, FalhaDeArmazenamento, TAG_ANEXO
from catalogo.documentos import IDADE_MINIMA_ORFAO_SEGUNDOS
from catalogo.models import CategoriaDocumento, Documento
from catalogo.testes.suporte_anexos import ArmazenamentoEmMemoria
from permissao.models import CategoriaDado

pytestmark = pytest.mark.django_db

PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40
HORAS_ATRAS = timezone.now() - timedelta(hours=2)  # mais velho que a idade mínima padrão (1 h)


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def base(cenario, fabrica_pessoa, conceder_direto, plataforma):
    admin = fabrica_pessoa('Administrador sintético')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=None)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    return {'admin': admin, 'plataforma': plataforma, 'categoria': categoria, 'dado': dado, 'cenario': cenario}


def _enviar(base, dados=PDF):
    return documentos.enviar_documento(base['admin'], base['cenario'].f1, dados, 'laudo.pdf', base['categoria'], base['dado'])


def _envelhecer_linha(documento):
    Documento.objects.filter(pk=documento.pk).update(criado_em=HORAS_ATRAS)


def _envelhecer_asset(arm, public_id):
    for chave, objeto in arm.objetos.items():
        if chave[0] == public_id:
            objeto['criado_em'] = HORAS_ATRAS


def _rodar(base, *extra):
    saida = io.StringIO()
    call_command('limpar_anexos_orfaos', '--operador', str(base['plataforma'].pk), *extra, stdout=saida)
    return saida.getvalue()


# --- Comando: caminho infeliz de operador e de configuração --------------------------------------------------------------


def test_operador_sem_permissao_de_plataforma_e_recusado(base, arm):
    with pytest.raises(CommandError, match='sem permissão de plataforma'):
        call_command('limpar_anexos_orfaos', '--operador', str(base['admin'].pk), stdout=io.StringIO())


def test_operador_inexistente_e_recusado(base, arm):
    with pytest.raises(CommandError, match='operador não encontrado'):
        call_command('limpar_anexos_orfaos', '--operador', '999999', stdout=io.StringIO())


@pytest.mark.parametrize('idade', ['0', '-5'])
def test_idade_minima_nao_positiva_e_recusada(base, arm, idade):
    with pytest.raises(CommandError, match='maior que zero'):
        _rodar(base, '--idade-minima-segundos', idade)


def test_anexos_desligados_recusam_o_comando_sem_tocar_em_nada(base, monkeypatch):
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    with pytest.raises(CommandError, match='CLOUDINARY_URL'):
        _rodar(base)


def test_falha_do_provedor_ao_listar_vira_erro_do_comando(base, arm, monkeypatch):
    def listar_com_falha(prefixo):
        raise FalhaDeArmazenamento('Armazenamento indisponível: rede ou prazo estourado.')
    monkeypatch.setattr(arm, 'listar', listar_com_falha)
    with pytest.raises(CommandError, match='armazenamento indisponível'):
        _rodar(base)


# --- Envio interrompido: linha pendente/falhou -----------------------------------------------------------------------------


def test_pendente_antigo_vira_falhou_e_o_asset_sai(base, arm):
    documento = _enviar(base)
    Documento.objects.filter(pk=documento.pk).update(estado='pendente')  # resposta perdida: a linha ficou pendente
    _envelhecer_linha(documento)
    saida = _rodar(base)
    documento.refresh_from_db()
    assert documento.estado == 'falhou'
    assert (documento.cloud_public_id, 'image') not in arm.objetos
    assert '1 asset(s) de linha pendente/falhou apagado(s)' in saida


def test_pendente_recente_nao_e_tocado(base, arm):
    documento = _enviar(base)
    Documento.objects.filter(pk=documento.pk).update(estado='pendente')  # criado agora: ainda pode estar subindo
    _rodar(base)
    documento.refresh_from_db()
    assert documento.estado == 'pendente'
    assert (documento.cloud_public_id, 'image') in arm.objetos


def test_ativo_antigo_nunca_e_apagado(base, arm):
    documento = _enviar(base)
    _envelhecer_linha(documento)
    _rodar(base)
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    assert (documento.cloud_public_id, 'image') in arm.objetos


def test_arquivado_antigo_nunca_e_apagado(base, arm):
    documento = _enviar(base)
    Documento.objects.filter(pk=documento.pk).update(estado='arquivado', arquivado_por=base['admin'], arquivado_em=timezone.now())
    _envelhecer_linha(documento)
    _rodar(base)
    assert (documento.cloud_public_id, 'image') in arm.objetos


def test_corrida_com_pendente_o_envio_que_perde_nao_ativa_e_apaga_o_asset(base, arm, monkeypatch):
    """A limpeza marca `falhou` enquanto o upload corre: o envio não pode virar `ativo` e apaga o próprio asset (CAS)."""
    original_enviar = arm.enviar

    def enviar_com_corrida(dados, **campos):
        resultado = original_enviar(dados, **campos)
        Documento.objects.filter(cloud_public_id=campos['public_id']).update(estado='falhou')  # a limpeza venceu
        return resultado

    monkeypatch.setattr(arm, 'enviar', enviar_com_corrida)
    with pytest.raises(FalhaDeArmazenamento, match='saiu de pendente'):
        _enviar(base)
    (documento,) = Documento.objects.all()
    assert documento.estado == 'falhou'
    assert arm.objetos == {}  # o asset que o envio subiu foi apagado pela compensação


# --- Asset sem linha ------------------------------------------------------------------------------------------------------


def test_asset_sem_linha_antigo_com_tag_e_apagado(base, arm):
    arm.enviar(PDF, public_id='anexos/1/orfao', resource_type='image', tags=(TAG_ANEXO,))
    _envelhecer_asset(arm, 'anexos/1/orfao')
    saida = _rodar(base)
    assert arm.objetos == {}
    assert '1 asset(s) sem linha apagado(s)' in saida


def test_asset_sem_tag_phati_anexo_nunca_e_apagado(base, arm):
    arm.enviar(PDF, public_id='anexos/1/alheio', resource_type='image', tags=('outra-coisa',))
    arm.objetos[('anexos/1/alheio', 'image')]['tags'] = ('outra-coisa',)  # sem a tag que a limpeza exige
    _envelhecer_asset(arm, 'anexos/1/alheio')
    _rodar(base)
    assert ('anexos/1/alheio', 'image') in arm.objetos


def test_asset_sem_data_de_criacao_nao_e_apagado(base, arm):
    arm.enviar(PDF, public_id='anexos/1/semdata', resource_type='image', tags=(TAG_ANEXO,))
    arm.objetos[('anexos/1/semdata', 'image')]['criado_em'] = None  # sem idade não há como provar que é órfão
    _rodar(base)
    assert ('anexos/1/semdata', 'image') in arm.objetos


def test_asset_recente_sem_linha_nao_e_apagado(base, arm):
    arm.enviar(PDF, public_id='anexos/1/recente', resource_type='image', tags=(TAG_ANEXO,))  # criado agora
    _rodar(base)
    assert ('anexos/1/recente', 'image') in arm.objetos


def test_asset_com_linha_ativa_nunca_e_apagado_mesmo_antigo(base, arm):
    documento = _enviar(base)
    _envelhecer_asset(arm, documento.cloud_public_id)
    _rodar(base)
    assert (documento.cloud_public_id, 'image') in arm.objetos


def test_falha_ao_apagar_um_asset_conta_como_ignorado_e_nao_para_a_limpeza(base, arm, monkeypatch):
    arm.enviar(PDF, public_id='anexos/1/a', resource_type='image', tags=(TAG_ANEXO,))
    arm.enviar(PDF, public_id='anexos/1/b', resource_type='image', tags=(TAG_ANEXO,))
    _envelhecer_asset(arm, 'anexos/1/a')
    _envelhecer_asset(arm, 'anexos/1/b')
    apagar_original = arm.apagar

    def apagar_com_falha(public_id, resource_type):
        if public_id == 'anexos/1/a':
            raise FalhaDeArmazenamento('Armazenamento indisponível.')
        apagar_original(public_id, resource_type)

    monkeypatch.setattr(arm, 'apagar', apagar_com_falha)
    saida = _rodar(base)
    assert ('anexos/1/a', 'image') in arm.objetos  # a falha fica para a próxima rodada
    assert ('anexos/1/b', 'image') not in arm.objetos
    assert '1 ignorado(s)' in saida


def test_idade_minima_configuravel_pelo_operador(base, arm):
    arm.enviar(PDF, public_id='anexos/1/curto', resource_type='image', tags=(TAG_ANEXO,))
    arm.objetos[('anexos/1/curto', 'image')]['criado_em'] = timezone.now() - timedelta(seconds=120)
    _rodar(base, '--idade-minima-segundos', '60')
    assert arm.objetos == {}  # 120 s > 60 s: é órfão sob esta idade
    assert IDADE_MINIMA_ORFAO_SEGUNDOS == 3600  # e o padrão técnico continua 1 h


# --- Idempotência ---------------------------------------------------------------------------------------------------------


def test_rodar_duas_vezes_nao_duplica_nem_falha(base, arm):
    documento = _enviar(base)
    Documento.objects.filter(pk=documento.pk).update(estado='pendente')
    _envelhecer_linha(documento)
    arm.enviar(PDF, public_id='anexos/1/orfao', resource_type='image', tags=(TAG_ANEXO,))
    _envelhecer_asset(arm, 'anexos/1/orfao')
    _rodar(base)
    segunda = _rodar(base)
    assert '0 asset(s) sem linha apagado(s)' in segunda
    assert arm.objetos.get((documento.cloud_public_id, 'image')) is None
