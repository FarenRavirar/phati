"""Atividade recente (012 R28, Q8; T8.3): quem vê o quê, por lugar e nível, sem as exclusões da auditoria e sem CPF."""

from datetime import timedelta
from uuid import uuid4

import pytest
from django.utils import timezone

from catalogo.models import Camada, CategoriaDocumento, Estudo, ItemRevisao, QuadroAreas, RevisaoEstudo, Tema, VersaoCamada
from comum.auditoria import ACOES, auditar
from comum.models import EventoAuditoria
from territorio.models import Fazenda
from identidade import cpf as modulo_cpf
from identidade.models import Pessoa
from permissao import atividade
from permissao.atividade import ACOES_DA_ATIVIDADE, atividade_visivel, pode_ver_atividade
from permissao.models import Cargo, CargoPermissao, CategoriaDado, Convite
from permissao.pode import com_permissao, esquecer, pode

pytestmark = pytest.mark.django_db


def _ler(quem, empresa, limite=20):
    esquecer(quem)
    with com_permissao(quem, 'ver_atividade'):
        return atividade_visivel(quem, empresa.pk, limite)


def _ids(quem, empresa, limite=20):
    return {linha['id'] for linha in _ler(quem, empresa, limite)}


def _antigo(acao, autor, empresa, alvo=None):
    """Evento de versão anterior: sem `fazenda_id` nem `sub_area_id` (grava as colunas nulas, como o banco faria)."""
    return EventoAuditoria.objects.create(
        acao=acao, pessoa_id=getattr(autor, 'pk', None), empresa_id=empresa.pk,
        alvo_tipo=type(alvo).__name__ if alvo is not None else '', alvo_id=getattr(alvo, 'pk', None),
    )


def _quem(fabrica_pessoa, conceder_direto, cargo, escopo, nome):
    pessoa = fabrica_pessoa(nome)
    if cargo is not None:
        conceder_direto(pessoa, cargo, escopo)
    return pessoa


@pytest.fixture
def eventos(cenario, fabrica_pessoa, conceder_direto):
    """Um evento por lugar de X, feito por um Técnico de empresa inteira: nível menor que o do Curador e o do Administrador,
    então todos os leitores de X o veem (a regra de nível é testada à parte)."""
    tecnico = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.x, 'Técnico X')
    x = cenario.x
    return {
        'f1': auditar('fazenda_criada', tecnico, cenario.f1, x.pk, {'nome': 'F1'}).pk,
        'g1': auditar('sub_area_criada', tecnico, cenario.g1, x.pk, {'nome': 'G1'}).pk,
        't1': auditar('sub_area_criada', tecnico, cenario.t1, x.pk, {'nome': 'T1'}).pk,
        'g2': auditar('sub_area_criada', tecnico, cenario.g2, x.pk, {'nome': 'G2'}).pk,
        'f2': auditar('fazenda_criada', tecnico, cenario.f2, x.pk, {'nome': 'F2'}).pk,
        'fy': auditar('fazenda_criada', tecnico, cenario.fy, cenario.y.pk, {'nome': 'FY'}).pk,
    }


# --- Quem não tem a permissão não vê nada (o painel some) ---------------------------------------------------------

@pytest.mark.parametrize('base', ['tecnico', 'usuario'])
def test_cargo_base_sem_ver_atividade_nao_recebe_nada(cenario, fabrica_pessoa, conceder_direto, eventos, base):
    pessoa = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x[base], cenario.x, 'Sem Painel')
    assert _ler(pessoa, cenario.x) == []


def test_pessoa_sem_concessao_nao_recebe_nada(cenario, fabrica_pessoa, eventos):
    assert _ler(fabrica_pessoa('Sem Vínculo'), cenario.x) == []


def test_limite_zero_ou_negativo_e_erro(cenario, plataforma):
    with pytest.raises(ValueError, match='limite'):
        _ler(plataforma, cenario.x, limite=0)
    with pytest.raises(ValueError, match='limite'):
        _ler(plataforma, cenario.x, limite=-3)


# --- Administrador vê o escopo inteiro, mas só o da própria empresa --------------------------------------------------

def test_administrador_de_empresa_ve_todos_os_lugares_dela_e_nada_de_outra(cenario, fabrica_pessoa, conceder_direto, eventos):
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    assert {linha['id'] for linha in _ler(admin, cenario.x)} == {
        eventos[k] for k in ('f1', 'g1', 't1', 'g2', 'f2')
    }
    assert _ids(admin, cenario.y) == set()  # outra empresa: nem o nome nem o id passam


def test_plataforma_ve_todas_as_empresas_pelo_parametro(cenario, plataforma, eventos):
    assert _ids(plataforma, cenario.y) == {eventos['fy']}
    assert eventos['f1'] in _ids(plataforma, cenario.x)


def test_administrador_de_outra_empresa_nao_ve_a_empresa_x(cenario, fabrica_pessoa, conceder_direto, eventos):
    admin_y = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_y['administrador'], cenario.y, 'Admin Y')
    assert _ids(admin_y, cenario.x) == set()


# --- Fazenda e sub-área: o lugar do evento decide ----------------------------------------------------------------------

def test_curador_de_fazenda_ve_o_lugar_da_fazenda_e_as_sub_areas_dela(cenario, fabrica_pessoa, conceder_direto, eventos):
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    ids = _ids(curador, cenario.x)
    assert {eventos['f1'], eventos['g1'], eventos['t1'], eventos['g2']} <= ids


