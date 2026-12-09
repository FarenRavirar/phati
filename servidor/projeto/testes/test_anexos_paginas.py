"""Telas de anexos (016 T6.2, telas.md §1 a §6 e §11): seção na fazenda e no estudo, ficha com histórico, envio, validade,
arquivar, desarquivar e eliminar, na casca, com `?feito=` e erros renderizados. Caminho feliz e infeliz (404 por URL direta,
sem permissão, desligado, arquivado, eliminado, em análise, vencido, `<script>` no nome, EXIF, cota, eliminação só do
Administrador da empresa inteira).

Dado sintético; o armazenamento é o falso em memória de `catalogo/testes/suporte_anexos.py`, sem rede.
"""

import uuid
from datetime import date, timedelta
from types import SimpleNamespace

import pytest
from django.core.exceptions import PermissionDenied
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client
from django.urls import reverse
from django.utils import timezone

from catalogo import documentos, estudos
from catalogo.armazenamento import ArmazenamentoDesligado, ArquivoRecusadoPeloArmazenamento, FalhaDeArmazenamento
from catalogo.documentos import DocumentoRecusado
from catalogo.models import CategoriaDocumento, Documento, Estudo, RevisaoEstudo, Tema
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
from identidade.models import Pessoa
from permissao.models import Cargo, CargoPermissao, CategoriaDado, Concessao
from projeto.testes.conftest import SENHA
from territorio import cadastro

pytestmark = pytest.mark.django_db

PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40
PDF_GRANDE = b'%PDF-1.4\n% sintetico ' + b'x' * 1_000_000  # > 1 MB, para a cota abaixo do uso
MENSAGEM_DESLIGADOS = 'Anexos desligados: configure CLOUDINARY_URL no servidor'
MENSAGEM_FORMATO = 'Formato ou conteúdo não aceito. Envie PDF, JPG, PNG, DOCX ou XLSX.'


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
    revisao = RevisaoEstudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, estudo=estudo, numero=1, criada_por=autor)
    return {'categoria': categoria, 'dado': dado, 'estudo': estudo, 'revisao': revisao, 'cenario': cenario}


def _entrar(cpf_novo, conceder_direto, cargo, escopo, categorias=(), **campos):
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
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.x)


@pytest.fixture
def admin_so_da_fazenda(base, cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.f1)


@pytest.fixture
def curador_f1(base, cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['curador'], cenario.f1)


@pytest.fixture
def curador_de_outra_empresa(base, cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_y['curador'], cenario.y)


@pytest.fixture
def usuario(base, cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario.cargos_x['usuario'], cenario.x, categorias=(base['dado'],))


def _cargo(cenario, nome, base_cargo, codigos):
    cargo = Cargo.objects.create(empresa=cenario.x, nome=nome, base=base_cargo, de_base=False)
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in codigos)
    return cargo


@pytest.fixture
def sem_baixar(base, cenario, cpf_novo, conceder_direto):
    """Cargo com `subir_documento` e sem `baixar_documento`: a seção de anexos não existe para ele (telas §1)."""
    cargo = _cargo(cenario, 'Envia sem baixar', 'curador', ('ver', 'subir_documento'))
    return _entrar(cpf_novo, conceder_direto, cargo, cenario.x)


@pytest.fixture
def sem_definir_validade(base, cenario, cpf_novo, conceder_direto):
    """Cargo com `subir_documento` e `baixar_documento`, sem `definir_validade_documento`: validade travada e usual."""
    cargo = _cargo(cenario, 'Envia sem validade', 'curador', ('ver', 'subir_documento', 'baixar_documento'))
    return _entrar(cpf_novo, conceder_direto, cargo, cenario.x)


@pytest.fixture
def sem_categoria(base, cenario, cpf_novo, conceder_direto):
    """Técnico com `baixar_documento` só na categoria "Outra": vê a seção, mas não lê os anexos da categoria "Dado sintético"."""
    outra = CategoriaDado.objects.create(empresa=cenario.x, nome='Outra categoria')
    cargo = _cargo(cenario, 'Sem categoria', 'tecnico', ('ver', 'subir_documento', 'baixar_documento'))
    return _entrar(cpf_novo, conceder_direto, cargo, cenario.x, categorias=(outra,))


def _criar(admin, base, nome='laudo.pdf', dados=PDF, **campos):
    return documentos.enviar_documento(
        admin.pessoa, base['cenario'].f1, dados, nome, base['categoria'], base['dado'], **campos)


