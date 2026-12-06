"""Serviço de anexos (016 T3.2, T3.5): envio, download, arquivamento, validade, eliminação, categorias, cota e tela global.

Armazenamento falso (`ArmazenamentoEmMemoria`) trocado no módulo do serviço: nenhuma chamada de rede. Os conjuntos de
dado são sintéticos. Caminho feliz e infeliz; acesso negado é tentado com a pessoa certa, não com a plataforma."""

from datetime import datetime, timedelta, timezone as fuso
from pathlib import Path
import re
import uuid

import pytest
from django.core.exceptions import PermissionDenied
from django.utils import timezone

from catalogo import documentos
from catalogo.armazenamento import AnexosDesligados, ArmazenamentoDesligado, FalhaDeArmazenamento
from catalogo.documentos import CategoriaDesatualizada, CotaExcedida, DocumentoRecusado
from catalogo.models import CategoriaDocumento, CotaArmazenamento, Documento, Estudo, RevisaoEstudo
from catalogo.testes.suporte_anexos import ArmazenamentoEmMemoria
from comum.models import EventoAuditoria
from permissao.models import CategoriaDado
from permissao.pode import esquecer
from territorio.models import Empresa

pytestmark = pytest.mark.django_db

PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40  # 60 bytes; a cota exata do teste usa o tamanho deste conteúdo
PDF_NOVO = PDF[:-40] + b'y' * 40  # mesmo tamanho: a cota que cabe um não cabe o outro
HTML = b'<!doctype html><html><script>alert(1)</script></html>'
AGORA = datetime(2026, 12, 5, 12, 0, tzinfo=fuso.utc)


class ArmazenamentoQueObserva(ArmazenamentoEmMemoria):
    """Anota quanto a fazenda já consome *durante* o upload: a linha `pendente` tem de estar reservando a cota."""

    def __init__(self, fazenda):
        super().__init__()
        self.fazenda = fazenda
        self.uso_durante_upload = None

    def enviar(self, dados, **campos):
        self.uso_durante_upload = documentos.uso_bytes(self.fazenda)
        return super().enviar(dados, **campos)


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def base(cenario, fabrica_pessoa):
    """Categoria de documento com validade usual de 30 dias, categoria de dado e um estudo ativo na F1."""
    from catalogo.models import Tema

    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=30)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')
    return {'categoria': categoria, 'dado': dado, 'estudo': estudo, 'cenario': cenario, 'fabrica': fabrica_pessoa}


def _pessoa(base, nome, cargo, escopo, conceder_direto, categorias=()):
    pessoa = base['fabrica'](nome)
    conceder_direto(pessoa, cargo, escopo, categorias=categorias)
    return pessoa


@pytest.fixture
def admin(base, conceder_direto):
    return _pessoa(base, 'Administrador sintético', base['cenario'].cargos_x['administrador'], base['cenario'].x, conceder_direto)


@pytest.fixture
def curador(base, conceder_direto):
    """Curador com concessão só da F1 (o caso do positivo de categoria da decisão 9)."""
    return _pessoa(base, 'Curador sintético', base['cenario'].cargos_x['curador'], base['cenario'].f1, conceder_direto)


@pytest.fixture
def tecnico(base, conceder_direto):
    return _pessoa(base, 'Técnico sintético', base['cenario'].cargos_x['tecnico'], base['cenario'].x, conceder_direto,
                   categorias=(base['dado'],))


@pytest.fixture
def usuario(base, conceder_direto):
    return _pessoa(base, 'Usuário sintético', base['cenario'].cargos_x['usuario'], base['cenario'].x, conceder_direto,
                   categorias=(base['dado'],))


def _enviar(pessoa, base, dados=PDF, nome='laudo.pdf', **campos):
    campos.setdefault('agora', AGORA)
    return documentos.enviar_documento(pessoa, base['cenario'].f1, dados, nome, base['categoria'], base['dado'], **campos)


def _eventos(acao):
    return list(EventoAuditoria.objects.filter(acao=acao).order_by('pk'))


# --- Envio: caminho feliz ------------------------------------------------------------------------------------------------


def test_envio_feliz_grava_ativo_com_identidade_authenticated_e_tag(base, arm, admin):
    documento = _enviar(admin, base)
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    assert documento.cloud_type == 'authenticated'
    assert documento.cloud_resource_type == 'image'
    assert documento.cloud_public_id.startswith('anexos/')
    assert documento.cloud_format == 'pdf'
    assert documento.tamanho_bytes == len(PDF)
    assert arm.objetos[(documento.cloud_public_id, 'image')]['tags'] == ('phati-anexo',)


def test_envio_docx_vai_como_raw_com_extensao_no_public_id(base, arm, admin):
    from catalogo.testes.test_conteudo_documento import _docx

    documento = _enviar(admin, base, dados=_docx(), nome='contrato.docx')
    assert documento.cloud_resource_type == 'raw'
    assert documento.cloud_public_id.endswith('.docx')


def test_envio_audita_com_tamanho_e_sem_nome_nem_url(base, arm, admin):
    documento = _enviar(admin, base)
    (evento,) = _eventos('documento_enviado')
    assert evento.detalhes['tamanho_bytes'] == len(PDF)
    assert evento.detalhes['documento_id'] == documento.pk
    assert 'nome' not in evento.detalhes
    assert 'nome_exibicao' not in evento.detalhes
    assert 'cloud_public_id' not in evento.detalhes


def test_pendente_reserva_a_cota_durante_o_upload(base, admin, monkeypatch):
    observador = ArmazenamentoQueObserva(base['cenario'].f1)
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: observador)
    _enviar(admin, base)
    assert observador.uso_durante_upload == len(PDF)  # a linha `pendente` já contava antes do upload


# --- Envio: caminho infeliz ----------------------------------------------------------------------------------------------


def test_envio_sem_subir_documento_negado_sem_linha_nem_provedor(base, arm, usuario):
    with pytest.raises(PermissionDenied):
        _enviar(usuario, base)
    assert Documento.objects.count() == 0
    assert arm.chamadas['enviar'] == 0


def test_tecnico_sem_subir_documento_negado(base, arm, tecnico):
    with pytest.raises(PermissionDenied):
        _enviar(tecnico, base)
    assert arm.chamadas['enviar'] == 0


def test_sem_subir_documento_a_recusa_e_404_antes_de_validar_o_conteudo(base, arm, usuario):
    """016 R7: permissão antes do conteúdo; sem `subir_documento` a recusa não vira erro de conteúdo."""
    with pytest.raises(PermissionDenied):
        _enviar(usuario, base, dados=HTML, nome='pagina.pdf')
    assert arm.chamadas['enviar'] == 0


def test_conteudo_invalido_e_recusado_antes_de_criar_linha_e_de_chamar_provedor(base, arm, admin):
    with pytest.raises(DocumentoRecusado, match='HTML e SVG'):
        _enviar(admin, base, dados=HTML, nome='pagina.pdf')
    assert Documento.objects.count() == 0
    assert arm.chamadas['enviar'] == 0


