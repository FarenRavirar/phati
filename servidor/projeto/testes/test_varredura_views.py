"""Varredura das views da casca (R22; T4.5), no molde de `permissao/testes/test_varredura_rotas.py`: toda página
autenticada declara a ação que exige, e a página de terceiro nega por URL direta a quem não tem acesso. Rota pública
entra numa lista fixa, justificada aqui."""

from importlib import import_module

from django.http import HttpResponse
from django.urls import URLResolver, include, path, reverse

from projeto.paginas_autenticadas import PROPRIA_PESSOA
from projeto.urls import urlpatterns

# Sem sessão por desenho: entrar, esqueci a senha e redefinição são de quem ainda não tem credencial; sair é POST com CSRF
# e encerrar uma sessão que não existe é inofensivo; `saude` é a sonda do healthcheck (006 R10), sem dado nem sessão.
PUBLICAS = frozenset({'entrar', 'sair', 'esqueci_senha', 'redefinir_senha', 'saude', 'termos', 'privacidade'})
# A API e o painel têm portão próprio (varredura de rotas da API e admin do Django).
DE_OUTRO_PORTAO = ('api/', 'painel/')


def _rotas(padroes, prefixo=''):
    """`(nome, view, parâmetros)` de cada página, entrando nos `include()` (Greptile, PR #21)."""
    achadas = []
    for padrao in padroes:
        caminho = prefixo + str(padrao.pattern)
        if isinstance(padrao, URLResolver):
            if not caminho.startswith(DE_OUTRO_PORTAO):
                achadas += _rotas(padrao.url_patterns, caminho)
        else:
            achadas.append((padrao.name, padrao.callback, list(padrao.pattern.converters)))
    return achadas


def _autenticadas():
    return [(nome, visao, parametros) for nome, visao, parametros in _rotas(urlpatterns) if getattr(visao, 'exige_entrada', False)]


def test_a_varredura_enxerga_as_views_da_casca():
    nomes = {nome for nome, _, _ in _rotas(urlpatterns)}
    assert {'inicio', 'empresas', 'empresa', 'fazenda', 'aceitar_convite', 'recusar_convite', 'trocar_senha'} <= nomes


def test_a_varredura_entra_nas_paginas_incluidas_e_pula_so_api_e_painel():
    def solta(requisicao):
        return HttpResponse()

    padroes = [
        path('extra/', include([path('solta', solta, name='pagina_solta')])),
        path('api/v1/', include([path('qualquer', solta, name='da_api')])),
        path('painel/', include([path('qualquer', solta, name='do_painel')])),
    ]
    assert [nome for nome, _, _ in _rotas(padroes)] == ['pagina_solta']
    assert not getattr(solta, 'exige_entrada', False)  # uma página assim cai na lista de sem portão e o teste abaixo falha


def test_so_as_rotas_publicas_da_lista_ficam_sem_exigir_entrada():
    autenticadas = {nome for nome, _, _ in _autenticadas()}
    assert {nome for nome, _, _ in _rotas(urlpatterns)} - autenticadas == PUBLICAS


def test_toda_view_autenticada_declara_a_acao_que_exige():
    assert [nome for nome, visao, _ in _autenticadas() if getattr(visao, 'acao_exigida', None) is None] == []


def test_acao_declarada_existe_no_catalogo_ou_e_da_propria_pessoa():
    catalogo = {
        codigo
        for migracao in ('permissao.migrations.0001_initial', 'permissao.migrations.0007_acoes_territorio',
                         'permissao.migrations.0010_acao_monitor_google', 'permissao.migrations.0011_ver_auditoria',
                         'permissao.migrations.0012_cargo_de_base',
                         'permissao.migrations.0013_ver_atividade', 'permissao.migrations.0014_acoes_estudo',
                         'permissao.migrations.0015_ver_revisao_em_analise',
                         'permissao.migrations.0016_categoria_dado_fabrica')  # 016 R34: gerenciar_categoria_dado
        for codigo, _, _ in import_module(migracao).ACOES
    }
    assert {getattr(visao, 'acao_exigida') for _, visao, _ in _autenticadas()} <= catalogo | {PROPRIA_PESSOA}


