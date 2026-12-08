"""Serviço de anexos (016 T3.2, T3.5): envio, download, arquivamento, validade, eliminação, categorias, cota e tela global.

Armazenamento falso (`ArmazenamentoEmMemoria`) trocado no módulo do serviço: nenhuma chamada de rede. Os conjuntos de
dado são sintéticos. Caminho feliz e infeliz; acesso negado é tentado com a pessoa certa, não com a plataforma."""

from datetime import date, datetime, timedelta, timezone as fuso
from pathlib import Path
import re
import threading
import time
import uuid

import pytest
from django.core.exceptions import PermissionDenied
from django.db import connection, transaction
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from catalogo import documentos
from catalogo.armazenamento import AnexosDesligados, ArmazenamentoDesligado, FalhaDeArmazenamento
from catalogo.documentos import CategoriaDesatualizada, CotaExcedida, DocumentoRecusado
from catalogo.models import CategoriaDocumento, CotaArmazenamento, Documento, Estudo, RevisaoEstudo
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
from catalogo.testes.test_publicacao import _rodar_em_threads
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


def test_envio_em_estudo_arquivado_aceito(base, arm, admin):
    """Decisão do mantenedor (2026-12-06): estudo arquivado segue editável nos anexos; só a vigência não muda."""
    base['estudo'].arquivada_em = timezone.now()
    base['estudo'].arquivada_por = admin
    base['estudo'].arquivamento = uuid.uuid4()
    base['estudo'].save()
    documento = _enviar(admin, base, estudo=base['estudo'])
    assert documento.estado == 'ativo'
    assert documento.estudo_id == base['estudo'].pk


def test_envio_em_estudo_arquivado_sem_subir_documento_segue_404(base, arm, usuario):
    """Estudo arquivado não abre porta: sem `subir_documento` na fazenda, a recusa continua 404."""
    base['estudo'].arquivada_em = timezone.now()
    base['estudo'].arquivada_por = usuario
    base['estudo'].arquivamento = uuid.uuid4()
    base['estudo'].save()
    with pytest.raises(PermissionDenied):
        _enviar(usuario, base, estudo=base['estudo'])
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
    assert evento.detalhes == {'documento_id': documento.pk, 'origem': 'arquivo', 'tamanho_bytes': len(PDF)}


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


def test_arquivado_baixa_e_fica_na_lista_com_estado_fora_da_contagem(base, arm, admin, tecnico):
    """Decisão 20: arquivado fica na mesma lista com `estado='arquivado'`, baixa, e não conta como ativo."""
    documento = _enviar(admin, base)
    documentos.arquivar_documento(admin, documento, agora=AGORA)
    assert documentos.baixar_documento(tecnico, documento.publico_id).startswith('https://falso.invalido/')
    assert [(d.pk, d.estado) for d in documentos.listar_documentos(tecnico, base['cenario'].f1)] == [(documento.pk, 'arquivado')]
    assert documentos.contar_documentos(tecnico, base['cenario'].f1) == 0


def test_contagem_so_conta_ativo_com_ativo_e_arquivado(base, arm, admin, tecnico):
    _enviar(admin, base)
    arquivado = _enviar(admin, base, dados=PDF_NOVO, nome='outro.pdf')
    documentos.arquivar_documento(admin, arquivado, agora=AGORA)
    assert documentos.contar_documentos(tecnico, base['cenario'].f1) == 1
    assert len(documentos.listar_documentos(tecnico, base['cenario'].f1)) == 2


def test_vencido_aparece_marcado_e_baixa_sem_bloqueio(base, arm, admin, tecnico):
    """Decisão 22: validade anterior a hoje marca vencido; o download segue livre e não é bloqueado."""
    documento = _enviar(admin, base, validade_em=date(2026, 12, 1))
    (listado,) = documentos.listar_documentos(tecnico, base['cenario'].f1)
    assert documentos.documento_vencido(listado, AGORA.date()) is True
    assert documentos.baixar_documento(tecnico, documento.publico_id).startswith('https://falso.invalido/')


def test_validade_de_hoje_ou_futura_nao_e_vencido(base, arm, admin):
    hoje = AGORA.date()
    sem_validade = _enviar(admin, base)
    hoje_doc = _enviar(admin, base, dados=PDF_NOVO, nome='hoje.pdf', validade_em=hoje)
    assert documentos.documento_vencido(sem_validade, hoje) is False  # nula = não informada, nunca vencida
    assert documentos.documento_vencido(hoje_doc, hoje) is False  # vence hoje, não vencido ainda


def test_arquivado_vencido_baixa_livre(base, arm, admin, tecnico):
    documento = _enviar(admin, base, validade_em=date(2026, 12, 1))
    documentos.arquivar_documento(admin, documento, agora=AGORA)
    assert documentos.baixar_documento(tecnico, documento.publico_id).startswith('https://falso.invalido/')
    assert len(_eventos('documento_baixado')) == 1


# --- Histórico do documento (R28, decisão 23) ----------------------------------------------------------------------------


def test_historico_lista_envio_arquivamento_e_validade_com_pessoa_e_sem_baixa(base, arm, admin, tecnico):
    documento = _enviar(admin, base)
    documentos.arquivar_documento(admin, documento, agora=AGORA)
    documentos.baixar_documento(tecnico, documento.publico_id)
    documento.refresh_from_db()
    historico = documentos.historico_do_documento(tecnico, documento)
    assert [linha['acao'] for linha in historico] == ['documento_enviado', 'documento_arquivado']
    assert all(linha['pessoa_id'] == admin.pk for linha in historico)
    assert all(linha['hora_servidor'] is not None for linha in historico)
    assert 'documento_baixado' not in [linha['acao'] for linha in historico]


def test_historico_nao_leva_nome_hash_nem_url(base, arm, admin, tecnico):
    documento = _enviar(admin, base)
    historico = documentos.historico_do_documento(tecnico, documento)
    assert len(historico) == 1  # o envio: sem lista vazia passando em branco
    assert set(historico[0]) == {'acao', 'pessoa_id', 'hora_servidor'}


