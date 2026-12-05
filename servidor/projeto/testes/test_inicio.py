"""Início (R9, R22; A7): convites pendentes com Aceitar e Recusar, fazendas acessíveis e o estado vazio."""

import re
from datetime import date

import pytest
from django.test import Client
from django.utils import timezone

from catalogo.testes.suporte_area import feicao, item, nova_camada, revisao
from comum.auditoria import auditar
from permissao.models import Concessao, Convite
from projeto.inicio import alvo_visivel, saudacao
from projeto.testes.conftest import SENHA
from territorio.cadastro import arquivar


def _chave_em(html):
    achada = re.search(r'name="csrfmiddlewaretoken" value="([^"]+)"', html)
    assert achada is not None
    return achada.group(1)


def _entrar_com_csrf(conta):
    cliente = Client(enforce_csrf_checks=True)
    chave = _chave_em(cliente.get('/entrar').content.decode())
    cliente.post('/entrar', {'cpf': conta.cpf, 'senha': SENHA, 'csrfmiddlewaretoken': chave})
    return cliente


def _sem_nonce(resposta):
    return re.sub(rb'name="csrfmiddlewaretoken" value="[^"]+"|nonce="[^"]+"', b'', resposta.content)


def _chave_da_pagina(cliente):
    return _chave_em(cliente.get('/').content.decode())


def test_sem_convite_nem_fazenda_diz_sem_pendencias(cliente_logado):
    html = cliente_logado.get('/').content.decode()
    assert 'Sem pendências.' in html
    assert 'Convites' not in html


def test_convite_aparece_com_empresa_cargo_validade_e_os_dois_botoes(cliente_logado, convite_pendente):
    html = cliente_logado.get('/').content.decode()
    assert 'Empresa X' in html
    assert 'Cargo Usuário · vale até' in html
    assert f'/convites/{convite_pendente.pk}/aceitar' in html
    assert f'/convites/{convite_pendente.pk}/recusar' in html
    assert 'Sem pendências.' not in html


def test_aceitar_cria_a_concessao_e_o_convite_sai_da_lista(cliente_logado, convite_pendente, conta, cenario):
    assert not Concessao.objects.filter(pessoa=conta.pessoa).exists()
    resposta = cliente_logado.post(f'/convites/{convite_pendente.pk}/aceitar')
    assert (resposta.status_code, resposta['Location']) == (302, '/')
    assert Concessao.objects.filter(pessoa=conta.pessoa, fazenda=cenario.f1).exists()
    html = cliente_logado.get('/').content.decode()
    assert f'/convites/{convite_pendente.pk}/' not in html
    assert 'F1' in html  # a fazenda aparece em "Suas fazendas"


def test_recusar_tira_o_convite_sem_criar_concessao(cliente_logado, convite_pendente, conta):
    resposta = cliente_logado.post(f'/convites/{convite_pendente.pk}/recusar')
    assert resposta.status_code == 302
    assert not Concessao.objects.filter(pessoa=conta.pessoa).exists()
    assert Convite.objects.get(pk=convite_pendente.pk).recusado_em is not None
    assert 'Sem pendências.' in cliente_logado.get('/').content.decode()


def test_aceitar_e_recusar_exigem_csrf(conta, convite_pendente):
    cliente = _entrar_com_csrf(conta)
    for acao in ('aceitar', 'recusar'):
        assert cliente.post(f'/convites/{convite_pendente.pk}/{acao}').status_code == 403
    assert not Concessao.objects.filter(pessoa=conta.pessoa).exists()
    resposta = cliente.post(f'/convites/{convite_pendente.pk}/aceitar', {'csrfmiddlewaretoken': _chave_da_pagina(cliente)})
    assert resposta.status_code == 302


def test_consulta_nao_responde_ao_convite(cliente_logado, convite_pendente):
    assert cliente_logado.get(f'/convites/{convite_pendente.pk}/aceitar').status_code == 405
    assert cliente_logado.get(f'/convites/{convite_pendente.pk}/recusar').status_code == 405


def test_convite_de_outra_pessoa_e_convite_inexistente_dao_o_mesmo_404(cliente_logado, convite_pendente, fabrica_pessoa):
    outra = fabrica_pessoa('Outra pessoa')
    Convite.objects.filter(pk=convite_pendente.pk).update(pessoa=outra)
    alheio = cliente_logado.post(f'/convites/{convite_pendente.pk}/aceitar')
    inexistente = cliente_logado.post('/convites/999999/aceitar')
    assert (alheio.status_code, inexistente.status_code) == (404, 404)
    assert _sem_nonce(alheio) == _sem_nonce(inexistente)  # o nonce da política de conteúdo muda a cada resposta
    assert not Concessao.objects.filter(pessoa=outra).exists()


