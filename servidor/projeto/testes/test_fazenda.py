"""Página da fazenda (R11, R22; A6, A9; spec 012 R21, R31): nome, empresa, árvore em leitura, sem botão de criar, cabeçalho
com ações e abas (Mapa, Divisão e Camadas) cujos contadores respeitam o alcance."""

import re
from datetime import date
from uuid import uuid4

import pytest
from django.contrib.gis.geos import GEOSGeometry
from django.test import Client

from catalogo.models import Camada, Estudo, Feicao, Tema, VersaoCamada
from catalogo.testes.suporte_area import atributo, feicao, item, nova_camada, revisao
from catalogo.testes.suporte_revisao import na_revisao_vigente
from permissao.models import CategoriaDado
from projeto.testes.suporte_anexos_contagem import anexo, anexo_arquivado, anexo_eliminado, cargo_sem_baixar, cliente_com_concessao
from territorio.models import Fazenda, SubArea


def _sem_nonce(resposta):
    return re.sub(rb'name="csrfmiddlewaretoken" value="[^"]+"|nonce="[^"]+"', b'', resposta.content)


def _caminho(empresa, fazenda):
    return f'/empresa/{empresa.pk}/fazenda/{fazenda.pk}/'


def _cabecalho_anexos(html):
    """Trecho da seção "Anexos" (do título ao fim do painel), para não casar contagem de outra seção."""
    return html.split('>Anexos</h2>', 1)[1].split('</section>', 1)[0] if '>Anexos</h2>' in html else ''


def _divisao(empresa, fazenda):
    return f'{_caminho(empresa, fazenda)}?aba=divisao'


def _sem_valor_aleatorio(texto):
    # Nonce do CSP e token CSRF mudam a cada resposta e podem conter "G1", "T1" ou "FY": a checagem de ausência não pode vê-los.
    return re.sub(r'nonce="[^"]*"|csrfmiddlewaretoken" value="[^"]*"', '', texto)


def _conteudo(resposta):
    return _sem_valor_aleatorio(resposta.content.decode()).split('<main')[1]


def _secao_da_divisao(conteudo):
    """Só o que a aba Divisão mostra: o cabeçalho (com o botão Compartilhar) fica de fora das checagens de botão."""
    return conteudo.split('<h2>Divisão da fazenda</h2>')[1]


def _camada_na_fazenda(fazenda, enviou, sub_area=None):
    """Camada sintética com uma versão; `sub_area` põe uma feição nela (sem ela, a camada vale para a fazenda inteira)."""
    sufixo = uuid4().hex
    tema = Tema.objects.create(empresa=fazenda.empresa, nome=f'Tema {sufixo}')
    estudo = Estudo.objects.create(empresa=fazenda.empresa, fazenda=fazenda, tema=tema, nome=f'Estudo {sufixo}')
    camada = Camada.objects.create(estudo=estudo, empresa=fazenda.empresa, fazenda=fazenda, nome=f'Camada {sufixo}')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=fazenda.empresa, fazenda=fazenda, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintetico', hash_original='a' * 64, caminho_original='x.bin', enviada_por=enviou,
    )
    if sub_area is not None:
        geometria = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)
        Feicao.objects.create(versao=versao, empresa=fazenda.empresa, fazenda=fazenda, geometria=geometria, sub_area=sub_area, valores={})
    na_revisao_vigente(camada, enviou)  # spec 015, R9: a leitura só vê camada com item na revisão atual
    return camada


def test_ficha_mostra_so_ativos_no_cabecalho_da_secao_anexos(cliente_logado, conta, cenario, conceder_direto, arm):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    anexo(cenario, cenario.f1, autor=conta.pessoa)
    anexo(cenario, cenario.f1, autor=conta.pessoa)
    anexo_arquivado(cenario, cenario.f1, conta.pessoa)  # fora da contagem (decisão 20)
    anexo_eliminado(cenario, cenario.f1, conta.pessoa)
    texto = _cabecalho_anexos(_conteudo(cliente_logado.get(_caminho(cenario.x, cenario.f1))))
    assert re.findall(r'\d+ anexos?', texto) == ['2 anexos']


def test_ficha_singular_e_zero_com_permissao(cliente_logado, conta, cenario, conceder_direto, arm):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    anexo(cenario, cenario.f1, autor=conta.pessoa)
    assert re.findall(r'\d+ anexos?', _cabecalho_anexos(_conteudo(cliente_logado.get(_caminho(cenario.x, cenario.f1))))) == ['1 anexo']
    assert re.findall(r'\d+ anexos?', _cabecalho_anexos(_conteudo(cliente_logado.get(_caminho(cenario.x, cenario.f2))))) == ['0 anexos']