def _url_fazenda(cenario, aba=None):
    url = reverse('fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})
    return f'{url}?aba={aba}' if aba else url


def _url_estudo(base):
    return reverse('estudo', kwargs={'empresa_id': base['cenario'].x.pk, 'fazenda_id': base['cenario'].f1.pk,
                                     'estudo_id': base['estudo'].pk})


def _url_envio(base):
    return reverse('documentos_fazenda', kwargs={'empresa_id': base['cenario'].x.pk, 'fazenda_id': base['cenario'].f1.pk})


def _url_anexo(nome, documento):
    return reverse(nome, kwargs={'publico_id': documento.publico_id})


def _html(resposta):
    return resposta.content.decode()


# --- Seção de anexos na ficha da fazenda (telas §1) ------------------------------------------------------------------------


def test_fazenda_mostra_secao_com_lista_e_nome_ligado_a_ficha_sem_url_da_cloudinary(admin, base, arm):
    documento = _criar(admin, base)
    resposta = admin.cliente.get(_url_fazenda(base['cenario']))
    html = _html(resposta)
    assert resposta.status_code == 200
    assert '<h2>Anexos</h2>' in html
    assert f'href="{_url_anexo("anexo_ficha", documento)}"' in html
    assert 'cloudinary' not in html.lower()
    assert f'href="{_url_anexo("anexo_baixar", documento)}"' in html


def test_secao_some_sem_baixar_documento(sem_baixar, admin, base, arm):
    _criar(admin, base)  # há anexo na fazenda, e a pessoa sem `baixar_documento` não o vê nem o conta
    resposta = sem_baixar.cliente.get(_url_fazenda(base['cenario']))
    assert resposta.status_code == 200
    assert '<h2>Anexos</h2>' not in _html(resposta)


def test_desligado_mostra_o_aviso_o_link_com_acoes_e_o_arquivo_sem_acao(admin, base, arm, monkeypatch):
    """P12 (2026-12-07): sem `CLOUDINARY_URL` o aviso de R2 sai; o link segue na lista com as suas ações, e o arquivo
    aparece sem "Baixar", "Editar validade", "Arquivar" ou "Eliminar" (R2: arquivo indisponível)."""
    arquivo = _criar(admin, base)
    link = _link(admin, base, nome='Mapa do Drive')
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    resposta = admin.cliente.get(_url_fazenda(base['cenario']))
    html = _html(resposta)
    assert resposta.status_code == 200
    assert MENSAGEM_DESLIGADOS in html
    assert 'Enviar anexo' in html
    assert 'Mapa do Drive' in html
    assert 'Abrir no Drive' in html
    assert f'href="{_url_anexo("anexo_baixar", link)}"' in html  # o link abre pela rota local (R31)
    assert 'Arquivar</a>' in html  # ações do link
    assert 'Eliminar</a>' in html
    assert f'href="{_url_anexo("anexo_baixar", arquivo)}"' not in html  # o arquivo não tem download
    assert '>Baixar</a>' not in html
    assert 'Nenhum anexo' not in html
    assert 'drive.google.com' not in html  # A28: o host do Drive não sai no HTML da lista


def test_envio_desligado_esconde_o_seletor_de_arquivo_e_mantem_o_link(admin, base, arm, monkeypatch):
    """Achado 14: sem `CLOUDINARY_URL` não há upload (R2), então o seletor de arquivo não aparece; o campo de link segue,
    porque o link não usa o provedor (D142)."""
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    html = _html(admin.cliente.get(_url_envio(base)))
    assert MENSAGEM_DESLIGADOS in html
    assert 'name="arquivo"' not in html
    assert 'name="link"' in html


def test_envio_ligado_mostra_o_seletor_de_arquivo_e_o_link(admin, base, arm):
    """Controle positivo do achado 14: com armazenamento disponível, o arquivo e o link aparecem no mesmo formulário."""
    html = _html(admin.cliente.get(_url_envio(base)))
    assert 'name="arquivo"' in html
    assert 'name="link"' in html


def test_envio_de_link_com_armazenamento_desligado_grava_e_responde_302(admin, base, arm, monkeypatch):
    """O link é a única forma de envio com armazenamento desligado: grava sem o provedor (R31)."""
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    resposta = admin.cliente.post(_url_envio(base), {
        'link': 'https://drive.google.com/file/d/ID_SINTETICO/view', 'nome_exibicao': 'Mapa do Drive',
        'categoria_documento_id': base['categoria'].pk, 'categoria_dado_id': base['dado'].pk,
        'chave_envio': str(uuid.uuid4()),
    })
    assert resposta.status_code == 302
    assert Documento.objects.filter(origem='link_drive', nome_exibicao='Mapa do Drive').count() == 1


def test_vazio_mostra_nenhum_anexo_e_a_acao_de_enviar(admin, base, arm):
    html = _html(admin.cliente.get(_url_fazenda(base['cenario'])))
    assert 'Nenhum anexo' in html
    assert 'Enviar anexo' in html


def test_arquivado_fica_na_lista_com_selo_e_download(admin, base, arm):
    documento = _criar(admin, base)
    documentos.arquivar_documento(admin.pessoa, documento)
    html = _html(admin.cliente.get(_url_fazenda(base['cenario'])))
    assert 'Arquivado' in html
    assert f'href="{_url_anexo("anexo_baixar", documento)}"' in html
    assert f'href="{_url_anexo("anexo_desarquivar", documento)}"' in html
    assert f'href="{_url_anexo("anexo_arquivar", documento)}"' not in html


def test_baixar_tem_download_e_noopener_na_lista_e_na_ficha_so_com_rota_local(admin, base, arm):
    documento = _criar(admin, base)
    url_baixar = _url_anexo('anexo_baixar', documento)
    html_lista = _html(admin.cliente.get(_url_fazenda(base['cenario'])))
    html_ficha = _html(admin.cliente.get(_url_anexo('anexo_ficha', documento)))
    for html in (html_lista, html_ficha):
        assert f'href="{url_baixar}" download rel="noopener"' in html  # telas §7, R14
        assert 'cloudinary' not in html.lower()  # nenhuma URL do provedor no HTML (R9, R14)


def test_vencido_mostra_selo_e_nao_bloqueia_download(admin, base, arm):
    documento = _criar(admin, base, validade_em=date(2000, 1, 1))
    html = _html(admin.cliente.get(_url_fazenda(base['cenario'])))
    assert 'Vencido' in html
    assert f'href="{_url_anexo("anexo_baixar", documento)}"' in html


def test_linha_em_analise_mostra_selo_para_quem_ve_a_revisao(admin, base, arm):
    assert base['revisao'].estado == 'em_analise'  # padrão da revisão: em análise
    _criar(admin, base, nome='em_analise.pdf', estudo=base['estudo'], revisao=base['revisao'])
    html = _html(admin.cliente.get(_url_estudo(base)))
    assert 'em análise' in html


def test_nome_com_script_e_escapado_na_lista_e_na_ficha(admin, base, arm):
    # O envio já tira `<` e `>` do nome (`nome_sanitizado`): a checagem abaixo é a da entrada.
    documento = _criar(admin, base, nome='<script>alert(1)</script>.pdf')
    documento.refresh_from_db()
    assert '<' not in documento.nome_exibicao
    assert '>' not in documento.nome_exibicao
    # Escape de saída (R14): um nome já persistido com HTML não pode virar tag no template.
    Documento.objects.filter(pk=documento.pk).update(nome_exibicao='<script>alert(1)</script>')
    html = _html(admin.cliente.get(_url_fazenda(base['cenario'])))
    assert '<script>alert(1)' not in html
    assert '&lt;script&gt;alert(1)&lt;/script&gt;' in html
    ficha = _html(admin.cliente.get(_url_anexo('anexo_ficha', documento)))
    assert '<script>alert(1)' not in ficha
    assert '&lt;script&gt;alert(1)' in ficha


def test_lista_nao_tem_miniatura_de_foto(admin, base, arm):
    _criar(admin, base, nome='foto.jpg', dados=b'\xff\xd8\xff\xe0 sintetico' + b'x' * 40)
    html = _html(admin.cliente.get(_url_fazenda(base['cenario'])))
    secao = html.split('<h2>Anexos</h2>')[1]  # a casca tem o logotipo em <img>; a seção de anexos não pode ter
    assert 'foto.jpg' in secao
    assert '<img' not in secao


def test_feito_conhecido_mostra_o_aviso_e_chave_desconhecida_nao(admin, base, arm):
    url = _url_fazenda(base['cenario'])
    assert 'Anexo arquivado.' in _html(admin.cliente.get(url + '?feito=anexo_arquivado'))
    desconhecida = _html(admin.cliente.get(url + '?feito=chave_que_nao_existe'))
    assert 'Anexo arquivado.' not in desconhecida
    assert 'Anexo eliminado.' not in desconhecida


def test_estudo_arquivado_segue_consultavel_com_anexos(admin, base, arm):
    estudos.arquivar_estudo(admin.pessoa, base['estudo'])
    resposta = admin.cliente.get(_url_estudo(base))
    assert resposta.status_code == 200
    assert '<h2>Anexos</h2>' in _html(resposta)


# --- Seção do estudo (telas §2) ----------------------------------------------------------------------------------------


def test_estudo_lista_so_os_anexos_do_proprio_estudo(admin, base, arm):
    _criar(admin, base, nome='do_estudo.pdf', estudo=base['estudo'])
    _criar(admin, base, nome='da_fazenda.pdf')
    html = _html(admin.cliente.get(_url_estudo(base)))
    assert 'do_estudo.pdf' in html
    assert 'da_fazenda.pdf' not in html
    assert f'href="{reverse("documentos_estudo", kwargs={"empresa_id": base["cenario"].x.pk, "fazenda_id": base["cenario"].f1.pk, "estudo_id": base["estudo"].pk})}"' in html


def test_lista_nao_mostra_anexo_de_categoria_de_dado_que_a_pessoa_nao_le(sem_categoria, admin, base, arm):
    """Lista e contagem só com `baixar_documento` na categoria de dado do anexo (telas §1, R7, R15)."""
    documento = _criar(admin, base)
    html = _html(sem_categoria.cliente.get(_url_fazenda(base['cenario'])))
    assert '<h2>Anexos</h2>' in html
    assert _url_anexo('anexo_ficha', documento) not in html
    assert 'Nenhum anexo' in html


# --- Ficha do anexo e histórico (telas §1A, R28) -----------------------------------------------------------------------


def test_ficha_mostra_historico_com_pessoa_e_sem_download_no_historico(admin, base, arm):
    documento = _criar(admin, base)
    documentos.arquivar_documento(admin.pessoa, documento)
    resposta = admin.cliente.get(_url_anexo('anexo_ficha', documento))
    html = _html(resposta)
    assert resposta.status_code == 200
    assert '<h2>Histórico</h2>' in html
    assert 'Enviado' in html
    assert 'Arquivado' in html
    assert 'Pessoa sintética' in html
    assert 'documento_baixado' not in html


def test_ficha_404_sem_baixar_documento(sem_baixar, admin, base, arm):
    documento = _criar(admin, base)
    assert sem_baixar.cliente.get(_url_anexo('anexo_ficha', documento)).status_code == 404


def test_ficha_404_de_outra_empresa_e_por_uuid_inexistente(curador_de_outra_empresa, admin, base, arm):
    documento = _criar(admin, base)
    assert curador_de_outra_empresa.cliente.get(_url_anexo('anexo_ficha', documento)).status_code == 404
    inexistente = reverse('anexo_ficha', kwargs={'publico_id': uuid.uuid4()})
    assert admin.cliente.get(inexistente).status_code == 404


def test_ficha_404_com_concessao_revogada(cenario, curador_f1, admin, base, arm):
    documento = _criar(admin, base)
    assert curador_f1.cliente.get(_url_anexo('anexo_ficha', documento)).status_code == 200
    Concessao.objects.filter(pk=curador_f1.concessao.pk).update(revogada_em=timezone.now(), revogada_por=admin.pessoa)
    assert curador_f1.cliente.get(_url_anexo('anexo_ficha', documento)).status_code == 404


def test_ficha_404_com_concessao_vencida(cenario, cpf_novo, conceder_direto, admin, base, arm):
    """Concessão com `fim` no passado perde a leitura do anexo, como a revogada (R27; 404 por URL direta)."""
    documento = _criar(admin, base)
    curador = _entrar(cpf_novo, conceder_direto, cenario.cargos_x['curador'], cenario.f1,
                      inicio=timezone.now() - timedelta(days=10), fim=timezone.now() + timedelta(days=1))
    assert curador.cliente.get(_url_anexo('anexo_ficha', documento)).status_code == 200
    # Trigger do banco: só `fim` e a revogação mudam; o início fica, e fim anterior ao início seria recusado.
    Concessao.objects.filter(pk=curador.concessao.pk).update(fim=timezone.now() - timedelta(days=1))
    assert curador.cliente.get(_url_anexo('anexo_ficha', documento)).status_code == 404


def test_eliminado_na_lista_sem_download_nem_link_e_ficha_com_historico(admin, base, arm):
    """Telas §6 e §1A (decisão 3): linha "Eliminado" sem nome, link ou ação; ficha com histórico; download 404."""
    documento = _criar(admin, base, nome='sumir.pdf')
    documentos.eliminar_documento(admin.pessoa, documento, 'Motivo sintético')
    html = _html(admin.cliente.get(_url_fazenda(base['cenario'])))
    assert 'Eliminado' in html
    assert 'Anexo eliminado' in html
    assert 'sumir.pdf' not in html
    assert _url_anexo('anexo_baixar', documento) not in html
    assert _url_anexo('anexo_ficha', documento) not in html
    assert _url_anexo('anexo_arquivar', documento) not in html
    ficha = admin.cliente.get(_url_anexo('anexo_ficha', documento))
    assert ficha.status_code == 200
    html_ficha = _html(ficha)
    assert '<h2>Histórico</h2>' in html_ficha
    assert 'Eliminado' in html_ficha
    assert 'sumir.pdf' not in html_ficha
    assert 'documento_baixado' not in html_ficha
    assert admin.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 404


# --- Envio (telas §3) ---------------------------------------------------------------------------------------------------


def test_envio_get_mostra_formulario_multipart_aviso_exif_e_script_da_tela(admin, base, arm):
    resposta = admin.cliente.get(_url_envio(base))
    html = _html(resposta)
    assert resposta.status_code == 200
    assert 'enctype="multipart/form-data"' in html
    assert 'A foto é guardada como veio, com EXIF/GPS e outros metadados.' in html
    assert 'id="enviar-anexo"' in html
    assert 'projeto/anexos.js' in html


def test_envio_pre_preenche_a_validade_e_trava_quem_nao_define(sem_definir_validade, admin, base, arm):
    """Telas §3 e §4 (item 4 e 5): hoje + 30 dias da categoria para todos; quem não define vê o campo só de leitura."""
    esperada = (timezone.localdate() + timedelta(days=30)).isoformat()
    travado = _html(sem_definir_validade.cliente.get(_url_envio(base)))
    assert f'value="{esperada}"' in travado
    assert 'name="validade_em"' in travado
    assert 'readonly' in travado
    assert 'Definida pela categoria' in travado
    livre = _html(admin.cliente.get(_url_envio(base)))
    assert f'value="{esperada}"' in livre
    assert 'readonly' not in livre


def test_envio_get_404_sem_subir_documento(usuario, base, arm):
    assert usuario.cliente.get(_url_envio(base)).status_code == 404


def test_envio_get_desligado_mostra_o_aviso_e_o_formulario_de_link(admin, base):
    """P12 (2026-12-07): sem `CLOUDINARY_URL` o aviso de R2 sai junto do formulário, que segue para o link."""
    resposta = admin.cliente.get(_url_envio(base))
    html = _html(resposta)
    assert resposta.status_code == 200
    assert MENSAGEM_DESLIGADOS in html
    assert 'id="link"' in html
    assert 'id="enviar-anexo"' in html


def test_envio_acima_do_teto_e_413_renderizado_na_casca(admin, base, arm, settings):
    settings.ANEXO_TAMANHO_MAXIMO_BYTES = 10
    resposta = admin.cliente.post(_url_envio(base), {
        'arquivo': SimpleUploadedFile('laudo.pdf', PDF), 'categoria_documento_id': base['categoria'].pk,
        'categoria_dado_id': base['dado'].pk})
    html = _html(resposta)
    assert resposta.status_code == 413
    assert '<!doctype html>' in html
    assert 'Arquivo acima do limite de anexo.' in html


def test_envio_sem_categoria_e_400_na_casca(admin, base, arm):
    resposta = admin.cliente.post(_url_envio(base), {'arquivo': SimpleUploadedFile('laudo.pdf', PDF)})
    assert resposta.status_code == 400
    assert 'Escolha a categoria de documento e a categoria de dado.' in _html(resposta)
    assert not Documento.objects.exists()


def test_envio_sem_arquivo_e_400_no_campo_do_arquivo(admin, base, arm):
    resposta = admin.cliente.post(_url_envio(base), {'categoria_documento_id': base['categoria'].pk,
                                                    'categoria_dado_id': base['dado'].pk})
    assert resposta.status_code == 400
    assert 'Escolha um arquivo para enviar.' in _html(resposta)


def test_envio_formato_recusado_vai_ao_campo_do_arquivo(admin, base, arm, monkeypatch):
    def recusa(*_args, **_kwargs):
        raise DocumentoRecusado('Formato de arquivo não aceito.')
    monkeypatch.setattr(documentos, 'enviar_documento', recusa)
    resposta = admin.cliente.post(_url_envio(base), {
        'arquivo': SimpleUploadedFile('laudo.exe', PDF), 'categoria_documento_id': base['categoria'].pk,
        'categoria_dado_id': base['dado'].pk})
    assert resposta.status_code == 400
    assert MENSAGEM_FORMATO in _html(resposta)
    assert not Documento.objects.exists()


def _post_upload(admin, base):
    return admin.cliente.post(_url_envio(base), {
        'arquivo': SimpleUploadedFile('laudo.pdf', PDF), 'categoria_documento_id': base['categoria'].pk,
        'categoria_dado_id': base['dado'].pk})


def test_provedor_recusa_o_arquivo_e_400_no_campo_sem_texto_do_provedor(admin, base, arm, monkeypatch):
    def recusa(*_args, **_kwargs):
        raise ArquivoRecusadoPeloArmazenamento('Armazenamento recusou o arquivo.', codigo=400)
    monkeypatch.setattr(documentos, 'enviar_documento', recusa)
    resposta = _post_upload(admin, base)
    html = _html(resposta)
    assert resposta.status_code == 400
    assert MENSAGEM_FORMATO in html
    assert 'Armazenamento' not in html
    assert 'Não foi possível concluir a operação de anexo agora.' not in html
    assert not Documento.objects.exists()


def test_falha_do_provedor_que_nao_e_recusa_segue_503(admin, base, arm, monkeypatch):
    """Controle: indisponibilidade (5xx, rede) continua 503 com o texto genérico, nunca a mensagem de formato."""
    def falha(*_args, **_kwargs):
        raise FalhaDeArmazenamento('Armazenamento indisponível.', codigo=503)
    monkeypatch.setattr(documentos, 'enviar_documento', falha)
    resposta = _post_upload(admin, base)
    html = _html(resposta)
    assert resposta.status_code == 503
    assert 'Não foi possível concluir a operação de anexo agora. Tente de novo.' in html
    assert MENSAGEM_FORMATO not in html
    assert not Documento.objects.exists()


def test_envio_com_sucesso_redireciona_com_feito_e_mostra_o_aviso(admin, base, arm):
    resposta = admin.cliente.post(_url_envio(base), {
        'arquivo': SimpleUploadedFile('laudo.pdf', PDF), 'categoria_documento_id': base['categoria'].pk,
        'categoria_dado_id': base['dado'].pk})
    assert resposta.status_code == 302
    assert 'feito=documento_enviado' in resposta['Location']
    assert 'Anexo enviado.' in _html(admin.cliente.get(resposta['Location']))


def _chave_do_html(html):
    marcador = 'name="chave_envio" value="'
    assert marcador in html
    return html.split(marcador, 1)[1].split('"', 1)[0]


def test_envio_get_traz_chave_oculta_nova_a_cada_renderizacao(admin, base, arm):
    """Chave de idempotência (plan §Idempotência): campo oculto com UUID gerado no servidor, diferente a cada GET."""
    primeira = _chave_do_html(_html(admin.cliente.get(_url_envio(base))))
    segunda = _chave_do_html(_html(admin.cliente.get(_url_envio(base))))
    assert uuid.UUID(primeira)
    assert uuid.UUID(segunda)
    assert primeira != segunda


def test_envio_mesma_chave_duas_vezes_e_um_documento_sem_500(admin, base, arm):
    chave = str(uuid.uuid4())
    dados = {'categoria_documento_id': base['categoria'].pk, 'categoria_dado_id': base['dado'].pk, 'chave_envio': chave}
    primeiro = admin.cliente.post(_url_envio(base), {**dados, 'arquivo': SimpleUploadedFile('laudo.pdf', PDF)})
    repetido = admin.cliente.post(_url_envio(base), {**dados, 'arquivo': SimpleUploadedFile('laudo.pdf', PDF)})
    assert primeiro.status_code == 302
    assert repetido.status_code == 302
    assert Documento.objects.filter(fazenda=base['cenario'].f1).count() == 1
    assert arm.chamadas['enviar'] == 1  # o provedor recebeu um só upload


def test_envio_chave_invalida_e_400_na_casca_e_o_formulario_troca_a_chave(admin, base, arm):
    resposta = admin.cliente.post(_url_envio(base), {
        'arquivo': SimpleUploadedFile('laudo.pdf', PDF), 'categoria_documento_id': base['categoria'].pk,
        'categoria_dado_id': base['dado'].pk, 'chave_envio': 'nao-e-uuid'})
    html = _html(resposta)
    assert resposta.status_code == 400
    assert 'Chave de envio inválida.' in html
    assert uuid.UUID(_chave_do_html(html))
    assert not Documento.objects.exists()


def test_envio_erro_de_validacao_mantem_a_chave_do_formulario(admin, base, arm):
    chave = str(uuid.uuid4())
    resposta = admin.cliente.post(_url_envio(base), {'chave_envio': chave})  # sem arquivo: 400 antes de gravar
    assert resposta.status_code == 400
    assert _chave_do_html(_html(resposta)) == chave


def test_envio_no_estudo_volta_ao_estudo(admin, base, arm):
    url = reverse('documentos_estudo', kwargs={'empresa_id': base['cenario'].x.pk, 'fazenda_id': base['cenario'].f1.pk,
                                               'estudo_id': base['estudo'].pk})
    resposta = admin.cliente.post(url, {'arquivo': SimpleUploadedFile('laudo.pdf', PDF),
                                        'categoria_documento_id': base['categoria'].pk,
                                        'categoria_dado_id': base['dado'].pk})
    assert resposta.status_code == 302
    assert resposta['Location'].startswith(_url_estudo(base))
    pagina = admin.cliente.get(resposta['Location'])  # a página do estudo mostra o aviso do `?feito=`
    assert pagina.status_code == 200
    assert 'Anexo enviado.' in _html(pagina)


# --- Validade (telas §4) ------------------------------------------------------------------------------------------------


def test_validade_get_mostra_campo_para_quem_define(admin, base, arm):
    documento = _criar(admin, base)
    html = _html(admin.cliente.get(_url_anexo('anexo_validade', documento)))
    assert 'name="validade_em"' in html


def test_validade_invalida_e_400_no_campo(admin, base, arm):
    documento = _criar(admin, base)
    resposta = admin.cliente.post(_url_anexo('anexo_validade', documento), {'validade_em': '31/12/2030'})
    assert resposta.status_code == 400
    assert 'Validade inválida.' in _html(resposta)


def test_validade_salva_redireciona_com_feito(admin, base, arm):
    documento = _criar(admin, base)
    resposta = admin.cliente.post(_url_anexo('anexo_validade', documento), {'validade_em': '2031-05-01'})
    assert resposta.status_code == 302
    assert 'feito=validade_salva' in resposta['Location']


def test_validade_de_arquivado_e_editavel_por_quem_define(admin, base, arm):
    """Decisão 1 (telas): validade de arquivado é editável por quem tem `definir_validade_documento`."""
    documento = _criar(admin, base)
    documentos.arquivar_documento(admin.pessoa, documento)
    resposta = admin.cliente.post(_url_anexo('anexo_validade', documento), {'validade_em': '2031-05-01'})
    assert resposta.status_code == 302


def test_validade_404_sem_definir_validade_documento(sem_definir_validade, admin, base, arm):
    documento = _criar(admin, base)
    assert sem_definir_validade.cliente.get(_url_anexo('anexo_validade', documento)).status_code == 404
    assert sem_definir_validade.cliente.post(_url_anexo('anexo_validade', documento), {'validade_em': '2031-05-01'}).status_code == 404


# --- Arquivar e desarquivar (telas §5) ----------------------------------------------------------------------------------


def test_arquivar_get_mostra_a_confirmacao_e_post_redireciona_com_feito(admin, base, arm):
    documento = _criar(admin, base)
    confirmacao = admin.cliente.get(_url_anexo('anexo_arquivar', documento))
    assert confirmacao.status_code == 200
    assert 'Arquivar anexo?' in _html(confirmacao)
    resposta = admin.cliente.post(_url_anexo('anexo_arquivar', documento))
    assert resposta.status_code == 302
    assert 'feito=anexo_arquivado' in resposta['Location']


def test_arquivar_sem_subir_documento_e_404(usuario, admin, base, arm):
    documento = _criar(admin, base)
    assert usuario.cliente.get(_url_anexo('anexo_arquivar', documento)).status_code == 404
    assert usuario.cliente.post(_url_anexo('anexo_arquivar', documento)).status_code == 404


def test_arquivar_em_escopo_arquivado_e_404(admin, base, arm):
    documento = _criar(admin, base)
    cadastro.arquivar(admin.pessoa, base['cenario'].f1)
    assert admin.cliente.post(_url_anexo('anexo_arquivar', documento)).status_code == 404


def test_desarquivar_com_cota_excedida_e_409_na_casca_e_segue_arquivado(admin, base, arm):
    documento = _criar(admin, base, dados=PDF_GRANDE)
    documentos.arquivar_documento(admin.pessoa, documento)
    documentos.ajustar_cota(admin.pessoa, base['cenario'].f1, 1_000_000)  # cota abaixo do uso
    resposta = admin.cliente.post(_url_anexo('anexo_desarquivar', documento))
    assert resposta.status_code == 409
    assert 'Cota de armazenamento da fazenda excedida (uso' in _html(resposta)
    documento.refresh_from_db()
    assert documento.estado == 'arquivado'


def test_desarquivar_get_mostra_confirmacao_e_post_feliz_redireciona(admin, base, arm):
    documento = _criar(admin, base)
    documentos.arquivar_documento(admin.pessoa, documento)
    assert 'Desarquivar anexo?' in _html(admin.cliente.get(_url_anexo('anexo_desarquivar', documento)))
    resposta = admin.cliente.post(_url_anexo('anexo_desarquivar', documento))
    assert resposta.status_code == 302
    assert 'feito=anexo_desarquivado' in resposta['Location']


def test_desarquivar_sem_subir_documento_e_404(usuario, admin, base, arm):
    documento = _criar(admin, base)
    documentos.arquivar_documento(admin.pessoa, documento)
    assert usuario.cliente.post(_url_anexo('anexo_desarquivar', documento)).status_code == 404


def test_confirmacao_de_desarquivar_link_nao_fala_em_cota_e_arquivo_fala(admin, base, arm):
    """Link não consome cota (E24): a confirmação não promete conferência de cota; arquivo promete."""
    link = documentos.enviar_link(admin.pessoa, base['cenario'].f1, 'https://drive.google.com/file/d/ID_SINTETICO/view',
                                  'Mapa do Drive', base['categoria'], base['dado'])
    documentos.arquivar_documento(admin.pessoa, link)
    html_link = _html(admin.cliente.get(_url_anexo('anexo_desarquivar', link)))
    assert 'Desarquivar anexo?' in html_link
    assert 'A cota é conferida antes.' not in html_link

    arquivo = _criar(admin, base)
    documentos.arquivar_documento(admin.pessoa, arquivo)
    html_arquivo = _html(admin.cliente.get(_url_anexo('anexo_desarquivar', arquivo)))
    assert 'A cota é conferida antes.' in html_arquivo


# --- Eliminação (telas §6) ----------------------------------------------------------------------------------------------


def test_eliminar_get_mostra_a_justificativa_para_o_administrador_da_empresa(admin, base, arm):
    documento = _criar(admin, base)
    html = _html(admin.cliente.get(_url_anexo('anexo_eliminar', documento)))
    assert 'Eliminar anexo?' in html
    assert 'name="justificativa"' in html
    assert 'Eliminar é definitivo' in html


def test_eliminar_get_e_404_para_administrador_so_de_fazenda(admin_so_da_fazenda, admin, base, arm):
    documento = _criar(admin, base)
    assert admin_so_da_fazenda.cliente.get(_url_anexo('anexo_eliminar', documento)).status_code == 404
    assert admin_so_da_fazenda.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'x'}).status_code == 404
    documento.refresh_from_db()
    assert documento.estado == 'ativo'


