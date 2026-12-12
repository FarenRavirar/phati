"""Auditoria só de acréscimo (R16, A13): cada ação listada gera um evento, e o papel `app` não altera nem apaga."""

import pytest
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import ProgrammingError, connection, connections, transaction

from catalogo.models import Estudo, Tema
from comum.auditoria import ACOES, auditar
from comum.models import EventoAuditoria
from identidade import login, redefinicao
from identidade.models import Pessoa
from permissao.models import Cargo
from permissao.delegacao import conceder, convidar, revogar_concessao, transferir_titularidade
from territorio.cadastro import criar_empresa, criar_fazenda, criar_sub_area

pytestmark = pytest.mark.django_db
SENHA = 'uma senha longa e unica 2026'
CPF = '529.982.247-25'


def _eventos(acao):
    return list(EventoAuditoria.objects.filter(acao=acao).order_by('pk'))


def test_acoes_de_auditoria_sao_as_do_r16():
    assert ACOES == {
        'empresa_criada', 'fazenda_criada', 'sub_area_criada', 'pessoa_criada', 'concessao_criada',
        'concessao_revogada', 'titularidade_transferida', 'redefinicao_pedida', 'redefinicao_confirmada', 'conta_bloqueada',
        'acesso_reutilizado', 'cargo_alterado', 'convite_criado', 'convite_aceito', 'convite_recusado', 'convite_cancelado',
        'empresa_renomeada', 'fazenda_renomeada', 'sub_area_renomeada', 'territorio_arquivado', 'territorio_desarquivado',
        'nivel_definido', 'pacote_gerado', 'auditoria_consultada', 'dados_exportados',
        'camada_publicada', 'sistema_confirmado', 'no_trocado', 'atributo_ocultado',  # 008 R14 (catálogo)
        'tipo_estudo_criado', 'tipo_estudo_alterado', 'tipo_estudo_arquivado', 'tipo_estudo_desarquivado',
        'camada_esperada_criada', 'camada_esperada_alterada', 'camada_esperada_arquivada', 'camada_esperada_desarquivada',
        'estudo_criado', 'estudo_alterado', 'estudo_arquivado', 'estudo_desarquivado',  # 014 R10 (estudos)
        'revisao_aberta', 'revisao_alterada', 'revisao_item_retirado', 'revisao_tornada_vigente',
        'revisao_recusada', 'revisao_conferida',  # 015 R17 (revisão de estudo)
        'documento_enviado', 'documento_baixado', 'documento_arquivado', 'documento_validade_alterada',  # 016 R16 (anexos)
        'documento_desarquivado', 'documento_categoria_desarquivada',  # 016 R16/R27 (desarquivar)
        'documento_categoria_criada', 'documento_categoria_alterada', 'documento_categoria_arquivada',
        'documento_eliminado', 'cota_armazenamento_alterada',  # 016 R24 (cota)
        'categoria_dado_criada', 'categoria_dado_alterada', 'categoria_dado_arquivada', 'categoria_dado_desarquivada',  # 016 R34
        # 017 R42: esquema, regras, validação, atributo e lote (só ids, tipo, versão e contagem)
        'esquema_alterado', 'regra_alterada', 'validacao_executada', 'excecao_registrada', 'quadro_alterado',
        'certificacao_registrada', 'cruzamento_executado', 'atributo_proposto', 'atributo_validado', 'atributo_recusado',
        'lote_proposto', 'lote_decidido', 'mapeamento_salvo', 'restricao_alterada', 'rotulo_alterado',
        'data_referencia_alterada',
    }


def test_acao_desconhecida_levanta_erro():
    with pytest.raises(ValueError, match='desconhecida'):
        auditar('acao_inventada')