def test_ficha_sem_baixar_nao_tem_secao_nem_numero(cpf_novo, conceder_direto, cenario, conta, arm):
    documento = anexo(cenario, cenario.f1, autor=conta.pessoa)
    # Com a categoria do anexo: a permissão de baixar é o que falta, então é ela que esconde o número.
    cliente = cliente_com_concessao(cpf_novo, conceder_direto, cargo_sem_baixar(cenario), cenario.x, (documento.categoria_dado,))
    conteudo = _conteudo(cliente.get(_caminho(cenario.x, cenario.f1)))
    assert '>Anexos</h2>' not in conteudo
    assert re.findall(r'\d+ anexos?', conteudo) == []


def test_ficha_tecnico_sem_categoria_nao_tem_numero(cpf_novo, conceder_direto, cenario, conta, arm):
    anexo(cenario, cenario.f1, autor=conta.pessoa)
    cliente = cliente_com_concessao(cpf_novo, conceder_direto, cenario.cargos_x['tecnico'], cenario.x)  # sem categoria de dado
    assert re.findall(r'\d+ anexos?', _conteudo(cliente.get(_caminho(cenario.x, cenario.f1)))) == []


def test_ficha_sem_armazenamento_mostra_o_numero_do_banco(cliente_logado, conta, cenario, conceder_direto):
    """P12 (2026-12-07): sem `CLOUDINARY_URL` a contagem segue, porque é do banco e o link conta; nunca um zero fabricado."""
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    anexo(cenario, cenario.f1, autor=conta.pessoa)
    assert re.findall(r'\d+ anexos?', _conteudo(cliente_logado.get(_caminho(cenario.x, cenario.f1)))) == ['1 anexo']


def test_ficha_de_fazenda_de_outra_empresa_da_404_sem_numero(cliente_logado, conta, cenario, conceder_direto, arm):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    anexo(cenario, cenario.fy, autor=conta.pessoa)
    resposta = cliente_logado.get(_caminho(cenario.y, cenario.fy))
    assert resposta.status_code == 404
    assert b'anexo' not in resposta.content