def test_curador_de_fazenda_nao_ve_outra_fazenda_nem_evento_antigo_sem_fazenda(cenario, fabrica_pessoa, conceder_direto, eventos):
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    antigo = _antigo('fazenda_criada', curador, cenario.x)  # o próprio autor: ainda assim sem lugar, fica de fora
    ids = _ids(curador, cenario.x)
    assert eventos['f2'] not in ids
    assert antigo.pk not in ids


def test_curador_de_sub_area_ve_a_sub_area_e_as_descendentes_e_nenhuma_irma(cenario, fabrica_pessoa, conceder_direto, eventos):
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.g1, 'Curador G1')
    ids = _ids(curador, cenario.x)
    assert {eventos['g1'], eventos['t1']} <= ids
    assert eventos['g2'] not in ids  # irmã da mesma fazenda
    assert eventos['f1'] not in ids  # evento da fazenda inteira não é da sub-área
    assert eventos['f2'] not in ids


def test_proprio_evento_fora_do_lugar_do_leitor_nao_aparece(cenario, fabrica_pessoa, conceder_direto):
    # Autor é o próprio leitor, mas o evento é da fazenda inteira e o leitor só tem a sub-área G1: fica de fora.
    curador_g1 = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.g1, 'Curador G1')
    de_fazenda = auditar('fazenda_criada', curador_g1, cenario.f1, cenario.x.pk).pk
    de_sub_area = auditar('sub_area_criada', curador_g1, cenario.g1, cenario.x.pk).pk
    ids = _ids(curador_g1, cenario.x)
    assert de_sub_area in ids
    assert de_fazenda not in ids


def test_evento_de_estudo_aparece_para_quem_ve_atividade_so_na_fazenda(cenario, fabrica_pessoa, conceder_direto):
    # O lugar do evento de estudo vem da fazenda do estudo (`_lugar_do_alvo`); sem ele a atividade de quem só tem
    # `ver_atividade` na fazenda não mostraria o estudo.
    tecnico = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.f1, 'Técnico F1')
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    tipo = Tema.objects.create(empresa=cenario.x, nome='Uso do Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tipo, nome='Estudo sintético')
    criado = auditar('estudo_criado', tecnico, estudo, cenario.x.pk, {
        'estudo_id': estudo.pk, 'fazenda_id': cenario.f1.pk, 'tema_id': tipo.pk, 'nome': estudo.nome,
    }).pk
    assert criado in _ids(curador, cenario.x)


def test_quadro_alterado_aparece_para_quem_ve_atividade_so_na_fazenda(cenario, fabrica_pessoa, conceder_direto):
    # Regressão (PR 169, achado P2): o quadro é alvo de auditoria; sem o lugar da fazenda, `_candidatos` (fazenda_id__in)
    # perdia o evento de quem só tem `ver_atividade` na fazenda. O negativo: curador de outra fazenda não vê.
    tecnico = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.x, 'Técnico X')
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    outro = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f2, 'Curador F2')
    tipo = Tema.objects.create(empresa=cenario.x, nome='Uso do Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tipo, nome='Estudo sintético')
    quadro = QuadroAreas.objects.create(empresa=cenario.x, fazenda=cenario.f1, estudo=estudo, versao=1, origem='digitado')
    alterado = auditar('quadro_alterado', tecnico, quadro, cenario.x.pk,
                       {'estudo_id': estudo.pk, 'versao': 1, 'contagem': 2}).pk
    assert alterado in _ids(curador, cenario.x)
    assert alterado not in _ids(outro, cenario.x)


def test_curador_de_outra_empresa_nao_ve_nada_daqui(cenario, fabrica_pessoa, conceder_direto, eventos):
    curador_y = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_y['curador'], cenario.y, 'Curador Y')
    assert _ids(curador_y, cenario.x) == set()


# --- Nível: autor igual, superior, menor ou sem nível no lugar ----------------------------------------------------

def test_autor_de_nivel_menor_no_mesmo_lugar_aparece_e_igual_ou_superior_nao(cenario, fabrica_pessoa, conceder_direto):
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    tecnico = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.f1, 'Técnico F1')
    outro_curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Outro Curador F1')
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.f1, 'Admin F1')
    de_tecnico = auditar('fazenda_criada', tecnico, cenario.f1, cenario.x.pk).pk
    de_igual = auditar('fazenda_criada', outro_curador, cenario.f1, cenario.x.pk).pk
    de_superior = auditar('fazenda_criada', admin, cenario.f1, cenario.x.pk).pk
    minha = auditar('fazenda_criada', curador, cenario.f1, cenario.x.pk).pk
    ids = _ids(curador, cenario.x)
    assert de_tecnico in ids
    assert minha in ids
    assert de_igual not in ids
    assert de_superior not in ids


def test_autor_sem_nivel_no_lugar_fica_oculto_mesmo_com_nivel_em_outra_fazenda(cenario, fabrica_pessoa, conceder_direto):
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    tecnico_de_f2 = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.f2, 'Técnico F2')
    sem_vinculo = fabrica_pessoa('Sem Vínculo')
    de_f2 = auditar('concessao_criada', tecnico_de_f2, cenario.f1, cenario.x.pk).pk  # o autor não tem nível em F1
    de_sem_vinculo = auditar('fazenda_criada', sem_vinculo, cenario.f1, cenario.x.pk).pk
    ids = _ids(curador, cenario.x)
    assert de_f2 not in ids
    assert de_sem_vinculo not in ids


