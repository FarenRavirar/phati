"""Rotas de anexos, categorias e armazenamento (016 T4.1 a T4.3): permissão no servidor, 404 por URL direta, CSRF,
503 sem armazenamento, 413/409/400 e as telas mínimas de leitura.

Dado sintético; o armazenamento é o falso em memória de `catalogo/testes/suporte_anexos.py`, sem rede. As telas completas
são da Fase 6; aqui os GET conferem o status e o contexto/HTML mínimo.
"""

import logging
import re
import uuid
from datetime import timedelta
from types import SimpleNamespace

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from catalogo import documentos
from catalogo.armazenamento import MENSAGEM_ANEXOS_DESLIGADOS, AnexosDesligados, ArmazenamentoDesligado, FalhaDeArmazenamento
from catalogo.documentos import CotaExcedida, DocumentoRecusado
from catalogo.models import CategoriaDocumento, CotaArmazenamento, Documento, Estudo, RevisaoEstudo, Tema
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
from comum.models import EventoAuditoria
from identidade.models import Pessoa
from permissao.models import Cargo, CargoPermissao, CategoriaDado
from projeto.testes.conftest import SENHA
from territorio.models import Fazenda

pytestmark = pytest.mark.django_db

PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40
PDF_GRANDE = b'%PDF-1.4\n% sintetico ' + b'x' * 1_000_000  # > 1 MB, para a cota abaixo do uso


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def base(cenario, fabrica_pessoa):
    autor = fabrica_pessoa('Autoria sintética')
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=30)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')
    revisao = RevisaoEstudo.objects.create(
        empresa=cenario.x, fazenda=cenario.f1, estudo=estudo, numero=1, criada_por=autor)
    return {'categoria': categoria, 'dado': dado, 'estudo': estudo, 'revisao': revisao, 'cenario': cenario}


def _entrar(cpf_novo, conceder_direto, cenario, cargo, escopo, categorias=(), **campos):
    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Pessoa sintética', email='fulana@exemplo.test', cpf=cpf)
    pessoa.set_password(SENHA)
    pessoa.save()
    concessao = conceder_direto(pessoa, cargo, escopo, categorias=categorias, **campos)
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    return SimpleNamespace(pessoa=pessoa, cliente=cliente, concessao=concessao)


@pytest.fixture
def admin(base, cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_x['administrador'], cenario.x)


@pytest.fixture
def curador_f1(base, cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_x['curador'], cenario.f1)


@pytest.fixture
def tecnico(base, cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_x['tecnico'], cenario.x,
                   categorias=(base['dado'],))


@pytest.fixture
def usuario(base, cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_x['usuario'], cenario.x,
                   categorias=(base['dado'],))


def _cargo(cenario, nome, base_cargo, codigos):
    cargo = Cargo.objects.create(empresa=cenario.x, nome=nome, base=base_cargo, de_base=False)
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in codigos)
    return cargo


@pytest.fixture
def sem_categoria(base, cenario, cpf_novo, conceder_direto):
    """Técnico com `subir_documento` e sem a categoria de dado: a permissão com categoria nega (404)."""
    outra = CategoriaDado.objects.create(empresa=cenario.x, nome='Outra categoria')
    cargo = _cargo(cenario, 'Sem categoria', 'tecnico', ('ver', 'subir_documento', 'baixar_documento'))
    return _entrar(cpf_novo, conceder_direto, cenario, cargo, cenario.x, categorias=(outra,))


@pytest.fixture
def sem_validade(base, cenario, cpf_novo, conceder_direto):
    """Cargo com `subir_documento` e sem `definir_validade_documento`: o servidor impõe a validade usual."""
    cargo = _cargo(cenario, 'Envia sem validade', 'curador', ('ver', 'subir_documento'))
    return _entrar(cpf_novo, conceder_direto, cenario, cargo, cenario.x)


@pytest.fixture
def plataforma_logada(cpf_novo):
    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Admin da plataforma', email='plataforma@exemplo.test', cpf=cpf)
    pessoa.administrador_plataforma = True
    pessoa.set_password(SENHA)
    pessoa.save()
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    return SimpleNamespace(pessoa=pessoa, cliente=cliente)


def _criar_documento(admin, base, dados=PDF, **campos):
    return documentos.enviar_documento(
        admin.pessoa, base['cenario'].f1, dados, 'laudo.pdf', base['categoria'], base['dado'], **campos)


def _upload(cliente, base, *, rota='documentos_fazenda', nome='laudo.pdf', dados=PDF, **extras):
    kwargs = {'empresa_id': base['cenario'].x.pk, 'fazenda_id': base['cenario'].f1.pk}
    if rota == 'documentos_estudo':
        kwargs['estudo_id'] = base['estudo'].pk
    if rota == 'documentos_revisao':
        kwargs['estudo_id'] = base['estudo'].pk
        kwargs['revisao_id'] = base['revisao'].pk
    dados_post = {
        'arquivo': SimpleUploadedFile(nome, dados), 'categoria_documento_id': base['categoria'].pk,
        'categoria_dado_id': base['dado'].pk, **extras,
    }
    return cliente.post(reverse(rota, kwargs=kwargs), dados_post)


# --- Envio (R2, R7, R8, R13, R15) -------------------------------------------------------------------------------------


def test_envio_na_fazenda_pelo_administrador_grava_ativo_e_audita(admin, base, arm):
    resposta = _upload(admin.cliente, base, validade_em='')
    assert resposta.status_code == 302
    documento = Documento.objects.get()
    assert documento.estado == 'ativo'
    assert EventoAuditoria.objects.filter(acao='documento_enviado', alvo_id=documento.pk).count() == 1


def test_envio_no_estudo_e_na_revisao_gravam_o_vinculo(admin, base, arm):
    assert _upload(admin.cliente, base, rota='documentos_estudo').status_code == 302
    assert _upload(admin.cliente, base, rota='documentos_revisao').status_code == 302
    vinculos = set(Documento.objects.values_list('estudo_id', 'revisao_id'))
    assert vinculos == {(base['estudo'].pk, None), (base['estudo'].pk, base['revisao'].pk)}


def test_envio_sem_subir_documento_e_404_e_nao_cria_linha(base, tecnico, usuario, arm):
    for pessoa in (tecnico, usuario):
        assert _upload(pessoa.cliente, base).status_code == 404
    assert not Documento.objects.exists()


def test_tecnico_com_acao_e_sem_categoria_de_dado_recebe_404(base, sem_categoria, arm):
    assert _upload(sem_categoria.cliente, base).status_code == 404
    assert not Documento.objects.exists()


def _url_de_envio(base, rota='documentos_fazenda'):
    kwargs = {'empresa_id': base['cenario'].x.pk, 'fazenda_id': base['cenario'].f1.pk}
    if rota != 'documentos_fazenda':
        kwargs['estudo_id'] = base['estudo'].pk
    if rota == 'documentos_revisao':
        kwargs['revisao_id'] = base['revisao'].pk
    return reverse(rota, kwargs=kwargs)


def test_sem_permissao_na_categoria_recusa_404_antes_do_arquivo_mesmo_sem_arquivo_ou_acima_do_limite(
        base, sem_categoria, arm, settings):
    # 016 R7 (CodeRabbit 1): a categoria de dado negada é 404 antes de qualquer arquivo, nunca 400 nem 413.
    url = _url_de_envio(base)
    categorias = {'categoria_documento_id': base['categoria'].pk, 'categoria_dado_id': base['dado'].pk}
    assert sem_categoria.cliente.post(url, categorias).status_code == 404
    settings.ANEXO_TAMANHO_MAXIMO_BYTES = len(PDF)
    acima = sem_categoria.cliente.post(url, {'arquivo': SimpleUploadedFile('laudo.pdf', PDF + b'x'), **categorias})
    assert acima.status_code == 404
    assert _upload(sem_categoria.cliente, base).status_code == 404
    assert not Documento.objects.exists()
    assert arm.chamadas['enviar'] == 0


def test_autorizado_sem_arquivo_recebe_400_e_nao_cria_linha(admin, base, arm):
    url = _url_de_envio(base)
    resposta = admin.cliente.post(url, {'categoria_documento_id': base['categoria'].pk, 'categoria_dado_id': base['dado'].pk})
    assert resposta.status_code == 400
    assert not Documento.objects.exists()