def test_evento_guarda_pessoa_acao_alvo_empresa_e_hora_do_servidor(cenario, plataforma):
    evento = auditar('fazenda_criada', plataforma, cenario.f1, cenario.x.pk, {'nome': 'F1'})
    evento.refresh_from_db()
    assert (evento.pessoa_id, evento.acao, evento.alvo_tipo, evento.alvo_id, evento.empresa_id) == (
        plataforma.pk, 'fazenda_criada', 'Fazenda', cenario.f1.pk, cenario.x.pk,
    )
    # 017 R42 (fail-closed): `fazenda_criada` não tem entrada em CAMPOS_PERMITIDOS, então o detalhe sai vazio.
    assert evento.detalhes == {}
    assert evento.hora_servidor is not None


def test_evento_do_sistema_nao_tem_pessoa_nem_alvo():
    evento = auditar('conta_bloqueada')
    assert (evento.pessoa_id, evento.alvo_tipo, evento.alvo_id, evento.empresa_id, evento.detalhes) == (None, '', None, None, {})


def test_criar_empresa_audita_empresa_pessoa_e_concessao(plataforma, cpf_novo):
    empresa, administrador, _ = criar_empresa(plataforma, 'Empresa Nova', 'Ana', 'ana@exemplo.test', cpf_novo())
    assert [(e.pessoa_id, e.alvo_id, e.empresa_id) for e in _eventos('empresa_criada')] == [(plataforma.pk, empresa.pk, empresa.pk)]
    assert [(e.pessoa_id, e.alvo_id) for e in _eventos('pessoa_criada')] == [(plataforma.pk, administrador.pk)]
    (concessao,) = _eventos('concessao_criada')
    assert concessao.detalhes['pessoa_id'] == administrador.pk


def test_criar_fazenda_e_sub_area_auditam(plataforma, cenario):
    fazenda = criar_fazenda(plataforma, cenario.x, 'F9')
    sub_area = criar_sub_area(plataforma, fazenda, 'G9')
    assert [(e.pessoa_id, e.alvo_tipo, e.alvo_id) for e in _eventos('fazenda_criada')] == [(plataforma.pk, 'Fazenda', fazenda.pk)]
    assert [(e.alvo_tipo, e.alvo_id, e.empresa_id) for e in _eventos('sub_area_criada')] == [('SubArea', sub_area.pk, cenario.x.pk)]


def test_convidar_audita_a_pessoa_e_a_concessao(plataforma, cenario, cpf_novo):
    pessoa, _ = convidar(plataforma, 'Bia', 'bia@exemplo.test', cpf_novo(), cenario.cargos_x['usuario'], cenario.f1)
    assert [e.alvo_id for e in _eventos('pessoa_criada')] == [pessoa.pk]
    (concessao,) = _eventos('concessao_criada')
    assert concessao.detalhes == {
        'pessoa_id': pessoa.pk, 'cargo_id': cenario.cargos_x['usuario'].pk, 'fazenda_id': cenario.f1.pk, 'sub_area_id': None,
    }


def test_conceder_e_revogar_auditam(plataforma, cenario, fabrica_pessoa):
    pessoa = fabrica_pessoa('Caio')
    concessao = conceder(plataforma, pessoa, cenario.cargos_x['usuario'], cenario.f1)
    revogar_concessao(plataforma, concessao)
    assert [(e.pessoa_id, e.alvo_id) for e in _eventos('concessao_criada')] == [(plataforma.pk, concessao.pk)]
    assert [(e.pessoa_id, e.alvo_id, e.detalhes) for e in _eventos('concessao_revogada')] == [
        (plataforma.pk, concessao.pk, {'pessoa_id': pessoa.pk})
    ]


def test_transferir_titularidade_audita_de_e_para(plataforma, cpf_novo):
    empresa, titular, _ = criar_empresa(plataforma, 'Empresa T', 'Tito', 'tito@exemplo.test', cpf_novo())
    cargo = Cargo.objects.get(empresa=empresa, base='administrador')
    novo, _ = convidar(plataforma, 'Nina', 'nina@exemplo.test', cpf_novo(), cargo, empresa)
    transferir_titularidade(plataforma, empresa, novo, justificativa='  Troca de gestão.  ')
    assert [(e.pessoa_id, e.alvo_id, e.detalhes) for e in _eventos('titularidade_transferida')] == [
        (plataforma.pk, empresa.pk, {'de': titular.pk, 'para': novo.pk, 'pessoa_id': novo.pk, 'justificativa': 'Troca de gestão.'})
    ]