def test_download_com_permissao_revogada_na_segunda_leitura_e_404(admin, base, arm, monkeypatch):
    """Achado 6: a leitura da página de erro (503) nega depois de a 1ª já ter passado: 404, não 403 nem 500."""
    documento = _criar(admin, base)
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())

    def negado(*_argumentos, **_campos):
        raise PermissionDenied

    monkeypatch.setattr(documentos, 'documento_para_leitura', negado)
    assert admin.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 404


def test_download_com_armazenamento_desligado_ainda_devolve_503_com_permissao(admin, base, arm, monkeypatch):
    """Controle do achado 6: sem revogação, a página de erro segue 503 (a conversão só troca a recusa)."""
    documento = _criar(admin, base)
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    assert admin.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 503


def test_eliminar_e_404_para_curador_e_para_outra_empresa(curador_f1, curador_de_outra_empresa, admin, base, arm):
    documento = _criar(admin, base)
    assert curador_f1.cliente.get(_url_anexo('anexo_eliminar', documento)).status_code == 404
    assert curador_de_outra_empresa.cliente.get(_url_anexo('anexo_eliminar', documento)).status_code == 404


def test_eliminar_sem_justificativa_e_400_no_campo(admin, base, arm):
    documento = _criar(admin, base)
    resposta = admin.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': '   '})
    assert resposta.status_code == 400
    assert 'Informe a justificativa para eliminar.' in _html(resposta)
    assert '>   </textarea>' in _html(resposta)  # o que a pessoa enviou (espaços) volta ao campo
    documento.refresh_from_db()
    assert documento.estado == 'ativo'