def test_convite_ja_respondido_volta_ao_inicio_com_o_motivo_sem_segunda_concessao(cliente_logado, convite_pendente, conta):
    cliente_logado.post(f'/convites/{convite_pendente.pk}/recusar')
    resposta = cliente_logado.post(f'/convites/{convite_pendente.pk}/aceitar')
    assert (resposta.status_code, resposta['Location']) == (302, '/?erro=convite_encerrado')  # recarregar não repete o POST
    assert 'Convite já respondido.' in cliente_logado.get(resposta['Location']).content.decode()
    assert not Concessao.objects.filter(pessoa=conta.pessoa).exists()


def test_quem_convidou_sem_autoridade_nao_revela_o_motivo_a_convidada(cliente_logado, convite_pendente, conta):
    quem = convite_pendente.convidado_por
    Concessao.objects.filter(pessoa=quem).update(revogada_em=timezone.now(), revogada_por=quem)
    resposta = cliente_logado.post(f'/convites/{convite_pendente.pk}/aceitar')
    assert resposta['Location'] == '/?erro=convite_indisponivel'
    html = cliente_logado.get(resposta['Location']).content.decode()
    assert 'Não foi possível responder ao convite.' in html
    assert 'Quem convidou' not in html
    assert not Concessao.objects.filter(pessoa=conta.pessoa).exists()


def test_o_texto_do_erro_vem_da_tabela_e_nunca_do_endereco(cliente_logado):
    html = cliente_logado.get('/?erro=<script>alert(1)</script>').content.decode()
    assert 'alert(1)' not in html
    assert 'aviso-erro' not in html


def test_sessao_vencida_no_post_volta_ao_inicio_e_nao_a_um_endereco_que_so_aceita_post(conta, convite_pendente):
    resposta = Client().post(f'/convites/{convite_pendente.pk}/aceitar')
    assert resposta['Location'] == '/entrar'  # sem `proximo`: GET no endereço do POST daria 405


def test_deslogado_vai_a_entrada_com_a_pagina_pedida():
    resposta = Client().get('/')
    assert resposta.status_code == 302
    assert resposta['Location'].startswith('/entrar?proximo=')
    assert Client().post('/convites/1/aceitar').status_code == 302


def test_senha_temporaria_so_alcanca_a_troca(cliente_logado, conta):
    conta.pessoa.deve_trocar_senha = True
    conta.pessoa.save(update_fields=['deve_trocar_senha'])
    assert cliente_logado.get('/').status_code == 302
    assert cliente_logado.get('/')['Location'].startswith('/trocar-senha')
    assert cliente_logado.post('/convites/1/aceitar')['Location'].startswith('/trocar-senha')


def test_administrador_da_plataforma_escolhe_a_empresa_no_seletor_e_o_inicio_nao_lista_empresas(cliente_logado, conta, cenario):
    """A lista de empresas do Início saiu (telas.md §2): o seletor do menu cobre as duas empresas (Q24)."""
    conta.pessoa.administrador_plataforma = True
    conta.pessoa.save(update_fields=['administrador_plataforma'])
    html = cliente_logado.get('/').content.decode()
    assert '<h2>Empresas</h2>' not in html
    assert f'name="escolhida" value="{cenario.x.pk}"' in html
    assert f'name="escolhida" value="{cenario.y.pk}"' in html


def test_atalho_aparece_so_a_quem_tem_a_acao(cliente_logado, conta, cenario, conceder_direto, monkeypatch):
    from projeto import menu

    monkeypatch.setattr(menu, 'ATALHOS', (menu.Atalho('Convidar pessoa', '/x/', 'convidar_pessoa'),))
    assert '<h2>Atalhos</h2>' not in cliente_logado.get('/').content.decode()
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = cliente_logado.get('/').content.decode()
    assert '<h2>Atalhos</h2>' in html
    assert '<a href="/x/">Convidar pessoa</a>' in html
    assert html.count('<h2>Atalhos</h2>') == 1  # o painel de atalhos não se repete (A28)


def _admin_x(conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)