def test_revisao_arquivada_sem_arquivo_recebe_404_antes_do_400(admin, base, arm):
    # Revisão que não aceita escrita nega antes da checagem de arquivo ausente (CodeRabbit 1).
    revisao = base['revisao']
    revisao.estado = 'arquivada'
    revisao.decidida_por = admin.pessoa
    revisao.decidida_em = timezone.now()
    revisao.justificativa = 'Arquivada no teste'
    revisao.save(update_fields=['estado', 'decidida_por', 'decidida_em', 'justificativa'])
    url = _url_de_envio(base, 'documentos_revisao')
    resposta = admin.cliente.post(url, {'categoria_documento_id': base['categoria'].pk, 'categoria_dado_id': base['dado'].pk})
    assert resposta.status_code == 404
    assert not Documento.objects.exists()


def test_get_em_alvo_invalido_recebe_404_e_em_alvo_valido_mostra_o_formulario(admin, usuario, base, cenario):
    # F (CodeRabbit 3): o GET confere fazenda, estudo e revisão antes do formulário; só alvo autorizado chega à página (telas §3).
    assert admin.cliente.get(_url_de_envio(base)).status_code == 200
    assert admin.cliente.get(_url_de_envio(base, 'documentos_estudo')).status_code == 200
    assert admin.cliente.get(_url_de_envio(base, 'documentos_revisao')).status_code == 200
    kwargs = {'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': 999_999}
    assert admin.cliente.get(reverse('documentos_estudo', kwargs=kwargs)).status_code == 404
    kwargs_revisao = {**kwargs, 'estudo_id': base['estudo'].pk, 'revisao_id': 999_999}
    assert admin.cliente.get(reverse('documentos_revisao', kwargs=kwargs_revisao)).status_code == 404
    assert usuario.cliente.get(_url_de_envio(base)).status_code == 404


def test_envio_sem_categoria_no_corpo_e_400(admin, base, cenario, arm):
    kwargs = {'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk}
    resposta = admin.cliente.post(reverse('documentos_fazenda', kwargs=kwargs), {
        'arquivo': SimpleUploadedFile('laudo.pdf', PDF),
    })
    assert resposta.status_code == 400
    assert not Documento.objects.exists()


def test_envio_acima_do_teto_e_413_sem_chegar_ao_adaptador(admin, base, arm, settings):
    settings.ANEXO_TAMANHO_MAXIMO_BYTES = len(PDF)
    resposta = _upload(admin.cliente, base, dados=PDF + b'x')
    assert resposta.status_code == 413
    assert arm.chamadas['enviar'] == 0
    assert not Documento.objects.exists()
    # Exatamente no teto passa pelo limite da rota (o conteúdo é válido).
    assert _upload(admin.cliente, base, dados=PDF).status_code == 302


def test_envio_sem_cloudinary_e_503(admin, base, monkeypatch):
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    resposta = _upload(admin.cliente, base)
    assert resposta.status_code == 503
    html = resposta.content.decode()
    assert 'CLOUDINARY_URL' in html
    assert 'class="ag-aviso"' in html  # o aviso sai na casca (aviso.html), não em texto puro
    # página de erro de anexo (anexos_erro.html, telas §1): sem formulário de arquivo, com o link de volta à fazenda
    fazenda = base['cenario'].f1
    link = reverse('fazenda', kwargs={'empresa_id': fazenda.empresa_id, 'fazenda_id': fazenda.pk})
    assert f'href="{link}"' in html
    assert 'Voltar para a fazenda' in html
    assert 'name="arquivo"' not in html
    assert not Documento.objects.exists()


def test_envio_em_revisao_em_analise_sem_ver_revisao_e_404(base, cenario, cpf_novo, conceder_direto, arm):
    cargo = _cargo(cenario, 'Sobe sem ver análise', 'tecnico', ('ver', 'subir_documento', 'baixar_documento'))
    pessoa = _entrar(cpf_novo, conceder_direto, cenario, cargo, cenario.x, categorias=(base['dado'],))
    assert _upload(pessoa.cliente, base, rota='documentos_revisao').status_code == 404
    assert not Documento.objects.exists()


def test_envio_em_revisao_arquivada_e_404(admin, base, arm):
    revisao = base['revisao']
    revisao.estado = 'arquivada'
    revisao.decidida_por = admin.pessoa
    revisao.decidida_em = timezone.now()
    revisao.justificativa = 'Arquivada no teste'
    revisao.save(update_fields=['estado', 'decidida_por', 'decidida_em', 'justificativa'])
    assert _upload(admin.cliente, base, rota='documentos_revisao').status_code == 404
    assert not Documento.objects.exists()


def test_validade_divergente_de_quem_nao_define_e_imposta_pelo_servidor(sem_validade, base, arm):
    # O servidor conta a validade no dia local (`timezone.localdate()`), não no dia UTC. A janela cobre a virada do dia
    # local entre o envio e a conferência: comparar com um dia só falhava perto da meia-noite (CI da PR 139, 2026-12-08).
    antes = timezone.localdate()
    assert _upload(sem_validade.cliente, base, validade_em='2000-01-01').status_code == 302
    depois = timezone.localdate()
    documento = Documento.objects.get()
    assert antes + timedelta(days=30) <= documento.validade_em <= depois + timedelta(days=30)


def test_validade_invalida_no_envio_e_400(admin, base, arm):
    assert _upload(admin.cliente, base, validade_em='31/12/2030').status_code == 400
    assert not Documento.objects.exists()


# --- Download, arquivamento, validade e eliminação (R8, R9, R10, R14, R15, R23) ------------------------------------------


def _url_anexo(nome, documento):
    return reverse(nome, kwargs={'publico_id': documento.publico_id})


def test_download_devolve_302_para_rota_local_e_audita(admin, base, arm):
    documento = _criar_documento(admin, base)
    resposta = admin.cliente.get(_url_anexo('anexo_baixar', documento))
    assert resposta.status_code == 302
    assert resposta['Location'].startswith('https://falso.invalido/')
    assert 'cloudinary.com' not in resposta['Location']
    assert EventoAuditoria.objects.filter(acao='documento_baixado', alvo_id=documento.pk).count() == 1


def test_download_sem_baixar_documento_e_404(base, admin, usuario, arm):
    documento = _criar_documento(admin, base)
    assert usuario.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 404
    assert not EventoAuditoria.objects.filter(acao='documento_baixado').exists()


def test_download_com_armazenamento_desligado_e_503(base, admin, arm, monkeypatch):
    documento = _criar_documento(admin, base)
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    resposta = admin.cliente.get(_url_anexo('anexo_baixar', documento))
    html = resposta.content.decode()
    assert resposta.status_code == 503
    # Página da casca com o texto de R2 e o link de volta (telas §7); sem URL do provedor.
    assert '<!doctype html>' in html
    assert MENSAGEM_ANEXOS_DESLIGADOS in html
    assert 'Voltar para a fazenda' in html
    assert 'cloudinary.com' not in html.lower()  # só o nome da variável CLOUDINARY_URL pode aparecer (R2), nunca o host


def test_download_com_falha_do_provedor_e_503_na_casca_sem_texto_da_excecao(base, admin, arm, monkeypatch):
    documento = _criar_documento(admin, base)

    def falha(*_args, **_kwargs):
        raise FalhaDeArmazenamento('falha sintética de rede')
    monkeypatch.setattr(documentos, 'baixar_documento', falha)
    resposta = admin.cliente.get(_url_anexo('anexo_baixar', documento))
    html = resposta.content.decode()
    assert resposta.status_code == 503
    assert '<!doctype html>' in html
    assert 'Não foi possível concluir a operação de anexo agora. Tente de novo.' in html
    assert 'falha sintética' not in html  # o texto da exceção nunca vai à resposta


def test_download_de_arquivado_funciona_mesmo_com_uso_acima_da_cota(base, admin, arm):
    documento = _criar_documento(admin, base)
    documentos.arquivar_documento(admin.pessoa, documento)
    documentos.ajustar_cota(admin.pessoa, base['cenario'].f1, 1)  # cota abaixo do uso: nada é apagado
    assert admin.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 302


def test_arquivar_exige_subir_documento_e_mantem_ativo_sem_ele(base, admin, tecnico, arm):
    documento = _criar_documento(admin, base)
    assert tecnico.cliente.post(_url_anexo('anexo_arquivar', documento)).status_code == 404
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    assert admin.cliente.post(_url_anexo('anexo_arquivar', documento)).status_code == 302
    documento.refresh_from_db()
    assert documento.estado == 'arquivado'


def test_validade_exige_a_acao_e_grava_a_data(base, admin, tecnico, arm):
    documento = _criar_documento(admin, base)
    assert tecnico.cliente.post(_url_anexo('anexo_validade', documento), {'validade_em': '2030-01-01'}).status_code == 404
    resposta = admin.cliente.post(_url_anexo('anexo_validade', documento), {'validade_em': '2030-01-01'})
    assert resposta.status_code == 302
    documento.refresh_from_db()
    assert documento.validade_em.isoformat() == '2030-01-01'


def test_validade_com_data_invalida_e_400(base, admin, arm):
    documento = _criar_documento(admin, base)
    assert admin.cliente.post(_url_anexo('anexo_validade', documento), {'validade_em': 'x'}).status_code == 400


def test_eliminar_pelo_administrador_apaga_no_provedor_e_deixa_sombra(base, admin, arm):
    documento = _criar_documento(admin, base)
    resposta = admin.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'Pedido do titular'})
    assert resposta.status_code == 302
    documento.refresh_from_db()
    assert documento.estado == 'eliminado'
    assert documento.nome_exibicao == ''
    assert arm.chamadas['apagar'] == 1
    assert EventoAuditoria.objects.filter(acao='documento_eliminado', alvo_id=documento.pk).count() == 1