def test_arquivo_acima_do_limite_e_recusado(base, arm, admin, settings):
    settings.ANEXO_TAMANHO_MAXIMO_BYTES = 10
    with pytest.raises(DocumentoRecusado, match='acima do limite'):
        _enviar(admin, base)
    assert Documento.objects.count() == 0


def test_anexos_desligados_recusa_antes_de_criar_linha(base, admin, monkeypatch):
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    with pytest.raises(AnexosDesligados):
        _enviar(admin, base)
    assert Documento.objects.count() == 0


def test_falha_do_provedor_marca_falhou_e_nao_conta_na_cota(base, arm, admin):
    arm.falhar_em = 'enviar'
    with pytest.raises(FalhaDeArmazenamento):
        _enviar(admin, base)
    (documento,) = Documento.objects.all()
    assert documento.estado == 'falhou'
    assert documentos.uso_bytes(base['cenario'].f1) == 0


def test_envio_em_estudo_arquivado_negado(base, arm, admin):
    base['estudo'].arquivada_em = timezone.now()
    base['estudo'].arquivada_por = admin
    base['estudo'].arquivamento = uuid.uuid4()
    base['estudo'].save()
    with pytest.raises(PermissionDenied):
        _enviar(admin, base, estudo=base['estudo'])
    assert arm.chamadas['enviar'] == 0


def test_envio_em_revisao_arquivada_negado(base, arm, admin):
    from catalogo.testes.suporte_area import revisao

    revisao_arquivada = revisao(base['estudo'], admin, estado='arquivada')
    with pytest.raises(PermissionDenied):
        _enviar(admin, base, revisao=revisao_arquivada)
    assert arm.chamadas['enviar'] == 0


def test_categoria_arquivada_nao_aceita_envio(base, arm, admin):
    base['categoria'].arquivada_em = timezone.now()
    base['categoria'].arquivada_por = admin
    base['categoria'].arquivamento = uuid.uuid4()
    base['categoria'].save()
    with pytest.raises(DocumentoRecusado, match='Categoria de documento inválida'):
        _enviar(admin, base)


# --- Validade (R10) ------------------------------------------------------------------------------------------------------


def test_quem_nao_define_validade_recebe_a_usual_imposta_pelo_servidor(base, arm, conceder_direto):
    """Cargo personalizado com `subir_documento` e sem `definir_validade_documento` (R10): a validade enviada é ignorada."""
    from permissao.models import Cargo, CargoPermissao, Permissao

    cargo = Cargo.objects.create(empresa=base['cenario'].x, nome='Sem validade', base='curador', de_base=False)
    codigos = Permissao.objects.filter(codigo__in=['ver', 'baixar_documento', 'subir_documento']).values_list('codigo', flat=True)
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in codigos)
    pessoa = _pessoa(base, 'Sem definir validade', cargo, base['cenario'].x, conceder_direto)
    documento = _enviar(pessoa, base, validade_em=datetime(2030, 1, 1).date())
    assert documento.validade_em == AGORA.date() + timedelta(days=30)


def test_sem_definir_validade_e_sem_validade_usual_ignora_a_data_enviada(base, arm, conceder_direto):
    """Cargo sem `definir_validade_documento`, categoria sem validade usual e data explícita no envio: o servidor impõe
    nulo ("não informado"), nunca zero, e ignora a data mandada (R10/A14)."""
    from permissao.models import Cargo, CargoPermissao, Permissao

    base['categoria'].validade_usual_dias = None
    base['categoria'].save()
    cargo = Cargo.objects.create(empresa=base['cenario'].x, nome='Sem validade nula', base='curador', de_base=False)
    codigos = Permissao.objects.filter(codigo__in=['ver', 'baixar_documento', 'subir_documento']).values_list('codigo', flat=True)
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in codigos)
    pessoa = _pessoa(base, 'Sem validade e sem usual', cargo, base['cenario'].x, conceder_direto)
    documento = _enviar(pessoa, base, validade_em=datetime(2030, 1, 1).date())
    assert documento.validade_em is None


def test_alterar_validade_exige_definir_validade_e_nega_a_outra_pessoa(base, arm, admin, usuario):
    documento = _enviar(admin, base)
    nova_validade = datetime(2031, 1, 1).date()
    with pytest.raises(PermissionDenied):
        documentos.alterar_validade(usuario, documento, nova_validade)
    alterado = documentos.alterar_validade(admin, documento, datetime(2031, 1, 1).date())
    assert alterado.validade_em == datetime(2031, 1, 1).date()
    assert len(_eventos('documento_validade_alterada')) == 1


def test_validade_invalida_e_recusada(base, arm, admin):
    documento = _enviar(admin, base)
    with pytest.raises(DocumentoRecusado, match='Validade inválida'):
        documentos.alterar_validade(admin, documento, 'amanhã')


def test_alterar_validade_de_revisao_em_analise_exige_ver_revisao_em_analise(base, arm, admin, conceder_direto):
    """016 R8: escrita em revisão em análise exige a visibilidade dela, como em `arquivar_documento`, mesmo com
    `definir_validade_documento` no alvo."""
    from permissao.models import Cargo, CargoPermissao, Permissao

    from catalogo.testes.suporte_area import revisao

    revisao_em_analise = revisao(base['estudo'], admin, estado='em_analise')
    documento = _enviar(admin, base, revisao=revisao_em_analise)
    cargo = Cargo.objects.create(empresa=base['cenario'].x, nome='Validade sem análise', base='curador', de_base=False)
    codigos = Permissao.objects.filter(
        codigo__in=['ver', 'baixar_documento', 'definir_validade_documento']).values_list('codigo', flat=True)
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in codigos)
    pessoa = _pessoa(base, 'Define validade sem ver análise', cargo, base['cenario'].f1, conceder_direto)
    nova_validade = datetime(2031, 1, 1).date()
    with pytest.raises(PermissionDenied):
        documentos.alterar_validade(pessoa, documento, nova_validade)


# --- Download (R9) -------------------------------------------------------------------------------------------------------


def test_baixar_devolve_url_com_prazo_da_configuracao_e_audita(base, arm, admin, settings):
    documento = _enviar(admin, base)
    url = documentos.baixar_documento(admin, documento.publico_id, agora=AGORA)
    assert f'expires_at={int(AGORA.timestamp()) + settings.ANEXO_LINK_SEGUNDOS}' in url
    (evento,) = _eventos('documento_baixado')
    assert evento.detalhes == {'documento_id': documento.pk, 'tamanho_bytes': len(PDF)}


def test_baixar_sem_permissao_negado_e_nao_audita(base, arm, admin, usuario):
    documento = _enviar(admin, base)
    with pytest.raises(PermissionDenied):
        documentos.baixar_documento(usuario, documento.publico_id)
    assert _eventos('documento_baixado') == []


def test_baixar_por_outra_empresa_negado(base, arm, admin, conceder_direto):
    documento = _enviar(admin, base)
    intruso = base['fabrica']('Administrador da outra empresa')
    conceder_direto(intruso, base['cenario'].cargos_y['administrador'], base['cenario'].y)
    with pytest.raises(PermissionDenied):
        documentos.baixar_documento(intruso, documento.publico_id)