def test_historico_de_documento_eliminado_mantem_eventos_sem_nome(base, arm, admin):
    documento = _enviar(admin, base)
    documentos.eliminar_documento(admin, documento, 'Pedido do titular')
    acoes = [linha['acao'] for linha in documentos.historico_do_documento(admin, documento)]
    assert acoes == ['documento_enviado', 'documento_eliminado']


def test_pode_definir_validade_e_subir_mostram_a_acao_so_a_quem_tem_a_permissao(base, arm, admin, usuario):
    """Função da UI (telas §1 e §3): quem tem a ação vê; quem não tem, não vê. A rota decide de novo no servidor."""
    fazenda = base['cenario'].f1
    categoria = base['dado']
    assert documentos.pode_definir_validade(admin, fazenda, categoria) is True
    assert documentos.pode_subir(admin, fazenda, categoria) is True
    assert documentos.pode_definir_validade(usuario, fazenda, categoria) is False
    assert documentos.pode_subir(usuario, fazenda) is False


def test_historico_sem_baixar_documento_negado(base, arm, admin, usuario):
    documento = _enviar(admin, base)
    with pytest.raises(PermissionDenied):
        documentos.historico_do_documento(usuario, documento)


def test_historico_sem_a_categoria_do_dado_negado(base, arm, admin, conceder_direto):
    documento = _enviar(admin, base)
    outra = CategoriaDado.objects.create(empresa=base['cenario'].x, nome='Outra histórico')
    sem_categoria = base['fabrica']('Técnico de outra categoria')
    conceder_direto(sem_categoria, base['cenario'].cargos_x['tecnico'], base['cenario'].x, categorias=(outra,))
    with pytest.raises(PermissionDenied):
        documentos.historico_do_documento(sem_categoria, documento)


def test_historico_de_outra_empresa_negado(base, arm, admin, conceder_direto):
    documento = _enviar(admin, base)
    intruso = base['fabrica']('Administrador da outra empresa')
    conceder_direto(intruso, base['cenario'].cargos_y['administrador'], base['cenario'].y)
    with pytest.raises(PermissionDenied):
        documentos.historico_do_documento(intruso, documento)


# --- Desarquivar categoria (R27, A24) ------------------------------------------------------------------------------------


def test_desarquivar_categoria_volta_a_ativa_e_audita(base, arm, admin):
    categoria = documentos.arquivar_categoria(admin, base['categoria'])
    volta = documentos.desarquivar_categoria(admin, categoria)
    assert volta.arquivada_em is None
    assert volta.arquivada_por_id is None
    assert len(_eventos('documento_categoria_desarquivada')) == 1


def test_desarquivar_categoria_pelo_curador_de_uma_fazenda(base, arm, admin, curador):
    categoria = documentos.arquivar_categoria(admin, base['categoria'])
    assert documentos.desarquivar_categoria(curador, categoria).arquivada_em is None


def test_desarquivar_categoria_sem_gerenciar_negado_e_segue_arquivada(base, arm, admin, tecnico):
    categoria = documentos.arquivar_categoria(admin, base['categoria'])
    with pytest.raises(PermissionDenied):
        documentos.desarquivar_categoria(tecnico, categoria)
    assert CategoriaDocumento.objects.get(pk=categoria.pk).arquivada_em is not None
    assert _eventos('documento_categoria_desarquivada') == []


def test_desarquivar_categoria_de_outra_empresa_negado(base, arm, admin, conceder_direto):
    categoria = documentos.arquivar_categoria(admin, base['categoria'])
    intruso = base['fabrica']('Curador da outra empresa')
    conceder_direto(intruso, base['cenario'].cargos_y['curador'], base['cenario'].y)
    with pytest.raises(PermissionDenied):
        documentos.desarquivar_categoria(intruso, categoria)


def test_desarquivar_categoria_ja_ativa_recusada(base, arm, admin):
    with pytest.raises(DocumentoRecusado, match='já está ativa'):
        documentos.desarquivar_categoria(admin, base['categoria'])
    assert _eventos('documento_categoria_desarquivada') == []


def test_desarquivar_categoria_com_nome_ja_usado_recusada(base, arm, admin):
    arquivada = documentos.arquivar_categoria(admin, base['categoria'])
    documentos.criar_categoria(admin, base['cenario'].x, arquivada.nome, None)  # outra ativa com o mesmo nome
    with pytest.raises(DocumentoRecusado, match='Já existe categoria ativa'):
        documentos.desarquivar_categoria(admin, arquivada)
    assert CategoriaDocumento.objects.get(pk=arquivada.pk).arquivada_em is not None


# --- Desarquivar documento (R27, A24, decisão 21; T6.1b) ----------------------------------------------------------------


def _arquivado(base, admin):
    documento = _enviar(admin, base)
    return documentos.arquivar_documento(admin, documento, agora=AGORA)


def test_desarquivar_volta_a_ativo_limpa_arquivamento_e_audita(base, arm, admin):
    arquivado = _arquivado(base, admin)
    volta = documentos.desarquivar_documento(admin, arquivado)
    assert volta.estado == 'ativo'
    assert volta.arquivado_em is None
    assert volta.arquivado_por_id is None
    (evento,) = _eventos('documento_desarquivado')
    assert evento.pessoa_id == admin.pk
    assert evento.detalhes == {'documento_id': arquivado.pk, 'categoria_documento_id': base['categoria'].pk}
    assert documentos.contar_documentos(admin, base['cenario'].f1) == 1  # volta a contar como ativo


def test_desarquivar_sem_subir_documento_negado_e_segue_arquivado(base, arm, admin, tecnico):
    arquivado = _arquivado(base, admin)
    with pytest.raises(PermissionDenied):
        documentos.desarquivar_documento(tecnico, arquivado)
    assert Documento.objects.get(pk=arquivado.pk).estado == 'arquivado'
    assert _eventos('documento_desarquivado') == []