def test_inicio_mostra_atalho_de_frequencia_e_os_controles(cliente_logado, conta, cenario, conceder_direto):
    from permissao.uso import registrar_uso

    _admin_x(conta, cenario, conceder_direto)
    registrar_uso(conta.pessoa, 'gerenciar_cargo')
    html = cliente_logado.get('/').content.decode()
    assert f'<a href="/empresa/{cenario.x.pk}/cargos/">Cargos</a>' in html
    assert 'Fixar Cargos' in html
    assert 'Ocultar Cargos' in html
    assert 'Ocultar Convidar pessoa' in html
    assert 'Fixar Convidar pessoa' not in html  # fixo do papel só oculta
    assert '>Cadastrar fazenda</a>' not in html  # sem uso e sem fixar: fora da lista de atalhos (o botão Nova fazenda é outro)
    assert 'Mais atalhos' in html
    assert 'Fixar Cadastrar fazenda' in html  # mas pode ser fixado mesmo sem nunca ter sido usado


def test_fixar_ocultar_e_mostrar_pelo_inicio(cliente_logado, conta, cenario, conceder_direto):
    from permissao.uso import registrar_uso

    _admin_x(conta, cenario, conceder_direto)
    registrar_uso(conta.pessoa, 'criar_fazenda')  # com uso, o atalho volta por frequência depois de Mostrar
    assert cliente_logado.post('/atalhos/criar_fazenda', {'estado': 'fixar'}).status_code == 302
    assert 'Desafixar Cadastrar fazenda' in cliente_logado.get('/').content.decode()
    cliente_logado.post('/atalhos/criar_fazenda', {'estado': 'ocultar'})
    html = cliente_logado.get('/').content.decode()
    assert 'Mostrar Cadastrar fazenda' in html
    assert 'Atalhos ocultos' in html
    assert '>Cadastrar fazenda</a>' not in html
    cliente_logado.post('/atalhos/criar_fazenda', {'estado': 'mostrar'})
    html = cliente_logado.get('/').content.decode()
    assert 'Atalhos ocultos' not in html
    assert 'Fixar Cadastrar fazenda' in html