def test_baixar_eliminado_ou_pendente_responde_como_nao_encontrado(base, arm, admin):
    documento = _enviar(admin, base)
    Documento.objects.filter(pk=documento.pk).update(estado='pendente')
    with pytest.raises(PermissionDenied):
        documentos.baixar_documento(admin, documento.publico_id)


def test_baixar_com_armazenamento_desligado_responde_503_sem_link(base, arm, admin, monkeypatch):
    documento = _enviar(admin, base)
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    with pytest.raises(AnexosDesligados):
        documentos.baixar_documento(admin, documento.publico_id)
    assert _eventos('documento_baixado') == []  # URL antes da auditoria: desligado não deixa evento (R9)


def test_baixar_documento_eliminado_negado_sem_link_nem_evento(base, arm, admin):
    """A linha-sombra mantém o mesmo `publico_id`, mas `eliminado` responde como não encontrado (016 R23)."""
    documento = _enviar(admin, base)
    publico = documento.publico_id
    documentos.eliminar_documento(admin, documento, 'Pedido do titular')
    urls_antes = arm.chamadas['url_de_download']
    with pytest.raises(PermissionDenied):
        documentos.baixar_documento(admin, publico)
    assert arm.chamadas['url_de_download'] == urls_antes
    assert _eventos('documento_baixado') == []


def test_arquivado_baixa_e_sai_da_lista_ativa(base, arm, admin, tecnico):
    documento = _enviar(admin, base)
    documentos.arquivar_documento(admin, documento, agora=AGORA)
    assert documentos.baixar_documento(tecnico, documento.publico_id).startswith('https://falso.invalido/')
    assert documentos.listar_documentos(tecnico, base['cenario'].f1) == []


# --- Lista e contagem (R9, R10) ------------------------------------------------------------------------------------------


def test_lista_mostra_ativo_para_quem_tem_baixar_na_categoria(base, arm, admin, tecnico):
    documento = _enviar(admin, base)
    assert [d.pk for d in documentos.listar_documentos(tecnico, base['cenario'].f1)] == [documento.pk]
    assert documentos.contar_documentos(tecnico, base['cenario'].f1) == 1


def test_lista_sem_baixar_documento_vem_vazia(base, arm, admin, usuario):
    _enviar(admin, base)
    assert documentos.listar_documentos(usuario, base['cenario'].f1) == []
    assert documentos.contar_documentos(usuario, base['cenario'].f1) == 0


def test_tecnico_sem_a_categoria_do_dado_nao_ve_o_documento(base, arm, admin, conceder_direto):
    _enviar(admin, base)
    outra = CategoriaDado.objects.create(empresa=base['cenario'].x, nome='Outra sintética')
    sem_categoria = base['fabrica']('Técnico de outra categoria')
    conceder_direto(sem_categoria, base['cenario'].cargos_x['tecnico'], base['cenario'].x, categorias=(outra,))
    assert documentos.listar_documentos(sem_categoria, base['cenario'].f1) == []


# --- Arquivamento (R8) ---------------------------------------------------------------------------------------------------


def test_arquivar_com_subir_documento_muda_estado_e_audita(base, arm, admin):
    documento = _enviar(admin, base)
    arquivado = documentos.arquivar_documento(admin, documento, agora=AGORA)
    assert arquivado.estado == 'arquivado'
    assert len(_eventos('documento_arquivado')) == 1


def test_arquivar_sem_subir_documento_negado(base, arm, admin, tecnico):
    documento = _enviar(admin, base)
    with pytest.raises(PermissionDenied):
        documentos.arquivar_documento(tecnico, documento, agora=AGORA)
    assert Documento.objects.get(pk=documento.pk).estado == 'ativo'


def test_arquivar_so_documento_ativo(base, arm, admin):
    documento = _enviar(admin, base)
    documentos.arquivar_documento(admin, documento, agora=AGORA)
    with pytest.raises(DocumentoRecusado, match='Só documento ativo'):
        documentos.arquivar_documento(admin, documento, agora=AGORA)


def _arquivar_estudo(estudo, pessoa):
    Estudo.objects.filter(pk=estudo.pk).update(
        arquivada_em=timezone.now(), arquivada_por=pessoa, arquivamento=uuid.uuid4())


def test_arquivar_documento_de_estudo_arquivado_e_negado_mesmo_sem_revisao(base, arm, admin):
    """Mesma regra do envio (uma só função): estudo arquivado nega a escrita mesmo com `revisao_id` nulo."""
    documento = _enviar(admin, base, estudo=base['estudo'])
    assert documento.estudo_id == base['estudo'].pk
    assert documento.revisao_id is None
    _arquivar_estudo(base['estudo'], admin)
    with pytest.raises(PermissionDenied):
        documentos.arquivar_documento(admin, documento, agora=AGORA)
    assert Documento.objects.get(pk=documento.pk).estado == 'ativo'


def test_alterar_validade_de_documento_de_estudo_arquivado_e_negado_mesmo_sem_revisao(base, arm, admin):
    documento = _enviar(admin, base, estudo=base['estudo'])
    assert documento.estudo_id == base['estudo'].pk
    assert documento.revisao_id is None
    _arquivar_estudo(base['estudo'], admin)
    validade = AGORA.date()
    with pytest.raises(PermissionDenied):
        documentos.alterar_validade(admin, documento, validade)
    assert Documento.objects.get(pk=documento.pk).validade_em == documento.validade_em


# --- Eliminação (R23) ----------------------------------------------------------------------------------------------------


def test_eliminar_pelo_administrador_apaga_no_provedor_e_deixa_sombra(base, arm, admin):
    documento = _enviar(admin, base)
    chave = (documento.cloud_public_id, 'image')
    sombra = documentos.eliminar_documento(admin, documento, 'Pedido do titular')
    assert sombra.estado == 'eliminado'  # devolve o registro recarregado, já sombra
    assert sombra.cloud_public_id is None
    assert sombra.nome_exibicao == ''
    documento.refresh_from_db()
    assert documento.estado == 'eliminado'
    assert documento.tamanho_bytes == 0
    assert documento.justificativa_eliminacao == 'Pedido do titular'
    assert chave not in arm.objetos
    (evento,) = _eventos('documento_eliminado')
    assert evento.detalhes == {'documento_id': documento.pk, 'justificativa': 'Pedido do titular'}


def test_eliminar_administrador_so_de_fazenda_negado_antes_do_provedor(base, arm, admin, conceder_direto):
    """A função de banco exige empresa/plataforma: negar antes de chamar o provedor, senão o asset sai e a linha fica."""
    documento = _enviar(admin, base)
    so_fazenda = _pessoa(base, 'Admin só da F1', base['cenario'].cargos_x['administrador'], base['cenario'].f1, conceder_direto)
    with pytest.raises(PermissionDenied):
        documentos.eliminar_documento(so_fazenda, documento, 'Motivo')
    assert arm.chamadas['apagar'] == 0
    assert Documento.objects.get(pk=documento.pk).estado == 'ativo'