def test_desarquivar_de_outra_empresa_negado(base, arm, admin, conceder_direto):
    arquivado = _arquivado(base, admin)
    intruso = base['fabrica']('Administrador da outra empresa')
    conceder_direto(intruso, base['cenario'].cargos_y['administrador'], base['cenario'].y)
    with pytest.raises(PermissionDenied):
        documentos.desarquivar_documento(intruso, arquivado)
    assert Documento.objects.get(pk=arquivado.pk).estado == 'arquivado'


def test_desarquivar_link_acima_da_cota_passa(base, arm, admin):
    """Link não consome cota (E24): a fazenda acima da cota não bloqueia o desarquivar de link (R27 vale só para arquivo)."""
    _enviar(admin, base)  # 60 bytes de arquivo ativo
    link = _enviar_link(admin, base)
    documentos.arquivar_documento(admin, link, agora=AGORA)
    CotaArmazenamento.objects.create(fazenda=base['cenario'].f1, empresa=base['cenario'].x, cota_bytes=1, ajustado_por=admin)
    assert documentos.uso_bytes(base['cenario'].f1) > 1  # acima da cota de verdade
    volta = documentos.desarquivar_documento(admin, link)
    assert volta.estado == 'ativo'
    assert volta.arquivado_em is None
    assert len(_eventos('documento_desarquivado')) == 1


def test_desarquivar_arquivo_acima_da_cota_recebe_409_e_segue_arquivado(base, arm, admin):
    arquivado = _arquivado(base, admin)  # 60 bytes arquivados ainda contam na cota (R25)
    CotaArmazenamento.objects.create(fazenda=base['cenario'].f1, empresa=base['cenario'].x, cota_bytes=1, ajustado_por=admin)
    assert documentos.uso_bytes(base['cenario'].f1) > 1
    with pytest.raises(CotaExcedida):
        documentos.desarquivar_documento(admin, arquivado)
    assert Documento.objects.get(pk=arquivado.pk).estado == 'arquivado'
    assert _eventos('documento_desarquivado') == []


def test_desarquivar_em_fazenda_arquivada_negado(base, arm, admin):
    from territorio.models import Fazenda as FazendaModelo

    arquivado = _arquivado(base, admin)
    FazendaModelo.objects.filter(pk=base['cenario'].f1.pk).update(
        arquivada_em=timezone.now(), arquivada_por=admin, arquivamento=uuid.uuid4())
    with pytest.raises(PermissionDenied):
        documentos.desarquivar_documento(admin, arquivado)
    assert Documento.objects.get(pk=arquivado.pk).estado == 'arquivado'


def test_desarquivar_eliminado_negado_como_nao_encontrado(base, arm, admin):
    arquivado = _arquivado(base, admin)
    documentos.eliminar_documento(admin, arquivado, 'Pedido do titular')
    with pytest.raises(PermissionDenied):
        documentos.desarquivar_documento(admin, arquivado)
    assert _eventos('documento_desarquivado') == []


def test_desarquivar_com_cota_excedida_recusa_409_sem_mudar_estado_nem_evento(base, arm, admin):
    arquivado = _arquivado(base, admin)
    documentos.ajustar_cota(admin, base['cenario'].f1, 10)  # cota abaixo do uso (61 bytes): ajuste permitido
    with pytest.raises(CotaExcedida) as erro:
        documentos.desarquivar_documento(admin, arquivado)
    # Uso de 61 bytes (medido pelo pytest) e cota de 10 bytes: em MB exato (R25). Com 2 casas saía "uso 0 MB de 0 MB" (regressão medida no navegador).
    assert erro.value.mensagem == ('Cota de armazenamento da fazenda excedida (uso 0,000061 MB de 0,00001 MB). '
                                   'Novos envios bloqueados; baixe, elimine ou ajuste a cota.')
    assert Documento.objects.get(pk=arquivado.pk).estado == 'arquivado'
    assert _eventos('documento_desarquivado') == []


def test_desarquivar_com_cota_igual_ao_uso_passa(base, arm, admin):
    arquivado = _arquivado(base, admin)
    documentos.ajustar_cota(admin, base['cenario'].f1, len(PDF))  # uso == cota: cabe, só recusa acima
    assert documentos.desarquivar_documento(admin, arquivado).estado == 'ativo'


def test_desarquivar_duas_vezes_segunda_recusada_sem_segundo_evento(base, arm, admin):
    arquivado = _arquivado(base, admin)
    documentos.desarquivar_documento(admin, arquivado)
    with pytest.raises(DocumentoRecusado, match='Só documento arquivado'):
        documentos.desarquivar_documento(admin, arquivado)
    assert len(_eventos('documento_desarquivado')) == 1


def test_desarquivar_documento_de_estudo_arquivado_aceito(base, arm, admin):
    """Decisão do mantenedor (2026-12-06): estudo arquivado segue editável nos anexos."""
    documento = _enviar(admin, base, estudo=base['estudo'])
    documentos.arquivar_documento(admin, documento, agora=AGORA)
    _arquivar_estudo(base['estudo'], admin)
    assert documentos.desarquivar_documento(admin, documento).estado == 'ativo'


def test_desarquivar_nao_reativa_categoria_arquivada_a24(base, arm, admin):
    """A24 (inferência a confirmar): o documento volta a ativo e a categoria arquivada continua arquivada."""
    arquivado = _arquivado(base, admin)
    documentos.arquivar_categoria(admin, base['categoria'])
    assert documentos.desarquivar_documento(admin, arquivado).estado == 'ativo'
    assert CategoriaDocumento.objects.get(pk=base['categoria'].pk).arquivada_em is not None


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