def test_eliminar_com_falha_de_armazenamento_devolve_a_justificativa_escapada(admin, base, arm, monkeypatch):
    """Achado 5: a recusa (503) devolve a justificativa enviada ao campo, escapada; o anexo segue ativo."""
    documento = _criar(admin, base)

    def falha(*_argumentos, **_campos):
        raise FalhaDeArmazenamento('falha sintética do provedor')

    monkeypatch.setattr(documentos, 'eliminar_documento', falha)
    resposta = admin.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'Pedido <b>sintético</b>'})
    html = _html(resposta)
    assert resposta.status_code == 503
    assert 'Pedido &lt;b&gt;sintético&lt;/b&gt;' in html  # o valor volta ao campo, escapado
    assert '<b>sintético</b>' not in html
    documento.refresh_from_db()
    assert documento.estado == 'ativo'


def test_eliminar_com_justificativa_redireciona_com_feito(admin, base, arm):
    documento = _criar(admin, base)
    resposta = admin.cliente.post(_url_anexo('anexo_eliminar', documento), {'justificativa': 'Duplicado sintético'})
    assert resposta.status_code == 302
    assert 'feito=documento_eliminado' in resposta['Location']
    assert 'Anexo eliminado.' in _html(admin.cliente.get(resposta['Location']))