def test_eliminar_pelo_administrador_da_plataforma_apaga_e_deixa_sombra(base, admin, plataforma_logada, arm):
    """R23: o Administrador da plataforma também elimina (alvo `Empresa`), com a mesma justificativa e auditoria."""
    documento = _criar_documento(admin, base)
    resposta = plataforma_logada.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'Pedido do titular'})
    assert resposta.status_code == 302
    documento.refresh_from_db()
    assert documento.estado == 'eliminado'
    assert documento.nome_exibicao == ''
    assert arm.chamadas['apagar'] == 1


def test_eliminar_duas_vezes_pela_rota_e_idempotente_sem_segundo_provedor(base, admin, arm):
    """A20: a segunda POST do Administrador não é 404 nem repete o efeito: volta com 302, sem segundo evento nem `apagar`."""
    documento = _criar_documento(admin, base)
    assert admin.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'Pedido'}).status_code == 302
    assert admin.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'Pedido'}).status_code == 302
    assert arm.chamadas['apagar'] == 1
    assert EventoAuditoria.objects.filter(acao='documento_eliminado', alvo_id=documento.pk).count() == 1


def test_eliminar_ja_eliminado_por_curador_continua_404(base, cenario, admin, curador_f1, arm):
    """Quem não tem a ação recebe 404 na segunda chamada também: o estado não aparece."""
    documento = _criar_documento(admin, base)
    assert admin.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'Pedido'}).status_code == 302
    assert curador_f1.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'x'}).status_code == 404


def test_eliminar_sem_justificativa_e_400_e_nada_e_apagado(base, admin, arm):
    documento = _criar_documento(admin, base)
    assert admin.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': ' '}).status_code == 400
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    assert arm.chamadas['apagar'] == 0


def test_eliminar_por_curador_ou_administrador_so_de_fazenda_e_404(base, cenario, admin, curador_f1, cpf_novo,
                                                                  conceder_direto, arm):
    documento = _criar_documento(admin, base)
    assert curador_f1.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'x'}).status_code == 404
    so_fazenda = _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_x['administrador'], cenario.f1)
    assert so_fazenda.cliente.post(
        _url_anexo('anexo_eliminar', documento), {'justificativa': 'x'}).status_code == 404
    documento.refresh_from_db()
    assert documento.estado == 'ativo'


def test_documento_de_revisao_em_analise_sem_ver_revisao_nao_baixa(base, admin, tecnico, arm):
    documento = _criar_documento(admin, base, estudo=base['estudo'], revisao=base['revisao'])
    assert tecnico.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 404


# --- Categorias de documento (R21) --------------------------------------------------------------------------------------


def _url_categorias(cenario):
    return reverse('documentos_categorias', kwargs={'empresa_id': cenario.x.pk})


def test_curador_com_uma_fazenda_ve_e_cria_categoria(cenario, curador_f1, base):
    resposta = curador_f1.cliente.get(_url_categorias(cenario))
    assert resposta.status_code == 200
    assert 'Laudo' in resposta.content.decode()
    criada = curador_f1.cliente.post(_url_categorias(cenario), {'nome': 'Vistoria', 'validade_usual_dias': '10'})
    assert criada.status_code == 302
    assert CategoriaDocumento.objects.filter(empresa=cenario.x, nome='Vistoria', validade_usual_dias=10).exists()


def test_criar_e_editar_categoria_pela_tela_sem_cloudinary_funciona(cenario, curador_f1, base, monkeypatch):
    """Resposta do mantenedor (2026-12-07): a tela de categoria funciona com o armazenamento desligado (sem `CLOUDINARY_URL`)."""
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    criada = curador_f1.cliente.post(_url_categorias(cenario), {'nome': 'Sem nuvem', 'validade_usual_dias': '20'})
    assert criada.status_code == 302
    categoria = CategoriaDocumento.objects.get(empresa=cenario.x, nome='Sem nuvem')
    editar = reverse('documento_categoria_editar', kwargs={'empresa_id': cenario.x.pk, 'categoria_id': categoria.pk})
    editada = curador_f1.cliente.post(editar, {'nome': 'Sem nuvem 2', 'validade_usual_dias': '40',
                                               'nome_visto': 'Sem nuvem', 'validade_vista': '20'})
    assert editada.status_code == 302
    categoria.refresh_from_db()
    assert (categoria.nome, categoria.validade_usual_dias) == ('Sem nuvem 2', 40)


def test_categoria_nome_hostil_sai_escapado(cenario, curador_f1):
    CategoriaDocumento.objects.create(empresa=cenario.x, nome='<script>alert(1)</script>')
    html = curador_f1.cliente.get(_url_categorias(cenario)).content.decode()
    assert '&lt;script&gt;alert(1)&lt;/script&gt;' in html
    assert '<script>alert(1)</script>' not in html


def test_categoria_sem_a_acao_e_404(cenario, tecnico):
    assert tecnico.cliente.get(_url_categorias(cenario)).status_code == 404
    assert tecnico.cliente.post(_url_categorias(cenario), {'nome': 'Invasora'}).status_code == 404
    assert not CategoriaDocumento.objects.filter(nome='Invasora').exists()


def test_categoria_de_outra_empresa_e_404(cenario, cpf_novo, conceder_direto):
    pessoa = _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_y['curador'], cenario.y)
    assert pessoa.cliente.get(_url_categorias(cenario)).status_code == 404


def test_categoria_com_concessao_vencida_revogada_ou_em_escopo_arquivado_e_404(
        cenario, cpf_novo, conceder_direto, fabrica_pessoa):
    vencida = _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_x['curador'], cenario.f1,
                      inicio=timezone.now() - timedelta(days=10), fim=timezone.now() - timedelta(days=1))
    assert vencida.cliente.get(_url_categorias(cenario)).status_code == 404
    revogada = _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_x['curador'], cenario.f1,
                       revogada_em=timezone.now(), revogada_por=fabrica_pessoa('Quem revogou'))
    assert revogada.cliente.get(_url_categorias(cenario)).status_code == 404
    cenario.f1.arquivada_em = timezone.now()
    cenario.f1.arquivada_por = vencida.pessoa
    cenario.f1.arquivamento = uuid.uuid4()
    cenario.f1.save(update_fields=['arquivada_em', 'arquivada_por', 'arquivamento'])
    arquivada = _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_x['curador'], cenario.f1)
    assert arquivada.cliente.get(_url_categorias(cenario)).status_code == 404


# --- Desarquivar categoria (R27, A24; T6.1b) ----------------------------------------------------------------------------


def _categoria_arquivada(cenario, pessoa, nome='Antiga'):
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome=nome)
    return documentos.arquivar_categoria(pessoa, categoria)


def _url_desarquivar(cenario, categoria):
    return reverse('documento_categoria_desarquivar', kwargs={'empresa_id': cenario.x.pk, 'categoria_id': categoria.pk})


def test_curador_desarquiva_categoria_redireciona_e_audita(cenario, curador_f1):
    categoria = _categoria_arquivada(cenario, curador_f1.pessoa)
    resposta = curador_f1.cliente.post(_url_desarquivar(cenario, categoria))
    assert resposta.status_code == 302
    assert 'feito=categoria_desarquivada' in resposta['Location']
    assert CategoriaDocumento.objects.get(pk=categoria.pk).arquivada_em is None
    assert EventoAuditoria.objects.filter(acao='documento_categoria_desarquivada').count() == 1


def test_get_desarquivar_categoria_mostra_confirmacao_e_nao_muda(cenario, curador_f1):
    categoria = _categoria_arquivada(cenario, curador_f1.pessoa)
    resposta = curador_f1.cliente.get(_url_desarquivar(cenario, categoria))
    assert resposta.status_code == 200
    assert CategoriaDocumento.objects.get(pk=categoria.pk).arquivada_em is not None


