"""Telas de gestão do território (003 R9 a R12, R28, R33; A6, A27): caso feliz, validação, acesso negado e escape de HTML."""

import json
import re
from datetime import timedelta

import pytest
from django.test import Client

from catalogo.testes.suporte_area import feicao, item, nova_camada, revisao
from comum.models import EventoAuditoria
from permissao.models import Convite
from permissao.models import UsoAcao
from territorio.cadastro import arquivar
from territorio.models import Empresa, Fazenda, NivelDivisao, SubArea
from territorio.niveis import nome_do_nivel

TRECHO_HTML = '<script>alert(1)</script>'


def _casa(cenario):
    return f'/empresa/{cenario.x.pk}/'


def _fazenda(cenario, fazenda=None):
    return f'/empresa/{cenario.x.pk}/fazenda/{(fazenda or cenario.f1).pk}/'


def _sub_area(cenario, sub_area=None):
    return f'{_fazenda(cenario)}sub-area/{(sub_area or cenario.g1).pk}/'


@pytest.fixture
def administradora(conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    return conta.pessoa


# Telas e a ação que cada uma exige: o mesmo laço prova o negado de todas por URL direta (R12).
def _telas(cenario):
    return {
        'empresa_editar': _casa(cenario) + 'editar',
        'empresa_niveis': _casa(cenario) + 'niveis',
        'empresa_arquivar': _casa(cenario) + 'arquivar',
        'fazenda_nova': _casa(cenario) + 'fazenda/nova',
        'fazenda_editar': _fazenda(cenario) + 'editar',
        'fazenda_arquivar': _fazenda(cenario) + 'arquivar',
        'sub_area_nova': _fazenda(cenario) + 'sub-area/nova',
        'sub_area_editar': _sub_area(cenario) + 'editar',
        'sub_area_arquivar': _sub_area(cenario) + 'arquivar',
    }


def test_deslogado_e_levado_a_entrada_em_toda_tela_de_gestao(cenario):
    cliente = Client()
    for caminho in (*_telas(cenario).values(), '/empresas/nova', '/arquivadas/'):
        resposta = cliente.get(caminho)
        assert (caminho, resposta.status_code, resposta['Location'].startswith('/entrar')) == (caminho, 302, True)
        if caminho != '/arquivadas/':  # só consulta: o método vem antes da sessão
            assert cliente.post(caminho).status_code == 302


def test_pessoa_sem_alcance_ou_de_outra_empresa_recebe_404_em_toda_tela(cliente_logado, conta, cenario, conceder_direto):
    telas = _telas(cenario)
    for caminho in telas.values():
        assert (caminho, cliente_logado.get(caminho).status_code) == (caminho, 404)
    conceder_direto(conta.pessoa, cenario.cargos_y['administrador'], cenario.y)
    for caminho in telas.values():
        assert (caminho, cliente_logado.get(caminho).status_code) == (caminho, 404)
        assert (caminho, cliente_logado.post(caminho, {'nome': 'Invasora'}).status_code) == (caminho, 404)
    assert Fazenda.objects.get(pk=cenario.f1.pk).nome == 'F1'
    assert Fazenda.objects.get(pk=cenario.f1.pk).arquivada_em is None


def test_curador_tecnico_e_usuario_com_alcance_recebem_403_em_toda_tela(cliente_logado, conta, cenario, conceder_direto):
    for base in ('curador', 'tecnico', 'usuario'):
        concessao = conceder_direto(conta.pessoa, cenario.cargos_x[base], cenario.x)
        for nome, caminho in _telas(cenario).items():
            assert (base, nome, cliente_logado.get(caminho).status_code) == (base, nome, 403)
            assert (base, nome, cliente_logado.post(caminho, {'nome': 'Invasora'}).status_code) == (base, nome, 403)
        concessao.delete()
    assert cliente_logado.get('/empresas/nova').status_code == 403
    assert Fazenda.objects.get(pk=cenario.f1.pk).arquivada_em is None


def test_administrador_de_empresa_nao_cria_empresa(cliente_logado, administradora):
    assert cliente_logado.get('/empresas/nova').status_code == 403
    assert cliente_logado.post('/empresas/nova', {'nome': 'Intrusa'}).status_code == 403
    assert not Empresa.objects.filter(nome='Intrusa').exists()


def test_plataforma_cria_empresa_e_a_senha_temporaria_aparece_uma_vez_sem_cache(cliente_logado, conta, cpf_novo):
    conta.pessoa.administrador_plataforma = True
    conta.pessoa.save(update_fields=['administrador_plataforma'])
    campos = {'nome': 'Empresa Nova', 'nome_administrador': 'Ana', 'email_administrador': 'ana@exemplo.test', 'cpf_administrador': cpf_novo()}
    resposta = cliente_logado.post('/empresas/nova', campos)
    assert resposta.status_code == 200
    assert 'no-store' in resposta['Cache-Control']
    empresa = Empresa.objects.get(nome='Empresa Nova')
    assert b'Senha tempor' in resposta.content
    assert dict(NivelDivisao.objects.filter(empresa=empresa).values_list('nivel', 'nome')) == {1: 'Gleba', 2: 'Talhão'}
    # Recarregar a página não repete a senha: é outra tela, sem a senha.
    assert b'Senha tempor' not in cliente_logado.get(f'/empresa/{empresa.pk}/').content


def test_criar_empresa_com_dado_invalido_volta_ao_formulario_com_o_erro(cliente_logado, conta, cpf_novo):
    conta.pessoa.administrador_plataforma = True
    conta.pessoa.save(update_fields=['administrador_plataforma'])
    resposta = cliente_logado.post('/empresas/nova', {'nome': '  ', 'nome_administrador': 'Ana', 'email_administrador': 'ana@exemplo.test', 'cpf_administrador': cpf_novo()})
    assert resposta.status_code == 400
    assert 'Informe um nome de 1 a 200 caracteres.' in resposta.content.decode()
    assert not Empresa.objects.filter(nome='').exists()


def test_administrador_cadastra_fazenda_e_cai_na_pagina_dela(cliente_logado, administradora, cenario):
    assert cliente_logado.get(_casa(cenario) + 'fazenda/nova').status_code == 200
    resposta = cliente_logado.post(_casa(cenario) + 'fazenda/nova', {'nome': 'Fazenda Nova'})
    nova = Fazenda.objects.get(nome='Fazenda Nova')
    assert (resposta.status_code, resposta['Location']) == (302, f'/empresa/{cenario.x.pk}/fazenda/{nova.pk}/')


def test_nome_vazio_ou_so_espacos_volta_com_400_e_nada_grava(cliente_logado, administradora, cenario):
    for nome in ('', '   '):
        resposta = cliente_logado.post(_casa(cenario) + 'fazenda/nova', {'nome': nome})
        assert resposta.status_code == 400
        assert 'Informe um nome' in resposta.content.decode()
    assert Fazenda.objects.filter(empresa=cenario.x).count() == 2


def test_nome_com_script_e_escapado_na_tela_e_na_resposta_de_erro(cliente_logado, administradora, cenario):
    cliente_logado.post(_casa(cenario) + 'fazenda/nova', {'nome': TRECHO_HTML})
    html = cliente_logado.get(_casa(cenario)).content.decode()
    assert TRECHO_HTML not in html
    assert '&lt;script&gt;alert(1)&lt;/script&gt;' in html
    # No formulário que volta com o valor digitado (erro de outro campo), o texto também sai escapado.
    resposta = cliente_logado.post(_casa(cenario) + 'niveis', {'nivel_1': TRECHO_HTML, 'nivel_2': 'x' * 101})
    assert resposta.status_code == 400
    assert TRECHO_HTML not in resposta.content.decode()


def test_renomear_fazenda_grava_audita_e_volta_a_pagina(cliente_logado, administradora, cenario):
    pagina = cliente_logado.get(_fazenda(cenario) + 'editar')
    assert pagina.status_code == 200
    assert 'value="F1"' in pagina.content.decode()
    resposta = cliente_logado.post(_fazenda(cenario) + 'editar', {'nome': 'F1 Nova'})
    assert (resposta.status_code, resposta['Location']) == (302, _fazenda(cenario))
    assert Fazenda.objects.get(pk=cenario.f1.pk).nome == 'F1 Nova'
    assert EventoAuditoria.objects.filter(acao='fazenda_renomeada', detalhes={'nome_antigo': 'F1', 'nome_novo': 'F1 Nova'}).exists()


def test_renomear_empresa_e_sub_area(cliente_logado, administradora, cenario):
    assert cliente_logado.post(_casa(cenario) + 'editar', {'nome': 'X Nova'}).status_code == 302
    assert cliente_logado.post(_sub_area(cenario) + 'editar', {'nome': 'G1 Nova'}).status_code == 302
    assert Empresa.objects.get(pk=cenario.x.pk).nome == 'X Nova'
    assert SubArea.objects.get(pk=cenario.g1.pk).nome == 'G1 Nova'


def test_renomear_com_nome_vazio_volta_com_400(cliente_logado, administradora, cenario):
    resposta = cliente_logado.post(_fazenda(cenario) + 'editar', {'nome': ' '})
    assert resposta.status_code == 400
    assert Fazenda.objects.get(pk=cenario.f1.pk).nome == 'F1'


# telas.md §4 e §7: as ações do alvo ficam em "Mais ações"; o formulário de renomear não tem faixa de botões abaixo dele.
@pytest.mark.parametrize(('chave', 'rotulo'), [('fazenda_editar', 'Arquivar fazenda'), ('empresa_editar', 'Arquivar empresa'), ('sub_area_editar', 'Arquivar sub-área')])
def test_renomear_nao_mostra_faixa_de_acoes_nem_no_get_nem_no_400(cliente_logado, administradora, cenario, chave, rotulo):
    for resposta in (cliente_logado.get(_telas(cenario)[chave]), cliente_logado.post(_telas(cenario)[chave], {'nome': ' '})):
        html = resposta.content.decode()
        assert rotulo not in html
        assert 'class="ag-painel-acoes"' not in html
        assert '<form method="post">' in html  # o formulário segue na tela


def test_sub_area_nova_mostra_o_nome_do_nivel_e_grava_a_filha(cliente_logado, administradora, cenario):
    NivelDivisao.objects.create(empresa=cenario.x, nivel=1, nome='Gleba')
    NivelDivisao.objects.create(empresa=cenario.x, nivel=2, nome='Talhão')
    pagina = cliente_logado.get(_fazenda(cenario, cenario.f2) + 'sub-area/nova')
    assert 'Gleba' in pagina.content.decode()
    assert cliente_logado.post(_fazenda(cenario, cenario.f2) + 'sub-area/nova', {'nome': 'Gleba Norte'}).status_code == 302
    raiz = SubArea.objects.get(nome='Gleba Norte')
    assert raiz.nivel == 1
    filha = cliente_logado.get(_fazenda(cenario, cenario.f2) + f'sub-area/nova?pai={raiz.pk}')
    assert 'Talhão' in filha.content.decode()
    assert f'name="pai" value="{raiz.pk}"' in filha.content.decode()
    assert cliente_logado.post(_fazenda(cenario, cenario.f2) + 'sub-area/nova', {'nome': 'Talhão 1', 'pai': raiz.pk}).status_code == 302
    assert SubArea.objects.get(nome='Talhão 1').nivel == 2


def test_sub_area_nova_com_pai_de_outra_fazenda_ou_invalido_da_404(cliente_logado, administradora, cenario):
    caminho = _fazenda(cenario, cenario.f2) + 'sub-area/nova'
    assert cliente_logado.get(caminho + f'?pai={cenario.g1.pk}').status_code == 404  # G1 é da F1
    assert cliente_logado.get(caminho + '?pai=abc').status_code == 404


def test_niveis_da_empresa_grava_os_nomes_e_muda_o_que_a_criacao_mostra(cliente_logado, administradora, cenario):
    assert cliente_logado.get(_casa(cenario) + 'niveis').status_code == 200
    resposta = cliente_logado.post(_casa(cenario) + 'niveis', {'nivel_1': 'Quadra', 'nivel_2': '', 'nivel_3': ''})
    assert resposta.status_code == 302
    assert nome_do_nivel(cenario.x, 1) == 'Quadra'
    assert nome_do_nivel(cenario.x, 2) == 'Nível 2'
    assert 'Quadra' in cliente_logado.get(_fazenda(cenario, cenario.f2) + 'sub-area/nova').content.decode()


def test_arquivar_pede_confirmacao_que_diz_o_que_atinge_e_so_o_post_arquiva(cliente_logado, administradora, cenario, fabrica_pessoa):
    from django.utils import timezone

    convidada = fabrica_pessoa('Convidada')
    Convite.objects.create(
        pessoa=convidada, convidado_por=convidada, cargo=cenario.cargos_x['usuario'], empresa=cenario.x, fazenda=cenario.f1,
        empresa_nome='Empresa X', cargo_nome='Usuário', expira_em=timezone.now() + timedelta(days=2),
    )
    pagina = cliente_logado.get(_fazenda(cenario) + 'arquivar').content.decode()
    assert '3 sub-áreas arquivadas junto.' in pagina
    assert '1 convite pendente cancelado; ele não volta ao desarquivar.' in pagina
    assert 'Nada é apagado.' in pagina
    assert 'name="efeitos" value="0,3,1"' in pagina
    assert Fazenda.objects.get(pk=cenario.f1.pk).arquivada_em is None  # o GET não arquiva
    resposta = cliente_logado.post(_fazenda(cenario) + 'arquivar', {'efeitos': '0,3,1'})
    assert (resposta.status_code, resposta['Location']) == (302, _fazenda(cenario))
    assert Fazenda.objects.get(pk=cenario.f1.pk).arquivada_em is not None
    assert Convite.objects.get(pessoa=convidada).cancelado_em is not None


NADA_APAGADO = 'Nada é apagado. Acessos e dados ficam como estão, só em leitura.'


def _linhas_de_efeitos(html):
    bloco = re.search(r'<ul class="ag-efeitos">(.*?)</ul>', html, re.S)
    return re.findall(r'<li>(.*?)</li>', bloco.group(1), re.S) if bloco else None


def test_efeitos_de_arquivar_zero_omitem_as_linhas_de_contagem_e_mantem_nada_apagado(cliente_logado, administradora, cenario):
    # decisão do mantenedor (2026-12-01): contagem zero não aparece; "Nada é apagado..." sempre aparece
    html = cliente_logado.get(_fazenda(cenario, cenario.f2) + 'arquivar').content.decode()
    assert _linhas_de_efeitos(html) == [NADA_APAGADO]
    assert 'name="efeitos" value="0,0,0"' in html  # o token segue com a contagem real, zeros inclusive


def test_efeitos_de_arquivar_zero_que_mudou_mostra_a_linha_nova_e_nao_arquiva(cliente_logado, administradora, cenario):
    SubArea.objects.create(empresa=cenario.x, fazenda=cenario.f2, nivel=1, nome='Chegou depois')  # entre o GET e o POST
    resposta = cliente_logado.post(_fazenda(cenario, cenario.f2) + 'arquivar', {'efeitos': '0,0,0'})
    assert resposta.status_code == 409
    html = resposta.content.decode()
    assert _linhas_de_efeitos(html) == ['1 sub-área arquivada junto.', NADA_APAGADO]
    assert 'name="efeitos" value="0,1,0"' in html
    assert Fazenda.objects.get(pk=cenario.f2.pk).arquivada_em is None


def test_efeitos_de_arquivar_com_um_usam_singular(cliente_logado, administradora, cenario):
    arquivar(administradora, cenario.f2)  # sai da contagem da empresa; sobra só a F1
    html = cliente_logado.get(_casa(cenario) + 'arquivar').content.decode()
    assert _linhas_de_efeitos(html) == ['1 fazenda arquivada junto.', '3 sub-áreas arquivadas junto.', NADA_APAGADO]


def test_efeitos_de_arquivar_com_varios_usam_plural(cliente_logado, administradora, cenario, fabrica_pessoa):
    from django.utils import timezone

    for nome in ('Convidada A', 'Convidada B'):
        pessoa = fabrica_pessoa(nome)
        Convite.objects.create(
            pessoa=pessoa, convidado_por=pessoa, cargo=cenario.cargos_x['usuario'], empresa=cenario.x, fazenda=cenario.f1,
            empresa_nome='Empresa X', cargo_nome='Usuário', expira_em=timezone.now() + timedelta(days=2),
        )
    html = cliente_logado.get(_fazenda(cenario) + 'arquivar').content.decode()
    assert _linhas_de_efeitos(html) == [
        '3 sub-áreas arquivadas junto.',
        '2 convites pendentes cancelados; eles não voltam ao desarquivar.',
        NADA_APAGADO,
    ]
    html = cliente_logado.get(_casa(cenario) + 'arquivar').content.decode()
    linhas = _linhas_de_efeitos(html)
    assert linhas is not None, 'bloco ag-efeitos ausente na confirmação de arquivar a casa'
    assert linhas[:2] == ['2 fazendas arquivadas junto.', '3 sub-áreas arquivadas junto.']


def test_fazenda_arquivada_segue_consultavel_aparece_em_todas_sai_das_ativas_e_nega_escrita(cliente_logado, administradora, cenario):
    # telas.md §3: o filtro padrão é Todas, então a arquivada aparece com o selo "Arquivada"; "Ativas" a deixa de fora.
    arquivar(administradora, cenario.f1)
    assert cliente_logado.get(_fazenda(cenario)).status_code == 200
    todas = cliente_logado.get('/empresas/').content.decode()
    assert f'/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/">F1</a>' in todas
    assert '>Arquivada<' in todas
    ativas = cliente_logado.get('/empresas/', {'situacao': 'ativas'}).content.decode()
    assert f'/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/">F1</a>' not in ativas
    for caminho in ('editar', 'arquivar', 'sub-area/nova'):
        assert (caminho, cliente_logado.get(_fazenda(cenario) + caminho).status_code) == (caminho, 403)
        assert (caminho, cliente_logado.post(_fazenda(cenario) + caminho, {'nome': 'Tarde'}).status_code) == (caminho, 403)
    assert Fazenda.objects.get(pk=cenario.f1.pk).nome == 'F1'


def test_secao_arquivadas_lista_e_desarquiva_pela_confirmacao(cliente_logado, administradora, cenario):
    arquivar(administradora, cenario.f1)
    pagina = cliente_logado.get('/arquivadas/').content.decode()
    assert 'F1' in pagina
    assert f'{_fazenda(cenario)}desarquivar' in pagina
    assert cliente_logado.get(_fazenda(cenario) + 'desarquivar').status_code == 200
    resposta = cliente_logado.post(_fazenda(cenario) + 'desarquivar')
    assert (resposta.status_code, resposta['Location']) == (302, _fazenda(cenario))
    assert Fazenda.objects.get(pk=cenario.f1.pk).arquivada_em is None
    # Nonce do CSP e token CSRF são aleatórios e podem conter "F1": a checagem de ausência não os vê.
    pagina = re.sub(r'nonce="[^"]*"|csrfmiddlewaretoken" value="[^"]*"', '', cliente_logado.get('/arquivadas/').content.decode())
    assert 'F1' not in pagina.split('<main')[1]


def test_desarquivar_com_ancestral_arquivado_mostra_o_motivo_e_nao_restaura(cliente_logado, administradora, cenario):
    arquivar(administradora, cenario.x)
    resposta = cliente_logado.post(_fazenda(cenario) + 'desarquivar')
    assert resposta.status_code == 400
    assert 'Desarquive o item de cima antes.' in resposta.content.decode()
    assert Fazenda.objects.get(pk=cenario.f1.pk).arquivada_em is not None


def test_sub_area_arquivada_aparece_na_secao_da_fazenda_com_desarquivar(cliente_logado, administradora, cenario):
    arquivar(administradora, SubArea.objects.get(pk=cenario.g2.pk))
    html = cliente_logado.get(_fazenda(cenario) + '?aba=divisao').content.decode()  # a árvore e as arquivadas são da aba Divisão
    assert '<h2>Arquivadas</h2>' in html
    assert f'{_sub_area(cenario, cenario.g2)}desarquivar' in html


# --- molde AgriOn das telas de território (spec 012 T10.2, telas.md §7 e §10): feliz e infeliz ---


def test_arquivadas_vira_tabela_no_painel_com_tipo_e_desarquivar(cliente_logado, administradora, cenario):
    arquivar(administradora, cenario.f1)
    html = cliente_logado.get('/arquivadas/').content.decode()
    assert '<section class="ag-painel" data-sem-margem="">' in html
    assert '<table class="ag-tabela ag-tabela-arquivadas">' in html  # a classe põe a tabela em 320 px sem rolagem (CSS)
    assert '<th scope="col">Tipo</th>' in html
    assert '<td>Fazenda</td>' in html
    assert f'<a class="ag-botao" data-variante="secundario" data-tamanho="sm" href="{_fazenda(cenario)}desarquivar">Desarquivar</a>' in html
    assert 'lista-arquivadas' not in html
    assert 'tipo-arquivada' not in html


def test_arquivadas_vazia_mostra_nada_arquivado_sem_tabela(cliente_logado, administradora):
    html = cliente_logado.get('/arquivadas/').content.decode()
    assert 'Nada arquivado.' in html
    assert '<table' not in html


def test_arquivadas_nao_lista_o_que_outra_empresa_arquivou(cliente_logado, administradora, cenario, conta):
    from uuid import uuid4

    from django.utils import timezone

    Fazenda.objects.create(empresa=cenario.y, nome='Velha Y', arquivada_em=timezone.now(), arquivada_por=conta.pessoa, arquivamento=uuid4())
    html = cliente_logado.get('/arquivadas/').content.decode()
    assert 'Velha Y' not in html
    assert 'Nada arquivado.' in html


def test_formulario_vai_no_painel_com_acoes_no_rodape_do_painel(cliente_logado, administradora, cenario):
    html = cliente_logado.get(_casa(cenario) + 'fazenda/nova').content.decode()
    assert re.search(r'<section class="ag-painel"><div class="ag-painel-corpo">\s*<form method="post">', html)
    assert '<div class="ag-painel-acoes ag-acoes-corpo">' in html
    assert 'acoes-pagina' not in html


def test_formulario_com_erro_mostra_o_aviso_antes_do_painel(cliente_logado, administradora, cenario):
    resposta = cliente_logado.post(_casa(cenario) + 'fazenda/nova', {'nome': ''})
    html = resposta.content.decode()
    assert resposta.status_code == 400
    assert html.index('role="alert"') < html.index('<div class="ag-painel-corpo">')
    assert 'id="campo_nome-descricao"' in html


def test_confirmacao_de_arquivar_tem_botao_perigo_e_efeitos_em_lista(cliente_logado, administradora, cenario):
    html = cliente_logado.get(_fazenda(cenario) + 'arquivar').content.decode()
    assert 'data-variante="perigo" data-tamanho="md" type="submit"' in html
    assert '<ul class="ag-efeitos">' in html
    assert '<li>3 sub-áreas arquivadas junto.</li>' in html
    assert 'acoes-pagina' not in html


def test_confirmacao_de_desarquivar_nao_usa_perigo(cliente_logado, administradora, cenario):
    arquivar(administradora, cenario.f1)
    html = cliente_logado.get(_fazenda(cenario) + 'desarquivar').content.decode()
    assert 'data-variante="primario" data-tamanho="md" type="submit"' in html
    assert 'data-variante="perigo"' not in html


def test_arquivar_com_efeitos_que_mudaram_pede_de_novo_com_o_botao_perigo(cliente_logado, administradora, cenario):
    resposta = cliente_logado.post(_fazenda(cenario) + 'arquivar', {'efeitos': '9,9,9'})
    html = resposta.content.decode()
    assert resposta.status_code == 409
    assert 'role="alert"' in html
    assert 'data-variante="perigo" data-tamanho="md" type="submit"' in html
    assert Fazenda.objects.get(pk=cenario.f1.pk).arquivada_em is None


def test_empresa_criada_mostra_a_senha_em_ag_mono_e_abrir_no_painel(cliente_logado, conta, cpf_novo):
    conta.pessoa.administrador_plataforma = True
    conta.pessoa.save(update_fields=['administrador_plataforma'])
    campos = {'nome': 'Empresa Monospace', 'nome_administrador': 'Ana', 'email_administrador': 'ana@exemplo.test', 'cpf_administrador': cpf_novo()}
    resposta = cliente_logado.post('/empresas/nova', campos)
    html = resposta.content.decode()
    achado = re.search(r'<strong class="ag-mono" translate="no">([^<]+)</strong>', html)
    assert resposta.status_code == 200
    assert achado
    assert len(achado.group(1)) >= 8
    assert 'senha-temporaria' not in html
    assert re.search(r'<div class="ag-painel-acoes ag-acoes-corpo"><a class="ag-botao" data-variante="primario" data-tamanho="md" href="[^"]+">Abrir a empresa</a>', html)


def test_arquivadas_e_segundo_painel_depois_da_arvore(cliente_logado, administradora, cenario):
    # telas.md §4, linha 152: "Arquivadas" é um painel próprio (cabeçalho de painel), depois da árvore e da ficha.
    arquivar(administradora, SubArea.objects.get(pk=cenario.g2.pk))
    html = cliente_logado.get(_fazenda(cenario) + '?aba=divisao').content.decode()
    assert '<section class="ag-painel"><header class="ag-painel-topo"><div><h2>Arquivadas</h2></div></header>' in html  # sem botões: as ações da fazenda não vazam para o painel
    assert html.index('<h2>Arquivadas</h2>') > html.index('<ul class="ag-arvore">')
    assert html.count('<section class="ag-painel">') == 3  # Divisão, ficha e Arquivadas


def test_sem_sub_area_arquivada_nao_ha_painel_arquivadas(cliente_logado, administradora, cenario):
    # Negativo: sem nada arquivado dentro da fazenda, o painel não aparece (nem o título nem a lista). A administradora vê a
    # página; sem ela, a ausência valeria por um 403/302 e o teste passaria sem olhar a aba.
    resposta = cliente_logado.get(_fazenda(cenario) + '?aba=divisao')
    assert resposta.status_code == 200
    html = resposta.content.decode()
    assert '<ul class="ag-arvore">' in html  # a aba Divisão de fato renderizou
    assert '<h2>Arquivadas</h2>' not in html
    assert 'lista-arquivadas' not in html


def test_so_leitura_nao_ve_links_de_gestao(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    html = cliente_logado.get(_fazenda(cenario)).content.decode().split('<main')[1]
    for texto in ('Renomear fazenda', 'Arquivar fazenda', 'Cadastrar sub-área'):
        assert texto not in html


# --- achados de revisão da PR #29 ---


def _plataforma(conta):
    conta.pessoa.administrador_plataforma = True
    conta.pessoa.save(update_fields=['administrador_plataforma'])


def test_empresa_arquivada_lista_as_fazendas_arquivadas_com_ela(cliente_logado, administradora, cenario):
    arquivar(administradora, cenario.x)
    html = cliente_logado.get(_casa(cenario)).content.decode()
    assert f'/fazenda/{cenario.f1.pk}/' in html
    assert f'/fazenda/{cenario.f2.pk}/' in html


def test_empresa_criada_mostra_a_casca_com_menu_e_cor_do_tema(cliente_logado, conta, cpf_novo):
    _plataforma(conta)
    campos = {'nome': 'Empresa Menu', 'nome_administrador': 'Ana', 'email_administrador': 'ana@exemplo.test', 'cpf_administrador': cpf_novo()}
    html = cliente_logado.post('/empresas/nova', campos).content.decode()
    assert 'class="ag-nav-item"' in html
    assert 'name="theme-color" content="#' in html


def test_nome_do_administrador_invalido_volta_400_e_nao_cria_empresa(cliente_logado, conta, cpf_novo):
    _plataforma(conta)
    for nome in ('   ', 'x' * 201):
        campos = {'nome': 'Empresa Sem Admin', 'nome_administrador': nome, 'email_administrador': 'ana@exemplo.test', 'cpf_administrador': cpf_novo()}
        assert cliente_logado.post('/empresas/nova', campos).status_code == 400
    assert not Empresa.objects.filter(nome='Empresa Sem Admin').exists()


def test_nivel_em_branco_limpa_o_nome_e_um_nome_invalido_desfaz_os_outros(cliente_logado, administradora, cenario):
    NivelDivisao.objects.create(empresa=cenario.x, nivel=1, nome='Gleba')
    resposta = cliente_logado.post(_casa(cenario) + 'niveis', {'nivel_1': '', 'nivel_2': 'Talhão', 'nivel_3': ''})
    assert resposta.status_code == 302
    assert nome_do_nivel(cenario.x, 1) == 'Nível 1'
    assert nome_do_nivel(cenario.x, 2) == 'Talhão'
    resposta = cliente_logado.post(_casa(cenario) + 'niveis', {'nivel_1': 'Quadra', 'nivel_2': 'x' * 101, 'nivel_3': ''})
    assert resposta.status_code == 400
    assert nome_do_nivel(cenario.x, 1) == 'Nível 1'  # o nome válido não ficou gravado
    assert nome_do_nivel(cenario.x, 2) == 'Talhão'


def test_pai_no_nivel_3_da_404_em_vez_de_formulario_que_so_falha(cliente_logado, administradora, cenario):
    folha = SubArea.objects.create(empresa=cenario.x, fazenda=cenario.f1, pai=cenario.t1, nivel=3, nome='Folha')
    assert cliente_logado.get(_fazenda(cenario) + f'sub-area/nova?pai={folha.pk}').status_code == 404


def test_administrador_so_de_sub_area_ve_desarquivar_da_sub_area_dele(cliente_logado, conta, cenario, conceder_direto, plataforma):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.g2)
    arquivar(plataforma, SubArea.objects.get(pk=cenario.g2.pk))
    html = cliente_logado.get(_fazenda(cenario) + '?aba=divisao').content.decode()
    assert f'{_sub_area(cenario, cenario.g2)}desarquivar' in html


def test_criar_sub_area_abaixo_de_pai_arquivado_da_403_e_nao_404(cliente_logado, administradora, cenario):
    arquivar(administradora, SubArea.objects.get(pk=cenario.g1.pk))
    caminho = _fazenda(cenario) + f'sub-area/nova?pai={cenario.g1.pk}'
    assert cliente_logado.get(caminho).status_code == 403


def test_secao_arquivadas_nao_oferece_restaurar_o_que_o_ancestral_arquivado_barra(cliente_logado, administradora, cenario):
    arquivar(administradora, cenario.x)
    pagina = cliente_logado.get('/arquivadas/').content.decode()
    assert f'{_casa(cenario)}desarquivar' in pagina  # a empresa volta primeiro
    assert f'/fazenda/{cenario.f1.pk}/desarquivar' not in pagina  # a fazenda espera a empresa


def test_sub_area_filha_arquivada_junto_nao_ganha_botao_enquanto_o_pai_segue_arquivado(cliente_logado, administradora, cenario):
    arquivar(administradora, SubArea.objects.get(pk=cenario.g1.pk))  # G1 e T1 no mesmo ato
    html = cliente_logado.get(_fazenda(cenario) + '?aba=divisao').content.decode()
    assert f'{_sub_area(cenario, cenario.g1)}desarquivar' in html
    assert f'{_sub_area(cenario, cenario.t1)}desarquivar' not in html


# --- decisão do mantenedor: corrigir confirmação desatualizada, duplicata, paginação e página da sub-área ---


def test_confirmacao_de_arquivar_com_efeitos_desatualizados_nao_arquiva_e_mostra_os_numeros_novos(cliente_logado, administradora, cenario):
    pagina = cliente_logado.get(_fazenda(cenario) + 'arquivar').content.decode()
    assert 'name="efeitos" value="0,3,0"' in pagina
    SubArea.objects.create(empresa=cenario.x, fazenda=cenario.f1, nivel=1, nome='Chegou depois')  # alguém cadastrou entre o GET e o POST
    resposta = cliente_logado.post(_fazenda(cenario) + 'arquivar', {'efeitos': '0,3,0'})
    assert resposta.status_code == 409
    html = resposta.content.decode()
    assert '4 sub-áreas arquivadas junto.' in html
    assert 'name="efeitos" value="0,4,0"' in html
    assert Fazenda.objects.get(pk=cenario.f1.pk).arquivada_em is None
    assert cliente_logado.post(_fazenda(cenario) + 'arquivar', {'efeitos': '0,4,0'}).status_code == 302
    assert SubArea.objects.get(nome='Chegou depois').arquivada_em is not None


def test_post_de_arquivar_sem_efeitos_ou_malformado_nao_arquiva(cliente_logado, administradora, cenario):
    for corpo in ({}, {'efeitos': 'abc'}, {'efeitos': '1,2'}, {'efeitos': '-1,0,0'}):
        assert cliente_logado.post(_fazenda(cenario) + 'arquivar', corpo).status_code == 409
    assert Fazenda.objects.get(pk=cenario.f1.pk).arquivada_em is None


def test_envio_duplo_do_formulario_de_fazenda_cria_uma_so_e_a_segunda_volta_com_o_motivo(cliente_logado, administradora, cenario):
    primeira = cliente_logado.post(_casa(cenario) + 'fazenda/nova', {'nome': 'Fazenda Unica'})
    segunda = cliente_logado.post(_casa(cenario) + 'fazenda/nova', {'nome': 'fazenda unica'})  # maiúscula não distingue
    assert primeira.status_code == 302
    assert segunda.status_code == 400
    assert 'Já existe item com esse nome neste lugar.' in segunda.content.decode()
    assert Fazenda.objects.filter(empresa=cenario.x, nome__iexact='fazenda unica').count() == 1


def test_envio_duplo_do_formulario_de_sub_area_cria_uma_so(cliente_logado, administradora, cenario):
    caminho = _fazenda(cenario, cenario.f2) + 'sub-area/nova'
    assert cliente_logado.post(caminho, {'nome': 'Gleba Unica'}).status_code == 302
    assert cliente_logado.post(caminho, {'nome': 'Gleba Unica'}).status_code == 400
    assert SubArea.objects.filter(fazenda=cenario.f2, nome='Gleba Unica').count() == 1


def test_secao_arquivadas_pagina_e_so_a_pagina_atual_paga_as_consultas(cliente_logado, administradora, cenario):
    from uuid import uuid4

    from django.utils import timezone

    ato = uuid4()
    Fazenda.objects.bulk_create(
        Fazenda(empresa=cenario.x, nome=f'Velha {n:02d}', arquivada_em=timezone.now(), arquivada_por=administradora, arquivamento=ato)
        for n in range(30)
    )
    primeira = cliente_logado.get('/arquivadas/').content.decode()
    assert primeira.count('<td>Fazenda</td>') == 25
    assert '?pagina=2' in primeira
    assert 'Anterior' not in primeira
    segunda = cliente_logado.get('/arquivadas/?pagina=2').content.decode()
    assert segunda.count('<td>Fazenda</td>') == 5
    assert 'Anterior' in segunda
    assert cliente_logado.get('/arquivadas/?pagina=999').status_code == 200  # página fora do intervalo cai na última


def test_pagina_da_sub_area_mostra_nivel_o_que_ha_dentro_e_as_acoes_do_administrador(cliente_logado, administradora, cenario):
    html = cliente_logado.get(_sub_area(cenario, cenario.g1)).content.decode()
    assert '<h1>G1</h1>' in html
    assert 'Nível 1' in html
    assert f'{_sub_area(cenario, cenario.t1)}">' in html
    assert '<span>T1</span><span class="ag-arvore-meta">Sem dados</span></a>' in html  # "Dentro desta": área sem vigência é "Sem dados"
    for texto in ('Cadastrar dentro desta', 'Renomear sub-área', 'Arquivar sub-área'):
        assert texto in html
    # telas.md §4 Sub-área: as ações ficam no "Mais ações" do cabeçalho, com selo de Ativa e o painel "Dentro desta".
    assert 'aria-label="Mais ações"' in html
    assert '<span class="ag-selo" data-tom="sucesso">' in html
    assert 'Ativa</span>' in html
    assert '<h2>Dentro desta</h2>' in html


def test_quem_so_cria_sub_area_ve_cadastrar_dentro_mas_nao_renomear_nem_arquivar(cliente_logado, conta, cenario, conceder_direto):
    from permissao.models import Cargo, CargoPermissao

    cargo = Cargo.objects.create(empresa=cenario.x, nome='So cria', base='tecnico')
    for codigo in ('ver', 'criar_sub_area'):
        CargoPermissao.objects.create(cargo=cargo, permissao_id=codigo)
    conceder_direto(conta.pessoa, cargo, cenario.f1)
    html = cliente_logado.get(_sub_area(cenario, cenario.g1)).content.decode()
    assert 'Cadastrar dentro desta' in html
    assert 'Renomear sub-área' not in html
    assert 'Arquivar sub-área' not in html


def test_leitor_ve_a_pagina_da_sub_area_sem_acoes_e_sub_area_de_nivel_3_nao_oferece_cadastrar_dentro(cliente_logado, conta, cenario, conceder_direto, administradora):
    folha = SubArea.objects.create(empresa=cenario.x, fazenda=cenario.f1, pai=cenario.t1, nivel=3, nome='Folha')
    html = cliente_logado.get(_sub_area(cenario, folha)).content.decode()
    assert 'Cadastrar dentro desta' not in html
    assert 'Nada cadastrado dentro desta sub-área.' in html
    from permissao.models import Concessao

    Concessao.objects.filter(pessoa=conta.pessoa).delete()
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    leitor = cliente_logado.get(_sub_area(cenario, cenario.g1)).content.decode()
    assert '<h1>G1</h1>' in leitor
    for texto in ('Cadastrar dentro desta', 'Renomear sub-área', 'Arquivar sub-área'):
        assert texto not in leitor
    assert 'aria-label="Mais ações"' not in leitor  # sem ação de gestão, o menu nem aparece


def test_sub_area_arquivada_mostra_aviso_e_so_desarquivar(cliente_logado, administradora, cenario):
    arquivar(administradora, SubArea.objects.get(pk=cenario.g1.pk))
    html = cliente_logado.get(_sub_area(cenario, cenario.g1)).content.decode()
    assert 'Esta sub-área está arquivada: só leitura.' in html
    assert 'Desarquivar' in html
    assert 'Renomear sub-área' not in html


@pytest.fixture
def leitora_com_nivel_quadra(conta, cenario, conceder_direto):
    NivelDivisao.objects.create(empresa=cenario.x, nivel=1, nome='Quadra')
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_pagina_da_sub_area_mostra_o_nome_do_nivel_configurado_sob_o_papel_app(catalogo_da_corrida, conta, cenario, leitora_com_nivel_quadra, como_app):
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': conta.cpf, 'senha': conta.senha}).status_code == 302
    html = cliente.get(_sub_area(cenario, cenario.g1)).content.decode()
    assert '<h1>G1</h1>' in html
    assert 'Quadra' in html  # a RLS esconde `nivel_divisao` fora de `com_permissao`: sem ele a página diria "Nível 1"


def test_sub_area_arquivada_tem_link_de_consulta_mesmo_sem_poder_desarquivar(cliente_logado, conta, cenario, conceder_direto, plataforma):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    arquivar(plataforma, SubArea.objects.get(pk=cenario.g2.pk))
    html = cliente_logado.get(_fazenda(cenario) + '?aba=divisao').content.decode()
    assert f'<a href="{_sub_area(cenario, cenario.g2)}">G2</a>' in html
    assert f'{_sub_area(cenario, cenario.g2)}desarquivar' not in html
    assert cliente_logado.get(_sub_area(cenario, cenario.g2)).status_code == 200


def test_digito_unicode_no_pai_da_404_e_nos_efeitos_da_409_em_vez_de_500(cliente_logado, administradora, cenario):
    assert cliente_logado.get(_fazenda(cenario) + 'sub-area/nova?pai=²').status_code == 404
    assert cliente_logado.post(_fazenda(cenario) + 'arquivar', {'efeitos': '²,²,²'}).status_code == 409
    assert Fazenda.objects.get(pk=cenario.f1.pk).arquivada_em is None


def test_cadastrar_fazenda_conta_um_uso_e_nome_invalido_nao_conta(cliente_logado, administradora, cenario):
    cliente_logado.post(_casa(cenario) + 'fazenda/nova', {'nome': 'Fazenda Contada'})
    assert UsoAcao.objects.get(pessoa=administradora, acao='criar_fazenda').contagem == 1
    assert cliente_logado.post(_casa(cenario) + 'fazenda/nova', {'nome': '  '}).status_code == 400
    assert UsoAcao.objects.get(pessoa=administradora, acao='criar_fazenda').contagem == 1


def test_formulario_de_fazenda_tem_campo_municipio_e_cadastra_com_ele(cliente_logado, administradora, cenario):
    assert 'name="municipio"' in cliente_logado.get(_casa(cenario) + 'fazenda/nova').content.decode()
    assert cliente_logado.post(_casa(cenario) + 'fazenda/nova', {'nome': 'Com Municipio', 'municipio': 'Sorriso'}).status_code == 302
    assert Fazenda.objects.get(nome='Com Municipio').municipio == 'Sorriso'


def test_municipio_longo_no_cadastro_volta_400_no_campo_de_municipio_e_nada_grava(cliente_logado, administradora, cenario):
    resposta = cliente_logado.post(_casa(cenario) + 'fazenda/nova', {'nome': 'Longa', 'municipio': 'm' * 201})
    html = resposta.content.decode()
    assert resposta.status_code == 400
    assert 'Informe um município de até 200 caracteres.' in html
    assert 'Informe um nome' not in html
    assert not Fazenda.objects.filter(nome='Longa').exists()


def test_municipio_longo_na_edicao_volta_400_e_nao_renomeia_nem_grava_evento(cliente_logado, administradora, cenario):
    resposta = cliente_logado.post(_fazenda(cenario) + 'editar', {'nome': 'F1 Outra', 'municipio': 'm' * 201})
    assert resposta.status_code == 400
    assert 'Informe um município de até 200 caracteres.' in resposta.content.decode()
    fazenda = Fazenda.objects.get(pk=cenario.f1.pk)
    assert (fazenda.nome, fazenda.municipio) == ('F1', '')
    assert not EventoAuditoria.objects.filter(acao='fazenda_renomeada', detalhes__nome_novo='F1 Outra').exists()


def test_nome_invalido_sem_municipio_no_post_reexibe_o_municipio_atual(cliente_logado, administradora, cenario):
    # Sem o campo no POST o serviço não mexe no município; o 400 tem de mostrar o valor atual, não o campo vazio.
    Fazenda.objects.filter(pk=cenario.f1.pk).update(municipio='Sorriso')
    resposta = cliente_logado.post(_fazenda(cenario) + 'editar', {'nome': ''})
    assert resposta.status_code == 400
    assert 'value="Sorriso"' in resposta.content.decode()
    assert Fazenda.objects.get(pk=cenario.f1.pk).municipio == 'Sorriso'


def test_editar_so_o_municipio_grava_e_audita_antigo_e_novo(cliente_logado, administradora, cenario):
    resposta = cliente_logado.post(_fazenda(cenario) + 'editar', {'nome': 'F1', 'municipio': 'Sorriso'})
    assert resposta.status_code == 302
    assert Fazenda.objects.get(pk=cenario.f1.pk).municipio == 'Sorriso'
    assert EventoAuditoria.objects.filter(
        acao='fazenda_renomeada', detalhes={'nome_antigo': 'F1', 'nome_novo': 'F1', 'municipio_antigo': '', 'municipio_novo': 'Sorriso'},
    ).exists()


def test_editar_fazenda_sem_permissao_de_renomear_e_negado_por_url_direta(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    assert cliente_logado.post(_fazenda(cenario) + 'editar', {'nome': 'X', 'municipio': 'Sorriso'}).status_code == 403
    assert Fazenda.objects.get(pk=cenario.f1.pk).municipio == ''


def test_editar_sem_o_campo_municipio_preserva_o_municipio(cliente_logado, administradora, cenario):
    # POST sem o campo `municipio` (ausente, não vazio) não pode apagar o município gravado.
    Fazenda.objects.filter(pk=cenario.f1.pk).update(municipio='Sorriso')
    resposta = cliente_logado.post(_fazenda(cenario) + 'editar', {'nome': 'F1 Nova'})
    assert resposta.status_code == 302
    fazenda = Fazenda.objects.get(pk=cenario.f1.pk)
    assert (fazenda.nome, fazenda.municipio) == ('F1 Nova', 'Sorriso')


def test_editar_com_municipio_vazio_enviado_limpa_o_municipio(cliente_logado, administradora, cenario):
    Fazenda.objects.filter(pk=cenario.f1.pk).update(municipio='Sorriso')
    resposta = cliente_logado.post(_fazenda(cenario) + 'editar', {'nome': 'F1 Nova', 'municipio': ''})
    assert resposta.status_code == 302
    assert Fazenda.objects.get(pk=cenario.f1.pk).municipio == ''


# --- exportação CSV (012 R30): GET /fazendas.csv ---


def _linhas_do_csv(resposta):
    import csv
    import io

    return list(csv.reader(io.StringIO(resposta.content.decode('utf-8')[1:]), delimiter=';'))


def test_csv_feliz_administrador_recebe_as_fazendas_da_empresa_em_csv_anexo(administradora, cliente_logado, cenario):
    resposta = cliente_logado.get('/fazendas.csv')
    assert resposta.status_code == 200
    assert resposta['Content-Type'] == 'text/csv; charset=utf-8'
    assert resposta['Content-Disposition'] == 'attachment; filename="fazendas.csv"'
    nomes = [linha[0] for linha in _linhas_do_csv(resposta)[1:]]
    assert nomes == ['F1', 'F2']  # FY é de outra empresa e não aparece


@pytest.mark.parametrize('base', ['curador'])
def test_csv_curador_de_base_exporta_e_aplica_o_filtro_da_busca(base, conta, cliente_logado, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x[base], cenario.x)
    resposta = cliente_logado.get('/fazendas.csv', {'busca': 'F2'})
    assert resposta.status_code == 200
    assert [linha[0] for linha in _linhas_do_csv(resposta)[1:]] == ['F2']


@pytest.mark.parametrize('base', ['tecnico', 'usuario'])
def test_csv_tecnico_e_usuario_negados_por_url_direta(base, conta, cliente_logado, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x[base], cenario.x)
    assert cliente_logado.get('/fazendas.csv').status_code == 403


def test_csv_curador_so_de_sub_area_negado(conta, cliente_logado, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['curador'], cenario.g1)
    assert cliente_logado.get('/fazendas.csv').status_code == 403


def test_csv_anonimo_vai_ao_login_e_nao_recebe_dado(cenario):
    resposta = Client().get('/fazendas.csv')
    assert resposta.status_code == 302
    assert resposta['Location'].startswith('/entrar')


def test_csv_metodo_errado_e_recusado(administradora, cliente_logado):
    assert cliente_logado.post('/fazendas.csv').status_code == 405


def test_csv_empresa_alheia_por_url_direta_nao_traz_linha_de_outra_empresa(conta, cliente_logado, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['curador'], cenario.x)
    resposta = cliente_logado.get('/fazendas.csv', {'empresa': cenario.y.pk})
    assert resposta.status_code == 403  # sem exportar na Y a rota nega, como o botão some (R30); a FY não sai


@pytest.mark.parametrize('valor', ['abc', '-1', '²', '1 2', '9' * 19, '9' * 4301])  # acima de 18 dígitos não é id; 4301 estoura o int()
def test_csv_empresa_com_valor_invalido_e_400(valor, administradora, cliente_logado):
    assert cliente_logado.get('/fazendas.csv', {'empresa': valor}).status_code == 400


def test_csv_injecao_de_formula_no_nome_chega_neutralizada(administradora, cliente_logado, cenario):
    Fazenda.objects.filter(pk=cenario.f1.pk).update(nome='=HYPERLINK("http://x")')
    linhas = _linhas_do_csv(cliente_logado.get('/fazendas.csv'))
    # A ordem por nome depende da collation do banco (pontuação pode ser ignorada): a linha procura-se pelo conteúdo.
    assert "'=HYPERLINK(\"http://x\")" in [linha[0] for linha in linhas[1:]]
    assert not any(linha[0].startswith('=') for linha in linhas)


def test_csv_sem_linha_nao_registra_evento_de_exportacao(administradora, cliente_logado, cenario):
    resposta = cliente_logado.get('/fazendas.csv', {'busca': 'segredo-de-busca'})
    assert resposta.status_code == 200
    assert _linhas_do_csv(resposta)[1:] == []
    assert not EventoAuditoria.objects.filter(acao='dados_exportados').exists()


def test_csv_registra_quantidade_e_nao_a_busca_quando_ha_linhas(administradora, cliente_logado, cenario):
    cliente_logado.get('/fazendas.csv', {'busca': 'F'})
    eventos = list(EventoAuditoria.objects.filter(acao='dados_exportados').values_list('empresa_id', 'detalhes'))
    assert eventos == [(cenario.x.pk, {'quantidade': 2})]
    assert 'busca' not in str(eventos)


# --- exportação de área em GeoJSON (spec 015, R16) ---


def _rota_da_area(cenario, estudo, tipo='divisao'):
    return f'{_fazenda(cenario)}estudo/{estudo.pk}/exportar.geojson?tipo={tipo}'


def _divisao_vigente(cenario, pessoa):
    estudo, camada, versao = nova_camada(cenario.f1, pessoa)
    feicao(versao, sub_area=cenario.t1, valores={'cultura': 'Soja'})
    item(revisao(estudo, pessoa), camada, versao, coluna_no='NOME')
    return estudo


def test_exportacao_de_area_entrega_geojson_e_audita(administradora, cliente_logado, cenario):
    estudo = _divisao_vigente(cenario, administradora)

    resposta = cliente_logado.get(_rota_da_area(cenario, estudo))

    assert resposta.status_code == 200
    assert resposta['Content-Type'] == 'application/geo+json'
    assert resposta['Content-Disposition'] == 'attachment; filename="area.geojson"'
    assert len(json.loads(resposta.content)['features']) == 1
    assert EventoAuditoria.objects.filter(acao='dados_exportados', alvo_id=estudo.pk).exists()


def test_exportacao_de_area_do_limite_entrega_geojson(administradora, cliente_logado, cenario):
    estudo, camada, versao = nova_camada(cenario.f1, administradora)
    feicao(versao, valores={'cultura': 'Soja'})
    item(revisao(estudo, administradora), camada, versao, limite=True)

    resposta = cliente_logado.get(_rota_da_area(cenario, estudo, tipo='limite'))

    assert resposta.status_code == 200
    assert resposta['Content-Type'] == 'application/geo+json'
    assert len(json.loads(resposta.content)['features']) == 1


def test_exportacao_de_area_sem_exportar_dados_da_404_por_url_direta(conta, cliente_logado, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    estudo = _divisao_vigente(cenario, conta.pessoa)

    resposta = cliente_logado.get(_rota_da_area(cenario, estudo))

    assert resposta.status_code == 404


def test_exportacao_de_area_de_outra_empresa_da_404(conta, cliente_logado, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    estudo, camada, versao = nova_camada(cenario.fy, conta.pessoa)
    item(revisao(estudo, conta.pessoa), camada, versao, coluna_no='NOME')

    resposta = cliente_logado.get(_rota_da_area(cenario, estudo))

    assert resposta.status_code == 404


def test_exportacao_de_area_com_tipo_invalido_sem_exportar_dados_da_404(conta, cliente_logado, cenario, conceder_direto):
    """Sem `exportar_dados` a resposta é sempre 404; o tipo inválido não vira 400 antes da permissão."""
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    estudo = _divisao_vigente(cenario, conta.pessoa)

    resposta = cliente_logado.get(_rota_da_area(cenario, estudo, tipo='poligono'))

    assert resposta.status_code == 404


def test_exportacao_de_area_com_tipo_invalido_com_acao_da_400(administradora, cliente_logado, cenario):
    estudo = _divisao_vigente(cenario, administradora)

    resposta = cliente_logado.get(_rota_da_area(cenario, estudo, tipo='poligono'))

    assert resposta.status_code == 400
    # Mensagem fixa do módulo, não o texto da exceção (CodeQL).
    assert resposta.content.decode() == 'tipo de exportação desconhecido'


@pytest.fixture
def divisao_antes_do_app(catalogo_da_corrida, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    return _divisao_vigente(cenario, conta.pessoa)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_exportacao_de_area_sob_o_papel_app_entrega_geojson(
        catalogo_da_corrida, cliente_logado, cenario, divisao_antes_do_app, como_app):
    # Antes da correção, a rota lia o Estudo fora de `com_permissao` e a RLS devolvia 404 para quem podia exportar.
    resposta = cliente_logado.get(_rota_da_area(cenario, divisao_antes_do_app))

    assert resposta.status_code == 200
    assert len(json.loads(resposta.content)['features']) == 1