def test_arquivar_documento_de_estudo_arquivado_aceito(base, arm, admin):
    """Decisão do mantenedor (2026-12-06): estudo arquivado segue editável nos anexos (arquivar documento também)."""
    documento = _enviar(admin, base, estudo=base['estudo'])
    assert documento.estudo_id == base['estudo'].pk
    assert documento.revisao_id is None
    _arquivar_estudo(base['estudo'], admin)
    arquivado = documentos.arquivar_documento(admin, documento, agora=AGORA)
    assert arquivado.estado == 'arquivado'


def test_arquivar_documento_de_estudo_arquivado_sem_subir_documento_segue_404(base, arm, admin, tecnico):
    documento = _enviar(admin, base, estudo=base['estudo'])
    _arquivar_estudo(base['estudo'], admin)
    with pytest.raises(PermissionDenied):
        documentos.arquivar_documento(tecnico, documento, agora=AGORA)
    assert Documento.objects.get(pk=documento.pk).estado == 'ativo'


def test_alterar_validade_de_documento_de_estudo_arquivado_aceito(base, arm, admin):
    documento = _enviar(admin, base, estudo=base['estudo'])
    assert documento.estudo_id == base['estudo'].pk
    assert documento.revisao_id is None
    _arquivar_estudo(base['estudo'], admin)
    validade = AGORA.date()
    alterado = documentos.alterar_validade(admin, documento, validade)
    assert alterado.validade_em == validade


def test_alterar_validade_de_documento_de_estudo_arquivado_sem_permissao_segue_404(base, arm, admin, tecnico):
    documento = _enviar(admin, base, estudo=base['estudo'])
    _arquivar_estudo(base['estudo'], admin)
    validade = AGORA.date()
    with pytest.raises(PermissionDenied):
        documentos.alterar_validade(tecnico, documento, validade)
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


def test_eliminar_arquivo_segunda_vez_e_idempotente_sem_provedor_nem_evento(base, arm, admin):
    """A20: rodar a eliminação duas vezes é idempotente: sem segundo evento, sem segunda chamada ao provedor."""
    documento = _enviar(admin, base)
    documentos.eliminar_documento(admin, documento, 'Pedido do titular')
    segunda = documentos.eliminar_documento(admin, documento, 'Pedido do titular')
    assert segunda.estado == 'eliminado'
    assert len(_eventos('documento_eliminado')) == 1
    assert arm.chamadas['apagar'] == 1


def test_eliminar_ja_eliminado_sem_a_acao_continua_negado(base, arm, admin, curador):
    """A segunda chamada não vaza estado a quem não tem a ação: continua `PermissionDenied` (404)."""
    documento = _enviar(admin, base)
    documentos.eliminar_documento(admin, documento, 'Pedido do titular')
    with pytest.raises(PermissionDenied):
        documentos.eliminar_documento(curador, documento, 'Pedido do titular')
    assert len(_eventos('documento_eliminado')) == 1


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


def test_uso_so_com_link_e_zero_nao_nulo_e_a_tela_da_plataforma_nao_quebra(base, admin, plataforma):
    """Achado 5: fazenda e empresa só com link têm soma nula no banco (link não tem tamanho). O total agregado é zero, nunca
    None (TypeError na tela); o tamanho individual do link segue nulo (ausente ≠ zero)."""
    link = _enviar_link(admin, base)
    fazenda = base['cenario'].f1
    assert documentos.uso_por_fazenda(base['cenario'].x.pk) == {fazenda.pk: 0}
    assert documentos.uso_bytes(fazenda) == 0
    assert Documento.objects.get(pk=link.pk).tamanho_bytes is None
    resumo = documentos.resumo_da_plataforma(plataforma)
    por_empresa = {empresa['nome']: empresa for empresa in resumo['empresas']}
    assert por_empresa['Empresa X']['uso_bytes'] == 0
    assert resumo['uso_total_bytes'] == 0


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


def test_limite_padrao_aceita_exatamente_10_milhoes_e_um_byte_acima_recusa(base, arm, admin, settings):
    """A3: o teto padrão é 10 000 000 bytes. Exatamente nele passa; um byte acima é recusado antes do provedor."""
    assert settings.ANEXO_TAMANHO_MAXIMO_BYTES == 10_000_000
    exato = PDF + b'\n' * (10_000_000 - len(PDF))
    assert len(exato) == 10_000_000
    _enviar(admin, base, dados=exato)
    assert arm.chamadas['enviar'] == 1
    with pytest.raises(DocumentoRecusado, match='acima do limite'):
        _enviar(admin, base, dados=exato + b'\n')
    assert arm.chamadas['enviar'] == 1


def test_criar_e_editar_categoria_sem_cloudinary_funciona(base, admin, monkeypatch):
    """Resposta do mantenedor (2026-12-07): categoria não depende de `CLOUDINARY_URL`. Com o armazenamento desligado,
    criar e editar no serviço seguem funcionando e não chamam o provedor."""
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    categoria = documentos.criar_categoria(admin, base['cenario'].x, 'Sem nuvem', 20)
    editada = documentos.editar_categoria(admin, categoria, 'Sem nuvem 2', 40, nome_visto='Sem nuvem', validade_vista=20)
    assert (editada.nome, editada.validade_usual_dias) == ('Sem nuvem 2', 40)


def test_envio_sem_categoria_recusado_sem_linha_nem_provedor(base, arm, admin):
    """Categoria `None` é recusa de negócio (400), não `AttributeError`: sem linha e sem chamada ao provedor."""
    with pytest.raises(DocumentoRecusado, match=re.escape(documentos.MENSAGEM_CATEGORIA_INVALIDA)):
        documentos.enviar_documento(admin, base['cenario'].f1, PDF, 'laudo.pdf', None, base['dado'], agora=AGORA)
    assert Documento.objects.count() == 0
    assert arm.chamadas['enviar'] == 0


def test_link_sem_categoria_recusado_sem_linha(base, arm, admin):
    with pytest.raises(DocumentoRecusado, match=re.escape(documentos.MENSAGEM_CATEGORIA_INVALIDA)):
        documentos.enviar_link(admin, base['cenario'].f1, LINK, 'Laudo do Drive', None, base['dado'], agora=AGORA)
    assert Documento.objects.count() == 0