def test_acao_negada_nao_deixa_evento(cenario, fabrica_pessoa, cpf_novo):
    intruso = fabrica_pessoa('Intruso')
    cpf = cpf_novo()
    with pytest.raises(PermissionDenied):
        criar_fazenda(intruso, cenario.x, 'F9')
    with pytest.raises(PermissionDenied):
        criar_empresa(intruso, 'Empresa Intrusa', 'Ivo', 'ivo@exemplo.test', cpf)
    assert EventoAuditoria.objects.count() == 0


def test_acao_que_falha_depois_desfaz_o_evento(plataforma, cpf_novo, monkeypatch):
    def falha(*_):
        raise OSError('smtp fora')

    monkeypatch.setattr('identidade.email.enviar_senha_temporaria', falha)
    cpf = cpf_novo()
    with pytest.raises(OSError):
        criar_empresa(plataforma, 'Empresa Falha', 'Fabio', 'fabio@exemplo.test', cpf)
    assert EventoAuditoria.objects.count() == 0


@pytest.fixture
def pessoa_com_senha():
    pessoa = Pessoa.objects.criar(nome='Ana Souza', email='ana@exemplo.test', cpf=CPF)
    pessoa.set_password(SENHA)
    pessoa.save()
    return pessoa


def test_redefinicao_audita_pedido_e_confirmacao_sem_o_segredo(pessoa_com_senha, mailoutbox):
    redefinicao.pedir_redefinicao(CPF)
    segredo = mailoutbox[0].body.split('segredo=')[1].split()[0]
    redefinicao.confirmar_redefinicao(segredo, 'outra senha longa e unica 2026')
    (pedido,) = _eventos('redefinicao_pedida')
    (confirmacao,) = _eventos('redefinicao_confirmada')
    # Pedido anônimo (sem sessão): o ator fica vazio, não vira o dono da conta.
    assert (pedido.pessoa_id, pedido.alvo_id) == (None, pessoa_com_senha.pk)
    assert (confirmacao.pessoa_id, confirmacao.alvo_id) == (None, pessoa_com_senha.pk)
    assert segredo not in str([(e.detalhes, e.alvo_tipo) for e in (pedido, confirmacao)])


def test_senha_recusada_na_redefinicao_nao_audita_confirmacao(pessoa_com_senha, mailoutbox):
    redefinicao.pedir_redefinicao(CPF)
    segredo = mailoutbox[0].body.split('segredo=')[1].split()[0]
    with pytest.raises(ValidationError) as recusa:
        redefinicao.confirmar_redefinicao(segredo, 'curta')
    assert recusa.value.code == 'senha_curta'
    assert _eventos('redefinicao_confirmada') == []


def test_bloqueio_de_conta_audita_com_a_duracao(pessoa_com_senha):
    for _ in range(4):
        login.autenticar(CPF, 'errada errada errada')
    assert _eventos('conta_bloqueada') == []
    login.autenticar(CPF, 'errada errada errada')
    (evento,) = _eventos('conta_bloqueada')
    assert (evento.pessoa_id, evento.alvo_id, evento.detalhes) == (None, pessoa_com_senha.pk, {'segundos': 30})


def _executar_como_app(comando):
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        consulta.execute(comando)


@pytest.mark.django_db(databases=['default', 'app'])
@pytest.mark.parametrize('comando', ["UPDATE evento_auditoria SET acao = 'x'", 'DELETE FROM evento_auditoria', 'TRUNCATE evento_auditoria'])
def test_papel_app_nao_altera_nem_apaga_a_auditoria(comando):
    with pytest.raises(ProgrammingError, match='permission denied'):
        _executar_como_app(comando)


