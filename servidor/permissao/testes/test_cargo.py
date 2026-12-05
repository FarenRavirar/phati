"""`gerenciar_cargo` (R8, R10, R16; T5.5b item 1): nível, escopo, permissões delegáveis e evento `cargo_alterado`."""

import pytest
from django.core.exceptions import PermissionDenied, ValidationError

from comum.models import EventoAuditoria
from permissao.cargo import gerenciar_cargo
from permissao.models import Cargo
from permissao.testes.suporte import recarregar_catalogo


@pytest.fixture(autouse=True)
def catalogo(db):
    recarregar_catalogo()


def _com(fabrica_pessoa, conceder_direto, cargo, escopo, nome='Pessoa'):
    pessoa = fabrica_pessoa(nome)
    conceder_direto(pessoa, cargo, escopo)
    return pessoa


def _codigos(cargo):
    return set(cargo.permissoes.values_list('pk', flat=True))


def test_administrador_cria_cargo_e_o_evento_guarda_o_conjunto(cenario, fabrica_pessoa, conceder_direto):
    admin = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    cargo = gerenciar_cargo(admin, cenario.x, 'Campo', ['ver', 'criar_registro_campo'], base='tecnico')
    assert (cargo.empresa_id, cargo.base, _codigos(cargo)) == (cenario.x.pk, 'tecnico', {'ver', 'criar_registro_campo'})
    evento = EventoAuditoria.objects.get(acao='cargo_alterado')
    assert (evento.pessoa_id, evento.alvo_id, evento.empresa_id) == (admin.pk, cargo.pk, cenario.x.pk)
    assert evento.detalhes['permissoes'] == ['criar_registro_campo', 'ver']


def test_altera_nome_e_troca_o_conjunto_inteiro(cenario, fabrica_pessoa, conceder_direto):
    admin = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    cargo = gerenciar_cargo(admin, cenario.x, 'Campo', ['ver', 'baixar_documento'], base='usuario')
    gerenciar_cargo(admin, cenario.x, 'Campo 2', ['ver'], cargo=cargo, versao=cargo.versao)
    cargo.refresh_from_db()
    assert (cargo.nome, cargo.base, _codigos(cargo)) == ('Campo 2', 'usuario', {'ver'})
    assert EventoAuditoria.objects.filter(acao='cargo_alterado').count() == 2


@pytest.mark.parametrize('base', ['curador', 'tecnico', 'usuario'])
def test_cargo_sem_gerenciar_cargo_ou_so_com_fazenda_e_negado(cenario, fabrica_pessoa, conceder_direto, base):
    pessoa = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x[base], cenario.x)
    with pytest.raises(PermissionDenied):
        gerenciar_cargo(pessoa, cenario.x, 'Intruso', ['ver'], base='usuario')
    assert not Cargo.objects.filter(nome='Intruso').exists()
    assert not EventoAuditoria.objects.filter(acao='cargo_alterado').exists()


def test_administrador_de_x_nao_gerencia_cargo_da_empresa_y(cenario, fabrica_pessoa, conceder_direto):
    admin = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    with pytest.raises(PermissionDenied):
        gerenciar_cargo(admin, cenario.y, 'Invasor', ['ver'], base='usuario')
    with pytest.raises(PermissionDenied):
        gerenciar_cargo(admin, cenario.x, 'Roubo', ['ver'], cargo=cenario.cargos_y['usuario'], versao=1)
    assert not Cargo.objects.filter(nome__in=['Invasor', 'Roubo']).exists()


def test_cargo_personalizado_gerencia_so_abaixo_e_so_o_que_tem(cenario, fabrica_pessoa, conceder_direto):
    admin = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    gestor = gerenciar_cargo(admin, cenario.x, 'Gestor', ['ver', 'gerenciar_cargo', 'baixar_documento'], base='curador')
    pessoa = _com(fabrica_pessoa, conceder_direto, gestor, cenario.x, 'Gestora')
    gerenciar_cargo(pessoa, cenario.x, 'Leitor', ['ver'], base='usuario')
    for base, codigos in (('curador', ['ver']), ('administrador', ['ver']), ('usuario', ['ver', 'revogar_acesso'])):
        with pytest.raises(PermissionDenied):
            gerenciar_cargo(pessoa, cenario.x, 'Alto', codigos, base=base)
    assert not Cargo.objects.filter(nome='Alto').exists()


