"""Painel (T5.2): quem entra, a sessão do R15, a RLS por requisição e o que o admin do Django não pode fazer."""

import pytest
from django.test import Client

from identidade import cpf as modulo_cpf
from identidade import senha


def _com(fabrica_pessoa, conceder_direto, cargo, escopo, nome='Pessoa'):
    pessoa = fabrica_pessoa(nome)
    conceder_direto(pessoa, cargo, escopo)
    return pessoa


def test_anonimo_vai_para_a_entrada_e_a_tela_de_entrada_abre(db):
    cliente = Client()
    assert cliente.get('/painel/').status_code == 302
    assert cliente.get('/painel/territorio/fazenda/').status_code == 302
    tela = cliente.get('/painel/login/')
    assert (tela.status_code, 'CPF' in tela.content.decode()) == (200, True)


def test_administrador_da_plataforma_entra_pelo_cpf_e_abre_o_painel(plataforma, entrar_no_painel):
    cliente = entrar_no_painel(plataforma)
    pagina = cliente.get('/painel/')
    assert pagina.status_code == 200
    assert plataforma.cpf_busca not in pagina.content.decode()  # o nome aparece no cabeçalho, nunca o índice cego do CPF
    assert {'entrada_em', 'ultima_atividade'} <= set(cliente.session.keys())


@pytest.mark.parametrize('base', ['administrador', 'curador', 'tecnico', 'usuario'])
def test_quem_nao_e_da_plataforma_nao_abre_nenhuma_tela(cenario, fabrica_pessoa, conceder_direto, entrar_no_painel, base):
    # R21: Administrador de empresa e Curador também ficam de fora; as telas do Phati cobrem o que faziam aqui.
    cliente = entrar_no_painel(_com(fabrica_pessoa, conceder_direto, cenario.cargos_x[base], cenario.x))
    for rota in ('/painel/', '/painel/territorio/fazenda/', '/painel/permissao/concessao/', '/painel/identidade/pessoa/',
                 '/painel/permissao/cargo/', '/painel/territorio/fazenda/add/'):
        assert cliente.get(rota).status_code == 302, rota


def test_pessoa_sem_acesso_nao_abre_o_painel(cenario, fabrica_pessoa, entrar_no_painel):
    assert entrar_no_painel(fabrica_pessoa('Sem acesso')).get('/painel/').status_code == 302


def test_login_de_quem_nao_tem_acesso_mostra_o_nome_e_nao_o_indice_do_cpf(cenario, fabrica_pessoa, entrar_no_painel):
    # O Django escreve "autenticado como" com `get_username()`, que aqui é o índice cego do CPF (64 hex): mostra-se o nome.
    pessoa = fabrica_pessoa('Nome Sintetico Visivel')
    tela = entrar_no_painel(pessoa).get('/painel/login/').content.decode()
    assert 'autenticado como' in tela
    assert 'Nome Sintetico Visivel' in tela
    assert pessoa.cpf_busca not in tela


def test_login_sem_sessao_nao_mostra_o_bloco_de_autenticado(cenario):
    # Caminho infeliz: anônimo não tem nome para mostrar, e o bloco "autenticado como" não aparece.
    tela = Client().get('/painel/login/').content.decode()
    assert 'Nome Sintetico' not in tela
    assert 'authenticated as' not in tela
    assert 'autenticado como' not in tela


def test_senha_errada_e_senha_temporaria_nao_entram(plataforma):
    admin = plataforma
    texto = senha.emitir_senha_temporaria(admin)  # deve_trocar_senha: a troca é da API
    cliente = Client()
    cpf = modulo_cpf.decifrar(admin.cpf_cifrado)
    assert cliente.post('/painel/login/', {'username': cpf, 'password': 'errada'}).status_code == 200
    assert cliente.post('/painel/login/', {'username': cpf, 'password': texto}).status_code == 200
    assert cliente.get('/painel/').status_code == 302