def test_eliminar_com_armazenamento_desligado_interrompe_antes_de_zerar(base, arm, admin, monkeypatch):
    """`ArmazenamentoDesligado.apagar` é no-op: sem o provedor, não zerar a linha nem perder o public_id (016 R23)."""
    documento = _enviar(admin, base)
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    with pytest.raises(AnexosDesligados):
        documentos.eliminar_documento(admin, documento, 'Motivo')
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    assert documento.cloud_public_id is not None


@pytest.mark.parametrize('justificativa', ['', '   ', None])
def test_eliminar_sem_justificativa_recusado(base, arm, admin, justificativa):
    documento = _enviar(admin, base)
    with pytest.raises(DocumentoRecusado, match='Justificativa obrigatória'):
        documentos.eliminar_documento(admin, documento, justificativa)
    assert Documento.objects.get(pk=documento.pk).estado == 'ativo'


def test_eliminar_por_curador_negado(base, arm, admin, curador):
    documento = _enviar(admin, base)
    with pytest.raises(PermissionDenied):
        documentos.eliminar_documento(curador, documento, 'Motivo')
    assert arm.chamadas['apagar'] == 0


def test_eliminar_envio_em_andamento_recusado(base, arm, admin):
    documento = _enviar(admin, base)
    Documento.objects.filter(pk=documento.pk).update(estado='pendente')
    with pytest.raises(DocumentoRecusado, match='Envio em andamento'):
        documentos.eliminar_documento(admin, documento, 'Motivo')


def test_eliminar_documento_de_fazenda_arquivada_negado_antes_do_provedor(base, arm, admin):
    """Fazenda arquivada não tem documento eliminado: negar antes do provedor mantendo a exigência de empresa/plataforma."""
    from territorio.models import Fazenda as FazendaModelo

    documento = _enviar(admin, base)
    FazendaModelo.objects.filter(pk=base['cenario'].f1.pk).update(
        arquivada_em=timezone.now(), arquivada_por=admin, arquivamento=uuid.uuid4())
    with pytest.raises(PermissionDenied):
        documentos.eliminar_documento(admin, documento, 'Motivo')
    assert arm.chamadas['apagar'] == 0
    assert Documento.objects.get(pk=documento.pk).estado == 'ativo'


def test_eliminar_com_nul_na_justificativa_recusado_antes_de_tudo(base, arm, admin, usuario):
    """NUL na justificativa é recusado pela validação, antes de permissão ou provedor, mesmo para quem não eliminaria."""
    documento = _enviar(admin, base)
    with pytest.raises(DocumentoRecusado):
        documentos.eliminar_documento(usuario, documento, 'Motivo\x00injetado')
    assert arm.chamadas['apagar'] == 0
    assert Documento.objects.get(pk=documento.pk).estado == 'ativo'


def test_eliminar_falha_na_auditoria_nao_apaga_no_provedor(base, arm, admin, monkeypatch):
    """SQL/auditoria dentro da transação: falha ali desfaz a linha e não chega a apagar no provedor."""
    documento = _enviar(admin, base)

    def falha(*_args, **_kwargs):
        raise RuntimeError('auditoria falhou')

    monkeypatch.setattr(documentos, 'auditar', falha)
    with pytest.raises(RuntimeError):
        documentos.eliminar_documento(admin, documento, 'Motivo')
    assert arm.chamadas['apagar'] == 0
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    assert documento.cloud_public_id is not None
    assert not EventoAuditoria.objects.filter(acao='documento_eliminado').exists()


def test_eliminar_falha_do_apagar_depois_do_commit_mantem_a_eliminacao_e_deixa_orfao(base, arm, admin):
    """O apagar roda depois do commit: a linha já está eliminada e o asset fica sem linha para `limpar_anexos_orfaos`."""
    documento = _enviar(admin, base)
    public_id = documento.cloud_public_id
    arm.falhar_em = 'apagar'
    eliminado = documentos.eliminar_documento(admin, documento, 'Motivo')  # não levanta: a eliminação já commitou
    assert eliminado.estado == 'eliminado'
    documento.refresh_from_db()
    assert (documento.estado, documento.cloud_public_id) == ('eliminado', None)
    assert len(_eventos('documento_eliminado')) == 1
    assert (public_id, 'image') in arm.objetos  # órfão: a limpeza apaga pela listagem


# --- Categorias (R21) ----------------------------------------------------------------------------------------------------


def test_curador_com_concessao_so_da_fazenda_gerencia_categoria(base, arm, curador):
    categoria = documentos.criar_categoria(curador, base['cenario'].x, 'Vistoria', 90)
    assert categoria.empresa_id == base['cenario'].x.pk
    assert categoria.validade_usual_dias == 90


def test_criar_categoria_audita(base, arm, admin):
    documentos.criar_categoria(admin, base['cenario'].x, 'Vistoria', None)
    assert len(_eventos('documento_categoria_criada')) == 1


def test_tecnico_nao_gerencia_categoria(base, arm, tecnico):
    with pytest.raises(PermissionDenied):
        documentos.criar_categoria(tecnico, base['cenario'].x, 'Vistoria', 90)


def test_curador_de_outra_empresa_nao_gerencia_categoria_desta(base, arm, conceder_direto):
    intruso = base['fabrica']('Curador da outra empresa')
    conceder_direto(intruso, base['cenario'].cargos_y['curador'], base['cenario'].y)
    with pytest.raises(PermissionDenied):
        documentos.criar_categoria(intruso, base['cenario'].x, 'Vistoria', 90)


def test_concessao_vencida_nao_gerencia_categoria(base, arm, fabrica_pessoa, conceder_direto):
    vencido = fabrica_pessoa('Curador com concessão vencida')
    conceder_direto(vencido, base['cenario'].cargos_x['curador'], base['cenario'].f1,
                    inicio=timezone.now() - timedelta(days=10), fim=timezone.now() - timedelta(days=1))
    with pytest.raises(PermissionDenied):
        documentos.criar_categoria(vencido, base['cenario'].x, 'Vistoria', 90)


@pytest.mark.parametrize('nome, validade', [('', 30), ('   ', 30), ('x' * 201, 30), ('Laudo', 0), ('Laudo', True),
                                            ('Laudo', 1.5), ('Laudo', '30')])
def test_categoria_com_dado_invalido_recusada(base, arm, admin, nome, validade):
    with pytest.raises(DocumentoRecusado):
        documentos.criar_categoria(admin, base['cenario'].x, nome, validade)


def test_criar_categoria_com_validade_que_nao_cabe_em_data_e_recusada(base, arm, admin):
    with pytest.raises(DocumentoRecusado, match='não cabe em uma data'):
        documentos.criar_categoria(admin, base['cenario'].x, 'Sem data', 10 ** 7)
    assert not CategoriaDocumento.objects.filter(nome='Sem data').exists()


def test_editar_categoria_com_validade_que_nao_cabe_em_data_e_recusada(base, arm, admin):
    with pytest.raises(DocumentoRecusado, match='não cabe em uma data'):
        documentos.editar_categoria(admin, base['categoria'], 'Laudo novo', 10 ** 7, nome_visto='Laudo', validade_vista=30)
    base['categoria'].refresh_from_db()
    assert base['categoria'].validade_usual_dias == 30  # nada mudou