def test_arvore_de_tres_niveis_aparece_aninhada(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    SubArea.objects.create(empresa=cenario.x, fazenda=cenario.f1, pai=cenario.t1, nivel=3, nome='Parcela P1')
    html = cliente_logado.get(_divisao(cenario.x, cenario.f1)).content.decode()
    assert '<h1>F1</h1>' in html
    assert 'Empresa X' in html
    # Procura a partir da árvore: o `nonce` aleatório do `<head>` pode conter "G1" ou "T1" e quebrar a ordem às vezes.
    arvore = html[html.index('<ul class="ag-arvore">'):]
    ordem = [arvore.index(nome) for nome in ('G1', 'T1', 'Parcela P1', 'G2')]
    assert ordem == sorted(ordem)
    assert html.count('<ul class="ag-arvore">') == 3  # raiz, filhos de G1 e filhos de T1; G2 e a parcela não abrem lista


def test_fazenda_sem_sub_areas_oferece_cadastrar_so_a_quem_a_permissao_efetiva_permite(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    conteudo = _conteudo(cliente_logado.get(_divisao(cenario.x, cenario.f2)))
    assert 'Sem sub-áreas cadastradas.' in conteudo
    # "Mais ações", o botão "Sub-área" do painel e o vazio levam ao cadastro: três links, nenhum botão no conteúdo da aba
    assert conteudo.count(f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f2.pk}/sub-area/nova"') == 3
    assert '<button' not in _secao_da_divisao(conteudo)


def test_fazenda_sem_sub_areas_so_texto_para_quem_so_le(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    conteudo = _conteudo(cliente_logado.get(_divisao(cenario.x, cenario.f2)))
    assert 'Sem sub-áreas cadastradas.' in conteudo
    assert 'Cadastrar sub-área' not in conteudo
    assert '<form' not in conteudo
    assert '<button' not in _secao_da_divisao(conteudo)


def test_acesso_so_a_uma_sub_area_mostra_ela_e_as_descendentes(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.t1)
    SubArea.objects.create(empresa=cenario.x, fazenda=cenario.f1, pai=cenario.t1, nivel=3, nome='Parcela P1')
    conteudo = _conteudo(cliente_logado.get(_divisao(cenario.x, cenario.f1)))
    assert 'T1' in conteudo
    assert 'Parcela P1' in conteudo  # descendente da sub-área concedida (Sourcery, PR #21)
    assert 'G1' not in conteudo
    assert 'G2' not in conteudo


def test_fazenda_de_outra_empresa_e_inexistente_dao_o_mesmo_404(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    de_fora = cliente_logado.get(_caminho(cenario.y, cenario.fy))
    cruzada = cliente_logado.get(f'/empresa/{cenario.x.pk}/fazenda/{cenario.fy.pk}/')
    inexistente = cliente_logado.get(f'/empresa/{cenario.x.pk}/fazenda/999999/')
    assert [r.status_code for r in (de_fora, cruzada, inexistente)] == [404, 404, 404]
    assert _sem_nonce(de_fora) == _sem_nonce(cruzada) == _sem_nonce(inexistente)
    assert b'Empresa Y' not in _sem_nonce(de_fora)
    assert b'FY' not in _sem_nonce(de_fora)  # nonce e token CSRF são aleatórios e podem conter 'FY'


def test_pessoa_sem_concessao_e_pessoa_de_outra_empresa_recebem_404(cliente_logado, conta, cenario, conceder_direto):
    assert cliente_logado.get(_caminho(cenario.x, cenario.f1)).status_code == 404
    conceder_direto(conta.pessoa, cenario.cargos_y['administrador'], cenario.y)
    assert cliente_logado.get(_caminho(cenario.x, cenario.f1)).status_code == 404


def test_irma_sem_concessao_da_mesma_empresa_recebe_404(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    assert cliente_logado.get(_caminho(cenario.x, cenario.f1)).status_code == 200
    assert cliente_logado.get(_caminho(cenario.x, cenario.f2)).status_code == 404


def test_trilha_da_faixa_tem_um_link_para_a_empresa_e_outro_para_a_fazenda(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    resposta = cliente_logado.get(_caminho(cenario.x, cenario.f1))
    trilha = resposta.content.decode().split('<ol class="ag-trilha"')[1].split('</ol>')[0]
    assert re.findall(r'<li(?: aria-current="page")?>([^<]+)</li>', trilha) == ['Fazendas', 'F1']  # só o último item leva aria-current
    assert 'Empresa X' not in _conteudo(resposta)  # A2: o nome da empresa não se repete no <main>


def test_trilha_da_sub_area_leva_a_fazenda_e_a_sub_area(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    resposta = cliente_logado.get(f'{_caminho(cenario.x, cenario.f1)}sub-area/{cenario.g1.pk}/')
    assert resposta.status_code == 200
    trilha = resposta.content.decode().split('<ol class="ag-trilha"')[1].split('</ol>')[0]
    assert re.findall(r'<li(?: aria-current="page")?>([^<]+)</li>', trilha) == ['Fazendas', 'F1', 'G1']


def test_trilha_da_sub_area_sem_concessao_nao_mostra_a_pagina(cliente_logado, conta, cenario):
    resposta = cliente_logado.get(f'{_caminho(cenario.x, cenario.f1)}sub-area/{cenario.g1.pk}/')
    assert resposta.status_code == 404
    assert b'ag-trilha' not in resposta.content


def test_no_da_arvore_de_quem_so_le_escolhe_a_area_na_propria_aba(cliente_logado, conta, cenario, conceder_direto):
    # telas.md §4 Divisão: o nó escolhe a área (`?aba=divisao&area=`), não abre a página; "Abrir" da ficha é que leva a ela.
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    html = cliente_logado.get(_divisao(cenario.x, cenario.f1)).content.decode()
    arvore = html[html.index('<ul class="ag-arvore">'):html.index('</main>')]
    assert f'<a class="ag-arvore-no" href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/?aba=divisao&amp;area={cenario.g1.pk}"' in arvore
    assert '<span>G1</span><span class="ag-arvore-meta">Sem dados</span></a>' in arvore  # área sem vigência: "Sem dados", nunca zero
    assert '/sub-area/' not in arvore  # negativo: o nó não leva mais à página da sub-área


def test_no_da_arvore_do_administrador_escolhe_a_area_na_propria_aba(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = cliente_logado.get(_divisao(cenario.x, cenario.f1)).content.decode()
    arvore = html[html.index('<ul class="ag-arvore">'):html.index('</main>')]
    assert f'<a class="ag-arvore-no" href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/?aba=divisao&amp;area={cenario.g1.pk}"' in arvore
    assert '<span>G1</span><span class="ag-arvore-meta">Sem dados</span></a>' in arvore
    assert '/sub-area/' not in arvore


def test_ficha_da_area_mostra_area_calculada_cultura_com_fonte_e_data(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    estudo, camada, versao = nova_camada(cenario.f1, conta.pessoa, data_referencia=date(2026, 1, 15))
    atributo(versao, 'cultura')
    feicao(versao, sub_area=cenario.t1, valores={'cultura': 'Soja'})
    feicao(versao, sub_area=cenario.t1, valores={'cultura': 'Milho'})
    item(revisao(estudo, conta.pessoa), camada, versao, coluna_no='NOME', coluna_cultura='cultura')

    html = cliente_logado.get(f'{_divisao(cenario.x, cenario.f1)}&area={cenario.t1.pk}').content.decode()

    assert re.search(r'<dt>Área</dt><dd>\d{1,3}(?:\.\d{3})*,\d ha \(calculada\)</dd>', html)  # pt-BR, nunca float cru
    assert '<dt>Cultura</dt><dd>Milho, Soja</dd>' in html  # distintos, em ordem alfabética
    assert '<dt>Fonte</dt><dd>' in html
    assert '15/01/2026' in html
    # Atalhos da divisão vigente: histórico do estudo da divisão e exportação só com `exportar_dados` (R11, R16).
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/estudo/{estudo.pk}/historico"' in html
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/estudo/{estudo.pk}/exportar.geojson?tipo=divisao"' in html


def test_ficha_exporta_o_limite_vigente_que_esta_em_outro_estudo(cliente_logado, conta, cenario, conceder_direto):
    # R16: a ficha expõe a exportação do limite vigente, que pode estar em estudo diferente da divisão.
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    estudo_divisao, camada, versao = nova_camada(cenario.f1, conta.pessoa)
    feicao(versao, sub_area=cenario.t1)
    item(revisao(estudo_divisao, conta.pessoa), camada, versao, coluna_no='NOME')
    estudo_limite, camada_limite, versao_limite = nova_camada(cenario.f1, conta.pessoa)
    feicao(versao_limite)
    item(revisao(estudo_limite, conta.pessoa), camada_limite, versao_limite, limite=True)

    html = cliente_logado.get(f'{_divisao(cenario.x, cenario.f1)}&area={cenario.t1.pk}').content.decode()

    assert f'/estudo/{estudo_divisao.pk}/exportar.geojson?tipo=divisao' in html
    assert f'/estudo/{estudo_limite.pk}/exportar.geojson?tipo=limite' in html
    assert 'Exportar limite' in html


def test_ficha_esconde_exportar_sem_exportar_dados_e_mantem_o_historico(
        cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    estudo, camada, versao = nova_camada(cenario.f1, conta.pessoa)
    feicao(versao, sub_area=cenario.t1)
    item(revisao(estudo, conta.pessoa), camada, versao, coluna_no='NOME')
    estudo_limite, camada_limite, versao_limite = nova_camada(cenario.f1, conta.pessoa)
    item(revisao(estudo_limite, conta.pessoa), camada_limite, versao_limite, limite=True)

    html = cliente_logado.get(f'{_divisao(cenario.x, cenario.f1)}&area={cenario.t1.pk}').content.decode()

    assert f'/estudo/{estudo.pk}/historico' in html  # `ver` na fazenda basta para o histórico
    assert '/exportar.geojson' not in html  # sem `exportar_dados`, nem a divisão nem o limite aparecem
    assert 'Exportar limite' not in html



def test_sub_areas_arquivadas_da_fazenda_viram_tabela_com_desarquivar_na_coluna_de_acoes(cliente_logado, conta, cenario, conceder_direto):
    # telas.md §4 (linha 152) e §10 (T10.3): o painel Arquivadas da Divisão é tabela, sem o `lista-arquivadas` antigo.
    from territorio.cadastro import arquivar

    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    arquivar(conta.pessoa, SubArea.objects.get(pk=cenario.g2.pk))
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1) + '?aba=divisao').content.decode()  # o painel Arquivadas é da aba Divisão
    assert '<table class="ag-tabela ag-tabela-arquivadas">' in html
    assert 'lista-arquivadas' not in html
    assert re.search(r'<td class="ag-celula-acoes"><a class="ag-botao" data-variante="secundario" data-tamanho="sm" href="[^"]+">Desarquivar</a></td>', html)


def test_fazenda_arquivada_mostra_aviso_e_so_a_acao_de_desarquivar(cliente_logado, conta, cenario, conceder_direto):
    from territorio.cadastro import arquivar

    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    arquivar(conta.pessoa, cenario.f1)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    assert 'Fazenda arquivada' in html
    assert 'Só leitura. Desarquive para editar.' in html
    assert 'Desarquivar' in html
    for texto in ('Renomear fazenda', 'Arquivar fazenda', 'Cadastrar sub-área', 'Enviar camada'):
        assert texto not in html
    arvore = _sem_valor_aleatorio(cliente_logado.get(_divisao(cenario.x, cenario.f1)).content.decode())
    assert f'?aba=divisao&amp;area={cenario.g1.pk}">' in arvore  # arquivada segue na árvore: o nó escolhe a área, só leitura
    assert '<span>G1</span><span class="ag-arvore-meta">Sem dados</span></a>' in arvore


def test_deslogado_vai_a_entrada_e_senha_temporaria_vai_a_troca(cliente_logado, conta, cenario):
    caminho = _caminho(cenario.x, cenario.f1)
    assert Client().get(caminho)['Location'].startswith('/entrar?proximo=')
    conta.pessoa.deve_trocar_senha = True
    conta.pessoa.save(update_fields=['deve_trocar_senha'])
    assert cliente_logado.get(caminho)['Location'].startswith('/trocar-senha')


def test_pagina_so_aceita_consulta(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    assert cliente_logado.post(_caminho(cenario.x, cenario.f1)).status_code == 405
    assert Fazenda.objects.filter(empresa=cenario.x).count() == 2


def test_administrador_so_de_sub_area_ve_o_link_das_sub_areas_dele_e_de_mais_nenhuma(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.g1)
    html = cliente_logado.get(_divisao(cenario.x, cenario.f1)).content.decode()
    arvore = html[html.index('<ul class="ag-arvore">'):html.index('</main>')]  # a árvore aninha outras <ul class="ag-arvore">
    base = f'/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/?aba=divisao&amp;area='
    assert f'<a class="ag-arvore-no" href="{base}{cenario.g1.pk}"' in arvore
    assert f'<a class="ag-arvore-no" href="{base}{cenario.t1.pk}"' in arvore
    assert '<span>G1</span><span class="ag-arvore-meta">Sem dados</span></a>' in arvore
    assert '<span>T1</span><span class="ag-arvore-meta">Sem dados</span></a>' in arvore
    assert 'G2' not in arvore


def test_pagina_da_fazenda_com_mapa_desligado_mostra_so_o_vazio_do_mapa(cliente_logado, conta, cenario, conceder_direto):
    # Flag desligada (spec 012, R22): um Vazio "Mapa indisponível" com o texto de antes; os painéis só existem com o mapa ligado.
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    conteudo = _conteudo(cliente_logado.get(_caminho(cenario.x, cenario.f1)))
    assert 'aria-labelledby="regiao-mapa-titulo"' in conteudo
    assert 'Mapa indisponível' in conteudo
    assert 'class="regioes regioes-uma-coluna"' in conteudo  # uma região só: a aba Mapa ocupa a largura (telas.md §4)
    assert 'O mapa aparece quando a fazenda tiver camadas.' in conteudo
    for sumiu in ('regiao-camadas', 'regiao-consulta', 'regiao-ficha', 'Sem camadas ainda.', 'Escolha um ponto no mapa para consultar.'):
        assert sumiu not in conteudo  # negativo: com a flag desligada, nenhum painel do mapa aparece
    assert 'title=' not in conteudo
    assert not re.search(r'https?://', conteudo)  # R25: nenhum recurso de terceiro


def test_enviar_camada_aparece_na_fazenda_so_para_quem_tem_a_permissao(cliente_logado, conta, cenario, conceder_direto):
    # O botão segue `publicar_camada` efetiva na fazenda: some para quem não a tem (usuário) e aparece para o Administrador.
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    assert 'Enviar camada' not in html
    assert f'/fazenda/{cenario.f1.pk}/camadas/novo' not in html
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/camadas/novo"' in html
    assert 'Enviar camada' in html
    assert 'Publicar camada' not in html  # o item sai do menu: é o botão do cabeçalho


def test_mais_acoes_do_administrador_sem_enviar_camada_e_sem_menu_para_quem_so_le(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    assert 'aria-label="Mais ações"' in html
    menu = html[html.index('<details class="ag-mais-acoes">'):html.index('</details>', html.index('<details class="ag-mais-acoes">'))]
    for rotulo in ('Cadastrar sub-área', 'Pessoas', 'Renomear fazenda', 'Arquivar fazenda'):
        assert f'>{rotulo}</a>' in menu
    assert 'Publicar camada' not in menu  # negativo: o item fica com o botão "Enviar camada"


def test_quem_so_le_nao_ve_mais_acoes(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    assert 'aria-label="Mais ações"' not in cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()


def test_arquivada_tem_menu_so_com_desarquivar_e_nada_de_enviar(cliente_logado, conta, cenario, conceder_direto):
    from territorio.cadastro import arquivar

    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    arquivar(conta.pessoa, cenario.f1)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    menu = html[html.index('<details class="ag-mais-acoes">'):html.index('</details>', html.index('<details class="ag-mais-acoes">'))]
    assert '>Desarquivar</a>' in menu
    assert 'Renomear fazenda' not in menu


def test_compartilhar_nasce_hidden_para_quem_so_le_e_aparece_para_todos(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    # O botão depende de JS: sem o script ele segue escondido; o aviso de resultado também nasce oculto.
    assert '<button type="button" class="ag-botao" data-variante="secundario" data-tamanho="md" data-copiar-link hidden>' in html
    assert 'Compartilhar' in html
    assert 'id="link-copiado" hidden' in html
    assert 'id="link-nao-copiado" hidden' in html


def test_cabecalho_mostra_municipio_e_area_sem_dados_e_a_data_da_atualizacao(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    # Município vazio e área sem vigência: "sem dados" nos dois, nunca zero (R7); a data segue dd/mm/aaaa.
    assert re.search(r'<p class="ag-fazenda-meta">município sem dados · área sem dados · atualizado em \d{2}/\d{2}/\d{4}</p>', html)
    assert ' 0 ha' not in html


def test_cabecalho_mostra_o_municipio_cadastrado(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    Fazenda.objects.filter(pk=cenario.f1.pk).update(municipio='Cidade Sintetica')
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    assert 'Cidade Sintetica · área sem dados · atualizado em' in html


def test_cabecalho_mostra_a_area_formatada_em_ptbr_com_fonte_e_data(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.f1)
    estudo, camada, versao = nova_camada(cenario.f1, conta.pessoa, data_referencia=date(2026, 1, 15))
    feicao(versao, sub_area=cenario.t1)
    item(revisao(estudo, conta.pessoa), camada, versao, limite=True)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    # Área do limite vigente em pt-BR (vírgula decimal e ponto de milhar), com a fonte e a data; nunca o float cru.
    assert re.search(r'\d{1,3}(?:\.\d{3})*,\d ha \(calculada\) · Camada .+ · 15/01/2026 · atualizado em \d{2}/\d{2}/\d{4}', html)
    assert ' 0 ha' not in html


def test_abas_marcam_a_aba_aberta_e_o_mapa_e_o_padrao(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    assert '<nav class="ag-abas" aria-label="Seções da fazenda">' in html
    assert 'href="?aba=mapa" aria-current="page"' in html
    assert 'href="?aba=divisao" aria-current' not in html
    assert 'regiao-mapa' in html  # a aba Mapa é a padrão: sem `aba` na URL, o mapa e os painéis aparecem


def test_aba_divisao_mostra_a_arvore_e_nao_o_mapa(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = cliente_logado.get(_divisao(cenario.x, cenario.f1)).content.decode()
    assert 'href="?aba=divisao" aria-current="page"' in html
    assert '<ul class="ag-arvore">' in html
    assert 'regiao-mapa' not in html


def _aba_camadas(cliente, cenario):
    return _sem_valor_aleatorio(cliente.get(f'{_caminho(cenario.x, cenario.f1)}?aba=camadas').content.decode())


def test_aba_camadas_mostra_a_tabela_de_todas_para_quem_ve_a_fazenda_inteira(cliente_logado, conta, cenario, conceder_direto):
    # R23: com `ver` na fazenda, todas as camadas e a contagem de todas as feições; zero é contagem real, nunca "Sem dados".
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    da_fazenda = _camada_na_fazenda(cenario.f1, conta.pessoa)  # sem feição: 0 feições, contagem real
    da_g2 = _camada_na_fazenda(cenario.f1, conta.pessoa, sub_area=cenario.g2)
    html = _aba_camadas(cliente_logado, cenario)
    assert 'href="?aba=camadas" aria-current="page"' in html
    assert '<ul class="ag-arvore">' not in html
    assert 'regiao-mapa' not in html
    assert (f'<td>{da_fazenda.nome}</td><td>v1</td><td data-alinhar="direita">0</td>'
            '<td><span class="ag-selo" data-tom="sucesso">') in html  # situação em Selo, não texto solto
    assert (f'<td>{da_g2.nome}</td><td>v1</td><td data-alinhar="direita">1</td>'
            '<td><span class="ag-selo" data-tom="sucesso">') in html
    assert f'<td>{conta.pessoa.nome}</td>' in html  # "Por": quem enviou
    assert 'Em análise' not in html  # sem revisão em análise criada, nenhuma linha sai como em análise
    assert 'Camadas da fazenda' in html


def test_aba_camadas_so_conta_e_so_lista_a_camada_com_feicao_no_alcance(cliente_logado, conta, cenario, conceder_direto):
    # Negativo do total (R23): quem só vê o T1 não vê a camada que tem feição só na G2 nem a da fazenda inteira.
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.t1)
    so_g2 = _camada_na_fazenda(cenario.f1, conta.pessoa, sub_area=cenario.g2)
    da_fazenda = _camada_na_fazenda(cenario.f1, conta.pessoa)
    # Feição da fazenda inteira (sub_area=None): o helper só cria feição com sub-área, então sem esta a exclusão valeria por nada.
    Feicao.objects.create(
        versao=VersaoCamada.objects.get(camada=da_fazenda), empresa=cenario.f1.empresa, fazenda=cenario.f1, sub_area=None, valores={},
        geometria=GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674),
    )
    assert Feicao.objects.filter(versao__camada=da_fazenda, sub_area=None).count() == 1  # pré-condição: a exclusão tem o que excluir
    no_t1 = _camada_na_fazenda(cenario.f1, conta.pessoa, sub_area=cenario.t1)
    html = _aba_camadas(cliente_logado, cenario)
    assert no_t1.nome in html
    assert so_g2.nome not in html  # nenhuma feição no alcance: a camada não existe para esta pessoa
    assert da_fazenda.nome not in html
    assert f'<td>{no_t1.nome}</td><td>v1</td><td data-alinhar="direita">1</td>' in html  # só a feição do T1 entra na contagem
    assert 'Camadas<span class="ag-aba-contador">1</span>' in html  # contador e tabela contam a mesma regra


def test_aba_camadas_feicoes_fica_a_direita_e_so_ela(cliente_logado, conta, cenario, conceder_direto):
    # telas.md §4, Camadas: a coluna Feições alinha à direita (cabeçalho e células); as outras colunas seguem à esquerda.
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    _camada_na_fazenda(cenario.f1, conta.pessoa)
    _camada_na_fazenda(cenario.f1, conta.pessoa, sub_area=cenario.g2)
    html = _aba_camadas(cliente_logado, cenario)
    assert '<th scope="col" data-alinhar="direita">Feições</th>' in html
    assert html.count('data-alinhar="direita"') == 3  # um cabeçalho e uma célula por camada
    assert '<th scope="col">Versão</th>' in html  # negativo: as outras colunas não ganham o alinhamento
    assert '<th scope="col">Situação</th>' in html


def test_aba_camadas_sem_camada_mostra_o_vazio_com_envio_para_quem_publica(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = _aba_camadas(cliente_logado, cenario)
    assert 'Sem camadas ainda' in html
    assert 'Envie um shapefile, KML ou GeoJSON para a fazenda.' in html  # sem a promessa "no mapa" (telas.md §4)
    # Um primário por área (R6): o envio aparece no cabeçalho e no painel, e o vazio não repete a ação.
    assert html.count(f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/camadas/novo"') == 2


def test_aba_camadas_sem_camada_para_quem_so_le_nao_oferece_envio(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    html = _aba_camadas(cliente_logado, cenario)
    assert 'Sem camadas ainda' in html
    assert 'camadas/novo' not in html  # negativo: quem não publica não recebe o botão de envio, no painel nem no vazio


def test_aba_camadas_sem_nome_de_quem_enviou_mostra_sem_informacao(cliente_logado, conta, cenario, conceder_direto):
    # Ausente ≠ zero (spec 012): nome vazio vira "Sem informação", nunca uma célula em branco ou zero.
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    camada = _camada_na_fazenda(cenario.f1, conta.pessoa)
    conta.pessoa.nome = ''
    conta.pessoa.save(update_fields=['nome'])
    html = _aba_camadas(cliente_logado, cenario)
    assert (f'<td>{camada.nome}</td><td>v1</td><td data-alinhar="direita">0</td>'
            '<td><span class="ag-selo" data-tom="sucesso">') in html
    assert '<td>Sem informação</td></tr>' in html


def test_aba_camadas_nao_mostra_a_arvore_nem_o_mapa(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = _aba_camadas(cliente_logado, cenario)
    assert 'href="?aba=camadas" aria-current="page"' in html
    assert 'aparecem no painel de camadas da aba Mapa.' not in html  # o texto de antes saiu
    assert '<ul class="ag-arvore">' not in html
    assert 'regiao-mapa' not in html


def test_aba_desconhecida_cai_no_mapa_e_nao_quebra(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    for aba in ('zzz', '', '%3Cscript%3E', 'Divisao'):  # valor inválido, vazio e hostil (maiúscula não conta como aba)
        html = cliente_logado.get(f'{_caminho(cenario.x, cenario.f1)}?aba={aba}').content.decode()
        assert 'regiao-mapa' in html
        assert 'href="?aba=mapa" aria-current="page"' in html  # a aba marcada é a do fallback, não nenhuma
        assert 'href="?aba=divisao" aria-current' not in html
        assert '<ul class="ag-arvore">' not in html
        assert '<script>' not in html


def test_contadores_das_abas_contam_o_que_o_administrador_ve(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    _camada_na_fazenda(cenario.f1, conta.pessoa)  # camada da fazenda inteira
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    assert 'Divisão<span class="ag-aba-contador">3</span>' in html  # G1, T1 e G2
    assert 'Camadas<span class="ag-aba-contador">1</span>' in html


def test_contador_de_quem_so_alcanca_uma_sub_area_nao_mostra_o_total(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.t1)
    _camada_na_fazenda(cenario.f1, conta.pessoa, sub_area=cenario.g2)  # só a G2: fora do alcance de quem vê o T1
    _camada_na_fazenda(cenario.f1, conta.pessoa, sub_area=cenario.t1)  # esta entra
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    assert 'Divisão<span class="ag-aba-contador">1</span>' in html  # só o T1, não as três
    assert 'Camadas<span class="ag-aba-contador">1</span>' in html  # não as duas


def test_contador_de_zero_camadas_aparece_como_zero(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.x)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    assert 'Camadas<span class="ag-aba-contador">0</span>' in html


def test_aba_direta_de_quem_nao_tem_acesso_recebe_404(cliente_logado, conta, cenario):
    # Sem concessão, a aba não muda o 404: a URL direta com `?aba=` segue barrada (R11).
    for aba in ('divisao', 'camadas', 'mapa'):
        assert cliente_logado.get(f'{_caminho(cenario.x, cenario.f1)}?aba={aba}').status_code == 404


def _ficha(cliente, cenario, bruto):
    return _sem_valor_aleatorio(cliente.get(f'{_divisao(cenario.x, cenario.f1)}&area={bruto}').content.decode())


def test_divisao_sem_area_escolhida_mostra_a_orientacao_e_o_subtitulo_com_os_niveis(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = _sem_valor_aleatorio(cliente_logado.get(_divisao(cenario.x, cenario.f1)).content.decode())
    assert 'Ficha técnica' in html
    assert 'Escolha uma área na árvore para ver a ficha, as fontes e as ressalvas.' in html
    assert '<dl class="ag-ficha-area">' not in html
    assert 'Abrir</a>' not in html  # sem área escolhida não há "Abrir"
    assert '2 Nível 1 · 3 áreas' in html  # G1 e G2 são nível 1; T1 é nível 2; "Nível N" sem nome configurado, nunca um nome inventado


def test_area_escolhida_mostra_a_ficha_com_sem_dados_e_abrir_a_pagina(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = _ficha(cliente_logado, cenario, cenario.g1.pk)
    arvore = html[html.index('<ul class="ag-arvore">'):html.index('</main>')]
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/?aba=divisao&amp;area={cenario.g1.pk}" aria-current="true"' in arvore  # o escolhido fica destacado
    ficha = html[html.index('<dl class="ag-ficha-area">'):html.index('</dl>')]
    assert '<dt>Área</dt><dd>Sem dados</dd>' in ficha  # sem vigência: "Sem dados", nunca zero
    assert '<dt>Cultura</dt><dd>Sem informação</dd>' in ficha
    assert '<dt>Fazenda</dt><dd>F1</dd>' in ficha  # raiz: o nível pai é a fazenda
    assert '<dt>Fonte</dt><dd>Sem informação</dd>' in ficha
    assert f'href="/empresa/{cenario.x.pk}/fazenda/{cenario.f1.pk}/sub-area/{cenario.g1.pk}/"' in html  # "Abrir" leva à página
    assert '>Abrir</a>' in html


def test_area_de_nivel_dois_mostra_o_nome_do_pai_e_o_nivel_sem_nome(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    html = _ficha(cliente_logado, cenario, cenario.t1.pk)
    ficha = html[html.index('<dl class="ag-ficha-area">'):html.index('</dl>')]
    assert '<dt>Nível 1</dt><dd>G1</dd>' in ficha  # o nível pai sem nome configurado sai como "Nível 1", não um nome inventado


def test_area_arquivada_segue_na_ficha_com_o_selo_de_arquivada(cliente_logado, conta, cenario, conceder_direto):
    from territorio.cadastro import arquivar

    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    arquivar(conta.pessoa, cenario.g2)
    html = _ficha(cliente_logado, cenario, cenario.g2.pk)
    assert '<span class="ag-selo" data-tom="neutro"><span class="ag-selo-ponto" aria-hidden="true"></span>Arquivada</span>' in html  # arquivada segue consultável (R11): a ficha mostra o selo
    assert '<dt>Área</dt><dd>Sem dados</dd>' in html


@pytest.mark.parametrize('bruto', ['abc', '', '-1', '1.5', '1e3', '%00', '9' * 30, '%3Cscript%3E', '%20', '0'])
def test_area_hostil_ou_nao_numerica_nao_escolhe_nada_e_nao_quebra(cliente_logado, conta, cenario, conceder_direto, bruto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    resposta = cliente_logado.get(f'{_divisao(cenario.x, cenario.f1)}&area={bruto}')
    assert resposta.status_code == 200
    html = _sem_valor_aleatorio(resposta.content.decode())
    assert '<dl class="ag-ficha-area">' not in html  # negativo: nenhuma ficha
    assert 'Escolha uma área na árvore' in html
    assert '<script>' not in html


def test_area_de_outra_fazenda_da_mesma_empresa_nao_aparece(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    de_outra = SubArea.objects.create(empresa=cenario.x, fazenda=cenario.f2, nivel=1, nome='Sub da F2')
    html = _ficha(cliente_logado, cenario, de_outra.pk)
    assert '<dl class="ag-ficha-area">' not in html
    assert 'Sub da F2' not in html


def test_area_de_outra_empresa_nao_aparece_nem_vaza_o_nome(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    de_fora = SubArea.objects.create(empresa=cenario.y, fazenda=cenario.fy, nivel=1, nome='Sub da Empresa Y')
    html = _ficha(cliente_logado, cenario, de_fora.pk)
    assert '<dl class="ag-ficha-area">' not in html
    assert 'Sub da Empresa Y' not in html


def test_area_fora_do_alcance_de_quem_so_ve_o_t1_nao_aparece(cliente_logado, conta, cenario, conceder_direto):
    conceder_direto(conta.pessoa, cenario.cargos_x['usuario'], cenario.t1)
    html = _ficha(cliente_logado, cenario, cenario.g2.pk)  # G2 existe na fazenda, mas está fora do alcance de quem só vê o T1
    assert '<dl class="ag-ficha-area">' not in html
    assert 'G2' not in html
    assert 'Escolha uma área na árvore' in html


def test_secao_de_anexos_aparece_para_o_administrador_com_aviso_sem_cloudinary(cliente_logado, conta, cenario, conceder_direto):
    """Telas §1 (016 T6.2, P12 de 2026-12-07): seção "Anexos" com `baixar_documento`; sem `CLOUDINARY_URL` o aviso de R2 sai,
    e "Enviar anexo" segue (o link funciona sem o provedor)."""
    conceder_direto(conta.pessoa, cenario.cargos_x['administrador'], cenario.x)
    CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')  # a seção pede categoria de dado (telas §1)
    html = cliente_logado.get(_caminho(cenario.x, cenario.f1)).content.decode()
    assert '<h2>Anexos</h2>' in html
    assert 'Anexos desligados: configure CLOUDINARY_URL no servidor' in html
    assert 'Enviar anexo' in html