def test_evento_do_sistema_fica_oculto_para_quem_nao_e_administrador(cenario, fabrica_pessoa, conceder_direto):
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    sistema = auditar('fazenda_criada', None, cenario.f1, cenario.x.pk).pk
    assert sistema not in _ids(curador, cenario.x)
    linha = next(linha for linha in _ler(admin, cenario.x) if linha['id'] == sistema)
    assert linha['quem'] == 'Sistema'  # o Administrador vê o escopo inteiro, autor sem nível ou sistema


# --- Evento antigo (sem fazenda) só para escopo de empresa inteira ou plataforma ---------------------------------

def test_evento_antigo_so_passa_a_quem_cobre_a_empresa_inteira(cenario, fabrica_pessoa, conceder_direto):
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    tecnico = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.x, 'Técnico X')
    antigo = _antigo('fazenda_criada', tecnico, cenario.x).pk
    assert antigo in _ids(admin, cenario.x)  # empresa inteira, autor de nível menor
    curador_f1 = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    assert antigo not in _ids(curador_f1, cenario.x)


def test_evento_antigo_do_proprio_leitor_some_para_quem_so_tem_fazenda(cenario, fabrica_pessoa, conceder_direto):
    curador_f1 = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    antigo = _antigo('fazenda_criada', curador_f1, cenario.x).pk
    assert antigo not in _ids(curador_f1, cenario.x)


def test_evento_antigo_de_autor_sem_nivel_em_empresa_inteira_fica_oculto(cenario, fabrica_pessoa, conceder_direto):
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    sem_nivel = fabrica_pessoa('Sem Nível')
    antigo = _antigo('fazenda_criada', sem_nivel, cenario.x).pk
    assert antigo not in _ids(_quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.x, 'Curador X'), cenario.x)
    assert antigo in _ids(admin, cenario.x)  # o Administrador vê o escopo inteiro


# --- Exclusões da auditoria: convite sem vínculo, recusa e consulta -----------------------------------------------

def _convite(cenario, admin, pessoa, cargo_base='curador'):
    return Convite.objects.create(
        pessoa=pessoa, convidado_por=admin, cargo=cenario.cargos_x[cargo_base], empresa=cenario.x, fazenda=cenario.f1,
        empresa_nome=cenario.x.nome, cargo_nome='Curador', expira_em=timezone.now() + timedelta(days=7),
    )


def test_convite_sem_vinculo_nao_aparece(cenario, fabrica_pessoa, conceder_direto):
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    convidada = fabrica_pessoa('Convidada')
    convite = _convite(cenario, admin, convidada)
    criado = auditar('convite_criado', admin, convite, cenario.x.pk, {'pessoa_id': convidada.pk}).pk
    assert criado not in _ids(admin, cenario.x)


def test_convite_aceito_aparece_porque_ja_ha_vinculo(cenario, fabrica_pessoa, conceder_direto):
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    convidada = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Convidada')  # já tem o acesso
    convite = _convite(cenario, admin, convidada)
    aceito = auditar('convite_aceito', convidada, convite, cenario.x.pk, {'pessoa_id': convidada.pk}).pk
    linha = next(linha for linha in _ler(admin, cenario.x) if linha['id'] == aceito)
    assert linha['acao'] == 'convite_aceito'


def test_recusa_e_consulta_de_auditoria_nunca_aparecem(cenario, fabrica_pessoa, conceder_direto):
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    convidada = fabrica_pessoa('Recusou')
    convite = _convite(cenario, admin, convidada)
    recusa = auditar('convite_recusado', convidada, convite, cenario.x.pk, {'pessoa_id': convidada.pk}).pk
    consulta = auditar('auditoria_consultada', admin, None, cenario.x.pk, {'pessoa_id': admin.pk}).pk
    ids = _ids(admin, cenario.x)
    assert recusa not in ids
    assert consulta not in ids


def test_lista_fechada_deixa_de_fora_as_acoes_de_seguranca_e_as_exclusoes():
    assert ACOES_DA_ATIVIDADE <= ACOES
    # 016 R16/R24: eventos de anexo, categoria e cota entram na atividade, com visibilidade própria (`_acesso_ao_anexo`).
    documentos = {
        'documento_enviado', 'documento_baixado', 'documento_arquivado', 'documento_validade_alterada',
        'documento_categoria_criada', 'documento_categoria_alterada', 'documento_categoria_arquivada',
        'documento_desarquivado', 'documento_categoria_desarquivada',
        'documento_eliminado', 'cota_armazenamento_alterada',
    }
    assert documentos <= ACOES_DA_ATIVIDADE
    excluidas = {'convite_recusado', 'auditoria_consultada', 'redefinicao_pedida', 'redefinicao_confirmada', 'conta_bloqueada',
                 'acesso_reutilizado'}
    # 017 R42 (decisão do mantenedor, 2026-12-08): os eventos do acervo entram na lista fechada, com a regra padrão.
    acervo = {
        'esquema_alterado', 'regra_alterada', 'validacao_executada', 'excecao_registrada', 'quadro_alterado',
        'certificacao_registrada', 'cruzamento_executado', 'atributo_proposto', 'atributo_validado', 'atributo_recusado',
        'lote_proposto', 'lote_decidido', 'mapeamento_salvo', 'restricao_alterada', 'rotulo_alterado',
        'data_referencia_alterada',
    }
    assert acervo <= ACOES_DA_ATIVIDADE
    # 015 R17/T3.5: os eventos de revisão entram na atividade, com a visibilidade de R9 (`ver_revisao_em_analise`, `_exige_analise`).
    revisao = {
        'revisao_aberta', 'revisao_alterada', 'revisao_item_retirado',
        'revisao_tornada_vigente', 'revisao_recusada', 'revisao_conferida',
    }
    assert revisao <= ACOES_DA_ATIVIDADE
    assert ACOES_DA_ATIVIDADE.isdisjoint(excluidas)
    assert ACOES - ACOES_DA_ATIVIDADE == excluidas