def test_desarquivar_categoria_sem_a_acao_e_404(cenario, curador_f1, tecnico):
    categoria = _categoria_arquivada(cenario, curador_f1.pessoa)
    assert tecnico.cliente.post(_url_desarquivar(cenario, categoria)).status_code == 404
    assert CategoriaDocumento.objects.get(pk=categoria.pk).arquivada_em is not None


def test_desarquivar_categoria_de_outra_empresa_e_404(cenario, cpf_novo, conceder_direto, curador_f1):
    categoria = _categoria_arquivada(cenario, curador_f1.pessoa)
    intruso = _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_y['curador'], cenario.y)
    assert intruso.cliente.post(_url_desarquivar(cenario, categoria)).status_code == 404
    assert CategoriaDocumento.objects.get(pk=categoria.pk).arquivada_em is not None


def test_desarquivar_categoria_ja_ativa_recusa_na_casca(cenario, curador_f1):
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Ativa')
    resposta = curador_f1.cliente.post(_url_desarquivar(cenario, categoria))
    assert resposta.status_code == 400
    assert 'já está ativa' in resposta.content.decode()


def test_desarquivar_categoria_com_nome_ocupado_recusa_na_casca(cenario, curador_f1):
    categoria = _categoria_arquivada(cenario, curador_f1.pessoa, nome='Repetida')
    CategoriaDocumento.objects.create(empresa=cenario.x, nome='Repetida')
    resposta = curador_f1.cliente.post(_url_desarquivar(cenario, categoria))
    assert resposta.status_code == 400
    assert 'Já existe categoria ativa' in resposta.content.decode()
    assert CategoriaDocumento.objects.get(pk=categoria.pk).arquivada_em is not None


def test_desarquivar_categoria_sem_csrf_e_403(cenario, curador_f1):
    categoria = _categoria_arquivada(cenario, curador_f1.pessoa)
    assert Client(enforce_csrf_checks=True).post(_url_desarquivar(cenario, categoria)).status_code == 403
    assert CategoriaDocumento.objects.get(pk=categoria.pk).arquivada_em is not None


# --- Desarquivar documento (R27, decisão 21; T6.1b) ---------------------------------------------------------------------


def _anexo_arquivado(base, admin):
    documento = _criar_documento(admin, base)
    documentos.arquivar_documento(admin.pessoa, documento)
    return documento


def test_desarquivar_anexo_post_volta_a_ativo_e_redireciona(base, admin, arm):
    documento = _anexo_arquivado(base, admin)
    resposta = admin.cliente.post(_url_anexo('anexo_desarquivar', documento))
    assert resposta.status_code == 302
    assert 'feito=anexo_desarquivado' in resposta['Location']
    assert Documento.objects.get(pk=documento.pk).estado == 'ativo'
    assert EventoAuditoria.objects.filter(acao='documento_desarquivado', alvo_id=documento.pk).count() == 1


@pytest.mark.parametrize('recusa, codigo', [(documentos.MENSAGEM_TRAVA_OCUPADA, 409), ('Validade inválida.', 400)])
def test_desarquivar_anexo_com_trava_ocupada_responde_409_e_outra_recusa_400(base, admin, arm, monkeypatch, recusa, codigo):
    """Trava da fazenda ocupada é "em andamento" (409, repetível); entrada inválida e demais recusas seguem 400."""
    documento = _anexo_arquivado(base, admin)

    def recusar(pessoa, alvo):
        raise DocumentoRecusado(recusa)

    monkeypatch.setattr(documentos, 'desarquivar_documento', recusar)
    resposta = admin.cliente.post(_url_anexo('anexo_desarquivar', documento))
    assert resposta.status_code == codigo
    assert Documento.objects.get(pk=documento.pk).estado == 'arquivado'  # recusado: nada mudou


def test_desarquivar_anexo_get_mostra_confirmacao_e_nao_muda(base, admin, arm):
    documento = _anexo_arquivado(base, admin)
    resposta = admin.cliente.get(_url_anexo('anexo_desarquivar', documento))
    assert resposta.status_code == 200
    assert Documento.objects.get(pk=documento.pk).estado == 'arquivado'


def test_desarquivar_anexo_sem_subir_documento_e_404(base, admin, tecnico, arm):
    documento = _anexo_arquivado(base, admin)
    assert tecnico.cliente.post(_url_anexo('anexo_desarquivar', documento)).status_code == 404
    assert Documento.objects.get(pk=documento.pk).estado == 'arquivado'


def test_desarquivar_anexo_de_outra_empresa_e_404(base, admin, cenario, cpf_novo, conceder_direto, arm):
    documento = _anexo_arquivado(base, admin)
    intruso = _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_y['administrador'], cenario.y)
    assert intruso.cliente.post(_url_anexo('anexo_desarquivar', documento)).status_code == 404
    assert Documento.objects.get(pk=documento.pk).estado == 'arquivado'


def test_desarquivar_anexo_com_cota_excedida_responde_409_com_texto_r25(base, admin, cenario, arm):
    documento = _anexo_arquivado(base, admin)
    documentos.ajustar_cota(admin.pessoa, cenario.f1, 1)  # cota abaixo do uso: nada é apagado
    resposta = admin.cliente.post(_url_anexo('anexo_desarquivar', documento))
    assert resposta.status_code == 409
    assert 'Cota de armazenamento da fazenda excedida (uso' in resposta.content.decode()
    assert Documento.objects.get(pk=documento.pk).estado == 'arquivado'


def test_desarquivar_anexo_duas_vezes_segunda_recusa_400(base, admin, arm):
    documento = _anexo_arquivado(base, admin)
    assert admin.cliente.post(_url_anexo('anexo_desarquivar', documento)).status_code == 302
    resposta = admin.cliente.post(_url_anexo('anexo_desarquivar', documento))
    assert resposta.status_code == 400
    assert 'Só documento arquivado' in resposta.content.decode()


def test_desarquivar_anexo_sem_csrf_e_403(base, admin, arm):
    documento = _anexo_arquivado(base, admin)
    assert Client(enforce_csrf_checks=True).post(_url_anexo('anexo_desarquivar', documento)).status_code == 403
    assert Documento.objects.get(pk=documento.pk).estado == 'arquivado'


def test_categoria_editar_e_arquivar_checam_a_acao(cenario, curador_f1, tecnico, base):
    categoria = base['categoria']
    editar = reverse('documento_categoria_editar', kwargs={'empresa_id': cenario.x.pk, 'categoria_id': categoria.pk})
    arquivar = reverse('documento_categoria_arquivar', kwargs={'empresa_id': cenario.x.pk, 'categoria_id': categoria.pk})
    assert tecnico.cliente.get(editar).status_code == 404
    assert tecnico.cliente.post(editar, {'nome': 'Roubada'}).status_code == 404
    assert tecnico.cliente.post(arquivar).status_code == 404
    visto = {'nome_visto': 'Laudo', 'validade_vista': '30'}  # campos ocultos do formulário (versão vista)
    assert curador_f1.cliente.post(editar, {'nome': 'Laudo novo', 'validade_usual_dias': '5', **visto}).status_code == 302
    categoria.refresh_from_db()
    assert (categoria.nome, categoria.validade_usual_dias) == ('Laudo novo', 5)
    assert curador_f1.cliente.post(arquivar).status_code == 302
    categoria.refresh_from_db()
    assert categoria.arquivada_em is not None


@pytest.mark.parametrize('recusa, codigo', [(documentos.MENSAGEM_TRAVA_CATEGORIA_OCUPADA, 409), ('Validade inválida.', 400)])
def test_arquivar_categoria_com_trava_ocupada_responde_409_e_outra_recusa_400(cenario, curador_f1, base, monkeypatch, recusa,
                                                                             codigo):
    """Trava da categoria ocupada é "em andamento" (409, repetível); outra recusa do serviço segue 400. Sem arquivar."""
    def recusar(pessoa, categoria, agora=None):
        raise DocumentoRecusado(recusa)

    monkeypatch.setattr(documentos, 'arquivar_categoria', recusar)
    arquivar = reverse('documento_categoria_arquivar', kwargs={'empresa_id': cenario.x.pk, 'categoria_id': base['categoria'].pk})
    assert curador_f1.cliente.post(arquivar).status_code == codigo
    base['categoria'].refresh_from_db()
    assert base['categoria'].arquivada_em is None


# --- Cota de armazenamento (R24, R25) -------------------------------------------------------------------------------------


def _url_armazenamento(cenario):
    return reverse('empresa_armazenamento', kwargs={'empresa_id': cenario.x.pk})