def test_pagina_de_terceiro_declara_a_acao_do_catalogo_e_as_da_pessoa_declaram_a_propria():
    por_nome = {nome: visao for nome, visao, _ in _autenticadas()}
    for nome in ('empresas', 'empresa', 'fazenda'):
        assert getattr(por_nome[nome], 'acao_exigida') == 'ver'
    for nome in ('inicio', 'aceitar_convite', 'recusar_convite', 'escolher_atalho', 'trocar_senha', 'sino', 'busca'):
        assert getattr(por_nome[nome], 'acao_exigida') == PROPRIA_PESSOA
    # Telas de pessoas (003 R13 a R17): cada uma declara a ação que a API exige para a mesma operação.
    esperadas = {
        'pessoas': 'convidar_pessoa', 'pessoas_convidar': 'convidar_pessoa', 'pessoas_convites': 'convidar_pessoa',
        'convidar_sub_area': 'convidar_pessoa', 'convidar_sub_area_fazenda': 'convidar_pessoa',
        'convite_cancelar': 'convidar_pessoa', 'convite_reenviar': 'convidar_pessoa', 'pessoa_revogar': 'revogar_acesso',
        'pessoa_redefinir_senha': 'redefinir_senha', 'titularidade': 'ver', 'pessoa_conceder': 'convidar_pessoa',
        # Telas de cargos (003 R18): a mesma ação da API e do painel.
        'cargos': 'gerenciar_cargo', 'cargo_novo': 'gerenciar_cargo', 'cargo_editar': 'gerenciar_cargo',
        # Tela da auditoria (005 R6): a mesma ação da API.
        'auditoria': 'ver_auditoria',
        # Telas de camadas (008 T4.1): envio, prévia e publicação, as ações que a API exige para as mesmas operações.
        'camadas_novo': 'publicar_camada', 'camadas_previa': 'publicar_camada', 'camadas_confirmacao': 'publicar_camada',
        # Lista de camadas aguardando publicação (012 R25): a ação da lista e do contador do menu.
        'camadas_pendencias': 'publicar_camada',
        # Tipos de estudo e camadas esperadas (014 R1, R2, R9): a mesma ação da empresa inteira.
        'tipos_de_estudo': 'gerenciar_tipo_estudo', 'tipo_estudo': 'gerenciar_tipo_estudo',
        'tipo_estudo_novo': 'gerenciar_tipo_estudo', 'tipo_estudo_editar': 'gerenciar_tipo_estudo',
        'tipo_estudo_arquivar': 'gerenciar_tipo_estudo', 'tipo_estudo_desarquivar': 'gerenciar_tipo_estudo',
        'camada_esperada_nova': 'gerenciar_tipo_estudo', 'camada_esperada_editar': 'gerenciar_tipo_estudo',
        'camada_esperada_arquivar': 'gerenciar_tipo_estudo', 'camada_esperada_desarquivar': 'gerenciar_tipo_estudo',
        # Estudos da fazenda (014 R5, R6): a janela lê com `ver`; criar, arquivar e restaurar com `criar_estudo`.
        'estudo': 'ver', 'estudo_novo': 'criar_estudo', 'estudo_arquivar': 'criar_estudo', 'estudo_desarquivar': 'criar_estudo',
    }
    assert {nome: getattr(por_nome[nome], 'acao_exigida') for nome in esperadas} == esperadas


def test_pagina_de_terceiro_com_alvo_na_url_nega_a_quem_nao_tem_acesso(cliente_logado, cenario):
    # A declaração sozinha não prova a checagem (Qodo, PR #21): quem declara uma ação do catálogo e recebe 200 de
    # quem não tem concessão está declarando sem checar.
    from catalogo.models import Estudo, Tema

    tema = Tema.objects.create(empresa=cenario.x, nome='Tema da varredura')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo da varredura')
    ids = {'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk, 'sub_area_id': cenario.g1.pk, 'pessoa_id': 1, 'concessao_id': 1, 'convite_id': 1, 'cargo_id': 1, 'nome': 'fundo.pmtiles',
           'envio_id': '00000000-0000-0000-0000-000000000001', 'tema_id': tema.pk, 'camada_esperada_id': 1, 'estudo_id': estudo.pk,
           'numero': 1, 'item_id': 1,
           # 016 Fase 4: rotas de anexo e de categoria/armazenamento (o GET sem permissão tem de dar 404, não 405).
           'publico_id': '00000000-0000-0000-0000-000000000002', 'revisao_id': 1, 'categoria_id': 1}
    de_terceiro = [(nome, parametros) for nome, visao, parametros in _autenticadas()
                   if getattr(visao, 'acao_exigida') != PROPRIA_PESSOA and parametros]
    assert de_terceiro
    for nome, parametros in de_terceiro:
        resposta = cliente_logado.get(reverse(nome, kwargs={parametro: ids[parametro] for parametro in parametros}))
        assert (nome, resposta.status_code) == (nome, 404)