def test_acao_fora_da_lista_nao_aparece_mesmo_para_administrador(cenario, fabrica_pessoa, conceder_direto):
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    de_seguranca = auditar('conta_bloqueada', None, None, cenario.x.pk, {'segundos': 60}).pk
    assert de_seguranca not in _ids(admin, cenario.x)


# --- Nomes e saída: só dentro do escopo, sem CPF ---------------------------------------------------------------

def test_nome_de_fazenda_so_aparece_a_quem_ve_a_fazenda(cenario, fabrica_pessoa, conceder_direto, eventos):
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    alvo = fabrica_pessoa('Pessoa Alvo')
    pessoa_criada = auditar('pessoa_criada', admin, alvo, cenario.x.pk).pk
    assert {linha['id']: linha['alvo'] for linha in _ler(curador, cenario.x)}[eventos['f1']] == 'Fazenda: F1'
    linhas = {linha['id']: linha for linha in _ler(admin, cenario.x)}
    assert linhas[pessoa_criada]['alvo'] == 'Pessoa'  # o nome do alvo pessoa nunca sai
    assert 'Pessoa Alvo' not in str(linhas[pessoa_criada])


def test_saida_tem_so_as_chaves_da_tela_e_nunca_cpf(cenario, fabrica_pessoa, conceder_direto, eventos):
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    propria = auditar('fazenda_renomeada', curador, cenario.f1, cenario.x.pk).pk  # ação do próprio Curador: sempre visível a ele
    linhas = _ler(curador, cenario.x)
    assert propria in {linha['id'] for linha in linhas}  # sem isso, o teste de CPF passaria com a saída vazia
    # CPF de todos os autores dos eventos do cenário: o Curador e o Técnico X que fez os eventos de X.
    autores = EventoAuditoria.objects.filter(pk__in=[*eventos.values(), propria]).values_list('pessoa_id', flat=True)
    cpfs = {modulo_cpf.decifrar(p.cpf_cifrado) for p in Pessoa.objects.filter(pk__in=set(autores))}
    assert len(cpfs) == 2  # Curador e Técnico X: sem isso, a lista de CPF proibidos ficaria vazia por engano
    for linha in linhas:
        assert set(linha) == {'id', 'hora', 'acao', 'rotulo', 'resumo', 'quem', 'alvo'}
        for cpf in cpfs:
            assert cpf not in str(linha)
            assert cpf.replace('.', '').replace('-', '') not in str(linha)


# --- Limite e paginação ------------------------------------------------------------------------------------------

def test_limite_corta_pelos_mais_recentes(cenario, plataforma, eventos):
    assert [linha['id'] for linha in _ler(plataforma, cenario.x, limite=2)] == [eventos['f2'], eventos['g2']]


def test_lotes_pequenos_nao_perdem_nem_repetem_eventos(cenario, plataforma, eventos, monkeypatch):
    monkeypatch.setattr(atividade, 'TAMANHO_DO_LOTE', 2)  # força a leitura em vários lotes sobre os 5 de X
    ids = [linha['id'] for linha in _ler(plataforma, cenario.x, limite=50)]
    assert ids == sorted(ids, reverse=True)
    assert len(ids) == 5
    assert len(ids) == len(set(ids))


def test_ver_atividade_vale_em_fazenda_arquivada(cenario, fabrica_pessoa, conceder_direto):
    # ACOES_DE_LEITURA (pode.py): leitura continua em fazenda arquivada, como `exportar_dados` (R34).
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    Fazenda.objects.filter(pk=cenario.f1.pk).update(arquivada_em=timezone.now(), arquivada_por=curador, arquivamento=uuid4())
    esquecer(curador)
    with com_permissao(curador, 'ver_atividade'):
        assert pode(curador, 'ver_atividade', cenario.f1) is True


# --- O painel do Início só aparece com `ver_atividade` na empresa (012 Q8, T8.3) -----------------------------------------

def test_pode_ver_atividade_so_na_empresa_que_tem_a_permissao(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin de X para o painel')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    assert pode_ver_atividade(admin, cenario.x.pk) is True
    assert pode_ver_atividade(admin, cenario.y.pk) is False  # outra empresa: o painel some


@pytest.mark.parametrize('base', ['tecnico', 'usuario'])
def test_cargo_sem_ver_atividade_nao_pode_ver_o_painel(cenario, fabrica_pessoa, conceder_direto, base):
    pessoa = fabrica_pessoa('Sem ver atividade')
    conceder_direto(pessoa, cenario.cargos_x[base], cenario.x)
    assert pode_ver_atividade(pessoa, cenario.x.pk) is False


def test_pessoa_sem_concessao_nao_pode_ver_o_painel(cenario, fabrica_pessoa):
    assert pode_ver_atividade(fabrica_pessoa('Sem concessao'), cenario.x.pk) is False


def test_pode_ver_atividade_e_a_mesma_regra_que_a_leitura(cenario, fabrica_pessoa, conceder_direto):
    """Sem a permissão no lugar, a leitura devolve lista vazia; com ela, o painel aparece (a regra é uma só)."""
    tecnico = fabrica_pessoa('Tecnico sem o painel')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.x)
    assert pode_ver_atividade(tecnico, cenario.x.pk) is False
    with com_permissao(tecnico, 'ver_atividade'):
        assert atividade_visivel(tecnico, cenario.x.pk) == []