# --- Rotas de ação sem POST com CSRF (telas §0) ------------------------------------------------------------------------


def test_post_sem_csrf_e_403_nas_acoes_de_estado(admin, base, arm):
    documento = _criar(admin, base)
    admin.cliente.handler.enforce_csrf_checks = True  # a sessão segue logada; só o token CSRF falta
    for nome in ('anexo_arquivar', 'anexo_desarquivar', 'anexo_validade', 'anexo_eliminar'):
        assert admin.cliente.post(_url_anexo(nome, documento), {'justificativa': 'x', 'validade_em': '2031-05-01'}).status_code == 403
    documento.refresh_from_db()
    assert documento.estado == 'ativo'


def test_validade_invalida_no_envio_vai_ao_campo_e_nao_ao_aviso(admin, base, arm):
    """Item 5: erro de validade no campo `validade_em`, não no aviso geral (telas §3)."""
    resposta = admin.cliente.post(_url_envio(base), {
        'arquivo': SimpleUploadedFile('laudo.pdf', PDF), 'categoria_documento_id': base['categoria'].pk,
        'categoria_dado_id': base['dado'].pk, 'validade_em': '31/12/2030'})
    html = _html(resposta)
    assert resposta.status_code == 400
    assert 'Validade inválida.' in html
    main = html.split('<main')[1]  # a casca tem avisos de erro escondidos no topo; o conteúdo não pode ter aviso de erro
    assert 'data-tipo="erro"' not in main
    assert not Documento.objects.exists()