def test_envio_sem_categoria_e_sem_permissao_responde_404_antes_da_categoria(base, arm, usuario):
    """R7: a permissão vem antes da categoria; quem não pode subir recebe 404, não 400."""
    with pytest.raises(PermissionDenied):
        documentos.enviar_documento(usuario, base['cenario'].f1, PDF, 'laudo.pdf', None, base['dado'], agora=AGORA)
    assert arm.chamadas['enviar'] == 0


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


# --- Eliminado na lista e na ficha, sem download (telas §6, decisão 3) e consultas da lista (item 7) ------------------------


def test_eliminado_entra_na_lista_como_registro_sombra_e_nao_baixa(admin, base, arm):
    documento = _enviar(admin, base)
    documentos.eliminar_documento(admin, documento, 'Motivo sintético')
    assert [d.estado for d in documentos.listar_documentos(admin, base['cenario'].f1)] == ['eliminado']
    assert documentos.contar_documentos(admin, base['cenario'].f1) == 0  # eliminado não conta como ativo
    assert documentos.documento_para_leitura(admin, documento.publico_id).estado == 'eliminado'  # ficha lê o histórico
    with pytest.raises(PermissionDenied):
        documentos.baixar_documento(admin, documento.publico_id)  # o arquivo foi apagado: download recusa (404 na rota)


def test_documento_pendente_ou_falhou_nao_vai_a_ficha(admin, base, arm):
    documento = _enviar(admin, base)
    Documento.objects.filter(pk=documento.pk).update(estado='falhou')
    with pytest.raises(PermissionDenied):
        documentos.documento_para_leitura(admin, documento.publico_id)


def test_listar_nao_consulta_a_revisao_por_linha(admin, base, arm):
    """`select_related('revisao')`: a lista de documentos de revisão não faz uma consulta por linha (telas §1, selo em análise)."""
    revisao = RevisaoEstudo.objects.create(empresa=base['cenario'].x, fazenda=base['cenario'].f1, estudo=base['estudo'],
                                           numero=1, criada_por=admin)
    def enviar(indice):
        _enviar(admin, base, dados=PDF + f' {indice}'.encode(), nome=f'laudo{indice}.pdf', estudo=base['estudo'], revisao=revisao)
    enviar(1)
    enviar(2)
    with CaptureQueriesContext(connection) as com_duas:
        assert len(documentos.listar_documentos(admin, base['cenario'].f1)) == 2
    enviar(3)
    enviar(4)
    enviar(5)
    with CaptureQueriesContext(connection) as com_cinco:
        assert len(documentos.listar_documentos(admin, base['cenario'].f1)) == 5
    assert len(com_duas.captured_queries) == len(com_cinco.captured_queries)


def test_validade_sugerida_vem_da_categoria_para_quem_define(admin, base, arm):
    """Item 4: a pré-visualização é a usual da categoria também para quem define (não volta None)."""
    assert documentos.validade_sugerida(base['categoria']) == timezone.localdate() + timedelta(days=30)
    sem_usual = CategoriaDocumento.objects.create(empresa=base['cenario'].x, nome='Sem usual')
    assert documentos.validade_sugerida(sem_usual) is None  # não informado, nunca zero


def test_contar_em_lote_com_ver_so_em_sub_area_nao_faz_consulta_por_fazenda(base, arm, admin, conceder_direto):
    """Item (c), CodeRabbit: pessoa com `ver` só em sub-área e `baixar_documento` na fazenda, em duas fazendas. Medido antes
    da correção: 1 fazenda, 23 consultas; 2 fazendas, 24 (uma `SubArea` por fazenda). Depois: o mesmo número para as duas."""
    from django.db import connection

    from permissao.models import Cargo, CargoPermissao, Permissao
    from territorio.models import SubArea

    c = base['cenario']
    _enviar(admin, base)  # um anexo ativo na F1, para o número não ser só zero
    from catalogo.testes.suporte_area import revisao
    # Anexo de revisão em análise na F1: `pessoa` não tem `ver_revisao_em_analise`, então não conta (o admin conta).
    _enviar(admin, base, dados=PDF + b' em analise', nome='em-analise.pdf', estudo=base['estudo'],
            revisao=revisao(base['estudo'], admin, estado='em_analise'))
    h1 = SubArea.objects.create(empresa=c.x, fazenda=c.f2, nivel=1, nome='H1')
    h1.refresh_from_db()
    pessoa = base['fabrica']('Ver na sub-área, baixar na fazenda')
    conceder_direto(pessoa, c.cargos_x['usuario'], c.g1)  # `ver` só na G1
    conceder_direto(pessoa, c.cargos_x['usuario'], h1)  # `ver` só na H1 (F2)
    so_baixar = Cargo.objects.create(empresa=c.x, nome='Só baixar sintético', base='usuario')
    CargoPermissao.objects.create(cargo=so_baixar, permissao=Permissao.objects.get(codigo='baixar_documento'))
    conceder_direto(pessoa, so_baixar, c.f1, categorias=(base['dado'],))
    conceder_direto(pessoa, so_baixar, c.f2, categorias=(base['dado'],))
    esquecer(pessoa)
    with CaptureQueriesContext(connection) as uma:
        # Medido: o anexo da F1 (sem revisão) conta para quem tem `baixar_documento` na fazenda, mesmo sem `ver` nela.
        assert documentos.contar_documentos_em_lote(pessoa, [c.f1]) == {c.f1.pk: 1}
    esquecer(pessoa)
    with CaptureQueriesContext(connection) as duas:
        lote = documentos.contar_documentos_em_lote(pessoa, [c.f1, c.f2])
    assert lote == {c.f1.pk: 1, c.f2.pk: 0}  # total esperado: o ativo da F1; o de revisão em análise fica de fora
    assert len(duas.captured_queries) == len(uma.captured_queries)  # sem N+1 por fazenda
    # positivo: o admin conta o ativo e o de revisão em análise (tem `ver_revisao_em_analise`)
    assert documentos.contar_documentos_em_lote(admin, [c.f1, c.f2]) == {c.f1.pk: 2, c.f2.pk: 0}