def test_envio_com_validade_usual_persistida_que_estoura_vira_documento_recusado(base, arm, conceder_direto):
    """Categoria gravada antes da validação (validade fora de qualquer data) não estoura no envio: vira recusa."""
    from permissao.models import Cargo, CargoPermissao, Permissao

    CategoriaDocumento.objects.filter(pk=base['categoria'].pk).update(validade_usual_dias=10 ** 7)
    base['categoria'].refresh_from_db()
    cargo = Cargo.objects.create(empresa=base['cenario'].x, nome='Sem definir validade estouro', base='curador', de_base=False)
    codigos = Permissao.objects.filter(
        codigo__in=['ver', 'baixar_documento', 'subir_documento']).values_list('codigo', flat=True)
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in codigos)
    pessoa = _pessoa(base, 'Sem definir validade estouro', cargo, base['cenario'].x, conceder_direto)
    with pytest.raises(DocumentoRecusado, match='não cabe em uma data'):
        _enviar(pessoa, base)
    assert Documento.objects.count() == 0
    assert arm.chamadas['enviar'] == 0


def _decisao(pessoa, justificativa='Vigente no teste'):
    """Campos de decisão que a constraint de revisão exige fora de `em_analise`."""
    return {'decidida_por': pessoa, 'decidida_em': AGORA, 'justificativa': justificativa, 'resumo_mudanca': 'Resumo sintético'}


def test_revisao_arquivada_durante_o_upload_nao_ativa_e_apaga_o_asset(base, arm, admin, monkeypatch):
    """A revisão deixa de aceitar escrita depois da checagem e antes do `ativo`: recusa e compensa (R8, R11)."""
    revisao = RevisaoEstudo.objects.create(empresa=base['cenario'].x, fazenda=base['cenario'].f1, estudo=base['estudo'],
                                           numero=1, criada_por=admin, estado='vigente', **_decisao(admin))
    original = arm.enviar

    def enviar_e_arquiva(dados, **campos):
        resultado = original(dados, **campos)
        RevisaoEstudo.objects.filter(pk=revisao.pk).update(estado='arquivada', **_decisao(admin, 'Arquivada no teste'))
        return resultado

    monkeypatch.setattr(arm, 'enviar', enviar_e_arquiva)
    with pytest.raises(PermissionDenied):
        _enviar(admin, base, revisao=revisao)
    assert not Documento.objects.filter(estado='ativo').exists()
    assert arm.objetos == {}  # a compensação apagou o asset que subiu


def test_mesma_chave_envia_uma_vez_e_o_repetido_devolve_o_mesmo_anexo(base, arm, admin):
    """Achado 11: dois envios com a mesma chave = 1 linha, 1 upload, cota contada uma vez, auditoria uma vez."""
    chave = uuid.uuid4()
    primeiro = _enviar(admin, base, chave_envio=chave)
    segundo = _enviar(admin, base, chave_envio=chave)
    assert segundo.pk == primeiro.pk
    assert Documento.objects.count() == 1
    assert arm.chamadas['enviar'] == 1
    assert documentos.uso_bytes(base['cenario'].f1) == len(PDF)
    assert len(_eventos('documento_enviado')) == 1


def test_chaves_diferentes_criam_dois_anexos(base, arm, admin):
    _enviar(admin, base, chave_envio=uuid.uuid4())
    _enviar(admin, base, chave_envio=uuid.uuid4())
    assert Documento.objects.count() == 2
    assert arm.chamadas['enviar'] == 2


def test_sem_chave_o_comportamento_e_o_atual_e_cada_envio_cria_linha(base, arm, admin):
    _enviar(admin, base)
    _enviar(admin, base)
    assert Documento.objects.count() == 2


def test_repetido_com_o_primeiro_ainda_pendente_e_recusado_sem_linha_nova(base, arm, admin):
    chave = uuid.uuid4()
    primeiro = _enviar(admin, base, chave_envio=chave)
    Documento.objects.filter(pk=primeiro.pk).update(estado='pendente')  # primeiro envio em curso
    with pytest.raises(DocumentoRecusado, match='Envio já em andamento'):
        _enviar(admin, base, chave_envio=chave)
    assert Documento.objects.count() == 1
    assert arm.chamadas['enviar'] == 1


def test_chave_de_envio_falhado_nao_bloqueia_o_reenvio(base, arm, admin):
    """`falhou` sai da idempotência e da UNIQUE: o reenvio com a mesma chave cria um anexo novo."""
    chave = uuid.uuid4()
    falhado = _enviar(admin, base, chave_envio=chave)
    Documento.objects.filter(pk=falhado.pk).update(estado='falhou')
    novo = _enviar(admin, base, chave_envio=chave)
    assert novo.pk != falhado.pk
    assert novo.estado == 'ativo'


def test_corrida_pela_unique_devolve_o_existente_sem_segunda_linha(base, arm, admin, monkeypatch):
    """O lookup da primeira checagem não vê o primeiro envio (corrida); a UNIQUE recusa a linha e o envio vira repetido."""
    chave = uuid.uuid4()
    existente = _enviar(admin, base, chave_envio=chave)
    original = documentos._documento_da_chave
    chamadas = []

    def lookup_que_nao_ve_na_primeira(fazenda, chave_envio):
        chamadas.append(1)
        return None if len(chamadas) == 1 else original(fazenda, chave_envio)

    monkeypatch.setattr(documentos, '_documento_da_chave', lookup_que_nao_ve_na_primeira)
    segundo = _enviar(admin, base, chave_envio=chave)
    assert segundo.pk == existente.pk
    assert Documento.objects.count() == 1
    assert arm.chamadas['enviar'] == 1


def test_sem_permissao_da_categoria_e_404_mesmo_com_armazenamento_desligado(base, conceder_direto, monkeypatch):
    """Permissão antes do armazenamento: técnico sem a categoria de dado recebe `PermissionDenied`, não 503 (R7)."""
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    sem_categoria = _pessoa(base, 'Sem categoria sintético', base['cenario'].cargos_x['tecnico'], base['cenario'].f1,
                            conceder_direto)
    with pytest.raises(PermissionDenied):
        _enviar(sem_categoria, base)
    assert not Documento.objects.exists()


def test_revisao_vigente_durante_o_upload_continua_ativando(base, arm, admin):
    """Controle positivo: sem mudança de estado, a ativação com revisão travada segue e grava `ativo`."""
    revisao = RevisaoEstudo.objects.create(empresa=base['cenario'].x, fazenda=base['cenario'].f1, estudo=base['estudo'],
                                           numero=1, criada_por=admin, estado='vigente', **_decisao(admin))
    documento = _enviar(admin, base, revisao=revisao)
    assert (documento.estado, documento.revisao_id) == ('ativo', revisao.pk)


def test_categoria_arquivada_depois_da_checagem_nao_reserva_nem_envia(base, arm, admin):
    """Categoria lida antes e arquivada depois: a reserva relê sob trava e recusa; nada é criado nem enviado (R21)."""
    CategoriaDocumento.objects.filter(pk=base['categoria'].pk).update(
        arquivada_em=AGORA, arquivada_por=admin, arquivamento=uuid.uuid4())
    with pytest.raises(DocumentoRecusado, match='Categoria de documento inválida'):
        _enviar(admin, base)  # `base['categoria']` em memória ainda diz não arquivada
    assert not Documento.objects.exists()
    assert arm.chamadas['enviar'] == 0