@pytest.mark.django_db(databases=['default', 'app'])
def test_papel_app_insere_e_le_a_auditoria():
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        consulta.execute("INSERT INTO evento_auditoria (acao, alvo_tipo, detalhes) VALUES ('fazenda_criada', '', '{}')")
        consulta.execute('SELECT count(*) FROM evento_auditoria')
        assert consulta.fetchone()[0] >= 1
        transaction.set_rollback(True)


# --- Lugar do evento (012 T8.2, R28): fazenda e sub-área vêm do alvo, num só lugar (comum/auditoria._lugar_do_alvo) ---

def test_alvo_fazenda_grava_a_fazenda_e_nenhuma_sub_area(cenario, plataforma):
    evento = auditar('fazenda_criada', plataforma, cenario.f1, cenario.x.pk)
    assert (evento.fazenda_id, evento.sub_area_id) == (cenario.f1.pk, None)


def test_alvo_sub_area_grava_a_fazenda_dela_e_a_propria_sub_area(cenario, plataforma):
    evento = auditar('sub_area_criada', plataforma, cenario.t1, cenario.x.pk)
    assert (evento.fazenda_id, evento.sub_area_id) == (cenario.f1.pk, cenario.t1.pk)


def test_alvo_concessao_grava_o_lugar_do_acesso(cenario, plataforma, fabrica_pessoa, conceder_direto):
    pessoa = fabrica_pessoa('Acesso no G1')
    concessao = conceder_direto(pessoa, cenario.cargos_x['tecnico'], cenario.g1)
    evento = auditar('concessao_criada', plataforma, concessao, cenario.x.pk)
    assert (evento.fazenda_id, evento.sub_area_id) == (cenario.f1.pk, cenario.g1.pk)