def _url_armazenamento_fazenda(cenario, fazenda):
    return reverse('empresa_armazenamento_fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': fazenda.pk})


def test_armazenamento_mostra_sem_limite_e_uso_medido(cenario, admin):
    resposta = admin.cliente.get(_url_armazenamento(cenario))
    assert resposta.status_code == 200
    linhas = resposta.context['linhas']
    assert {(linha['fazenda'].nome, linha['cota_bytes'], linha['uso_bytes']) for linha in linhas} == {
        ('F1', None, 0), ('F2', None, 0)}
    assert 'Sem limite' in resposta.content.decode()


def test_ajustar_cota_define_altera_e_limpa_com_auditoria(cenario, admin):
    fazenda = cenario.f1
    resposta = admin.cliente.post(_url_armazenamento_fazenda(cenario, fazenda), {'cota_mb': '2'})
    assert resposta.status_code == 302
    assert CotaArmazenamento.objects.get(fazenda=fazenda).cota_bytes == 2_000_000
    eventos = EventoAuditoria.objects.filter(acao='cota_armazenamento_alterada')
    assert eventos.count() == 1
    assert admin.cliente.post(_url_armazenamento_fazenda(cenario, fazenda), {'cota_mb': ''}).status_code == 302
    assert CotaArmazenamento.objects.get(fazenda=fazenda).cota_bytes is None


@pytest.mark.parametrize('recusa, codigo', [(documentos.MENSAGEM_TRAVA_OCUPADA, 409), ('Validade inválida.', 400)])
def test_ajustar_cota_com_trava_ocupada_responde_409_e_outra_recusa_400(cenario, admin, monkeypatch, recusa, codigo):
    """Trava da fazenda ocupada no ajuste de cota é 409 (repetível); a recusa comum segue 400. Nada é gravado."""
    def recusar(pessoa, fazenda, cota_bytes):
        raise DocumentoRecusado(recusa)

    monkeypatch.setattr(documentos, 'ajustar_cota', recusar)
    resposta = admin.cliente.post(_url_armazenamento_fazenda(cenario, cenario.f1), {'cota_mb': '2'})
    assert resposta.status_code == codigo
    assert not CotaArmazenamento.objects.exists()


@pytest.mark.parametrize('valor', ['0', '-1', '1.5', 'abc', '١'])
def test_cota_invalida_e_400_sem_gravar(cenario, admin, valor):
    resposta = admin.cliente.post(_url_armazenamento_fazenda(cenario, cenario.f1), {'cota_mb': valor})
    assert resposta.status_code == 400
    assert not CotaArmazenamento.objects.exists()


def test_cota_recusada_devolve_o_valor_digitado_em_campo_de_texto(cenario, admin):
    """Regressão (016 T7.1): campo `type=number` apaga o texto inválido ao voltar do 400 (o navegador sanitiza). O campo é
    texto com `inputmode=numeric`, e o servidor segue validando; o valor digitado volta no `value` da linha."""
    resposta = admin.cliente.post(_url_armazenamento_fazenda(cenario, cenario.f1), {'cota_mb': 'dez'})
    assert resposta.status_code == 400
    html = resposta.content.decode()
    achado = re.search(r'<input[^>]*name="cota_mb"[^>]*>', html)
    assert achado is not None, 'campo cota_mb ausente na página de armazenamento'
    campo = achado.group(0)
    assert 'type="text"' in campo
    assert 'inputmode="numeric"' in campo
    assert 'value="dez"' in campo
    assert not CotaArmazenamento.objects.exists()


def test_cota_exige_administrador_da_empresa_inteira(cenario, curador_f1, tecnico, cpf_novo, conceder_direto):
    so_fazenda = _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_x['administrador'], cenario.f1)
    for pessoa in (curador_f1, tecnico, so_fazenda):
        assert pessoa.cliente.get(_url_armazenamento(cenario)).status_code == 404
        assert pessoa.cliente.post(_url_armazenamento_fazenda(cenario, cenario.f1), {'cota_mb': '1'}).status_code == 404
    assert not CotaArmazenamento.objects.exists()


def test_envio_acima_da_cota_e_409_sem_linha_nem_provedor(cenario, admin, base, arm):
    documentos.ajustar_cota(admin.pessoa, cenario.f1, len(PDF) - 1)
    resposta = _upload(admin.cliente, base)
    assert resposta.status_code == 409
    assert arm.chamadas['enviar'] == 0
    assert not Documento.objects.exists()


def test_ajuste_reduz_abaixo_do_uso_nao_apaga_e_bloqueia_novo_envio(cenario, admin, base, arm):
    documento = _criar_documento(admin, base, dados=PDF_GRANDE)  # uso > 1 MB
    assert admin.cliente.post(_url_armazenamento_fazenda(cenario, cenario.f1), {'cota_mb': '1'}).status_code == 302
    assert Documento.objects.filter(pk=documento.pk, estado='ativo').exists()
    assert _upload(admin.cliente, base).status_code == 409
    html = admin.cliente.get(_url_armazenamento(cenario)).content.decode()
    assert 'Cota (1 MB) abaixo do uso atual (1,000021 MB). Nada foi apagado;' in html  # texto de R25 (telas §9); uso 1.000.021 bytes


# --- Tela global da plataforma (R26) ---------------------------------------------------------------------------------------


def test_global_so_para_o_administrador_da_plataforma(cenario, plataforma_logada, admin, curador_f1, tecnico, usuario):
    resposta = plataforma_logada.cliente.get(reverse('armazenamento_plataforma'))
    assert resposta.status_code == 200
    for pessoa in (admin, curador_f1, tecnico, usuario):
        assert pessoa.cliente.get(reverse('armazenamento_plataforma')).status_code == 404


def test_global_total_e_uso_por_empresa_conferem(cenario, base, admin, plataforma_logada, arm):
    documento_x = _criar_documento(admin, base)
    cat_y = CategoriaDocumento.objects.create(empresa=cenario.y, nome='Laudo Y')
    dado_y = CategoriaDado.objects.create(empresa=cenario.y, nome='Dado Y')
    documento_y = documentos.enviar_documento(plataforma_logada.pessoa, cenario.fy, PDF, 'laudo.pdf', cat_y, dado_y)
    resposta = plataforma_logada.cliente.get(reverse('armazenamento_plataforma'))
    resumo = resposta.context['resumo']
    assert resumo['uso_total_bytes'] == documento_x.tamanho_bytes + documento_y.tamanho_bytes
    por_empresa = {linha['nome']: linha for linha in resumo['empresas']}
    assert por_empresa['Empresa X']['uso_bytes'] == documento_x.tamanho_bytes
    assert por_empresa['Empresa Y']['uso_bytes'] == documento_y.tamanho_bytes
    assert por_empresa['Empresa Y']['fazendas_sem_limite'] == 1
    assert por_empresa['Empresa Y']['soma_cotas_bytes'] == 0
    html = resposta.content.decode()
    assert 'name="cota_mb"' not in html  # só leitura: o ajuste fica na tela por empresa


# --- CSRF e métodos -------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize('nome', ['documentos_fazenda', 'documentos_estudo', 'documentos_revisao', 'documentos_categorias',
                                  'empresa_armazenamento_fazenda', 'anexo_arquivar', 'anexo_validade', 'anexo_eliminar'])
def test_post_sem_csrf_e_403(cenario, base, nome):
    kwargs = {'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'estudo_id': base['estudo'].pk,
              'revisao_id': base['revisao'].pk, 'categoria_id': base['categoria'].pk,
              'publico_id': '00000000-0000-0000-0000-000000000002'}
    caminho = reverse(nome, kwargs={chave: kwargs[chave] for chave in _parametros(nome)})
    resposta = Client(enforce_csrf_checks=True).post(caminho, {})
    assert (nome, resposta.status_code) == (nome, 403)


def _parametros(nome):
    conversores = {
        'documentos_fazenda': ('empresa_id', 'fazenda_id'),
        'documentos_estudo': ('empresa_id', 'fazenda_id', 'estudo_id'),
        'documentos_revisao': ('empresa_id', 'fazenda_id', 'estudo_id', 'revisao_id'),
        'documentos_categorias': ('empresa_id',),
        'empresa_armazenamento_fazenda': ('empresa_id', 'fazenda_id'),
        'anexo_arquivar': ('publico_id',), 'anexo_validade': ('publico_id',), 'anexo_eliminar': ('publico_id',),
    }
    return conversores[nome]