def test_acao_de_revisao_inclui_ver_revisao_em_analise_no_cargo(cenario, fabrica_pessoa, conceder_direto):
    # A37/R18: cargo salvo com uma das três ações de revisão ganha `ver_revisao_em_analise` junto.
    admin = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    cargo = gerenciar_cargo(admin, cenario.x, 'Publica', ['ver', 'publicar_camada'], base='tecnico')
    assert _codigos(cargo) == {'ver', 'publicar_camada', 'ver_revisao_em_analise'}


@pytest.mark.parametrize('acao', ['publicar_camada', 'conferir_revisao_enviada', 'tornar_revisao_vigente'])
def test_cada_acao_de_revisao_do_cargo_traz_ver_revisao_em_analise(cenario, fabrica_pessoa, conceder_direto, acao):
    # A37/R18 (E17): a lista CARGO_COM_REVISAO é o ponto único; cada uma das três ações dispara a inclusão.
    admin = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    cargo = gerenciar_cargo(admin, cenario.x, 'Revisa', ['ver', acao], base='tecnico')
    assert 'ver_revisao_em_analise' in _codigos(cargo)


def test_cargo_sem_acao_de_revisao_nao_ganha_ver_revisao_em_analise(cenario, fabrica_pessoa, conceder_direto):
    # Negativo: a inclusão não é automática para qualquer cargo; só as ações de revisão a disparam.
    admin = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    cargo = gerenciar_cargo(admin, cenario.x, 'Campo', ['ver', 'baixar_documento'], base='tecnico')
    assert _codigos(cargo) == {'ver', 'baixar_documento'}


def test_gerenciador_sem_ver_revisao_nao_salva_cargo_com_acao_de_revisao(cenario, fabrica_pessoa, conceder_direto):
    # A37: a inclusão automática não pode virar escalada; quem salva precisa ter a ação nova.
    from permissao.models import CargoPermissao
    admin = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    gestor = gerenciar_cargo(admin, cenario.x, 'Gestor', ['ver', 'gerenciar_cargo', 'publicar_camada'], base='curador')
    CargoPermissao.objects.filter(cargo=gestor, permissao_id='ver_revisao_em_analise').delete()
    pessoa = _com(fabrica_pessoa, conceder_direto, gestor, cenario.x, 'Gestora')
    with pytest.raises(PermissionDenied):
        gerenciar_cargo(pessoa, cenario.x, 'Alto', ['ver', 'publicar_camada'], base='tecnico')
    assert not Cargo.objects.filter(nome='Alto').exists()


def test_acao_nao_delegavel_so_o_administrador_concede(cenario, fabrica_pessoa, conceder_direto):
    admin = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    gestor = gerenciar_cargo(admin, cenario.x, 'Gestor', ['ver', 'gerenciar_cargo', 'aprovar_geometria'], base='curador')
    pessoa = _com(fabrica_pessoa, conceder_direto, gestor, cenario.x, 'Gestora')
    with pytest.raises(PermissionDenied):
        gerenciar_cargo(pessoa, cenario.x, 'Cartografia', ['aprovar_geometria'], base='tecnico')
    assert gerenciar_cargo(admin, cenario.x, 'Cartografia', ['aprovar_geometria'], base='tecnico').pk