def test_campo_somente_leitura_so_entra_quando_pedido():
    """Item 5: `somente_leitura` é retrocompatível: sem o parâmetro, o campo segue editável."""
    from django.template.loader import render_to_string
    base_contexto = {'id': 'x', 'nome': 'x', 'rotulo': 'R', 'tipo': 'date', 'valor': '2030-01-01'}
    assert 'readonly' not in render_to_string('componentes/campo.html', base_contexto)
    assert ' readonly' in render_to_string('componentes/campo.html', {**base_contexto, 'somente_leitura': True})


def test_desligado_aparece_sem_categoria_de_dado_mas_sem_a_secao(cenario, cpf_novo, conceder_direto):
    """Item 6: empresa sem categoria de dado não mostra a seção, mas o aviso de desligado (R2) sai para quem baixa."""
    quem = _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    html = _html(quem.cliente.get(reverse('fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})))
    assert MENSAGEM_DESLIGADOS in html
    assert '<h2>Anexos</h2>' not in html


def test_sem_baixar_nem_aviso_de_desligado(sem_baixar, base):
    html = _html(sem_baixar.cliente.get(_url_fazenda(base['cenario'])))
    assert MENSAGEM_DESLIGADOS not in html
    assert '<h2>Anexos</h2>' not in html


# --- Revisão (telas §2, R8) e estudo arquivado (item 8) ---------------------------------------------------------------------


def _url_revisao(base, numero=1):
    return reverse('estudo_revisao', kwargs={'empresa_id': base['cenario'].x.pk, 'fazenda_id': base['cenario'].f1.pk,
                                             'estudo_id': base['estudo'].pk, 'numero': numero})


def test_revisao_mostra_a_secao_com_so_os_anexos_da_revisao(admin, base, arm):
    _criar(admin, base, nome='da_revisao.pdf', estudo=base['estudo'], revisao=base['revisao'])
    _criar(admin, base, nome='do_estudo.pdf', estudo=base['estudo'])
    html = _html(admin.cliente.get(_url_revisao(base)))
    assert '<h2>Anexos</h2>' in html
    assert 'da_revisao.pdf' in html
    assert 'do_estudo.pdf' not in html
    assert 'Enviar anexo' in html  # revisão em análise é gravável


def test_envio_pela_revisao_volta_a_revisao_e_mostra_o_aviso(admin, base, arm):
    url = reverse('documentos_revisao', kwargs={'empresa_id': base['cenario'].x.pk, 'fazenda_id': base['cenario'].f1.pk,
                                                'estudo_id': base['estudo'].pk, 'revisao_id': base['revisao'].pk})
    resposta = admin.cliente.post(url, {'arquivo': SimpleUploadedFile('laudo.pdf', PDF),
                                        'categoria_documento_id': base['categoria'].pk,
                                        'categoria_dado_id': base['dado'].pk})
    assert resposta.status_code == 302
    assert resposta['Location'].startswith(_url_revisao(base))
    assert 'Anexo enviado.' in _html(admin.cliente.get(resposta['Location']))


def test_revisao_arquivada_lista_mas_nao_recebe_envio(admin, base, arm):
    _criar(admin, base, nome='da_arquivada.pdf', estudo=base['estudo'], revisao=base['revisao'])
    RevisaoEstudo.objects.filter(pk=base['revisao'].pk).update(
        estado='arquivada', decidida_por=admin.pessoa, decidida_em=timezone.now(), justificativa='Recusa sintética')
    # A leitura da arquivada exige uma revisão em análise na fazenda (`fazendas_com_revisao_em_analise`, R9): abre a 2.
    RevisaoEstudo.objects.create(empresa=base['cenario'].x, fazenda=base['cenario'].f1, estudo=base['estudo'], numero=2,
                                 criada_por=admin.pessoa)
    resposta = admin.cliente.get(_url_revisao(base))
    assert resposta.status_code == 200, resposta.status_code
    html = _html(resposta)
    assert 'da_arquivada.pdf' in html
    assert 'Enviar anexo' not in html


def test_estudo_arquivado_nao_herda_o_bloqueio_dos_anexos(admin, base, arm):
    """Item 8 (decisão 24): o aviso "Só leitura" é de camadas; a seção Anexos segue com envio."""
    estudos.arquivar_estudo(admin.pessoa, base['estudo'])
    html = _html(admin.cliente.get(_url_estudo(base)))
    assert 'Só leitura' in html
    assert '<h2>Anexos</h2>' in html
    assert 'Enviar anexo' in html


# --- Link do Google Drive (016 T7B.6; R17, R30, R31, R33; decisões 25 e 26; A28, A30) ---------------------------------------

LINK_DRIVE = 'https://drive.google.com/file/d/ID_SINTETICO/view'
HOST_DO_DRIVE = 'drive.google.com'  # R31: o host do Drive não vai ao HTML da lista nem da ficha
EXIF = 'A foto é guardada como veio, com EXIF/GPS e outros metadados.'


def _link(admin, base, nome='Laudo do Drive'):
    return documentos.enviar_link(admin.pessoa, base['cenario'].f1, LINK_DRIVE, nome, base['categoria'], base['dado'])


def test_linha_de_link_mostra_selo_google_drive_e_abrir_no_drive_pela_rota_local(admin, base, arm):
    documento = _link(admin, base)
    html = _html(admin.cliente.get(_url_fazenda(base['cenario'])))
    assert 'Laudo do Drive' in html
    assert 'Google Drive' in html  # selo (R33, decisão 26)
    assert f'href="{_url_anexo("anexo_baixar", documento)}"' in html  # ação pela rota local (R31)
    assert 'Abrir no Drive' in html
    assert f'href="{_url_anexo("anexo_baixar", documento)}" download' not in html  # não é arquivo baixado
    assert HOST_DO_DRIVE not in html  # A28: o HTML da lista não traz o host do Drive


def test_ficha_do_link_mostra_selo_e_abrir_no_drive_sem_host(admin, base, arm):
    documento = _link(admin, base)
    resposta = admin.cliente.get(_url_anexo('anexo_ficha', documento))
    html = _html(resposta)
    assert resposta.status_code == 200
    assert 'Google Drive' in html
    assert 'Abrir no Drive' in html
    assert HOST_DO_DRIVE not in html  # A28: a ficha não traz o host do Drive


def test_link_sem_permissao_de_baixar_nao_abre_e_nao_aparece(sem_baixar, admin, base, arm):
    documento = _link(admin, base)
    assert sem_baixar.cliente.get(_url_anexo('anexo_baixar', documento)).status_code == 404  # R7, R31: sem 302
    assert 'Laudo do Drive' not in _html(sem_baixar.cliente.get(_url_fazenda(base['cenario'])))


def test_envio_mostra_campo_de_link_com_os_hosts_e_nome_de_exibicao(admin, base, arm):
    html = _html(admin.cliente.get(_url_envio(base)))
    assert 'id="link"' in html
    assert 'id="nome_exibicao"' in html
    # Ajuda do link: diz que aceita Drive, Docs, Planilhas, Apresentações e Formulários, incluindo forms.gle (proposta do agente).
    assert 'Aceita Google Drive, Documentos, Planilhas, Apresentações e Formulários (inclui forms.gle).' in html


def test_envio_de_link_nao_traz_aviso_de_exif_no_formulario_do_link(admin, base, arm):
    """O aviso de EXIF/GPS é da foto: aparece uma vez, na ajuda do arquivo, antes do campo de link (decisão 26)."""
    html = _html(admin.cliente.get(_url_envio(base)))
    assert html.count(EXIF) == 1
    assert html.index(EXIF) < html.index('id="link"')
    bloco_do_link = html[html.index('id="link"'):html.index('id="enviar-anexo"')]
    assert EXIF not in bloco_do_link
    assert 'Envie um arquivo ou um link do Google Drive, não os dois.' not in html


def test_eliminar_link_diz_que_o_arquivo_no_drive_nao_e_apagado(admin, base, arm):
    documento = _link(admin, base)
    html = _html(admin.cliente.get(_url_anexo('anexo_eliminar', documento)))
    assert 'Eliminar o registro do link: o arquivo no Google Drive não é apagado pelo phati.' in html  # R32
    assert 'Eliminar é definitivo: o arquivo sai do armazenamento' not in html