# --- Link do Google Drive (016 T7B.3, R29, R32, R25; A26, A29) -------------------------------------------------------------

LINK = 'https://drive.google.com/file/d/ID_SINTETICO/view'


def _enviar_link(pessoa, base, link=LINK, nome='Laudo do Drive', **campos):
    campos.setdefault('agora', AGORA)
    return documentos.enviar_link(pessoa, base['cenario'].f1, link, nome, base['categoria'], base['dado'], **campos)


def _pessoa_com_cargo(base, conceder_direto, nome, codigos, escopo=None, categorias=()):
    """Cargo de teste com exatamente estas permissões (permite negar uma ação sem tirar as outras)."""
    from permissao.models import Cargo, CargoPermissao, Permissao

    cargo = Cargo.objects.create(empresa=base['cenario'].x, nome=nome, base='tecnico', de_base=False)  # técnico aceita categoria
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=cargo, permissao_id=codigo)
        for codigo in Permissao.objects.filter(codigo__in=codigos).values_list('codigo', flat=True))
    return _pessoa(base, nome, cargo, escopo or base['cenario'].f1, conceder_direto, categorias=categorias)


def test_link_feliz_nasce_ativo_sem_upload_nem_pendente(base, arm, admin):
    documento = _enviar_link(admin, base)
    documento.refresh_from_db()
    assert documento.origem == 'link_drive'
    assert documento.estado == 'ativo'
    assert documento.link_url == LINK
    assert documento.nome_exibicao == 'Laudo do Drive'
    assert documento.tamanho_bytes is None  # ausente, nunca zero (A26)
    assert documento.sha256 == ''
    assert documento.cloud_public_id is None
    assert arm.chamadas == {'enviar': 0, 'url_de_download': 0, 'apagar': 0, 'listar': 0}  # zero chamadas ao provedor
    assert not Documento.objects.filter(estado='pendente').exists()


def test_link_pega_a_validade_usual_da_categoria(base, arm, conceder_direto):
    """R15: quem não tem `definir_validade_documento` recebe a validade usual (30 dias a partir de 2026-12-05), imposta."""
    sem_definir = _pessoa_com_cargo(base, conceder_direto, 'Envia sem definir validade',
                                    ('ver', 'subir_documento', 'baixar_documento'), categorias=(base['dado'],))
    assert _enviar_link(sem_definir, base, validade_em=date(2031, 1, 1)).validade_em == date(2027, 1, 4)  # valor ignorado


def test_link_funciona_com_armazenamento_desligado_e_arquivo_segue_desligado(base, admin, monkeypatch):
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    assert _enviar_link(admin, base).estado == 'ativo'
    with pytest.raises(AnexosDesligados):
        _enviar(admin, base)


def test_link_audita_origem_sem_tamanho_nem_url(base, arm, admin):
    documento = _enviar_link(admin, base)
    (evento,) = _eventos('documento_enviado')
    assert evento.detalhes['origem'] == 'link_drive'
    assert evento.detalhes['documento_id'] == documento.pk
    assert 'tamanho_bytes' not in evento.detalhes
    assert LINK not in str(evento.detalhes)


def test_link_repetido_com_a_mesma_chave_devolve_o_mesmo_documento(base, arm, admin):
    chave = uuid.uuid4()
    primeiro = _enviar_link(admin, base, chave_envio=chave)
    segundo = _enviar_link(admin, base, chave_envio=chave)
    assert segundo.pk == primeiro.pk
    assert Documento.objects.count() == 1


def test_link_com_revisao_e_chave_trava_a_revisao_antes_da_cota(base, arm, admin, monkeypatch):
    """Ordem de trava: revisão, depois cota, a mesma de `desarquivar_documento`. Com a ordem invertida, um link com chave
    segura a cota e espera a revisão, enquanto um desarquivar segura a revisão e espera a cota: deadlock."""
    from catalogo.testes.suporte_area import revisao
    ordem = []
    trava_cota, trava_revisao = documentos._travar_cota, documentos._travar_revisao_gravavel
    monkeypatch.setattr(documentos, '_travar_cota', lambda fazenda_id: (ordem.append('cota'), trava_cota(fazenda_id)))
    monkeypatch.setattr(documentos, '_travar_revisao_gravavel',
                        lambda pessoa, fazenda, rev: (ordem.append('revisao'), trava_revisao(pessoa, fazenda, rev)))
    em_analise = revisao(base['estudo'], admin, estado='em_analise')
    documento = _enviar_link(admin, base, revisao=em_analise, estudo=base['estudo'], chave_envio=uuid.uuid4())
    assert documento.revisao_id == em_analise.pk
    assert ordem == ['revisao', 'cota']


def test_link_com_revisao_sem_chave_trava_so_a_revisao(base, arm, admin, monkeypatch):
    """Link não consome cota (E24): sem chave, a cota não é travada e a revisão segue travada antes da gravação."""
    from catalogo.testes.suporte_area import revisao
    ordem = []
    trava_revisao = documentos._travar_revisao_gravavel
    monkeypatch.setattr(documentos, '_travar_cota', lambda fazenda_id: ordem.append('cota'))
    monkeypatch.setattr(documentos, '_travar_revisao_gravavel',
                        lambda pessoa, fazenda, rev: (ordem.append('revisao'), trava_revisao(pessoa, fazenda, rev)))
    em_analise = revisao(base['estudo'], admin, estado='em_analise')
    _enviar_link(admin, base, revisao=em_analise, estudo=base['estudo'])
    assert ordem == ['revisao']