def test_get_de_rota_de_escrita_nega_sem_permissao_com_404_e_mostra_a_confirmacao_a_quem_pode(base, admin, usuario, arm):
    documento = _criar_documento(admin, base)
    assert usuario.cliente.get(_url_anexo('anexo_arquivar', documento)).status_code == 404
    confirmacao = admin.cliente.get(_url_anexo('anexo_arquivar', documento))
    assert confirmacao.status_code == 200
    assert 'Arquivar anexo?' in confirmacao.content.decode()
    kwargs = {'empresa_id': base['cenario'].x.pk, 'fazenda_id': base['cenario'].f1.pk}
    assert admin.cliente.get(reverse('documentos_fazenda', kwargs=kwargs)).status_code == 200


# --- Ordem 404, entrada hostil, texto de recusa e concorrência (016 R7, R13, R21, R24, R25) -------------------------------


def test_sem_acesso_ao_alvo_e_404_antes_de_campos_arquivo_tamanho_e_armazenamento(base, tecnico, usuario, cenario,
                                                                                    monkeypatch, settings):
    # Teto do arquivo abaixo do PDF (o middleware de Content-Length deixa passar: teto + folga); quem decide é a view.
    settings.ANEXO_TAMANHO_MAXIMO_BYTES = 10
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    url = reverse('documentos_fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    for pessoa in (tecnico, usuario):
        # Sem categoria, arquivo acima do teto e armazenamento desligado: sem acesso ao alvo, 404 em todos os casos.
        assert pessoa.cliente.post(url, {'arquivo': SimpleUploadedFile('laudo.pdf', PDF)}).status_code == 404
        invalido = {'arquivo': SimpleUploadedFile('laudo.pdf', PDF), 'categoria_documento_id': 'x',
                    'categoria_dado_id': 'y'}
        assert pessoa.cliente.post(url, invalido).status_code == 404
    assert not Documento.objects.exists()


def test_numero_enorme_em_campo_numerico_e_400_e_nunca_500(admin, base, cenario):
    grande = '9' * 5000
    assert _upload(admin.cliente, base, categoria_documento_id=grande).status_code == 400
    assert _upload(admin.cliente, base, categoria_dado_id=grande).status_code == 400
    assert admin.cliente.post(_url_armazenamento_fazenda(cenario, cenario.f1), {'cota_mb': grande}).status_code == 400
    assert admin.cliente.post(_url_categorias(cenario), {'nome': 'Grande', 'validade_usual_dias': grande}).status_code == 400
    assert not Documento.objects.exists()
    assert not CategoriaDocumento.objects.filter(nome='Grande').exists()


@pytest.mark.parametrize('erro, status, texto', [
    (DocumentoRecusado('Detalhe interno sintético 123'), 400, 'Operação recusada. Confira os dados e tente de novo.'),
    (DocumentoRecusado('Arquivo vazio.'), 400, 'Formato ou conteúdo não aceito. Envie PDF, JPG, PNG, DOCX ou XLSX.'),
    (CotaExcedida(documentos.mensagem_de_cota(2_000_000, 1_000_000)), 409,
     'Cota de armazenamento da fazenda excedida (uso 2 MB de 1 MB). Novos envios bloqueados; baixe, elimine ou ajuste a cota.'),
    (AnexosDesligados('segredo sintético'), 503, MENSAGEM_ANEXOS_DESLIGADOS),
])
def test_texto_de_excecao_nunca_vai_a_resposta(admin, base, arm, monkeypatch, erro, status, texto):  # arm: ligado
    def recusa(*_args, **_kwargs):
        raise erro
    monkeypatch.setattr(documentos, 'enviar_documento', recusa)
    resposta = _upload(admin.cliente, base)
    html = resposta.content.decode()
    # Erro volta na casca (telas §0), com o texto fixo; o texto da exceção não aparece.
    assert resposta.status_code == status
    assert '<!doctype html>' in html
    assert texto in html
    assert 'Detalhe interno sintético' not in html
    assert 'segredo sintético' not in html


def test_duas_edicoes_com_a_mesma_versao_a_segunda_e_409_com_texto_fixo(curador_f1, cenario, base):
    editar = reverse('documento_categoria_editar', kwargs={'empresa_id': cenario.x.pk, 'categoria_id': base['categoria'].pk})
    visto = {'nome_visto': 'Laudo', 'validade_vista': '30'}
    assert curador_f1.cliente.post(editar, {'nome': 'Primeira', 'validade_usual_dias': '60', **visto}).status_code == 302
    resposta = curador_f1.cliente.post(editar, {'nome': 'Segunda', 'validade_usual_dias': '90', **visto})
    assert resposta.status_code == 409
    assert 'A categoria mudou desde que você abriu o formulário. Recarregue.' in resposta.content.decode()
    base['categoria'].refresh_from_db()
    assert (base['categoria'].nome, base['categoria'].validade_usual_dias) == ('Primeira', 60)


def test_edicao_sem_campos_ocultos_recusa_com_409_e_nao_sobrescreve(curador_f1, cenario, base):
    editar = reverse('documento_categoria_editar', kwargs={'empresa_id': cenario.x.pk, 'categoria_id': base['categoria'].pk})
    assert curador_f1.cliente.post(editar, {'nome': 'Às cegas', 'validade_usual_dias': '5'}).status_code == 409
    base['categoria'].refresh_from_db()
    assert base['categoria'].nome == 'Laudo'


def test_formulario_de_edicao_leva_a_versao_vista_nos_campos_ocultos(curador_f1, cenario, base):
    editar = reverse('documento_categoria_editar', kwargs={'empresa_id': cenario.x.pk, 'categoria_id': base['categoria'].pk})
    html = curador_f1.cliente.get(editar).content.decode()
    assert 'nome_visto' in html
    assert 'validade_vista' in html
    assert 'Laudo' in html


def _consultas_da_tela(admin, cenario):
    url = _url_armazenamento(cenario)
    admin.cliente.get(url)  # primeira requisição aquece o que é cacheado por processo
    with CaptureQueriesContext(connection) as contexto:
        resposta = admin.cliente.get(url)
    assert resposta.status_code == 200
    return len(contexto.captured_queries)


def test_tela_de_armazenamento_tem_o_mesmo_numero_de_consultas_com_3_e_6_fazendas(admin, cenario):
    Fazenda.objects.create(empresa=cenario.x, nome='F3')  # cenário já tem F1 e F2: total de 3
    com_tres = _consultas_da_tela(admin, cenario)
    for indice in range(4, 7):
        Fazenda.objects.create(empresa=cenario.x, nome=f'F{indice}')  # total de 6
    com_seis = _consultas_da_tela(admin, cenario)
    assert com_tres == com_seis


def test_linhas_em_lote_batem_com_uso_e_cota_por_fazenda(admin, base, cenario, arm):
    documentos.ajustar_cota(admin.pessoa, cenario.f1, 10_000_000)
    _criar_documento(admin, base)
    resposta = admin.cliente.get(_url_armazenamento(cenario))
    linhas = {linha['fazenda'].nome: (linha['uso_bytes'], linha['cota_bytes'], linha['situacao'])
              for linha in resposta.context['linhas']}
    assert linhas == {'F1': (len(PDF), 10_000_000, 'ok'), 'F2': (0, None, 'sem_limite')}


# --- Idempotência do envio (chave_envio, achado 11) ----------------------------------------------------------------------


def test_reenvio_com_a_mesma_chave_pelo_post_redireciona_igual_e_cria_uma_linha(admin, base, arm):
    chave = str(uuid.uuid4())
    primeiro = _upload(admin.cliente, base, chave_envio=chave)
    segundo = _upload(admin.cliente, base, chave_envio=chave)
    assert (primeiro.status_code, segundo.status_code) == (302, 302)
    assert primeiro['Location'] == segundo['Location']
    assert Documento.objects.count() == 1
    assert arm.chamadas['enviar'] == 1


def test_chave_invalida_e_400_com_texto_fixo_e_sem_envio(admin, base, arm):
    resposta = _upload(admin.cliente, base, chave_envio='nao-e-uuid')
    assert resposta.status_code == 400
    assert 'Chave de envio inválida.' in resposta.content.decode()
    assert not Documento.objects.exists()
    assert arm.chamadas['enviar'] == 0


def test_repetido_enquanto_o_primeiro_esta_pendente_e_409(admin, base, arm):
    chave = str(uuid.uuid4())
    assert _upload(admin.cliente, base, chave_envio=chave).status_code == 302
    Documento.objects.update(estado='pendente')  # primeiro envio ainda em curso
    resposta = _upload(admin.cliente, base, chave_envio=chave)
    assert resposta.status_code == 409
    assert 'Envio já em andamento.' in resposta.content.decode()
    assert Documento.objects.count() == 1


# --- Tela de categorias: formulário, "não informado", arquivadas e recusa na casca (R15, R21; telas §8) ---------------------


def test_tela_de_categorias_mostra_nao_informado_e_o_painel_de_arquivadas(cenario, curador_f1):
    CategoriaDocumento.objects.create(empresa=cenario.x, nome='Sem prazo')
    arquivada = _categoria_arquivada(cenario, curador_f1.pessoa, nome='Antiga')
    resposta = curador_f1.cliente.get(_url_categorias(cenario))
    assert resposta.status_code == 200
    html = resposta.content.decode()
    assert 'não informado' in html
    assert 'Sem validade usual' not in html  # texto antigo sai (R15)
    assert _url_desarquivar(cenario, arquivada) in html  # arquivada aparece com "Desarquivar"
    assert resposta.context['arquivadas'] == [arquivada]
    # `base` (via `curador_f1`) cria a 'Laudo'; a ativa 'Sem prazo' fica e a arquivada não entra na lista de ativas.
    assert {c.nome for c in resposta.context['categorias']} == {'Laudo', 'Sem prazo'}


def test_criar_categoria_pelo_formulario_redireciona_e_mostra_o_aviso_na_casca(cenario, curador_f1):
    resposta = curador_f1.cliente.post(_url_categorias(cenario), {'nome': 'Laudo técnico', 'validade_usual_dias': '60'})
    assert resposta.status_code == 302
    assert CategoriaDocumento.objects.filter(empresa=cenario.x, nome='Laudo técnico', validade_usual_dias=60).exists()
    assert 'Categoria criada.' in curador_f1.cliente.get(resposta['Location']).content.decode()


def test_criar_categoria_com_nome_vazio_volta_na_casca_com_o_valor_digitado(cenario, curador_f1):
    resposta = curador_f1.cliente.post(_url_categorias(cenario), {'nome': '', 'validade_usual_dias': '30'})
    assert resposta.status_code == 400
    html = resposta.content.decode()
    assert 'Nome de categoria inválido.' in html
    assert 'value="30"' in html  # o que foi digitado volta ao formulário
    assert not CategoriaDocumento.objects.filter(empresa=cenario.x, nome='').exists()


def test_criar_categoria_sem_a_acao_nao_cria_e_404(cenario, tecnico):
    assert tecnico.cliente.post(_url_categorias(cenario), {'nome': 'Invasora', 'validade_usual_dias': '5'}).status_code == 404
    assert not CategoriaDocumento.objects.filter(nome='Invasora').exists()


# --- Link do Google Drive (016 T7B.4, R29, R30, R31, R32, R33; A26, A28, A29) ----------------------------------------------

LINK = 'https://drive.google.com/file/d/ID_SINTETICO/view'


def _envio_link(cliente, base, *, link=LINK, nome='Laudo do Drive', **extras):
    """POST de link sem arquivo na fazenda, com as categorias escolhidas (o formulário manda o campo `link`)."""
    kwargs = {'empresa_id': base['cenario'].x.pk, 'fazenda_id': base['cenario'].f1.pk}
    dados = {'link': link, 'nome_exibicao': nome, 'categoria_documento_id': base['categoria'].pk,
             'categoria_dado_id': base['dado'].pk, **extras}
    return cliente.post(reverse('documentos_fazenda', kwargs=kwargs), dados)


def _link_gravado(admin, base):
    return documentos.enviar_link(admin.pessoa, base['cenario'].f1, LINK, 'Laudo do Drive', base['categoria'], base['dado'])


def test_envio_de_link_grava_ativo_sem_upload_e_volta_com_feito(admin, base, arm):
    resposta = _envio_link(admin.cliente, base)
    assert resposta.status_code == 302
    assert 'feito=documento_enviado' in resposta['Location']
    documento = Documento.objects.get()
    assert (documento.origem, documento.estado, documento.link_url) == ('link_drive', 'ativo', LINK)
    assert arm.chamadas['enviar'] == 0  # zero chamadas ao provedor


def test_arquivo_e_link_juntos_sao_recusados_na_casca(admin, base, arm):
    resposta = _upload(admin.cliente, base, link=LINK)
    assert resposta.status_code == 400
    assert 'Envie um arquivo ou um link do Google Drive, não os dois.' in resposta.content.decode()
    assert not Documento.objects.exists()


def test_envio_sem_arquivo_nem_link_e_recusado(admin, base, arm):
    resposta = _envio_link(admin.cliente, base, link='')
    assert resposta.status_code == 400
    assert 'Escolha um arquivo para enviar.' in resposta.content.decode()
    assert not Documento.objects.exists()


def test_sem_armazenamento_e_sem_link_o_erro_pede_o_link_no_campo_do_link(admin, base, monkeypatch):
    """Com o armazenamento desligado o campo do arquivo não aparece: o erro vai ao campo do link, pedindo o link."""
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    resposta = _envio_link(admin.cliente, base, link='')
    html = resposta.content.decode()
    assert resposta.status_code == 400
    assert _erro_no_campo(html, 'link', 'Informe o link do Google Drive.')
    assert 'Escolha um arquivo para enviar.' not in html  # arquivo oculto não é pedido
    assert not Documento.objects.exists()


def test_sem_armazenamento_arquivo_enviado_a_forca_segue_503(admin, base, monkeypatch):
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    resposta = _upload(admin.cliente, base)
    assert resposta.status_code == 503
    assert MENSAGEM_ANEXOS_DESLIGADOS in resposta.content.decode()
    assert not Documento.objects.exists()


def _erro_no_campo(html, campo_id, texto):
    """Erro preso ao campo: o `<p>` de `aria-describedby` do `campo.html`, e não o aviso geral da casca (R30, telas §3)."""
    return re.search(rf'id="{campo_id}-descricao">(?:(?!</p>).)*{re.escape(texto)}', html, re.S) is not None


@pytest.mark.parametrize('link, texto', [
    ('https://evil.com/x', 'Informe um link do Google Drive válido'),
    ('http://drive.google.com/x', 'O link precisa começar por https://.'),
    ('   ', 'O link não pode ter espaço nem caractere de controle.'),  # espaço não é "sem link": vai ao validador
])
def test_link_recusado_aparece_no_campo_do_link_com_400_e_nao_grava(admin, base, arm, link, texto):
    resposta = _envio_link(admin.cliente, base, link=link)
    html = resposta.content.decode()
    assert resposta.status_code == 400
    assert _erro_no_campo(html, 'link', texto)
    assert f'value="{link}"' in html  # o link digitado volta ao campo
    assert not Documento.objects.exists()


def test_nome_vazio_no_link_aparece_no_campo_do_nome_e_nao_grava(admin, base, arm):
    resposta = _envio_link(admin.cliente, base, nome='')
    html = resposta.content.decode()
    assert resposta.status_code == 400
    assert _erro_no_campo(html, 'nome_exibicao', 'Informe o nome de exibição do link.')
    assert not _erro_no_campo(html, 'link', 'Informe o nome de exibição do link.')
    assert not Documento.objects.exists()


def test_envio_de_link_sem_subir_documento_e_404_e_nao_cria_linha(usuario, base, arm):
    assert _envio_link(usuario.cliente, base).status_code == 404
    assert not Documento.objects.exists()


def test_envio_de_link_funciona_sem_cloudinary_e_arquivo_da_503(admin, base, monkeypatch):
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    assert _envio_link(admin.cliente, base).status_code == 302
    resposta = _upload(admin.cliente, base)
    assert resposta.status_code == 503
    assert MENSAGEM_ANEXOS_DESLIGADOS in resposta.content.decode()
    assert Documento.objects.filter(origem='link_drive').count() == 1


def test_baixar_link_responde_302_com_o_link_gravado_e_audita_sem_provedor(admin, base, arm):
    documento = _link_gravado(admin, base)
    resposta = admin.cliente.get(_url_anexo('anexo_baixar', documento))
    assert resposta.status_code == 302
    assert resposta['Location'] == LINK
    assert arm.chamadas['url_de_download'] == 0
    evento = EventoAuditoria.objects.get(acao='documento_baixado')
    assert evento.detalhes == {'documento_id': documento.pk, 'origem': 'link_drive'}


def test_baixar_link_sem_permissao_da_categoria_e_404_sem_evento(admin, base, arm, sem_categoria):
    documento = _link_gravado(admin, base)
    assert sem_categoria.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 404
    assert not EventoAuditoria.objects.filter(acao='documento_baixado').exists()


def test_baixar_link_eliminado_e_404(admin, base, arm):
    documento = _link_gravado(admin, base)
    documentos.eliminar_documento(admin.pessoa, documento, 'Pedido do titular')
    assert admin.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 404


def test_baixar_link_arquivado_abre_com_302(admin, base, arm):
    documento = _link_gravado(admin, base)
    documentos.arquivar_documento(admin.pessoa, documento)
    assert admin.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 302


def test_baixar_link_abre_sem_cloudinary_e_o_arquivo_da_503(admin, base, arm, monkeypatch):
    link = _link_gravado(admin, base)
    arquivo = _criar_documento(admin, base)
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    assert admin.cliente.get(_url_anexo('anexo_baixar', link))['Location'] == LINK
    resposta = admin.cliente.get(_url_anexo('anexo_baixar', arquivo))
    assert resposta.status_code == 503
    assert MENSAGEM_ANEXOS_DESLIGADOS in resposta.content.decode()


def test_location_do_link_nao_vai_ao_log(admin, base, arm, caplog):
    documento = _link_gravado(admin, base)
    with caplog.at_level(logging.DEBUG):
        assert admin.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 302
    assert LINK not in caplog.text  # R9/R31: o cabeçalho Location não entra em log do app


def test_eliminar_link_pela_rota_zera_o_link_sem_chamar_o_provedor(admin, base, arm):
    documento = _link_gravado(admin, base)
    resposta = admin.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'Pedido do titular'})
    assert resposta.status_code == 302
    documento.refresh_from_db()
    assert (documento.estado, documento.link_url) == ('eliminado', '')
    assert arm.chamadas['apagar'] == 0


