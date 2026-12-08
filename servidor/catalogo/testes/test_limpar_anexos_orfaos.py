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
from catalogo.models import CategoriaDocumento, Documento
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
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
    operador = str(base['admin'].pk)
    saida = io.StringIO()
    with pytest.raises(CommandError, match='sem permissão de plataforma'):
        call_command('limpar_anexos_orfaos', '--operador', operador, stdout=saida)


def test_operador_inexistente_e_recusado(base, arm):
    saida = io.StringIO()
    with pytest.raises(CommandError, match='operador não encontrado'):
        call_command('limpar_anexos_orfaos', '--operador', '999999', stdout=saida)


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


def test_eliminado_com_falha_no_provedor_vira_orfao_e_a_limpeza_apaga(base, arm):
    """Falha do apagar depois da eliminação: a linha fica eliminada, o asset sem linha é órfão e a limpeza o remove."""
    documento = _enviar(base)
    public_id = documento.cloud_public_id
    arm.falhar_em = 'apagar'
    documentos.eliminar_documento(base['admin'], documento, 'Motivo')
    arm.falhar_em = None
    assert (public_id, 'image') in arm.objetos
    _envelhecer_asset(arm, public_id)
    _rodar(base)
    assert (public_id, 'image') not in arm.objetos
    documento.refresh_from_db()
    assert (documento.estado, documento.cloud_public_id) == ('eliminado', None)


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


def test_corrida_em_que_o_envio_vence_preserva_o_ativo(base, arm, monkeypatch):
    """A limpeza selecionou a linha, mas o upload já a tornou `ativo`: a transição CAS não afeta a linha e o asset fica.
    O `pendente` que vence a corrida não pode ser apagado por engano (#5)."""
    documento = _enviar(base)
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    # injeta a linha, já ativa, como se tivesse sido selecionada antes de o upload terminar
    monkeypatch.setattr(documentos, '_linhas_interrompidas',
                        lambda limite: [(documento.pk, documento.cloud_public_id, 'image')])
    _rodar(base)
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    assert (documento.cloud_public_id, 'image') in arm.objetos


def test_apagar_ok_e_listar_falhar_nao_reverte_o_falhou(base, arm, monkeypatch):
    """A transição para `falhou` commita antes do `apagar`; falha posterior da listagem não a desfaz (#5)."""
    documento = _enviar(base)
    Documento.objects.filter(pk=documento.pk).update(estado='pendente')
    _envelhecer_linha(documento)

    def listar_com_falha(prefixo):
        raise FalhaDeArmazenamento('Armazenamento indisponível: rede ou prazo estourado.')

    monkeypatch.setattr(arm, 'listar', listar_com_falha)
    with pytest.raises(CommandError, match='armazenamento indisponível'):
        _rodar(base)
    documento.refresh_from_db()
    assert documento.estado == 'falhou'  # já commitado, apesar da falha da listagem
    assert (documento.cloud_public_id, 'image') not in arm.objetos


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


def test_asset_com_linha_ativa_recente_nao_conta_como_ignorado(base, arm):
    """A existência da linha é conferida antes da idade: documento ativo recente não entra em `ignorados` (achado B)."""
    documento = _enviar(base)  # ativo, criado agora, sem envelhecer
    saida = _rodar(base)
    assert (documento.cloud_public_id, 'image') in arm.objetos
    assert '0 ignorado(s)' in saida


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


def test_idade_minima_padrao_vem_do_ambiente(base, arm, settings):
    """Sem `--idade-minima-segundos`, a idade é `ANEXO_IDADE_MINIMA_SEGUNDOS` (padrão 1 h). Com 120 s de idade e 60 s de
    padrão do ambiente, o asset é órfão; com o padrão de 3600 s, não."""
    arm.enviar(PDF, public_id='anexos/1/padrao', resource_type='image', tags=(TAG_ANEXO,))
    arm.objetos[('anexos/1/padrao', 'image')]['criado_em'] = timezone.now() - timedelta(seconds=120)
    settings.ANEXO_IDADE_MINIMA_SEGUNDOS = 3600
    _rodar(base)
    assert ('anexos/1/padrao', 'image') in arm.objetos  # 120 s < 3600 s: ainda não é órfão
    settings.ANEXO_IDADE_MINIMA_SEGUNDOS = 60
    _rodar(base)
    assert arm.objetos == {}  # 120 s > 60 s: o ambiente manda


def test_idade_minima_nunca_e_menor_que_o_prazo_do_upload(base, arm):
    """`--idade-minima-segundos 1` não pode cancelar um envio em curso: o piso é `ANEXO_PRAZO_SEGUNDOS` (#5)."""
    arm.enviar(PDF, public_id='anexos/1/emcurso', resource_type='image', tags=(TAG_ANEXO,))
    arm.objetos[('anexos/1/emcurso', 'image')]['criado_em'] = timezone.now() - timedelta(seconds=5)
    _rodar(base, '--idade-minima-segundos', '1')
    assert ('anexos/1/emcurso', 'image') in arm.objetos  # 5 s < prazo do upload: ainda pode estar subindo


# --- Idempotência ---------------------------------------------------------------------------------------------------------


def test_rodar_duas_vezes_nao_duplica_nem_falha(base, arm):
    documento = _enviar(base)
    Documento.objects.filter(pk=documento.pk).update(estado='pendente')
    _envelhecer_linha(documento)
    arm.enviar(PDF, public_id='anexos/1/orfao', resource_type='image', tags=(TAG_ANEXO,))
    _envelhecer_asset(arm, 'anexos/1/orfao')
    primeira = _rodar(base)
    segunda = _rodar(base)
    assert '1 asset(s) sem linha apagado(s)' in primeira  # a primeira rodada acha e apaga o órfão
    assert '0 asset(s) sem linha apagado(s)' in segunda  # a segunda não acha mais nada
    assert arm.objetos.get((documento.cloud_public_id, 'image')) is None