def test_link_nao_entra_na_cota_e_arquivo_acima_dela_recebe_409(base, arm, admin):
    CotaArmazenamento.objects.create(fazenda=base['cenario'].f1, empresa=base['cenario'].x, cota_bytes=1, ajustado_por=admin)
    assert _enviar_link(admin, base).estado == 'ativo'  # cota de 1 byte não bloqueia link
    assert documentos.uso_bytes(base['cenario'].f1) == 0  # link não consome a cota (ausente ≠ zero)
    # shortcut: o teste usa o PDF válido de 60 bytes, porque o conteúdo é validado antes da cota (um arquivo de 2 bytes
    # seria recusado por formato, não por cota).
    with pytest.raises(CotaExcedida):
        _enviar(admin, base)
    assert Documento.objects.filter(origem='arquivo').count() == 0


def test_baixar_link_devolve_o_link_gravado_sem_provedor_e_audita_sem_tamanho(base, arm, admin):
    documento = _enviar_link(admin, base)
    assert documentos.baixar_documento(admin, documento.publico_id) == LINK
    assert arm.chamadas['url_de_download'] == 0
    (evento,) = _eventos('documento_baixado')
    assert evento.detalhes == {'documento_id': documento.pk, 'origem': 'link_drive'}


def test_link_sem_subir_documento_e_404_e_nao_cria_linha(base, arm, usuario):
    with pytest.raises(PermissionDenied):
        _enviar_link(usuario, base)
    assert not Documento.objects.exists()


def test_link_de_administrador_de_outra_empresa_negado(base, arm, conceder_direto):
    outra = _pessoa(base, 'Administrador de outra empresa', base['cenario'].cargos_y['administrador'], base['cenario'].y,
                    conceder_direto)
    with pytest.raises(PermissionDenied):
        _enviar_link(outra, base)
    assert not Documento.objects.exists()


def test_link_em_revisao_em_analise_sem_ver_revisao_negado(base, arm, admin, conceder_direto):
    from catalogo.testes.suporte_area import revisao

    em_analise = revisao(base['estudo'], admin, estado='em_analise')
    sem_ver = _pessoa_com_cargo(base, conceder_direto, 'Sobe sem análise', ('ver', 'subir_documento', 'baixar_documento'),
                                categorias=(base['dado'],))
    with pytest.raises(PermissionDenied):
        _enviar_link(sem_ver, base, revisao=em_analise)
    assert _enviar_link(admin, base, revisao=em_analise).revisao_id == em_analise.pk  # quem vê, envia


def test_link_em_escopo_arquivado_negado(base, arm, admin):
    from territorio.models import Fazenda as FazendaModelo

    FazendaModelo.objects.filter(pk=base['cenario'].f1.pk).update(arquivada_em=timezone.now(), arquivada_por=admin,
                                                                  arquivamento=uuid.uuid4())
    with pytest.raises(PermissionDenied):
        _enviar_link(admin, base)
    assert not Documento.objects.exists()


@pytest.mark.parametrize('link', [
    'http://drive.google.com/x', 'https://evil.com/x', 'javascript:alert(1)', 'https://drive.google.com/x y', '', '   ',
])
def test_link_invalido_e_recusado_sem_linha(base, arm, admin, link):
    with pytest.raises(DocumentoRecusado):
        _enviar_link(admin, base, link=link)
    assert not Documento.objects.exists()


@pytest.mark.parametrize('nome', ['', '   ', '/', '..'])
def test_link_sem_nome_de_exibicao_e_recusado(base, arm, admin, nome):
    with pytest.raises(DocumentoRecusado, match='nome de exibição'):
        _enviar_link(admin, base, nome=nome)
    assert not Documento.objects.exists()


def test_eliminar_link_zera_o_link_e_nao_chama_o_provedor(base, arm, admin):
    documento = _enviar_link(admin, base)
    sombra = documentos.eliminar_documento(admin, documento, 'Pedido do titular')
    assert sombra.estado == 'eliminado'
    documento.refresh_from_db()
    assert documento.link_url == ''
    assert documento.nome_exibicao == ''
    assert documento.tamanho_bytes is None
    assert arm.chamadas['apagar'] == 0  # não há asset; o arquivo no Drive não é tocado (R32)
    (evento,) = _eventos('documento_eliminado')
    assert evento.detalhes == {'documento_id': documento.pk, 'justificativa': 'Pedido do titular'}
    assert LINK not in str(evento.detalhes)


def test_eliminar_link_sem_a_acao_negado_antes_de_tudo(base, arm, admin, conceder_direto):
    documento = _enviar_link(admin, base)
    so_fazenda = _pessoa(base, 'Administrador só da F1', base['cenario'].cargos_x['administrador'], base['cenario'].f1,
                         conceder_direto)
    with pytest.raises(PermissionDenied):
        documentos.eliminar_documento(so_fazenda, documento, 'Pedido')
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    assert documento.link_url == LINK


@pytest.mark.parametrize('justificativa', ['', '   '])
def test_eliminar_link_sem_justificativa_recusado(base, arm, admin, justificativa):
    documento = _enviar_link(admin, base)
    with pytest.raises(DocumentoRecusado):
        documentos.eliminar_documento(admin, documento, justificativa)
    documento.refresh_from_db()
    assert documento.estado == 'ativo'


def test_eliminar_link_segunda_vez_nao_repete_efeito(base, arm, admin):
    """A29: a segunda eliminação do link é idempotente (sem 404 para quem tem a ação), sem evento novo e sem provedor."""
    documento = _enviar_link(admin, base)
    documentos.eliminar_documento(admin, documento, 'Pedido')
    segunda = documentos.eliminar_documento(admin, documento, 'Pedido')
    assert segunda.estado == 'eliminado'
    assert len(_eventos('documento_eliminado')) == 1
    assert arm.chamadas['apagar'] == 0