def test_html_da_ficha_e_da_fazenda_nao_traz_o_host_do_drive(admin, base, arm):
    """R31/R14: a lista e a ficha só têm `href` para a rota local; o host do Drive não entra no HTML."""
    documento = _link_gravado(admin, base)
    fazenda = admin.cliente.get(reverse('fazenda', kwargs={'empresa_id': base['cenario'].x.pk,
                                                            'fazenda_id': base['cenario'].f1.pk}))
    ficha = admin.cliente.get(_url_anexo('anexo_ficha', documento))
    for resposta in (fazenda, ficha):
        assert resposta.status_code == 200
        assert 'drive.google.com' not in resposta.content.decode()
    assert _url_anexo('anexo_baixar', documento) in fazenda.content.decode()  # o clique segue pela rota local


# --- Link sem `CLOUDINARY_URL` (P12, decisão do mantenedor de 2026-12-07; R2, R29 a R32) ----------------------------------


def test_sem_cloudinary_o_link_envia_abre_arquiva_e_elimina_sem_chamar_o_provedor(admin, base, monkeypatch):
    """Caminho feliz: com o armazenamento desligado, o link passa por todas as rotas; o provedor nunca é chamado."""
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    assert _envio_link(admin.cliente, base).status_code == 302
    documento = Documento.objects.get(origem='link_drive')
    fazenda = admin.cliente.get(reverse('fazenda', kwargs={'empresa_id': base['cenario'].x.pk,
                                                            'fazenda_id': base['cenario'].f1.pk}))
    assert fazenda.status_code == 200
    assert 'Abrir no Drive' in fazenda.content.decode()  # a lista mostra o link mesmo sem o provedor
    assert admin.cliente.get(_url_anexo('anexo_baixar', documento))['Location'] == LINK
    assert admin.cliente.post(_url_anexo('anexo_arquivar', documento), {}).status_code == 302
    documento.refresh_from_db()
    assert documento.estado == 'arquivado'
    assert admin.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'Pedido do titular'}).status_code == 302
    documento.refresh_from_db()
    assert (documento.estado, documento.link_url) == ('eliminado', '')