# --- revisão em análise na atividade (015 R9, R17; A39) ---------------------------------------------------------------

def _versao_em_revisao(cenario, enviou, estado):
    """Versão com item numa revisão do `estado`, que o teste pode virar vigente depois (um item, um estudo)."""
    sufixo = uuid4().hex
    tema = Tema.objects.create(empresa=cenario.x, nome=f'Tema {sufixo}')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome=f'Estudo {sufixo}')
    camada = Camada.objects.create(estudo=estudo, empresa=cenario.x, fazenda=cenario.f1, nome=f'Camada {sufixo}')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=cenario.x, fazenda=cenario.f1, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintetico', hash_original='a' * 64, caminho_original='x.bin', enviada_por=enviou, estudo=estudo,
    )
    revisao = RevisaoEstudo.objects.create(
        empresa=cenario.x, fazenda=cenario.f1, estudo=estudo, numero=1, estado=estado, criada_por=enviou, edicao=1,
    )
    ItemRevisao.objects.create(revisao=revisao, camada=camada, versao=versao, estudo=estudo, empresa=cenario.x, fazenda=cenario.f1)
    return versao, revisao


def test_evento_de_revisao_em_analise_so_para_quem_ve_a_analise(cenario, fabrica_pessoa, conceder_direto):
    """A39: `camada_publicada` e `revisao_aberta` de revisão em análise somem de quem não tem `ver_revisao_em_analise`;
    viram visíveis quando a revisão vira vigente. Administrador vê os dois o tempo todo."""
    tecnico = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.x, 'Técnico X')
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    sem_analise = fabrica_pessoa('Curador sem análise')
    base_curador = Cargo.objects.create(empresa=cenario.x, nome='Atividade sem análise', base='curador')
    for codigo in ('ver', 'ver_atividade'):
        CargoPermissao.objects.create(cargo=base_curador, permissao_id=codigo)
    conceder_direto(sem_analise, base_curador, cenario.f1)
    versao, revisao = _versao_em_revisao(cenario, tecnico, 'em_analise')
    evento_versao = auditar('camada_publicada', tecnico, versao, cenario.x.pk, {'nome_camada': 'Camada', 'versao': 1}).pk
    evento_revisao = auditar('revisao_aberta', tecnico, revisao, cenario.x.pk, {'estudo_id': revisao.estudo_id}).pk
    assert {evento_versao, evento_revisao} <= _ids(admin, cenario.x)
    ids = _ids(sem_analise, cenario.x)
    assert evento_versao not in ids  # negativo: versão só em análise não aparece sem a ação
    assert evento_revisao not in ids  # negativo: revisão em análise não aparece sem a ação
    RevisaoEstudo.objects.filter(pk=revisao.pk).update(
        estado='vigente', decidida_por=tecnico, decidida_em=timezone.now(), justificativa='Aprovação sintética',
        resumo_mudanca='Resumo sintético',
    )
    ids = _ids(sem_analise, cenario.x)
    assert evento_versao in ids  # a versão virou vigente: consultável por `ver`
    assert evento_revisao in ids  # a revisão virou vigente: o evento segue a regra de `ver`


# --- Eventos de anexo, categoria e cota (016 R16, R24): visibilidade própria e sem nome/URL/hash --------------------------


class _Falso:
    """Objeto com `pk`/`fazenda_id` e o nome de classe que `auditar` e `_lugar_do_alvo` leem (`Documento`, `CotaArmazenamento`)."""

    def __init__(self, pk, fazenda_id=None):
        self.pk = pk
        self.fazenda_id = fazenda_id


def _falso(nome, pk, fazenda_id=None):
    return type(nome, (_Falso,), {})(pk, fazenda_id)


def _documento(cenario, autor, *, estudo=None, revisao=None):
    """`Documento` real (a visibilidade do evento consulta a revisão do documento; alvo falso não teria linha)."""
    from catalogo.models import CategoriaDocumento, Documento
    from permissao.models import CategoriaDado

    marca = uuid4()
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome=f'Laudo {marca}', validade_usual_dias=None)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome=f'Dado {marca}')
    return Documento.objects.create(
        empresa=cenario.x, fazenda=cenario.f1, estudo=estudo, revisao=revisao, categoria_documento=categoria,
        categoria_dado=dado, estado='ativo', tamanho_bytes=60, nome_exibicao='Laudo', extensao='pdf',
        mime='application/pdf', sha256='a' * 64, cloud_public_id=f'anexos/{marca}', cloud_resource_type='image',
        cloud_type='authenticated', cloud_format='pdf', criado_por=autor,
    )


def test_baixa_de_documento_aparece_so_para_quem_le_a_fazenda_do_documento(cenario, fabrica_pessoa, conceder_direto):
    from comum.auditoria import auditar

    tecnico = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.f1, 'Técnico F1')
    documento = _documento(cenario, tecnico)
    evento = auditar('documento_baixado', tecnico, documento, cenario.x.pk,
                     {'documento_id': documento.pk, 'tamanho_bytes': 60}).pk
    curador_f1 = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    curador_f2 = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f2, 'Curador F2')
    usuario = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['usuario'], cenario.f1, 'Usuário F1')
    assert evento in _ids(curador_f1, cenario.x)
    assert evento not in _ids(curador_f2, cenario.x)  # fazenda irmã: sem leitura do documento, sem evento
    assert evento not in _ids(usuario, cenario.x)  # sem `ver_atividade`: o painel nem lista