def test_link_de_tecnico_sem_categoria_de_dado_negado(base, arm, conceder_direto):
    """R7: técnico tem `subir_documento`, mas sem a categoria de dado do documento o envio é 404 (PermissionDenied)."""
    sem_categoria = _pessoa_com_cargo(base, conceder_direto, 'Técnico sem categoria', ('ver', 'subir_documento', 'baixar_documento'))
    with pytest.raises(PermissionDenied):
        _enviar_link(sem_categoria, base)
    assert not Documento.objects.exists()


# --- Concorrência do envio de link (achados 7 e 8): duas transações reais, em threads, com espera de trava medida ----------


def _espera_bloqueio(limite=5.0):
    """True se alguma sessão está esperando uma trava agora (`pg_locks` sem `granted`): o outro lado ficou bloqueado."""
    fim = time.monotonic() + limite
    with connection.cursor() as cursor:
        while time.monotonic() < fim:
            cursor.execute('SELECT count(*) FROM pg_locks WHERE NOT granted')
            if cursor.fetchone()[0] > 0:
                return True
            time.sleep(0.05)
    return False


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_envio_de_link_espera_o_arquivamento_da_categoria_e_recusa(catalogo_da_corrida, base, admin):
    """Achado 8: `arquivar_categoria` e o envio de link disputam a mesma trava da categoria. Enquanto o arquivamento não
    commita, o envio espera (pg_locks mostra a espera) e, depois do commit, revalida a categoria e recusa."""
    arquivou = threading.Event()

    def arquiva():
        with transaction.atomic():
            documentos.arquivar_categoria(admin, base['categoria'])
            arquivou.set()  # a trava segue segura até o commit desta transação
            return _espera_bloqueio()

    def envia():
        arquivou.wait(10)
        # Objeto lido agora, não o de `base`: `arquivar_categoria` atualizou esse em memória (`refresh_from_db`) e a checagem
        # em memória recusaria antes de chegar à trava, o que não testaria a trava.
        categoria = CategoriaDocumento.objects.get(pk=base['categoria'].pk)
        return documentos.enviar_link(admin, base['cenario'].f1, LINK, 'Laudo do Drive', categoria, base['dado'], agora=AGORA)

    esperou, envio = _rodar_em_threads([arquiva, envia])
    assert esperou is True, 'o envio não ficou esperando a trava da categoria'
    assert isinstance(envio, DocumentoRecusado), envio
    assert str(envio) == 'Categoria de documento inválida.'
    assert not Documento.objects.exists()


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_envio_de_link_revalida_a_revisao_depois_da_trava(catalogo_da_corrida, base, admin):
    """Achado 7: a revisão deixa de aceitar escrita depois da checagem e antes do INSERT. O envio trava a revisão e a
    relê: espera o commit da mudança (pg_locks) e recusa com PermissionDenied, sem criar linha."""
    revisao = RevisaoEstudo.objects.create(empresa=base['cenario'].x, fazenda=base['cenario'].f1, estudo=base['estudo'],
                                           numero=1, criada_por=admin, estado='vigente', **_decisao(admin))
    mudou = threading.Event()

    def muda_revisao():
        with transaction.atomic():
            RevisaoEstudo.objects.select_for_update(no_key=True).filter(pk=revisao.pk).first()
            RevisaoEstudo.objects.filter(pk=revisao.pk).update(estado='substituida', substituida_em=AGORA)
            mudou.set()  # a trava da revisão segue segura até o commit desta transação
            return _espera_bloqueio()

    def envia():
        mudou.wait(10)
        return _enviar_link(admin, base, revisao=revisao)

    esperou, envio = _rodar_em_threads([muda_revisao, envia])
    assert esperou is True, 'o envio não ficou esperando a trava da revisão'
    assert isinstance(envio, PermissionDenied), envio
    assert not Documento.objects.exists()


def test_eliminar_com_corrida_ja_eliminado_e_sucesso_idempotente_sem_evento(base, arm, admin, monkeypatch):
    """Achado do Sourcery: a segunda eliminação concorrente recebia false da função e virava 404. Outra transação elimina
    depois da leitura (a função de banco roda de verdade lá dentro); aqui a eliminação segue com o banco já `eliminado`:
    é sucesso, devolve a sombra, sem segundo evento e sem segunda chamada ao provedor."""
    from django.db import connection

    documento = _enviar(admin, base)
    real = documentos._pode_eliminar

    def outra_transacao_elimina_antes(pessoa, fazenda):
        with connection.cursor() as consulta:
            consulta.execute('SELECT documento_eliminar(%s, %s, %s)', [documento.pk, pessoa.pk, 'Outra transação'])
        return real(pessoa, fazenda)

    monkeypatch.setattr(documentos, '_pode_eliminar', outra_transacao_elimina_antes)
    arm.chamadas['apagar'] = 0
    sombra = documentos.eliminar_documento(admin, documento, 'Pedido do titular')
    assert sombra.estado == 'eliminado'
    assert _eventos('documento_eliminado') == []  # a função de banco não audita: esta chamada não grava evento novo
    assert arm.chamadas['apagar'] == 0


def test_reenvio_do_mesmo_link_com_a_mesma_chave_depois_da_eliminacao_recria_como_hoje(base, arm, admin):
    """Decisão do mantenedor (2026-12-07, achado G6 i): "Recriar como hoje". Depois de eliminado, o mesmo link com a mesma
    chave volta como `ativo` num documento novo, e a linha eliminada continua eliminada. Fixa o comportamento para que
    qualquer mudança seja deliberada."""
    chave = uuid.uuid4()
    primeiro = _enviar_link(admin, base, chave_envio=chave)
    documentos.eliminar_documento(admin, primeiro, 'Pedido do titular')
    recriado = _enviar_link(admin, base, chave_envio=chave)
    assert recriado.pk != primeiro.pk
    assert (recriado.origem, recriado.estado, recriado.link_url) == ('link_drive', 'ativo', LINK)
    assert Documento.objects.get(pk=primeiro.pk).estado == 'eliminado'
    assert arm.chamadas['enviar'] == 0  # link não toca o provedor, nem no reenvio