def test_sem_cloudinary_arquivo_e_recusado_com_503_e_nada_gravado(admin, base, monkeypatch):
    """Caminho infeliz: o arquivo segue desligado (R2): 503 com a mensagem, sem linha e sem provedor."""
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    resposta = _upload(admin.cliente, base)
    assert resposta.status_code == 503
    assert MENSAGEM_ANEXOS_DESLIGADOS in resposta.content.decode()
    assert not Documento.objects.exists()


def test_sem_cloudinary_usuario_sem_subir_nao_envia_link_e_404(usuario, base, monkeypatch):
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    assert _envio_link(usuario.cliente, base).status_code == 404
    assert not Documento.objects.exists()


def test_sem_cloudinary_link_sem_permissao_da_categoria_nao_abre_e_e_404(admin, base, sem_categoria, monkeypatch):
    documento = _link_gravado(admin, base)
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    assert sem_categoria.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 404
    assert not EventoAuditoria.objects.filter(acao='documento_baixado').exists()


# --- Ações de arquivo sem CLOUDINARY_URL (R2): arquivar, desarquivar e validade respondem 503 na requisição direta ----

def _desligar_armazenamento(monkeypatch):
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())


def test_sem_cloudinary_arquivar_arquivo_responde_503_e_nao_arquiva(admin, base, arm, monkeypatch):
    documento = _criar_documento(admin, base)
    _desligar_armazenamento(monkeypatch)
    resposta = admin.cliente.post(_url_anexo('anexo_arquivar', documento))
    assert resposta.status_code == 503
    assert MENSAGEM_ANEXOS_DESLIGADOS in resposta.content.decode()
    documento.refresh_from_db()
    assert documento.estado == 'ativo'
    assert not EventoAuditoria.objects.filter(acao='documento_arquivado').exists()


def test_sem_cloudinary_desarquivar_arquivo_responde_503_e_segue_arquivado(admin, base, arm, monkeypatch):
    documento = documentos.arquivar_documento(admin.pessoa, _criar_documento(admin, base))
    _desligar_armazenamento(monkeypatch)
    resposta = admin.cliente.post(_url_anexo('anexo_desarquivar', documento))
    assert resposta.status_code == 503
    assert MENSAGEM_ANEXOS_DESLIGADOS in resposta.content.decode()
    documento.refresh_from_db()
    assert documento.estado == 'arquivado'
    assert not EventoAuditoria.objects.filter(acao='documento_desarquivado').exists()


def test_sem_cloudinary_validade_de_arquivo_responde_503_e_nao_altera(admin, base, arm, monkeypatch):
    documento = _criar_documento(admin, base)
    validade_antes = documento.validade_em
    _desligar_armazenamento(monkeypatch)
    resposta = admin.cliente.post(_url_anexo('anexo_validade', documento), {'validade_em': '2031-05-01'})
    assert resposta.status_code == 503
    assert MENSAGEM_ANEXOS_DESLIGADOS in resposta.content.decode()
    documento.refresh_from_db()
    assert documento.validade_em == validade_antes
    assert not EventoAuditoria.objects.filter(acao='documento_validade_alterada').exists()


def test_sem_cloudinary_acoes_de_link_seguem_funcionando(admin, base, arm, monkeypatch):
    """Controle (P12, D142): link não usa o provedor, então arquivar, desarquivar e validade seguem com 302."""
    documento = _link_gravado(admin, base)
    _desligar_armazenamento(monkeypatch)
    assert admin.cliente.post(_url_anexo('anexo_arquivar', documento)).status_code == 302
    assert admin.cliente.post(_url_anexo('anexo_desarquivar', documento)).status_code == 302
    assert admin.cliente.post(_url_anexo('anexo_validade', documento), {'validade_em': '2031-05-01'}).status_code == 302


def test_sem_cloudinary_acao_sem_permissao_segue_404_e_nao_503(admin, base, usuario, arm, monkeypatch):
    """Autorização antes do armazenamento: quem não tem `subir_documento` recebe 404, não 503 (R7)."""
    documento = _criar_documento(admin, base)
    _desligar_armazenamento(monkeypatch)
    assert usuario.cliente.post(_url_anexo('anexo_arquivar', documento)).status_code == 404
    assert usuario.cliente.post(_url_anexo('anexo_validade', documento), {'validade_em': '2031-05-01'}).status_code == 404


# --- Papel `app` com RLS (E046, 016 achado 4): a checagem de categoria roda dentro de `com_permissao` -------------------

@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_categorias_da_empresa_sob_o_papel_app_com_rls(catalogo_da_corrida, base, admin, curador_f1, tecnico, como_app):
    """Com `pode_gerenciar_categoria`, a tela abre (200) para quem tem a ação, inclusive o Curador só de uma fazenda, e
    nega (404) ao Técnico. Montado como dono antes de `como_app`: o papel `app` só enxerga dado já gravado."""
    url = reverse('documentos_categorias', kwargs={'empresa_id': base['cenario'].x.pk})
    assert admin.cliente.get(url).status_code == 200
    assert curador_f1.cliente.get(url).status_code == 200
    assert tecnico.cliente.get(url).status_code == 404  # caso negativo: sem a ação, nada da empresa aparece