def test_duas_edicoes_com_a_mesma_versao_a_segunda_e_recusada_sem_sobrescrever(base, arm, admin):
    visto = {'nome_visto': 'Laudo', 'validade_vista': 30}
    documentos.editar_categoria(admin, base['categoria'], 'Primeira', 60, **visto)
    with pytest.raises(CategoriaDesatualizada, match='mudou desde'):
        documentos.editar_categoria(admin, base['categoria'], 'Segunda', 90, **visto)
    base['categoria'].refresh_from_db()
    assert (base['categoria'].nome, base['categoria'].validade_usual_dias) == ('Primeira', 60)


def test_edicao_com_validade_vista_antiga_e_recusada(base, arm, admin):
    CategoriaDocumento.objects.filter(pk=base['categoria'].pk).update(validade_usual_dias=45)
    with pytest.raises(CategoriaDesatualizada):
        documentos.editar_categoria(admin, base['categoria'], 'Laudo', 10, nome_visto='Laudo', validade_vista=30)
    base['categoria'].refresh_from_db()
    assert base['categoria'].validade_usual_dias == 45


def test_edicao_sem_versao_vista_nao_sobrescreve(base, arm, admin):
    with pytest.raises(CategoriaDesatualizada):
        documentos.editar_categoria(admin, base['categoria'], 'Sem versão', 10, nome_visto='', validade_vista=None)
    base['categoria'].refresh_from_db()
    assert base['categoria'].nome == 'Laudo'


def test_mensagens_de_recusa_cobrem_todo_literal_de_recusa():
    """Barreira: todo texto literal de `DocumentoRecusado` e `ConteudoRecusado` está no conjunto que a rota devolve.
    Texto novo fora do conjunto vira o genérico na resposta; este teste força a incluí-lo."""
    raiz = Path(documentos.__file__).resolve().parent
    fontes = [raiz / 'documentos.py', raiz / 'conteudo_documento.py', raiz.parent / 'projeto' / 'documentos_paginas.py']
    literais = set()
    for fonte in fontes:
        literais |= set(re.findall(r"(?:DocumentoRecusado|ConteudoRecusado)\('([^']+)'\)", fonte.read_text(encoding='utf-8')))
    assert literais, 'nenhum literal achado: a regex quebrou'
    assert literais <= documentos.MENSAGENS_DE_RECUSA, literais - documentos.MENSAGENS_DE_RECUSA


def test_nome_de_categoria_ativa_repetido_recusado(base, arm, admin):
    with pytest.raises(DocumentoRecusado, match='Já existe categoria'):
        documentos.criar_categoria(admin, base['cenario'].x, 'Laudo', 30)


def test_editar_e_arquivar_categoria_some_da_lista_ativa(base, arm, admin):
    categoria = documentos.editar_categoria(admin, base['categoria'], 'Laudo técnico', 60, nome_visto='Laudo', validade_vista=30)
    assert (categoria.nome, categoria.validade_usual_dias) == ('Laudo técnico', 60)
    documentos.arquivar_categoria(admin, categoria, agora=AGORA)
    assert documentos.listar_categorias(admin, base['cenario'].x) == []
    assert len(documentos.listar_categorias(admin, base['cenario'].x, incluir_arquivadas=True)) == 1
    assert len(_eventos('documento_categoria_arquivada')) == 1


# --- Cota (R24, R25) -----------------------------------------------------------------------------------------------------


def test_sem_linha_de_cota_nao_ha_limite(base, arm, admin):
    for _ in range(3):
        _enviar(admin, base, dados=PDF + bytes([_]))  # conteúdo distinto a cada envio
    assert Documento.objects.filter(estado='ativo').count() == 3


def test_cota_nula_significa_sem_limite_com_uso_medido(base, arm, admin):
    documentos.ajustar_cota(admin, base['cenario'].f1, None)
    _enviar(admin, base)
    assert documentos.uso_bytes(base['cenario'].f1) == len(PDF)


def test_uso_exatamente_no_limite_passa_e_um_byte_acima_recusa_sem_linha_nem_provedor(base, arm, admin):
    documentos.ajustar_cota(admin, base['cenario'].f1, len(PDF))
    _enviar(admin, base)  # exatamente no limite
    chamadas_antes = arm.chamadas['enviar']
    with pytest.raises(CotaExcedida):
        _enviar(admin, base, dados=PDF_NOVO)
    assert Documento.objects.count() == 1
    assert arm.chamadas['enviar'] == chamadas_antes


def test_cota_menor_que_o_arquivo_em_fazenda_vazia_recusa_sem_linha_nem_provedor(base, arm, admin):
    documentos.ajustar_cota(admin, base['cenario'].f1, len(PDF) - 1)
    with pytest.raises(CotaExcedida):
        _enviar(admin, base)
    assert Documento.objects.count() == 0
    assert arm.chamadas['enviar'] == 0


def test_eliminar_libera_a_cota(base, arm, admin):
    documentos.ajustar_cota(admin, base['cenario'].f1, len(PDF))
    primeiro = _enviar(admin, base)
    with pytest.raises(CotaExcedida):
        _enviar(admin, base, dados=PDF_NOVO)
    documentos.eliminar_documento(admin, primeiro, 'Substituído')
    _enviar(admin, base, dados=PDF_NOVO)  # a eliminação libera o espaço


def test_reduzir_cota_abaixo_do_uso_nao_apaga_e_bloqueia_novo_envio(base, arm, admin):
    _enviar(admin, base)
    documentos.ajustar_cota(admin, base['cenario'].f1, 1)
    assert Documento.objects.filter(estado='ativo').count() == 1  # nada foi apagado
    with pytest.raises(CotaExcedida):
        _enviar(admin, base, dados=PDF_NOVO)


def test_download_nunca_e_bloqueado_pela_cota(base, arm, admin, usuario, tecnico):
    documento = _enviar(admin, base)
    documentos.ajustar_cota(admin, base['cenario'].f1, 1)  # uso acima da cota
    assert documentos.baixar_documento(tecnico, documento.publico_id).startswith('https://')
    assert documentos.listar_documentos(tecnico, base['cenario'].f1)


def test_ajuste_de_cota_audita_valores_anterior_e_novo(base, arm, admin):
    documentos.ajustar_cota(admin, base['cenario'].f1, 500)
    documentos.ajustar_cota(admin, base['cenario'].f1, None)
    antes, depois = _eventos('cota_armazenamento_alterada')
    assert (antes.detalhes['cota_anterior_bytes'], antes.detalhes['cota_nova_bytes']) == (None, 500)
    assert (depois.detalhes['cota_anterior_bytes'], depois.detalhes['cota_nova_bytes']) == (500, None)


@pytest.mark.parametrize('valor', [0, -1, 1.5, '10', True])
def test_cota_invalida_recusada(base, arm, admin, valor):
    with pytest.raises(DocumentoRecusado, match='inteiro positivo'):
        documentos.ajustar_cota(admin, base['cenario'].f1, valor)
    assert CotaArmazenamento.objects.count() == 0