def test_cargo_administrador_e_fixo_e_so_o_administrador_concede_ver_auditoria(cenario, fabrica_pessoa, conceder_direto):
    """005 Riscos: o cargo Administrador não se edita (a empresa não fica sem leitor); só o Administrador dá `ver_auditoria`."""
    from permissao.auditoria_leitura import consultar
    from permissao.pode import com_permissao, esquecer

    admin = _com(fabrica_pessoa, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    administrador = cenario.cargos_x['administrador']
    with pytest.raises(ValidationError):
        gerenciar_cargo(admin, cenario.x, 'Administrador', ['ver'], cargo=administrador, versao=administrador.versao)
    assert 'ver_auditoria' in _codigos(administrador)
    gestor = gerenciar_cargo(admin, cenario.x, 'Gestor', ['ver', 'gerenciar_cargo'], base='curador')
    pessoa = _com(fabrica_pessoa, conceder_direto, gestor, cenario.x, 'Gestora')
    with pytest.raises(PermissionDenied):
        gerenciar_cargo(pessoa, cenario.x, 'Leitores', ['ver_auditoria'], base='tecnico')
    assert not Cargo.objects.filter(nome='Leitores').exists()
    leitores = gerenciar_cargo(admin, cenario.x, 'Leitores', ['ver_auditoria'], base='tecnico')  # concessão consciente do Administrador
    leitora = _com(fabrica_pessoa, conceder_direto, leitores, cenario.x, 'Leitora')
    esquecer(leitora)
    with com_permissao(leitora, 'ver_auditoria'):
        assert consultar(leitora)[1] is False


@pytest.mark.parametrize(
    ('codigos', 'nome', 'base', 'codigo'),
    [
        (['criar_empresa'], 'A', 'usuario', 'permissao_invalida'),
        (['inexistente'], 'A', 'usuario', 'permissao_invalida'),
        (['ver'], '  ', 'usuario', 'nome_invalido'),
        (['ver'], 'A', 'rei', 'base_invalida'),
    ],
)
def test_entrada_invalida_nao_grava_nada(cenario, plataforma, codigos, nome, base, codigo):
    with pytest.raises(ValidationError) as erro:
        gerenciar_cargo(plataforma, cenario.x, nome, codigos, base=base)
    assert erro.value.code == codigo
    assert not EventoAuditoria.objects.filter(acao='cargo_alterado').exists()


def test_pessoa_anonima_nao_gerencia(cenario):
    from django.contrib.auth.models import AnonymousUser

    anonima = AnonymousUser()
    with pytest.raises(PermissionDenied):
        gerenciar_cargo(anonima, cenario.x, 'A', ['ver'], base='usuario')


def test_renomear_para_nome_de_outro_cargo_da_empresa_e_recusado_sem_erro_de_banco(cenario, plataforma):
    leitor = gerenciar_cargo(plataforma, cenario.x, 'Leitor', ['ver'], base='usuario')
    with pytest.raises(ValidationError) as erro:
        gerenciar_cargo(plataforma, cenario.x, 'Usuário', ['ver'], cargo=leitor, versao=leitor.versao)
    assert erro.value.code == 'nome_duplicado'
    leitor.refresh_from_db()
    assert leitor.nome == 'Leitor'


def test_criar_cargo_com_nome_repetido_e_recusado(cenario, plataforma):
    with pytest.raises(ValidationError) as erro:
        gerenciar_cargo(plataforma, cenario.x, 'Usuário', ['ver'], base='usuario')
    assert erro.value.code == 'nome_duplicado'


def test_corrida_de_nome_repetido_vira_erro_de_regra_ao_renomear(cenario, plataforma, monkeypatch):
    leitor = gerenciar_cargo(plataforma, cenario.x, 'Leitor', ['ver'], base='usuario')
    # A pré-checagem não enxerga a corrida (outro pedido gravou o nome depois dela): aqui ela passa em branco.
    monkeypatch.setattr(Cargo.objects, 'filter', lambda *args, **kwargs: Cargo.objects.none())
    with pytest.raises(ValidationError) as erro:
        gerenciar_cargo(plataforma, cenario.x, 'Usuário', ['ver'], cargo=leitor, versao=leitor.versao)
    assert erro.value.code == 'nome_duplicado'


def test_corrida_de_nome_repetido_vira_erro_de_regra_ao_criar(cenario, plataforma, monkeypatch):
    monkeypatch.setattr(Cargo.objects, 'filter', lambda *args, **kwargs: Cargo.objects.none())
    with pytest.raises(ValidationError) as erro:
        gerenciar_cargo(plataforma, cenario.x, 'Usuário', ['ver'], base='usuario')
    assert erro.value.code == 'nome_duplicado'
    assert Cargo.objects.get_queryset().filter(empresa=cenario.x, nome='Usuário').count() == 1


def test_edicao_com_versao_velha_e_recusada_e_nao_sobrescreve(cenario, plataforma):
    cargo = gerenciar_cargo(plataforma, cenario.x, 'Campo', ['ver', 'baixar_documento'], base='usuario')
    lida_pelos_dois = cargo.versao
    gerenciar_cargo(plataforma, cenario.x, 'Campo', ['ver'], cargo=cargo, versao=lida_pelos_dois)
    with pytest.raises(ValidationError) as erro:
        gerenciar_cargo(plataforma, cenario.x, 'Campo velho', ['ver', 'baixar_documento'], cargo=cargo, versao=lida_pelos_dois)
    assert erro.value.code == 'cargo_alterado_por_outra_pessoa'
    cargo.refresh_from_db()
    assert (cargo.nome, _codigos(cargo)) == ('Campo', {'ver'})


def test_cada_edicao_soma_um_a_versao(cenario, plataforma):
    cargo = gerenciar_cargo(plataforma, cenario.x, 'Campo', ['ver'], base='usuario')
    inicial = cargo.versao
    for passo in (1, 2):
        gerenciar_cargo(plataforma, cenario.x, 'Campo', ['ver'], cargo=cargo, versao=cargo.versao)
        cargo.refresh_from_db()
        assert cargo.versao == inicial + passo


def test_edicao_sem_versao_falha_fechada(cenario, plataforma):
    cargo = gerenciar_cargo(plataforma, cenario.x, 'Campo', ['ver'], base='usuario')
    with pytest.raises(ValidationError) as erro:
        gerenciar_cargo(plataforma, cenario.x, 'Campo 2', ['ver'], cargo=cargo)
    assert erro.value.code == 'cargo_alterado_por_outra_pessoa'
    cargo.refresh_from_db()
    assert cargo.nome == 'Campo'


def test_conflito_de_versao_nao_audita_nada(cenario, plataforma):
    cargo = gerenciar_cargo(plataforma, cenario.x, 'Campo', ['ver'], base='usuario')
    antes = EventoAuditoria.objects.filter(acao='cargo_alterado').count()
    with pytest.raises(ValidationError):
        gerenciar_cargo(plataforma, cenario.x, 'Campo 2', ['ver'], cargo=cargo, versao=cargo.versao + 5)
    assert EventoAuditoria.objects.filter(acao='cargo_alterado').count() == antes


def test_empresa_arquivada_nao_aceita_cargo_novo_nem_alterado_nem_da_plataforma(cenario, fabrica_pessoa, conceder_direto, plataforma):
    from territorio.cadastro import arquivar
    from permissao.pode import permissoes_efetivas

    admin = fabrica_pessoa('Admin da X')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    arquivar(plataforma, cenario.x)
    for quem in (admin, plataforma):
        with pytest.raises(PermissionDenied):
            gerenciar_cargo(quem, cenario.x, 'Tarde', ['ver'], base='usuario')
    assert not Cargo.objects.filter(nome='Tarde').exists()
    assert 'gerenciar_cargo' not in permissoes_efetivas(admin, cenario.x)


def test_cargo_de_nivel_administrador_nao_se_edita_mesmo_pela_plataforma(cenario, plataforma):
    """Opção C do mantenedor (2026-11-02): o Administrador acompanha o catálogo e é quem impede a empresa de ficar sem gestão."""
    administrador = cenario.cargos_x['administrador']
    antes = _codigos(administrador)
    with pytest.raises(ValidationError) as erro:
        gerenciar_cargo(plataforma, cenario.x, 'Rebaixado', ['ver'], cargo=administrador, versao=administrador.versao)
    assert erro.value.code == 'cargo_fixo'
    administrador.refresh_from_db()
    assert (administrador.nome, administrador.versao, _codigos(administrador)) == ('Administrador', 1, antes)


def test_cargo_de_nivel_administrador_nao_se_cria_aqui(cenario, plataforma):
    """Ele nasce com a empresa; um novo nasceria impossível de completar, porque também não se edita (Qodo, PR #32)."""
    antes = Cargo.objects.count()
    with pytest.raises(ValidationError) as erro:
        gerenciar_cargo(plataforma, cenario.x, 'Direção', ['ver'], base='administrador')
    assert erro.value.code == 'cargo_fixo'
    assert Cargo.objects.count() == antes