def test_sessao_ociosa_ou_velha_demais_perde_o_painel(plataforma, entrar_no_painel, settings):
    cliente = entrar_no_painel(plataforma)
    assert cliente.get('/painel/').status_code == 200
    sessao = cliente.session
    sessao['ultima_atividade'] -= settings.SESSAO_OCIOSIDADE_SEGUNDOS + 1
    sessao.save()
    assert cliente.get('/painel/').status_code == 302
    assert cliente.get('/painel/').status_code == 302  # sessão esvaziada, não só ignorada


def test_perder_a_plataforma_fecha_o_painel_na_requisicao_seguinte(plataforma, entrar_no_painel):
    cliente = entrar_no_painel(plataforma)
    assert cliente.get('/painel/').status_code == 200
    plataforma.administrador_plataforma = False
    plataforma.save(update_fields=['administrador_plataforma'])
    assert cliente.get('/painel/').status_code == 302


def test_troca_de_senha_do_admin_do_django_esta_fechada(plataforma, entrar_no_painel):
    cliente = entrar_no_painel(plataforma)
    assert cliente.get('/painel/password_change/').status_code == 403
    assert cliente.post('/painel/password_change/', {}).status_code == 403


def test_acao_em_massa_de_apagar_nao_existe(cenario, plataforma, entrar_no_painel):
    from territorio.models import Fazenda

    cliente = entrar_no_painel(plataforma)
    cliente.post('/painel/territorio/fazenda/', {'action': 'delete_selected', '_selected_action': [cenario.f1.pk], 'post': 'yes'})
    assert Fazenda.objects.filter(pk=cenario.f1.pk).exists()
    listagem = cliente.get('/painel/territorio/fazenda/')
    assert listagem.status_code == 200  # a plataforma vê a lista; sem isso a ausência da ação não prova nada
    assert 'delete_selected' not in listagem.content.decode().split('name="action"')[-1][:2000]


def test_entrada_invalida_de_quem_ja_esta_logado_nao_renova_o_teto_da_sessao(plataforma, entrar_no_painel):
    admin = plataforma
    cliente = entrar_no_painel(admin)
    sessao = cliente.session
    sessao['entrada_em'] -= 3600
    sessao.save()
    antes = cliente.session['entrada_em']
    cliente.post('/painel/login/', {'username': modulo_cpf.decifrar(admin.cpf_cifrado), 'password': 'senha errada 2026'})
    assert cliente.session['entrada_em'] == antes


def test_entrada_no_painel_com_senha_temporaria_nao_a_consome(plataforma):
    from identidade import login

    admin = plataforma
    cpf = modulo_cpf.decifrar(admin.cpf_cifrado)
    texto = senha.emitir_senha_temporaria(admin)
    Client().post('/painel/login/', {'username': cpf, 'password': texto})
    # A troca obrigatória é da API: a mesma senha temporária ainda precisa entrar lá.
    assert login.autenticar(cpf, texto) is not None


def test_painel_nao_pode_ser_embutido_em_outro_site(db):
    assert Client().get('/painel/login/')['X-Frame-Options'] == 'DENY'


def test_senha_temporaria_criada_no_painel_nao_viaja_em_cookie(plataforma, entrar_no_painel, cpf_novo):
    cliente = entrar_no_painel(plataforma)
    corpo = {'nome': 'Empresa Nova', 'nome_administrador': 'Ana', 'email_administrador': 'ana@exemplo.test', 'cpf_administrador': cpf_novo()}
    resposta = cliente.post('/painel/territorio/empresa/add/', corpo)
    assert resposta.status_code == 302
    assert 'messages' not in resposta.cookies  # a mensagem fica na sessão do servidor, não num cookie legível pelo navegador


def test_o_site_do_admin_e_o_painel_e_o_grupo_do_django_fica_fora():
    from django.contrib import admin
    from django.contrib.auth.models import Group

    from projeto.painel import PainelSite

    assert isinstance(admin.site, PainelSite)
    assert not admin.site.is_registered(Group)


def test_painel_tem_o_link_de_volta_ao_phati(cenario, plataforma, entrar_no_painel):
    # R24, A13: "Ver o site" leva a `/`.
    pagina = entrar_no_painel(plataforma).get('/painel/').content.decode()
    assert 'href="/"' in pagina
    assert 'Ver o site' in pagina