def test_ajuste_de_cota_por_quem_nao_e_administrador_da_empresa_negado(base, arm, curador, tecnico, usuario, conceder_direto):
    for pessoa in (curador, tecnico, usuario):
        with pytest.raises(PermissionDenied):
            documentos.ajustar_cota(pessoa, base['cenario'].f1, 500)
    so_da_fazenda = base['fabrica']('Administrador só da F1')
    conceder_direto(so_da_fazenda, base['cenario'].cargos_x['administrador'], base['cenario'].f1)
    with pytest.raises(PermissionDenied):
        documentos.ajustar_cota(so_da_fazenda, base['cenario'].f1, 500)
    intruso = base['fabrica']('Administrador da outra empresa')
    conceder_direto(intruso, base['cenario'].cargos_y['administrador'], base['cenario'].y)
    with pytest.raises(PermissionDenied):
        documentos.ajustar_cota(intruso, base['cenario'].f1, 500)
    assert CotaArmazenamento.objects.count() == 0


def test_administrador_da_empresa_e_plataforma_ajustam_a_cota(base, arm, admin, plataforma):
    documentos.ajustar_cota(admin, base['cenario'].f1, 500)
    documentos.ajustar_cota(plataforma, base['cenario'].f1, 800)
    assert CotaArmazenamento.objects.get(fazenda=base['cenario'].f1).cota_bytes == 800


# --- Tela global da plataforma (R26) ------------------------------------------------------------------------------------


def test_resumo_da_plataforma_soma_uso_por_empresa_sem_somar_cota_como_zero(base, arm, admin, plataforma, conceder_direto):
    _enviar(admin, base)
    documentos.ajustar_cota(admin, base['cenario'].f1, None)
    resumo = documentos.resumo_da_plataforma(plataforma)
    por_empresa = {e['nome']: e for e in resumo['empresas']}
    assert por_empresa['Empresa X']['uso_bytes'] == len(PDF)
    assert por_empresa['Empresa Y']['uso_bytes'] == 0
    assert por_empresa['Empresa Y']['fazendas_sem_limite'] == 1  # FY existe e não tem cota: conta como sem limite, não como zero
    assert por_empresa['Empresa X']['fazendas_com_cota'] == 0
    assert por_empresa['Empresa X']['soma_cotas_bytes'] == 0
    assert resumo['uso_total_bytes'] == len(PDF)


def test_resumo_da_plataforma_conta_cotas_definidas_e_isola_empresas(base, arm, admin, plataforma, conceder_direto):
    """Documentos em X e em Y: o total e o uso de cada empresa conferem, e a cota de uma não entra na outra (A23)."""
    documentos.ajustar_cota(admin, base['cenario'].f1, 500)
    _enviar(admin, base)
    from permissao.models import CategoriaDado as DadoModelo
    ajuste = base['fabrica']('Administrador da empresa Y')
    conceder_direto(ajuste, base['cenario'].cargos_y['administrador'], base['cenario'].y)
    categoria_y = CategoriaDocumento.objects.create(empresa=base['cenario'].y, nome='Laudo Y', validade_usual_dias=None)
    dado_y = DadoModelo.objects.create(empresa=base['cenario'].y, nome='Dado Y')
    documentos.enviar_documento(ajuste, base['cenario'].fy, PDF_NOVO, 'laudo.pdf', categoria_y, dado_y, agora=AGORA)
    resumo = documentos.resumo_da_plataforma(plataforma)
    por_empresa = {e['nome']: e for e in resumo['empresas']}
    assert por_empresa['Empresa X']['uso_bytes'] == len(PDF)
    assert por_empresa['Empresa Y']['uso_bytes'] == len(PDF_NOVO)
    assert por_empresa['Empresa X']['soma_cotas_bytes'] == 500  # a cota de X não aparece em Y
    assert por_empresa['Empresa Y']['soma_cotas_bytes'] == 0
    assert resumo['uso_total_bytes'] == len(PDF) + len(PDF_NOVO)
    assert por_empresa['Empresa X']['fazendas_com_cota'] == 1
    assert por_empresa['Empresa X']['fazendas_sem_limite'] == 1


def test_resumo_da_plataforma_nao_soma_falhou_nem_eliminado(base, arm, admin, plataforma):
    _enviar(admin, base)
    arm.falhar_em = 'enviar'
    with pytest.raises(FalhaDeArmazenamento):
        _enviar(admin, base, dados=PDF_NOVO)
    assert documentos.resumo_da_plataforma(plataforma)['uso_total_bytes'] == len(PDF)


def test_administrador_da_empresa_nao_ve_o_resumo_da_plataforma(base, arm, admin):
    with pytest.raises(PermissionDenied):
        documentos.resumo_da_plataforma(admin)


def test_curador_e_tecnico_nao_veem_o_resumo_da_plataforma(base, arm, curador, tecnico):
    for pessoa in (curador, tecnico):
        with pytest.raises(PermissionDenied):
            documentos.uso_por_empresa(pessoa)


def test_empresa_sem_cota_nem_envio_aparece_com_uso_zero_e_sem_cota(base, arm, plataforma):
    resumo = documentos.resumo_da_plataforma(plataforma)
    assert all(e['uso_bytes'] == 0 for e in resumo['empresas'])
    assert Empresa.objects.count() == len(resumo['empresas'])


# --- Escopo arquivado e identificador público (R11, R9, T3.5) ------------------------------------------------------------


def test_ajuste_de_cota_em_empresa_arquivada_negado_ate_ao_administrador(base, arm, admin, plataforma):
    from territorio.models import Empresa as EmpresaModelo

    EmpresaModelo.objects.filter(pk=base['cenario'].x.pk).update(arquivada_em=timezone.now(), arquivada_por=plataforma,
                                                                 arquivamento=uuid.uuid4())
    with pytest.raises(PermissionDenied):
        documentos.ajustar_cota(admin, base['cenario'].f1, 500)
    assert CotaArmazenamento.objects.count() == 0


def test_ajuste_de_cota_em_fazenda_arquivada_de_empresa_ativa_e_negado(base, arm, admin, plataforma):
    """A empresa ativa deixaria o Administrador ajustar a cota; a fazenda arquivada dentro dela não (escrita)."""
    from territorio.models import Fazenda as FazendaModelo

    FazendaModelo.objects.filter(pk=base['cenario'].f1.pk).update(arquivada_em=timezone.now(), arquivada_por=plataforma,
                                                                  arquivamento=uuid.uuid4())
    with pytest.raises(PermissionDenied):
        documentos.ajustar_cota(admin, base['cenario'].f1, 500)
    assert CotaArmazenamento.objects.count() == 0


def test_categoria_com_fazenda_arquivada_nao_e_gerenciada_pelo_curador_da_fazenda(base, arm, curador, plataforma):
    from territorio.models import Fazenda as FazendaModelo

    FazendaModelo.objects.filter(pk=base['cenario'].f1.pk).update(arquivada_em=timezone.now(), arquivada_por=plataforma,
                                                                  arquivamento=uuid.uuid4())
    with pytest.raises(PermissionDenied):
        documentos.criar_categoria(curador, base['cenario'].x, 'Vistoria', 90)