def test_evento_de_cota_so_para_o_administrador_da_empresa_inteira(cenario, fabrica_pessoa, conceder_direto):
    from comum.auditoria import auditar

    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    evento = auditar('cota_armazenamento_alterada', admin, _falso('CotaArmazenamento', 9, cenario.f1.pk), cenario.x.pk,
                     {'fazenda_id': cenario.f1.pk, 'cota_anterior_bytes': None, 'cota_nova_bytes': 500}).pk
    admin_f1 = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.f1, 'Admin só F1')
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.x, 'Curador X')
    assert evento in _ids(admin, cenario.x)
    assert evento not in _ids(curador, cenario.x)  # cota não é do Curador (R24)
    assert evento not in _ids(admin_f1, cenario.x)  # o Administrador só de fazenda não ajusta cota, nem a vê


def test_evento_de_categoria_aparece_ao_administrador_e_nao_ao_tecnico(cenario, fabrica_pessoa, conceder_direto):
    from comum.auditoria import auditar

    # Técnico com `ver_atividade` e autor do próprio evento: sem esse ajuste, o negativo seria só a falta de
    # `ver_atividade` (ou a regra de nível), e não o portão de categoria (`gerenciar_categoria_documento`).
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Técnico com painel', base='tecnico', de_base=False)
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=cargo, permissao_id=c) for c in ('ver', 'ver_atividade'))
    tecnico = _quem(fabrica_pessoa, conceder_direto, cargo, cenario.x, 'Técnico com painel')
    evento = auditar('documento_categoria_criada', tecnico, _falso('CategoriaDocumento', 4), cenario.x.pk,
                     {'categoria_documento_id': 4}).pk
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin X')
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.x, 'Curador X')
    assert evento in _ids(admin, cenario.x)
    assert evento in _ids(curador, cenario.x)  # o Curador tem `gerenciar_categoria_documento`
    assert evento not in _ids(tecnico, cenario.x)  # com `ver_atividade` e sendo o autor, só o portão de categoria barra


def test_anexo_e_categoria_avaliam_as_acoes_em_todos_os_vinculos(cenario, fabrica_pessoa, conceder_direto):
    """016 R16/R24: `baixar_documento` e `gerenciar_categoria_documento` valem em qualquer vínculo da pessoa, sem exigir
    que seja o mesmo vínculo de `ver_atividade`; o escopo e o nível de leitura seguem os vínculos de `ver_atividade`."""
    from comum.auditoria import auditar

    def cargo(nome, *codigos):
        novo = Cargo.objects.create(empresa=cenario.x, nome=nome, base='curador', de_base=False)
        CargoPermissao.objects.bulk_create(CargoPermissao(cargo=novo, permissao_id=codigo) for codigo in codigos)
        return novo

    autor = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.x, 'Técnico autor')
    leitor = fabrica_pessoa('Leitor com vínculos distintos')
    conceder_direto(leitor, cargo('Só painel', 'ver', 'ver_atividade'), cenario.x)
    conceder_direto(leitor, cargo('Só documento', 'ver', 'baixar_documento'), cenario.f1)
    conceder_direto(leitor, cargo('Só categoria', 'ver', 'gerenciar_categoria_documento'), cenario.x)
    documento = _documento(cenario, autor)
    de_documento = auditar('documento_baixado', autor, documento, cenario.x.pk,
                           {'documento_id': documento.pk, 'tamanho_bytes': 60}).pk
    de_categoria = auditar('documento_categoria_criada', autor, _falso('CategoriaDocumento', 4), cenario.x.pk,
                           {'categoria_documento_id': 4}).pk
    ids = _ids(leitor, cenario.x)
    assert de_documento in ids
    assert de_categoria in ids


def test_desarquivamento_de_anexo_e_categoria_segue_a_visibilidade_do_arquivamento(cenario, fabrica_pessoa, conceder_direto):
    """016 achado 3: `documento_desarquivado` e `documento_categoria_desarquivada` estão nas listas de visibilidade. O
    leitor com `ver_atividade` no lugar e sem `baixar_documento` (ou `gerenciar_categoria_documento`) não vê o evento;
    com a permissão, vê."""
    from comum.auditoria import auditar

    def cargo(nome, *codigos):
        novo = Cargo.objects.create(empresa=cenario.x, nome=nome, base='curador', de_base=False)
        CargoPermissao.objects.bulk_create(CargoPermissao(cargo=novo, permissao_id=codigo) for codigo in codigos)
        return novo

    # Autor com vínculo na empresa inteira: o nível dele precisa cobrir o lugar do evento de categoria (a empresa).
    tecnico = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.x, 'Técnico X')
    documento = _documento(cenario, tecnico)
    de_documento = auditar('documento_desarquivado', tecnico, documento, cenario.x.pk,
                           {'documento_id': documento.pk, 'categoria_documento_id': 4}).pk
    de_categoria = auditar('documento_categoria_desarquivada', tecnico, _falso('CategoriaDocumento', 4), cenario.x.pk,
                           {'categoria_documento_id': 4}).pk
    # `ver_atividade` cobre a F1 e a X, com nível acima do autor (técnico), para que só a regra de anexo decida. A regra é
    # um filtro sobre o painel: sem `baixar_documento` (ou `gerenciar_categoria_documento`), o evento some. Se a lista deixar
    # de ter o evento, o painel geral o mostra e o negativo falha.
    sem_permissao = fabrica_pessoa('Painel sem anexo')
    conceder_direto(sem_permissao, cargo('Painel', 'ver', 'ver_atividade'), cenario.x)
    com_documento = fabrica_pessoa('Painel com baixar')
    conceder_direto(com_documento, cargo('Painel e baixar', 'ver', 'ver_atividade', 'baixar_documento'), cenario.f1)
    com_categoria = fabrica_pessoa('Painel com categoria')
    conceder_direto(com_categoria, cargo('Painel e categoria', 'ver', 'ver_atividade', 'gerenciar_categoria_documento'),
                    cenario.x)
    assert de_documento in _ids(com_documento, cenario.x)
    assert de_categoria in _ids(com_categoria, cenario.x)
    assert de_documento not in _ids(sem_permissao, cenario.x)
    assert de_categoria not in _ids(sem_permissao, cenario.x)