def test_alvo_estudo_grava_a_fazenda_dele(cenario, plataforma):
    tipo = Tema.objects.create(empresa=cenario.x, nome='Uso do Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tipo, nome='Estudo sintético')
    evento = auditar('estudo_criado', plataforma, estudo, cenario.x.pk)
    assert (evento.fazenda_id, evento.sub_area_id) == (cenario.f1.pk, None)


def test_alvo_sem_lugar_fica_sem_fazenda_nem_sub_area(cenario, plataforma):
    # Empresa, pessoa e alvo nulo não têm lugar: o evento fica só no escopo de empresa (negativo de R28).
    empresa = auditar('empresa_criada', plataforma, cenario.x, cenario.x.pk)
    pessoa = auditar('pessoa_criada', plataforma, plataforma, cenario.x.pk)
    sem_alvo = auditar('dados_exportados', plataforma, None, cenario.x.pk, {'quantidade': 2})
    assert [(e.fazenda_id, e.sub_area_id) for e in (empresa, pessoa, sem_alvo)] == [(None, None)] * 3


def test_insert_sem_as_colunas_novas_continua_valido_e_grava_nulo(cenario):
    # Versão anterior do app: INSERT sem `fazenda_id` e `sub_area_id` (expand-only, comum/0004).
    with connection.cursor() as consulta:
        consulta.execute(
            'INSERT INTO evento_auditoria (acao, alvo_tipo, alvo_id, empresa_id, detalhes) VALUES (%s, %s, %s, %s, %s)',
            ['fazenda_criada', 'Fazenda', cenario.f1.pk, cenario.x.pk, '{}'],
        )
    evento = EventoAuditoria.objects.get(acao='fazenda_criada', alvo_id=cenario.f1.pk)
    assert (evento.fazenda_id, evento.sub_area_id) == (None, None)



# --- Acervo da 017 (fases 4 e 5): lugar da fazenda, sem sub-área (R42) ----------------------------------------------------


def _alvo_falso(nome, pk=7, fazenda_id=3):
    """Objeto com `pk` e `fazenda_id` de classe chamada `nome`: o que `_lugar_do_alvo` lê pelo nome da classe."""
    alvo = type(nome, (), {})()
    alvo.pk, alvo.fazenda_id = pk, fazenda_id
    return alvo


@pytest.mark.parametrize('nome', ['QuadroAreas', 'CertificacaoFundiaria', 'CruzamentoGeometria'])
def test_alvo_do_acervo_da_17_tem_lugar_da_fazenda_sem_sub_area(nome):
    from comum.auditoria import _lugar_do_alvo

    assert _lugar_do_alvo(_alvo_falso(nome, fazenda_id=3)) == (3, None)


def test_alvo_de_acervo_sem_fazenda_nao_inventa_lugar():
    # Negativo: o nome da classe não basta para inventar lugar; quem não é da lista continua sem fazenda.
    from comum.auditoria import _lugar_do_alvo

    assert _lugar_do_alvo(_alvo_falso('ItemQuadroArea', fazenda_id=3)) == (None, None)


# --- Anexos de fazenda (016 T3.4, R16, R24) ------------------------------------------------------------------------------


class _DocumentoFalso:
    """Objeto com `pk` e `fazenda_id`, de classe chamada `Documento`: é o que `_lugar_do_alvo` e `auditar` leem."""

    def __init__(self, pk=7, fazenda_id=3):
        self.pk = pk
        self.fazenda_id = fazenda_id


_DocumentoFalso.__name__ = 'Documento'


def test_auditoria_de_documento_tem_lugar_da_fazenda_sem_sub_area():
    from comum.auditoria import _lugar_do_alvo

    assert _lugar_do_alvo(_DocumentoFalso(fazenda_id=3)) == (3, None)


class _CotaFalsa:
    """`CotaArmazenamento` também ocupa a fazenda (sem sub-área): o evento de cota fica no escopo dela (016 R24)."""

    def __init__(self, pk=9, fazenda_id=5):
        self.pk = pk
        self.fazenda_id = fazenda_id


_CotaFalsa.__name__ = 'CotaArmazenamento'


def test_auditoria_de_cota_tem_lugar_da_fazenda_sem_sub_area():
    from comum.auditoria import _lugar_do_alvo

    assert _lugar_do_alvo(_CotaFalsa(fazenda_id=5)) == (5, None)


def test_evento_de_envio_descarta_nome_url_e_hash_fora_da_lista():
    """Campo fora de `CAMPOS_PERMITIDOS` não chega ao banco: nome do arquivo, URL e identificador da nuvem ficam de fora."""
    auditar('documento_enviado', alvo=_DocumentoFalso(), detalhes={
        'documento_id': 7, 'tamanho_bytes': 60, 'nome_exibicao': 'laudo.pdf', 'cloud_public_id': 'anexos/3/abc',
        'url': 'https://exemplo.invalido/assinada', 'sha256': 'a' * 64,
    })
    (evento,) = EventoAuditoria.objects.filter(acao='documento_enviado')
    assert evento.detalhes == {'documento_id': 7, 'tamanho_bytes': 60}
    assert evento.fazenda_id == 3
    assert evento.sub_area_id is None


def test_evento_de_cota_grava_os_dois_valores_e_nulo_como_sem_limite():
    auditar('cota_armazenamento_alterada', alvo=_DocumentoFalso(pk=9), detalhes={
        'fazenda_id': 3, 'cota_anterior_bytes': None, 'cota_nova_bytes': 500, 'outro': 'x',
    })
    (evento,) = EventoAuditoria.objects.filter(acao='cota_armazenamento_alterada')
    assert evento.detalhes == {'fazenda_id': 3, 'cota_anterior_bytes': None, 'cota_nova_bytes': 500}


def test_evento_de_envio_de_link_leva_origem_e_descarta_a_url_do_drive():
    """016 R16/R29: `origem` entra no evento; `link_url` nunca entra, porque a URL do Drive fica fora da auditoria."""
    auditar('documento_enviado', alvo=_DocumentoFalso(), detalhes={
        'documento_id': 7, 'origem': 'link_drive', 'link_url': 'https://drive.google.com/file/d/ID_SINTETICO/view'})
    (evento,) = EventoAuditoria.objects.filter(acao='documento_enviado')
    assert evento.detalhes == {'documento_id': 7, 'origem': 'link_drive'}


def test_evento_de_download_de_link_nao_leva_tamanho_nem_url():
    auditar('documento_baixado', alvo=_DocumentoFalso(), detalhes={
        'documento_id': 7, 'origem': 'link_drive', 'link_url': 'https://drive.google.com/file/d/ID_SINTETICO/view'})
    (evento,) = EventoAuditoria.objects.filter(acao='documento_baixado')
    assert evento.detalhes == {'documento_id': 7, 'origem': 'link_drive'}
    assert 'tamanho_bytes' not in evento.detalhes  # link não tem tamanho: ausente, não zero


def test_texto_de_envio_e_download_de_link_nao_cita_bytes():
    """Achado 13: link não tem tamanho (ausente ≠ zero), então o texto da auditoria não traz "bytes" nem campo vazio."""
    from comum.auditoria_rotulos import ROTULOS

    detalhes = {'documento_id': 7, 'origem': 'link_drive'}
    assert ROTULOS['documento_enviado'][1](detalhes) == 'Link do Google Drive enviado.'
    assert ROTULOS['documento_baixado'][1](detalhes) == 'Link do Google Drive aberto.'


def test_texto_de_envio_e_download_de_arquivo_segue_com_bytes():
    """Controle: o arquivo continua com o tamanho no texto; a regra do link não muda o caso do arquivo."""
    from comum.auditoria_rotulos import ROTULOS

    detalhes = {'documento_id': 7, 'origem': 'arquivo', 'tamanho_bytes': 60}
    assert ROTULOS['documento_enviado'][1](detalhes) == 'Documento de 60 bytes enviado.'
    assert ROTULOS['documento_baixado'][1](detalhes) == 'Documento de 60 bytes baixado.'


@pytest.mark.parametrize('acao', ['categoria_dado_criada', 'categoria_dado_alterada', 'categoria_dado_arquivada', 'categoria_dado_desarquivada'])
def test_categoria_de_dado_grava_so_o_id_e_descarta_chave_extra(cenario, plataforma, acao):
    # 016 R34: o detalhe leva só `categoria_dado_id`; um nome mandado a mais não entra no registro de auditoria.
    from permissao.models import CategoriaDado

    solo = CategoriaDado.objects.create(empresa=cenario.x, nome='Solo')
    evento = auditar(acao, plataforma, solo, cenario.x.pk, {'categoria_dado_id': solo.pk, 'nome': 'Solo'})
    evento.refresh_from_db()
    assert evento.detalhes == {'categoria_dado_id': solo.pk}


@pytest.mark.parametrize('tipo', ['PropostaAtributo', 'LoteEdicao'])
def test_proposta_e_lote_de_atributo_gravam_a_fazenda_do_alvo_sem_subarea(tipo):
    # 017 fases 7a e 7b (R42): o lugar do evento é a fazenda do alvo, sem sub-área.
    from comum.auditoria import _lugar_do_alvo
    alvo = type(tipo, (), {'fazenda_id': 77})()
    assert _lugar_do_alvo(alvo) == (77, None)


def test_tipo_sem_lugar_de_atributo_nao_herda_a_fazenda():
    # Negativo: um tipo fora da lista não ganha lugar só por ter `fazenda_id` (fica no escopo de empresa).
    from comum.auditoria import _lugar_do_alvo
    alvo = type('ItemQualquer', (), {'fazenda_id': 77})()
    assert _lugar_do_alvo(alvo) == (None, None)