def test_fixar_atalho_ainda_nao_usado_pelo_mais_atalhos(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    cliente_logado.post('/atalhos/gerenciar_cargo', {'estado': 'fixar'})
    html = cliente_logado.get('/').content.decode()
    assert f'<a href="/empresa/{cenario.x.pk}/cargos/">Cargos</a>' in html
    assert 'Desafixar Cargos' in html


def test_escolher_atalho_recusa_acao_desconhecida_e_estado_invalido(cliente_logado, conta, cenario, conceder_direto):
    from permissao.models import UsoAcao

    _admin_x(conta, cenario, conceder_direto)
    assert cliente_logado.post('/atalhos/nao_existe', {'estado': 'fixar'}).status_code == 404
    assert cliente_logado.post('/atalhos/criar_fazenda', {'estado': 'apagar'}).status_code == 400
    assert cliente_logado.post('/atalhos/criar_fazenda', {}).status_code == 400
    assert not UsoAcao.objects.exists()


def test_escolher_atalho_exige_post_entrada_e_csrf(conta, cenario, conceder_direto):
    anonimo = Client()
    assert anonimo.get('/atalhos/criar_fazenda').status_code == 405
    assert anonimo.post('/atalhos/criar_fazenda', {'estado': 'fixar'}).status_code == 302  # volta à tela de entrada
    cliente = _entrar_com_csrf(conta)
    assert cliente.post('/atalhos/criar_fazenda', {'estado': 'fixar'}).status_code == 403  # sem token


def test_escolher_atalho_grava_so_na_linha_da_propria_pessoa(cliente_logado, conta, cenario, conceder_direto, fabrica_pessoa):
    from permissao.models import UsoAcao

    outra = fabrica_pessoa('Outra')
    cliente_logado.post('/atalhos/criar_fazenda', {'estado': 'ocultar'})
    assert list(UsoAcao.objects.values_list('pessoa_id', 'oculto')) == [(conta.pessoa.pk, True)]
    assert not UsoAcao.objects.filter(pessoa=outra).exists()


# --- Início da spec 012 (T8.4): saudação, indicadores, fazendas, atividade, avisos e botões de envio ---------------------

@pytest.mark.parametrize(('nome', 'hora', 'esperado'), [
    ('Ana Paula Souza', 0, 'Bom dia, Ana'),
    ('Ana Paula Souza', 11, 'Bom dia, Ana'),
    ('Ana', 12, 'Boa tarde, Ana'),
    ('Ana', 17, 'Boa tarde, Ana'),
    ('Ana', 18, 'Boa noite, Ana'),
    ('Ana', 23, 'Boa noite, Ana'),
    ('   ', 9, 'Bom dia'),  # nome só de espaço: sem primeiro nome, só o período
    (None, 20, 'Boa noite'),
])
def test_saudacao_muda_com_a_hora_e_usa_o_primeiro_nome(nome, hora, esperado):
    assert saudacao(nome, hora) == esperado


def test_sem_empresa_escolhida_nao_ha_indicadores_nem_fazendas(cliente_logado):
    html = cliente_logado.get('/').content.decode()
    assert 'Área mapeada' not in html  # painel de empresa oculto: ausente, não zero
    assert 'Fazendas recentes' not in html
    assert 'Atividade recente' not in html


def test_com_empresa_mostra_os_quatro_indicadores_com_sem_dados_e_zero_como_numero(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    html = cliente_logado.get('/').content.decode()
    for rotulo in ('Área mapeada', 'Talhões', 'Camadas pendentes', 'Última ortofoto'):
        assert rotulo in html
    assert 'data-sem-dado=""' in html  # área sem vigência e ortofoto sem envio: "Sem dados", nunca zero
    assert 'Nenhuma ortofoto enviada' in html
    assert 'Sem informação' in html  # sem área, a fonte e a data do indicador também são ausentes
    assert '<span class="ag-indicador-valor">1</span>' in html  # o talhão T1 da F1
    assert '<span class="ag-indicador-valor">0</span>' in html  # nenhuma camada pendente é zero, não "Sem dados"
    assert 'Revisar agora' not in html  # sem pendência, sem link


def test_indicador_de_area_mostra_valor_formatado_com_fonte_e_data(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    arquivar(conta.pessoa, cenario.f2)  # só a F1 conta no escopo
    estudo, camada, versao = nova_camada(cenario.f1, conta.pessoa, data_referencia=date(2026, 1, 15))
    feicao(versao)
    item(revisao(estudo, conta.pessoa), camada, versao, limite=True)

    html = cliente_logado.get('/').content.decode()

    # Área em pt-BR (vírgula decimal e ponto de milhar), com a fonte (camada e revisão) e a data da versão.
    assert re.search(r'<span class="ag-indicador-valor">\d{1,3}(?:\.\d{3})*,\d<small>ha</small></span>', html)
    assert 'revisão 1 · 15/01/2026' in html
    assert 'Sem informação' not in html.split('Área mapeada', 1)[1].split('</div>', 1)[0]


def test_camadas_pendentes_com_contagem_mostram_revisar_agora_com_link(cliente_logado, conta, cenario, conceder_direto, monkeypatch):
    from territorio import indicadores

    _admin_x(conta, cenario, conceder_direto)
    monkeypatch.setattr(indicadores, 'contar_pendencias', lambda pessoa: 2)
    html = cliente_logado.get('/').content.decode()
    assert '<a class="ag-indicador-rodape" href="/camadas/">Revisar agora</a>' in html
    assert '<span class="ag-indicador-valor">2</span>' in html


def test_fazendas_recentes_sao_so_da_empresa_escolhida(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    html = cliente_logado.get('/').content.decode()
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/"' in html
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f2.pk}/"' in html
    assert f'/fazenda/{cenario.fy.pk}/' not in html  # fazenda de outra empresa fica de fora (negativo)
    assert 'Ver todas' in html


def test_atividade_aparece_com_ver_atividade_e_o_evento_visivel_entra(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    html = cliente_logado.get('/').content.decode()
    assert 'Atividade recente' in html
    assert 'Nenhuma atividade recente.' in html  # tem a permissão e não há evento: o painel fica, vazio
    auditar('fazenda_criada', conta.pessoa, cenario.f1, cenario.x.pk, {'nome': 'F1'})
    html = cliente_logado.get('/').content.decode()
    assert 'Fazenda: F1' in html
    assert 'Nenhuma atividade recente.' not in html


def test_sem_ver_atividade_o_painel_some(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)  # o Usuário vê a empresa, mas não a atividade
    html = cliente_logado.get('/').content.decode()
    assert 'Área mapeada' in html
    assert 'Atividade recente' not in html


def test_aceitar_mostra_o_aviso_com_o_nome_da_empresa_uma_vez(cliente_logado, convite_pendente):
    resposta = cliente_logado.post(f'/convites/{convite_pendente.pk}/aceitar')
    assert resposta['Location'] == '/'
    assert 'Convite aceito. A Empresa X já aparece no seletor.' in cliente_logado.get('/').content.decode()
    assert 'Convite aceito.' not in cliente_logado.get('/').content.decode()  # o aviso sai depois de mostrado


def test_recusar_mostra_o_aviso_de_recusa(cliente_logado, convite_pendente):
    cliente_logado.post(f'/convites/{convite_pendente.pk}/recusar')
    assert 'Convite recusado.' in cliente_logado.get('/').content.decode()


def test_resposta_recusada_nao_mostra_aviso_de_sucesso(cliente_logado, convite_pendente):
    cliente_logado.post(f'/convites/{convite_pendente.pk}/recusar')
    resposta = cliente_logado.post(f'/convites/{convite_pendente.pk}/aceitar')
    assert resposta['Location'] == '/?erro=convite_encerrado'
    html = cliente_logado.get(resposta['Location']).content.decode()
    assert 'Convite já respondido.' in html
    assert 'Convite aceito.' not in html


def test_enviar_camada_com_varias_fazendas_leva_a_escolha_da_empresa(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)  # o Administrador publica nas duas fazendas da empresa X
    html = cliente_logado.get('/').content.decode()
    assert f'href="/camadas/nova/?empresa={cenario.x.pk}"' in html
    assert '>Enviar camada</a>' in html


def test_enviar_camada_com_uma_fazenda_vai_direto_ao_envio_dela(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.f1)  # só F1
    html = cliente_logado.get('/').content.decode()
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/camadas/novo"' in html
    assert 'Nova fazenda' not in html  # criar fazenda é da empresa inteira: só F1 não basta


def test_nova_fazenda_com_criar_fazenda_leva_ao_formulario_da_empresa(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    html = cliente_logado.get('/').content.decode()
    assert f'href="/empresa/{cenario.x.pk}/fazenda/nova"' in html
    assert '>Nova fazenda</a>' in html


def test_sem_permissao_nao_ha_botao_de_envio_nem_de_nova_fazenda(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    html = cliente_logado.get('/').content.decode()
    assert 'Enviar camada' not in html
    assert 'Nova fazenda' not in html


def test_inicio_nao_tem_o_nome_antigo_do_produto_nem_estilo_inline(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    html = cliente_logado.get('/').content.decode()
    assert html.count('<html') == 1
    assert 'phati' not in html.lower()
    assert 'style="' not in html


def test_formularios_de_convite_e_de_atalho_levam_o_token_csrf_na_pagina(cliente_logado, conta, cenario, conceder_direto, convite_pendente):
    """Regressão (E012, `only` no include do painel): o cliente de teste não checa CSRF, então a presença do token é conferida aqui.
    Um formulário sem `csrfmiddlewaretoken` dá "Formulário vencido" no navegador, e não aparece nos testes de POST."""
    _admin_x(conta, cenario, conceder_direto)
    html = cliente_logado.get('/').content.decode()
    formularios = re.findall(r'<form method="post" action="/(?:atalhos|convites)/[^"]+"[^>]*>(.{0,200})', html, re.S)
    assert len(formularios) >= 3  # Aceitar, Recusar e ao menos um atalho
    assert all('name="csrfmiddlewaretoken"' in formulario for formulario in formularios)


@pytest.mark.parametrize(('alvo', 'esperado'), [
    ('Fazenda: F1', 'Fazenda: F1'),  # alvo com nome sai
    ('Acesso', ''),  # rótulo nu, sem nome, só repetiria o rótulo da linha
    ('Pessoa', ''),
    ('', ''),
])
def test_alvo_so_aparece_com_nome(alvo, esperado):
    assert alvo_visivel(alvo) == esperado


def test_atividade_nao_repete_o_rotulo_do_alvo_sem_nome(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    auditar('pessoa_criada', conta.pessoa, conta.pessoa, cenario.x.pk, {'nome': 'Fulana'})
    html = cliente_logado.get('/').content.decode()
    assert 'ag-atividade-item' in html  # o evento entrou
    assert '<span class="ag-atividade-quem">Pessoa</span>' not in html


def test_pe_da_casca_mostra_sem_cargo_ou_administrador_da_plataforma(cliente_logado, conta, cenario, conceder_direto):
    html = cliente_logado.get('/').content.decode()
    assert 'Sem cargo' in html  # sem concessão e sem empresa
    conta.pessoa.administrador_plataforma = True
    conta.pessoa.save(update_fields=['administrador_plataforma'])
    html = cliente_logado.get('/').content.decode()
    assert 'Administrador da plataforma' in html
    assert 'Sem cargo' not in html


def test_fazendas_recentes_tem_municipio_embaixo_selo_e_legenda_so_para_leitor(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    html = cliente_logado.get('/').content.decode()
    assert '<caption class="so-leitor">Fazendas recentes</caption>' in html
    assert '<th scope="col">Situação</th>' in html
    assert '<th scope="col">Município</th>' not in html  # o município fica na segunda linha de Fazenda
    assert 'class="ag-celula-sub">Sem dados</div>' in html
    assert 'data-clicavel=""' in html  # a linha inteira abre a fazenda (JS da tela Fazendas)


def test_atalhos_sao_linhas_e_o_painel_tem_espaco_acima_da_grade(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    html = cliente_logado.get('/').content.decode()
    assert '<div class="ag-inicio-atalhos">' in html
    assert '<li class="ag-atalho"><a href=' in html
    assert 'Ocultar Convidar pessoa' in html  # rótulos acessíveis de antes


def test_descricao_do_cabecalho_nomeia_a_empresa_escolhida(cliente_logado, conta, cenario, conceder_direto):
    _admin_x(conta, cenario, conceder_direto)
    assert 'O que precisa da sua atenção na Empresa X.' in cliente_logado.get('/').content.decode()


def test_descricao_sem_empresa_nao_inventa_nome(cliente_logado):
    html = cliente_logado.get('/').content.decode()
    assert 'O que precisa da sua atenção.' in html
    assert 'O que precisa da sua atenção na' not in html


# Papel `app` (produção, com RLS): o Início e as respostas de Aceitar e Recusar não podem ler empresa, fazenda ou
# convite fora de `com_permissao`. Sem as variáveis de RLS o banco devolve zero linhas e a página cai em 500 (PR 106, P1).
@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_aceitar_pelo_inicio_sob_o_papel_app_mostra_o_aviso(catalogo, cliente_logado, convite_pendente, cenario, como_app):
    resposta = cliente_logado.post(f'/convites/{convite_pendente.pk}/aceitar', follow=True)
    assert resposta.status_code == 200
    assert f'Convite aceito. A {cenario.x.nome} já aparece no seletor.' in resposta.content.decode()


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_recusar_pelo_inicio_sob_o_papel_app_mostra_o_aviso(catalogo, cliente_logado, convite_pendente, como_app):
    resposta = cliente_logado.post(f'/convites/{convite_pendente.pk}/recusar', follow=True)
    assert resposta.status_code == 200
    assert 'Convite recusado.' in resposta.content.decode()


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_aceitar_ou_recusar_convite_inexistente_sob_o_papel_app_da_404(catalogo, cliente_logado, como_app):
    assert cliente_logado.post('/convites/999999/aceitar').status_code == 404
    assert cliente_logado.post('/convites/999999/recusar').status_code == 404


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_aceitar_duas_vezes_sob_o_papel_app_volta_com_o_motivo(catalogo, cliente_logado, convite_pendente, como_app):
    cliente_logado.post(f'/convites/{convite_pendente.pk}/aceitar')
    resposta = cliente_logado.post(f'/convites/{convite_pendente.pk}/aceitar', follow=True)
    assert resposta.status_code == 200
    assert 'Convite já respondido.' in resposta.content.decode()


@pytest.fixture
def admin_de_x_antes_do_app(conta, cenario, conceder_direto):
    """Concessão gravada como dono: depois de `como_app` a escrita passaria pela RLS (`concessao` não aceita o papel app)."""
    _admin_x(conta, cenario, conceder_direto)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_inicio_com_admin_da_empresa_sob_o_papel_app_renderiza_tudo(catalogo, cliente_logado, admin_de_x_antes_do_app, convite_pendente, como_app):
    # Admin de X: indicadores, fazendas recentes, atividade (o convite criado gera evento) e convite pendente na mesma página.
    resposta = cliente_logado.get('/')
    html = resposta.content.decode()
    assert resposta.status_code == 200
    assert 'O que precisa da sua atenção na Empresa X.' in html
    assert f'/convites/{convite_pendente.pk}/aceitar' in html


@pytest.fixture
def usuario_de_f1_antes_do_app(conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)


@pytest.mark.django_db(transaction=True, databases=['default', 'app'])
def test_inicio_com_usuario_de_fazenda_sob_o_papel_app_mostra_a_fazenda(catalogo, cliente_logado, usuario_de_f1_antes_do_app, como_app):
    resposta = cliente_logado.get('/')
    assert resposta.status_code == 200
    assert 'F1' in resposta.content.decode()