def test_publico_id_e_uuid_valido_e_o_link_respeita_o_relogio_congelado(base, arm, admin):
    documento = _enviar(admin, base)
    publico = uuid.UUID(str(documento.publico_id))
    assert str(publico) == str(documento.publico_id)
    # `public_id` é `anexos/<uuid>` exato: sem id de fazenda nem nome (A5). Comparar com o UUID evita falso positivo
    # de `f1.pk` aparecer por acaso dentro dos dígitos do UUID.
    assert documento.cloud_public_id == f'anexos/{publico}'


def test_cada_clique_gera_link_com_expires_diferente_e_nada_fica_guardado(base, arm, admin):
    documento = _enviar(admin, base)
    primeiro = documentos.baixar_documento(admin, documento.publico_id, agora=AGORA)
    segundo = documentos.baixar_documento(admin, documento.publico_id, agora=AGORA + timedelta(seconds=30))
    assert primeiro != segundo  # o prazo acompanha o relógio: nenhum link é reaproveitado
    documento.refresh_from_db()
    assert primeiro not in str(documento.__dict__)  # a URL assinada não vai para o banco


def test_arquivo_exatamente_no_teto_passa_e_um_byte_acima_recusa(base, arm, admin, settings):
    settings.ANEXO_TAMANHO_MAXIMO_BYTES = len(PDF)
    _enviar(admin, base)  # exatamente no teto
    assert arm.chamadas['enviar'] == 1
    with pytest.raises(DocumentoRecusado, match='acima do limite'):
        _enviar(admin, base, dados=PDF + b'x')
    assert arm.chamadas['enviar'] == 1


@pytest.mark.parametrize('dados', [None, 'texto em str', 42])
def test_envio_com_dados_de_tipo_invalido_recusa_depois_da_permissao(base, arm, admin, usuario, dados):
    """O tipo é conferido antes de `len`; a permissão vem antes do tipo (quem não pode sobe recebe 404, não 400)."""
    with pytest.raises(DocumentoRecusado, match='Arquivo vazio'):
        _enviar(admin, base, dados=dados)
    with pytest.raises(PermissionDenied):
        _enviar(usuario, base, dados=dados)
    assert Documento.objects.count() == 0
    assert arm.chamadas['enviar'] == 0


# --- Upload: formato do provedor, compensação com falha e log sem segredo (A9, A11, A12) ----------------------------------


def test_formato_devolvido_diferente_do_aceito_marca_falhou_e_apaga_o_asset(base, arm, admin, monkeypatch):
    from catalogo.armazenamento import Resultado

    enviar_original = arm.enviar

    def enviar_com_formato_errado(dados, **campos):
        resultado = enviar_original(dados, **campos)
        return Resultado(resultado.public_id, resultado.resource_type, 'png', resultado.tamanho_bytes)  # PDF devolvido como PNG

    monkeypatch.setattr(arm, 'enviar', enviar_com_formato_errado)
    with pytest.raises(FalhaDeArmazenamento, match='formato diferente'):
        _enviar(admin, base)
    (documento,) = Documento.objects.all()
    assert documento.estado == 'falhou'
    assert arm.objetos == {}  # o asset que subiu com formato errado foi apagado


def test_falha_ao_apagar_na_compensacao_deixa_falhou_e_o_asset_para_a_limpeza(base, arm, admin, monkeypatch):
    """Envio perde a linha para a limpeza (CAS), e o apagar também falha: a linha fica `falhou` e o asset fica para a
    próxima rodada da limpeza. Quem chamou recebe a recusa do CAS, não o erro do apagar."""
    enviar_original = arm.enviar

    def enviar_e_perde_a_linha(dados, **campos):
        resultado = enviar_original(dados, **campos)
        Documento.objects.filter(cloud_public_id=campos['public_id']).update(estado='falhou')
        return resultado

    def apagar_com_falha(public_id, resource_type):
        raise FalhaDeArmazenamento('Armazenamento indisponível.')

    monkeypatch.setattr(arm, 'enviar', enviar_e_perde_a_linha)
    monkeypatch.setattr(arm, 'apagar', apagar_com_falha)
    with pytest.raises(FalhaDeArmazenamento, match='saiu de pendente'):
        _enviar(admin, base)
    (documento,) = Documento.objects.all()
    assert documento.estado == 'falhou'
    assert len(arm.objetos) == 1  # ficou para a limpeza pelo public_id


def test_falha_na_auditoria_desfaz_o_ativo_e_marca_falhou_em_transacao_nova(base, arm, admin, monkeypatch):
    """Falha de ativação/auditoria: a transação desfaz o `ativo`; a compensação, em transação nova, marca `falhou`
    sem sobrescrever estado já confirmado, mantém o `public_id` e apaga o asset (R11)."""
    def auditar_com_falha(*argumentos, **campos):
        raise FalhaDeArmazenamento('auditoria fora do ar')

    monkeypatch.setattr(documentos, 'auditar', auditar_com_falha)
    with pytest.raises(FalhaDeArmazenamento):
        _enviar(admin, base)
    (gravado,) = Documento.objects.all()
    assert gravado.estado == 'falhou'
    assert gravado.cloud_public_id is not None  # mantido para a limpeza
    assert arm.objetos == {}  # o asset do upload foi apagado


def test_url_assinada_e_segredo_nao_vao_para_o_log(base, arm, admin, monkeypatch, caplog):
    """Adaptador real (Cloudinary) com segredo sintético: nem a URL assinada, nem a chave, nem o segredo, nem a
    assinatura chegam ao log, em caminho feliz (download) e infeliz (provedor fora do ar)."""
    import logging

    from catalogo.armazenamento import CloudinaryArmazenamento

    documento = _enviar(admin, base)  # gravado no falso; o download usa o adaptador real só para gerar a URL
    real = CloudinaryArmazenamento('nuvem-sintetica', 'chave-sintetica', 'segredo-sintetico', 15,
                                   tamanho_maximo=10_000_000, link_segundos=300, relogio=lambda: AGORA.timestamp())
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: real)
    caplog.set_level(logging.DEBUG)
    url = documentos.baixar_documento(admin, documento.publico_id, agora=AGORA)
    assinatura = url.split('signature=')[1].split('&')[0]
    texto = caplog.text
    for sensivel in (url, "segredo-sintetico", "chave-sintetica", assinatura, "api_key"):
        assert sensivel not in texto

    def transporte_fora(requisicao, timeout):
        raise OSError('falha sintética de rede')

    fora = CloudinaryArmazenamento('nuvem-sintetica', 'chave-sintetica', 'segredo-sintetico', 15,
                                   tamanho_maximo=10_000_000, link_segundos=300, transporte=transporte_fora)
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: fora)
    with pytest.raises(FalhaDeArmazenamento):
        _enviar(admin, base, dados=PDF_NOVO)
    texto = caplog.text
    for sensivel in ('segredo-sintetico', 'chave-sintetica', 'api.cloudinary', 'signature='):
        assert sensivel not in texto