def test_linha_da_atividade_nao_leva_nome_url_nem_hash(cenario, fabrica_pessoa, conceder_direto):
    from comum.auditoria import auditar

    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1')
    tecnico = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.f1, 'Técnico F1')
    documento = _documento(cenario, tecnico)
    auditar('documento_enviado', tecnico, documento, cenario.x.pk, {
        'documento_id': documento.pk, 'tamanho_bytes': 60, 'nome_exibicao': 'laudo-sintetico.pdf',
        'cloud_public_id': 'anexos/x', 'url': 'https://exemplo.invalido/assinada', 'sha256': 'a' * 64,
    })
    linhas = [linha for linha in _ler(curador, cenario.x) if linha['acao'] == 'documento_enviado']
    assert len(linhas) == 1
    texto = repr(linhas[0])
    assert 'laudo-sintetico' not in texto
    assert 'anexos/x' not in texto
    assert 'exemplo.invalido' not in texto
    assert 'a' * 64 not in texto
    assert linhas[0]['alvo'] == 'Documento'  # sem nome de alvo: a classe não tem nome para mostrar


def test_documento_de_revisao_em_analise_segue_a_visibilidade_da_revisao(cenario, fabrica_pessoa, conceder_direto):
    """016 R8/R16: o evento de documento de revisão em análise some para quem não tem `ver_revisao_em_analise`,
    pela mesma regra de leitura (`catalogo/alcance`), em lote."""
    from catalogo.testes.suporte_area import revisao as criar_revisao
    from comum.auditoria import auditar
    from permissao.models import Cargo, CargoPermissao

    autor = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.x, 'Técnico autor')
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')
    revisao_em_analise = criar_revisao(estudo, autor, estado='em_analise')
    documento = _documento(cenario, autor, estudo=estudo, revisao=revisao_em_analise)
    evento = auditar('documento_baixado', autor, documento, cenario.x.pk,
                     {'documento_id': documento.pk, 'tamanho_bytes': 60}).pk
    com_analise = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador com análise')
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Curador sem análise', base='curador', de_base=False)
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=cargo, permissao_id=c) for c in ('ver', 'baixar_documento', 'ver_atividade'))
    sem_analise = _quem(fabrica_pessoa, conceder_direto, cargo, cenario.f1, 'Curador sem análise')
    assert evento in _ids(com_analise, cenario.x)
    assert evento not in _ids(sem_analise, cenario.x)  # sem `ver_revisao_em_analise`, a revisão em análise some


def test_eventos_de_anexo_nao_vazam_para_leitor_de_outra_empresa(cenario, fabrica_pessoa, conceder_direto):
    from comum.auditoria import auditar

    autor = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador autor X')
    documento = _documento(cenario, autor)
    eventos = {
        auditar('documento_baixado', autor, documento, cenario.x.pk,
                {'documento_id': documento.pk, 'tamanho_bytes': 60}).pk,
        auditar('documento_categoria_criada', autor, _falso('CategoriaDocumento', 2), cenario.x.pk,
                {'categoria_documento_id': 2}).pk,
        auditar('cota_armazenamento_alterada', autor, _falso('CotaArmazenamento', 3, cenario.f1.pk), cenario.x.pk,
                {'fazenda_id': cenario.f1.pk, 'cota_anterior_bytes': None, 'cota_nova_bytes': 5}).pk,
    }
    admin_y = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_y['administrador'], cenario.y, 'Admin Y')
    assert not (eventos & _ids(admin_y, cenario.y))  # lendo a própria empresa, nada da X
    assert not (eventos & _ids(admin_y, cenario.x))  # nem pedindo a empresa X por parâmetro


def test_evento_de_categoria_de_dado_so_aparece_a_quem_gere_categoria_de_dado(cenario, fabrica_pessoa, conceder_direto):
    # 016 R34: a visibilidade segue `gerenciar_categoria_dado`, não `gerenciar_categoria_documento` (o Curador tem só esta).
    # O autor é de nível baixo (Usuário), para que só a guarda da ação decida: sem ela, Curador e Técnico veriam o evento.
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin dado')
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.x, 'Curador dado')
    cargo_tecnico_com_atividade = Cargo.objects.create(empresa=cenario.x, nome='Técnico com atividade', base='tecnico', de_base=False)
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo_tecnico_com_atividade, permissao_id=c) for c in ('ver', 'ver_atividade'))
    tecnico = _quem(fabrica_pessoa, conceder_direto, cargo_tecnico_com_atividade, cenario.x, 'Técnico com atividade')
    autor = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['usuario'], cenario.x, 'Usuário autor dado')
    evento = auditar('categoria_dado_criada', autor, None, cenario.x.pk, {'categoria_dado_id': 1}).pk
    assert evento in _ids(admin, cenario.x)
    assert evento not in _ids(curador, cenario.x)
    assert evento not in _ids(tecnico, cenario.x)


def test_evento_de_categoria_de_dado_nao_sai_a_quem_so_gere_em_fazenda(cenario, fabrica_pessoa, conceder_direto):
    # D180 e 016 R34: o serviço exige concessão da empresa inteira. A atividade usa a mesma regra, não uma versão sua:
    # quem só gere categoria numa fazenda não vê o evento de categoria da empresa, mesmo com `ver_atividade` na empresa.
    dupla = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.x, 'Curador com fazenda')
    conceder_direto(dupla, cenario.cargos_x['administrador'], cenario.f1)
    evento = auditar('categoria_dado_criada', dupla, None, cenario.x.pk, {'categoria_dado_id': 1}).pk
    assert evento not in _ids(dupla, cenario.x)


def test_evento_de_categoria_de_dado_mostra_o_nome_da_categoria(cenario, fabrica_pessoa, conceder_direto):
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin nome')
    solo = CategoriaDado.objects.create(empresa=cenario.x, nome='Solo')
    evento = auditar('categoria_dado_criada', admin, solo, cenario.x.pk, {'categoria_dado_id': solo.pk}).pk
    linha = next(item for item in _ler(admin, cenario.x) if item['id'] == evento)
    assert linha['alvo'] == 'Categoria de dado: Solo'


def test_evento_de_categoria_de_documento_mostra_o_nome_da_categoria(cenario, fabrica_pessoa, conceder_direto):
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin categoria')
    laudo = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=None)
    evento = auditar('documento_categoria_criada', admin, laudo, cenario.x.pk, {'categoria_documento_id': laudo.pk}).pk
    linha = next(item for item in _ler(admin, cenario.x) if item['id'] == evento)
    assert linha['alvo'] == 'Categoria de documento: Laudo'


# 017 R42 (decisão do mantenedor, 2026-12-08): eventos do acervo na atividade pela regra padrão, sem valor restrito. Dado sintético.

def test_evento_do_acervo_aparece_a_quem_ve_o_lugar_e_ao_administrador(cenario, fabrica_pessoa, conceder_direto):
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1 acervo')
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin acervo')
    evento = auditar('atributo_validado', curador, cenario.f1, cenario.x.pk, {'feicao_id': 7, 'atributo_id': 3, 'versao': 2})
    assert evento.pk in _ids(curador, cenario.x)  # a própria ação
    assert evento.pk in _ids(admin, cenario.x)  # o Administrador vê todo o escopo


def test_evento_do_acervo_de_autor_de_nivel_acima_nao_aparece_ao_de_nivel_menor(cenario, fabrica_pessoa, conceder_direto):
    # Negativo: a regra padrão compara níveis; o Administrador (autor) fica acima do Curador (leitor) no mesmo lugar.
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.f1, 'Admin F1 acervo')
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1 leitor acervo')
    evento = auditar('atributo_recusado', admin, cenario.f1, cenario.x.pk, {'feicao_id': 7, 'atributo_id': 3, 'versao': 2})
    assert evento.pk not in _ids(curador, cenario.x)


def test_evento_do_acervo_de_outra_fazenda_nao_aparece(cenario, fabrica_pessoa, conceder_direto):
    # Negativo de escopo: o Administrador só da F2 não vê o evento de atributo da F1.
    admin_f2 = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.f2, 'Admin F2 acervo')
    evento = auditar('lote_decidido', None, cenario.f1, cenario.x.pk, {'lote_id': 9, 'contagem': 4})
    assert evento.pk not in _ids(admin_f2, cenario.x)


def test_valor_restrito_nao_sai_na_linha_da_atividade(cenario, fabrica_pessoa, conceder_direto):
    # Caminho infeliz: o chamador passa um valor; o detalhe descarta a chave (CAMPOS_PERMITIDOS) e a linha não o traz.
    curador = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['curador'], cenario.f1, 'Curador F1 valor acervo')
    evento = auditar('atributo_validado', curador, cenario.f1, cenario.x.pk,
                     {'feicao_id': 7, 'atributo_id': 3, 'versao': 2, 'valor': 'titular sintetico R$ 10'})
    linha = next(linha for linha in _ler(curador, cenario.x) if linha['id'] == evento.pk)
    assert 'titular sintetico' not in str(linha)
    assert 'R$ 10' not in str(linha)


def test_evento_do_acervo_aparece_ao_administrador_e_nao_ao_tecnico_sem_ver_atividade(cenario, fabrica_pessoa, conceder_direto):
    # 012 R28 (decisão do mantenedor, 2026-12-10): o evento do acervo entra na lista. Positivo: quem tem `ver_atividade` no
    # lugar vê. Negativo: técnico sem `ver_atividade` não vê, mesmo no lugar da fazenda do evento.
    admin = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x, 'Admin acervo lista')
    tecnico = _quem(fabrica_pessoa, conceder_direto, cenario.cargos_x['tecnico'], cenario.f1, 'Técnico acervo lista')
    evento = auditar('esquema_alterado', admin, cenario.f1, cenario.x.pk, {'esquema_id': 1, 'versao': 1, 'contagem': 3})
    assert evento.pk in _ids(admin, cenario.x)
    assert evento.pk not in _ids(tecnico, cenario.x)
