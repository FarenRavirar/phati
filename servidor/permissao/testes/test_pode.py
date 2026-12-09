from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from django.contrib.auth.models import AnonymousUser
from django.core.exceptions import PermissionDenied
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from permissao import pode as modulo_pode
from permissao.models import Cargo, CargoPermissao, CategoriaDado, Permissao
from permissao.pode import (
    ACOES_DA_PLATAFORMA, ACOES_DE_LEITURA, ACOES_VALIDAS_ARQUIVADO, administrador_da_empresa, age_na_plataforma_ou_em_empresa,
    com_permissao, com_permissao_categoria, esquecer, exige_permissao, permissoes_efetivas, pode, pode_gerenciar_categoria,
)
from territorio.cadastro import arquivar
from territorio.models import Empresa, Fazenda, SubArea

pytestmark = pytest.mark.django_db


@pytest.fixture
def pessoa(fabrica_pessoa):
    return fabrica_pessoa('Maria Concessionaria')


def _recarregar(pessoa):
    """A requisição seguinte: o Django carrega a pessoa de novo, sem a memória do objeto anterior."""
    return type(pessoa).objects.get(pk=pessoa.pk)


def test_sem_concessao_nega_tudo(pessoa, cenario):
    assert pode(pessoa, 'ver', cenario.f1) is False
    assert pode(pessoa, 'ver', cenario.x) is False


def test_anonimo_e_nulo_negam(cenario):
    assert pode(AnonymousUser(), 'ver', cenario.f1) is False
    assert pode(None, 'ver', cenario.f1) is False


def test_acao_fora_do_catalogo_nega_ate_para_a_plataforma(plataforma, cenario):
    assert pode(plataforma, 'acao_que_nao_existe', cenario.f1) is False
    assert pode(plataforma, 'ver', cenario.f1) is True


def test_plataforma_exerce_todo_o_catalogo_em_qualquer_empresa(plataforma, cenario):
    for acao in ('ver', 'tornar_revisao_vigente', 'criar_empresa'):
        assert pode(plataforma, acao, cenario.f1) is True
        assert pode(plataforma, acao, cenario.fy) is True
    assert pode(plataforma, 'criar_empresa') is True


def test_pessoa_sem_a_marca_da_plataforma_nao_cria_empresa(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    assert pode(pessoa, 'criar_empresa') is False
    assert pode(pessoa, 'criar_empresa', cenario.x) is False


def test_cargo_personalizado_com_criar_empresa_continua_negado(pessoa, cenario, conceder_direto):
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Quase plataforma', base='administrador')
    CargoPermissao.objects.create(cargo=cargo, permissao_id='criar_empresa')
    conceder_direto(pessoa, cargo, cenario.x)
    assert pode(pessoa, 'criar_empresa', cenario.x) is False


def test_sem_alvo_so_a_plataforma_decide(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    assert pode(pessoa, 'ver') is False


def test_alvo_desconhecido_ou_nao_salvo_nega(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    assert pode(pessoa, 'ver', 'F1') is False
    assert pode(pessoa, 'ver', type(cenario.f1)(empresa=cenario.x, nome='sem salvar')) is False


def test_concessao_de_empresa_cobre_fazendas_e_sub_areas_dela_e_nada_de_outra(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.x)
    for alvo in (cenario.x, cenario.f1, cenario.f2, cenario.g1, cenario.t1, cenario.g2):
        assert pode(pessoa, 'ver', alvo) is True
    for alvo in (cenario.y, cenario.fy):
        assert pode(pessoa, 'ver', alvo) is False


def test_concessao_de_fazenda_cobre_as_sub_areas_e_nao_a_irma_nem_a_empresa(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1)
    for alvo in (cenario.f1, cenario.g1, cenario.t1, cenario.g2):
        assert pode(pessoa, 'ver', alvo) is True
    for alvo in (cenario.f2, cenario.x, cenario.fy, cenario.y):
        assert pode(pessoa, 'ver', alvo) is False


def test_concessao_de_sub_area_cobre_descendentes_e_nao_a_irma_a_fazenda_nem_a_empresa(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.g1)
    assert pode(pessoa, 'ver', cenario.g1) is True
    assert pode(pessoa, 'ver', cenario.t1) is True
    for alvo in (cenario.g2, cenario.f1, cenario.x):
        assert pode(pessoa, 'ver', alvo) is False


def test_duas_concessoes_em_empresas_diferentes_valem_as_duas(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f2)
    conceder_direto(pessoa, cenario.cargos_y['tecnico'], cenario.y)
    assert pode(pessoa, 'ver', cenario.f2) is True
    assert pode(pessoa, 'criar_registro_campo', cenario.fy) is True
    assert pode(pessoa, 'criar_registro_campo', cenario.f2) is False  # o cargo de X é só leitura


def test_acao_do_cargo_de_outra_concessao_nao_vaza_para_o_escopo_da_primeira(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1)
    conceder_direto(pessoa, cenario.cargos_x['curador'], cenario.f2)
    assert pode(pessoa, 'convidar_pessoa', cenario.f2) is True
    assert pode(pessoa, 'convidar_pessoa', cenario.f1) is False


def _tecnico_com_categorias(cenario, pessoa, conceder_direto, *categorias):
    conceder_direto(pessoa, cenario.cargos_x['tecnico'], cenario.f1, categorias=categorias)


def test_tecnico_com_categoria_so_vale_para_ela(pessoa, cenario, conceder_direto):
    solo = CategoriaDado.objects.create(empresa=cenario.x, nome='Solo')
    agua = CategoriaDado.objects.create(empresa=cenario.x, nome='Água')
    _tecnico_com_categorias(cenario, pessoa, conceder_direto, solo)
    assert pode(pessoa, 'criar_registro_campo', cenario.f1, categoria=solo) is True
    assert pode(pessoa, 'criar_registro_campo', cenario.f1, categoria=agua) is False


def test_dado_sem_categoria_nao_e_restringido(pessoa, cenario, conceder_direto):
    solo = CategoriaDado.objects.create(empresa=cenario.x, nome='Solo')
    _tecnico_com_categorias(cenario, pessoa, conceder_direto, solo)
    assert pode(pessoa, 'criar_registro_campo', cenario.f1) is True


def test_tecnico_sem_nenhuma_categoria_nao_alcanca_dado_categorizado(pessoa, cenario, conceder_direto):
    solo = CategoriaDado.objects.create(empresa=cenario.x, nome='Solo')
    _tecnico_com_categorias(cenario, pessoa, conceder_direto)
    assert pode(pessoa, 'criar_registro_campo', cenario.f1, categoria=solo) is False
    assert pode(pessoa, 'criar_registro_campo', cenario.f1) is True


def test_curador_e_administrador_nao_tem_limite_por_categoria(fabrica_pessoa, cenario, conceder_direto):
    solo = CategoriaDado.objects.create(empresa=cenario.x, nome='Solo')
    for base in ('curador', 'administrador'):
        alguem = fabrica_pessoa(f'Alguem {base}')
        conceder_direto(alguem, cenario.cargos_x[base], cenario.f1)
        assert pode(alguem, 'ver', cenario.f1, categoria=solo) is True


def test_revogacao_vale_na_requisicao_seguinte_com_a_mesma_sessao(pessoa, cenario, conceder_direto, fabrica_pessoa):
    concessao = conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1)
    assert pode(_recarregar(pessoa), 'ver', cenario.f1) is True
    concessao.revogada_em = timezone.now()
    concessao.revogada_por = fabrica_pessoa('Quem revoga')
    concessao.save()
    assert pode(_recarregar(pessoa), 'ver', cenario.f1) is False


def test_concessao_vencida_ou_com_inicio_no_futuro_nega(pessoa, cenario, conceder_direto):
    agora = timezone.now()
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1, inicio=agora - timedelta(days=2), fim=agora - timedelta(days=1))
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f2, inicio=agora + timedelta(days=1))
    assert pode(pessoa, 'ver', cenario.f1) is False
    assert pode(pessoa, 'ver', cenario.f2) is False


def test_concessao_dentro_do_periodo_vale(pessoa, cenario, conceder_direto):
    agora = timezone.now()
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1, inicio=agora - timedelta(days=1), fim=agora + timedelta(days=1))
    assert pode(pessoa, 'ver', cenario.f1) is True


def test_uma_carga_por_requisicao_a_segunda_chamada_nao_consulta_o_banco(pessoa, cenario, conceder_direto, django_assert_num_queries):
    conceder_direto(pessoa, cenario.cargos_x['curador'], cenario.f1)
    pessoa = _recarregar(pessoa)
    assert pode(pessoa, 'ver', cenario.f1) is True
    with django_assert_num_queries(0):
        assert pode(pessoa, 'ver', cenario.t1) is True  # leitura não consulta arquivamento
        assert pode(pessoa, 'criar_empresa', cenario.f1) is False


def test_esquecer_obriga_a_ler_de_novo(pessoa, cenario, conceder_direto):
    assert pode(pessoa, 'ver', cenario.f1) is False
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1)
    assert pode(pessoa, 'ver', cenario.f1) is False  # memória da requisição
    esquecer(pessoa)
    assert pode(pessoa, 'ver', cenario.f1) is True


def test_permissao_nao_vai_para_a_sessao():
    fonte = Path(modulo_pode.__file__).read_text(encoding='utf-8')
    assert 'session' not in fonte.lower()


def test_administrador_da_empresa_exige_nivel_administrador_escopo_de_empresa_e_a_permissao(fabrica_pessoa, cenario, conceder_direto):
    na_empresa = fabrica_pessoa('Admin Empresa')
    na_fazenda = fabrica_pessoa('Admin Fazenda')
    curador = fabrica_pessoa('Curador Empresa')
    sem_permissao = fabrica_pessoa('Admin Capado')
    conceder_direto(na_empresa, cenario.cargos_x['administrador'], cenario.x)
    conceder_direto(na_fazenda, cenario.cargos_x['administrador'], cenario.f1)
    conceder_direto(curador, cenario.cargos_x['curador'], cenario.x)
    capado = Cargo.objects.create(empresa=cenario.x, nome='Admin sem redefinir', base='administrador')
    CargoPermissao.objects.create(cargo=capado, permissao_id='ver')
    conceder_direto(sem_permissao, capado, cenario.x)
    assert administrador_da_empresa(na_empresa, cenario.x.pk) is True
    assert administrador_da_empresa(na_empresa, cenario.y.pk) is False
    assert administrador_da_empresa(na_fazenda, cenario.x.pk) is False
    assert administrador_da_empresa(curador, cenario.x.pk) is False
    assert administrador_da_empresa(sem_permissao, cenario.x.pk) is False


def test_cargo_de_nivel_curador_com_redefinir_senha_nao_e_administrador_da_empresa(fabrica_pessoa, cenario, conceder_direto):
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Curador que redefine', base='curador')
    CargoPermissao.objects.create(cargo=cargo, permissao_id='redefinir_senha')
    pessoa = fabrica_pessoa('Curador Redefine')
    conceder_direto(pessoa, cargo, cenario.x)
    assert administrador_da_empresa(pessoa, cenario.x.pk) is False


def _requisicao(pessoa):
    return SimpleNamespace(user=pessoa)


def test_decorador_nega_antes_de_rodar_a_rota(pessoa, cenario, conceder_direto):
    chamadas = []

    @exige_permissao('ver', lambda requisicao, fazenda: fazenda)
    def rota(requisicao, fazenda):
        chamadas.append(fazenda)
        return 'ok'

    requisicao = _requisicao(pessoa)
    with pytest.raises(PermissionDenied):
        rota(requisicao, cenario.f1)
    assert chamadas == []
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1)
    assert rota(_requisicao(_recarregar(pessoa)), cenario.f1) == 'ok'
    assert chamadas == [cenario.f1]


def test_decorador_confere_a_categoria_do_dado(pessoa, cenario, conceder_direto):
    solo = CategoriaDado.objects.create(empresa=cenario.x, nome='Solo')
    agua = CategoriaDado.objects.create(empresa=cenario.x, nome='Água')
    conceder_direto(pessoa, cenario.cargos_x['tecnico'], cenario.f1, categorias=[solo])

    @exige_permissao('criar_registro_campo', lambda requisicao, fazenda, categoria: fazenda, lambda requisicao, fazenda, categoria: categoria)
    def rota(requisicao, fazenda, categoria):
        return 'ok'

    requisicao = _requisicao(_recarregar(pessoa))
    assert rota(requisicao, cenario.f1, solo) == 'ok'
    with pytest.raises(PermissionDenied):
        rota(requisicao, cenario.f1, agua)


def test_decorador_marca_a_acao_exigida_e_sem_alvo_nega_quem_nao_e_plataforma(pessoa, plataforma):
    @exige_permissao('criar_empresa')
    def rota(requisicao):
        return 'ok'

    assert getattr(rota, 'acao_exigida') == 'criar_empresa'
    requisicao = _requisicao(pessoa)
    with pytest.raises(PermissionDenied):
        rota(requisicao)
    assert rota(_requisicao(plataforma)) == 'ok'


def _variaveis_de_rls():
    with connection.cursor() as consulta:
        consulta.execute("SELECT current_setting('app.empresas', true), current_setting('app.fazendas', true)")
        return consulta.fetchone()


def test_decorador_roda_a_rota_dentro_de_com_permissao(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1)
    vistas = []

    @exige_permissao('ver', lambda requisicao: cenario.f1)
    def rota(requisicao):
        vistas.append(_variaveis_de_rls())

    rota(_requisicao(_recarregar(pessoa)))
    assert vistas == [('', str(cenario.f1.pk))]
    assert _variaveis_de_rls()[1] in ('', None)  # a rota terminou: nada fica para a transação seguinte


def test_com_permissao_une_os_escopos_das_acoes(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.f1)  # só `ver`
    conceder_direto(pessoa, cenario.cargos_x['curador'], cenario.f2)  # `ver` e `convidar_pessoa`
    with com_permissao(_recarregar(pessoa), 'ver', 'convidar_pessoa'):
        assert _variaveis_de_rls() == ('', f'{cenario.f1.pk},{cenario.f2.pk}')
    with com_permissao(_recarregar(pessoa), 'convidar_pessoa'):
        assert _variaveis_de_rls() == ('', str(cenario.f2.pk))


def test_com_permissao_sem_acao_usa_ver(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.x)
    with com_permissao(_recarregar(pessoa)):
        assert _variaveis_de_rls() == (str(cenario.x.pk), '')


def test_com_permissao_inclui_a_fazenda_das_sub_areas(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['usuario'], cenario.g1)
    with com_permissao(_recarregar(pessoa)):
        assert _variaveis_de_rls() == ('', str(cenario.f1.pk))


def test_com_permissao_sem_concessao_nao_abre_escopo(pessoa, cenario):
    with com_permissao(pessoa, 'ver'):
        assert _variaveis_de_rls() == ('', '')


def test_decorador_de_listagem_abre_o_bloco_sem_chamar_pode_e_marca_a_rota(pessoa, cenario):
    # Sem alvo, `pode()` só passaria a plataforma; a listagem filtra por escopo e devolve vazio a quem não tem concessão.
    @exige_permissao('ver', listagem=True)
    def rota(requisicao):
        return _variaveis_de_rls()

    assert rota(SimpleNamespace(user=pessoa)) is not None
    assert getattr(rota, 'listagem') is True
    assert getattr(rota, 'acao_exigida') == 'ver'


def test_decorador_sem_listagem_mantem_pode_e_marca_listagem_falsa(pessoa, cenario):
    @exige_permissao('ver', lambda requisicao: cenario.f1)
    def rota(requisicao):
        return 'ok'

    assert getattr(rota, 'listagem') is False
    requisicao = SimpleNamespace(user=pessoa)
    with pytest.raises(PermissionDenied):
        rota(requisicao)


# --- 003 R11: escopo arquivado nega escrita em um só ponto ---

# Escrita por omissão (R11): ação nova do catálogo cai aqui até alguém classificá-la de propósito. O teste abaixo
# falha se o catálogo ganhar ação que não está em nenhuma das três listas.
ACOES_DE_ESCRITA = frozenset({
    'criar_registro_campo', 'propor_alteracao_atributo', 'revisar_trabalho_de_outro', 'validar_registro',
    'validar_atributo', 'conferir_revisao_enviada', 'enviar_revisao_camada', 'aprovar_atributo', 'aprovar_geometria',
    'tornar_revisao_vigente', 'publicar_camada', 'subir_documento', 'definir_validade_documento', 'convidar_pessoa',
    'configurar_prazos_escalada', 'configurar_categorias_campos', 'configurar_niveis_divisao',
    'ajustar_expiracao_pacote', 'criar_empresa', 'criar_fazenda', 'criar_sub_area', 'gerenciar_cargo', 'renomear',
    'arquivar', 'ver_monitor_google', 'criar_estudo', 'gerenciar_tipo_estudo',
    'gerenciar_categoria_documento', 'eliminar_documento', 'ajustar_cota_armazenamento', 'ver_armazenamento_plataforma',
    'gerenciar_categoria_dado',  # 016 R34 (decisão de 2026-12-08): criar, renomear e arquivar categoria de dado
    # 017 R43: ações de escrita do acervo (ver_resultado_conferencia é de leitura, ACOES_DE_LEITURA).
    'gerenciar_esquema_atributo', 'gerenciar_regras_acervo', 'gerenciar_quadro_areas', 'registrar_certificacao',
    'definir_restricao_atributo',
})


def test_toda_acao_do_catalogo_esta_classificada_de_proposito():
    catalogo = set(Permissao.objects.values_list('codigo', flat=True))
    classificadas = ACOES_DE_LEITURA | ACOES_VALIDAS_ARQUIVADO | ACOES_DE_ESCRITA
    assert catalogo == classificadas, f'sem classificação: {catalogo - classificadas}; sobrando: {classificadas - catalogo}'
    assert not ACOES_DE_LEITURA & ACOES_VALIDAS_ARQUIVADO
    assert not ACOES_DE_ESCRITA & (ACOES_DE_LEITURA | ACOES_VALIDAS_ARQUIVADO)


def test_ver_revisao_em_analise_e_acao_de_leitura():
    # 015 R18: a ação nova é de leitura, então vale em escopo arquivado e nunca entra em ACOES_DE_ESCRITA.
    assert 'ver_revisao_em_analise' in ACOES_DE_LEITURA
    assert 'ver_revisao_em_analise' not in ACOES_DE_ESCRITA
    assert 'ver_revisao_em_analise' not in ACOES_VALIDAS_ARQUIVADO


def test_ver_resultado_conferencia_le_em_escopo_arquivado_e_so_com_a_acao(pessoa, cenario, conceder_direto, plataforma):
    # 017 R52 (decisão do mantenedor, 2026-12-08): leitura do resultado vale arquivada; sem a ação, nega.
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Leitora de resultado', base='tecnico', de_base=False)
    CargoPermissao.objects.create(cargo=cargo, permissao_id='ver_resultado_conferencia')
    conceder_direto(pessoa, cargo, cenario.f1)
    outra = _recarregar(pessoa)
    arquivar(plataforma, cenario.f1)
    f1 = Fazenda.objects.get(pk=cenario.f1.pk)
    assert pode(outra, 'ver_resultado_conferencia', f1) is True
    assert 'ver_resultado_conferencia' in ACOES_DE_LEITURA
    assert 'ver_resultado_conferencia' not in ACOES_DE_ESCRITA
    # Negativo: mesma pessoa, cargo sem a ação, em escopo arquivado: nega.
    CargoPermissao.objects.filter(cargo=cargo).delete()
    assert pode(_recarregar(outra), 'ver_resultado_conferencia', f1) is False


def test_em_escopo_arquivado_so_leitura_e_as_acoes_validas_passam(pessoa, cenario, conceder_direto, plataforma):
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    pessoa = _recarregar(pessoa)
    arquivar(plataforma, cenario.f1)
    f1 = Fazenda.objects.get(pk=cenario.f1.pk)
    for acao in ACOES_DE_LEITURA | ACOES_VALIDAS_ARQUIVADO:
        assert pode(pessoa, acao, f1) is True, acao
    for acao in ACOES_DE_ESCRITA - {'criar_empresa', 'ver_monitor_google'}:
        assert pode(pessoa, acao, f1) is False, acao
    assert pode(pessoa, 'criar_sub_area', cenario.f2) is True


def test_ancestral_arquivado_nega_escrita_no_descendente_mas_nao_a_leitura(pessoa, cenario, conceder_direto, plataforma):
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    pessoa = _recarregar(pessoa)
    arquivar(plataforma, cenario.f1)
    t1 = SubArea.objects.get(pk=cenario.t1.pk)
    assert pode(pessoa, 'ver', t1) is True
    assert pode(pessoa, 'criar_sub_area', t1) is False
    assert pode(pessoa, 'renomear', t1) is False


def test_revogar_acesso_e_redefinir_senha_valem_em_escopo_arquivado(pessoa, cenario, conceder_direto, plataforma):
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    pessoa = _recarregar(pessoa)
    arquivar(plataforma, cenario.x)
    x = type(cenario.x).objects.get(pk=cenario.x.pk)
    assert pode(pessoa, 'revogar_acesso', x) is True
    assert pode(pessoa, 'redefinir_senha', x) is True
    assert pode(pessoa, 'convidar_pessoa', x) is False


def test_plataforma_tambem_nao_escreve_em_escopo_arquivado(cenario, plataforma):
    arquivar(plataforma, cenario.f1)
    f1 = Fazenda.objects.get(pk=cenario.f1.pk)
    assert pode(plataforma, 'criar_sub_area', f1) is False
    assert pode(plataforma, 'ver', f1) is True
    assert pode(plataforma, 'desarquivar', f1) is True


def test_permissoes_efetivas_em_escopo_arquivado_so_listam_leitura_e_acoes_validas(pessoa, cenario, conceder_direto, plataforma):
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    pessoa = _recarregar(pessoa)
    arquivar(plataforma, cenario.f1)
    efetivas = permissoes_efetivas(pessoa, Fazenda.objects.get(pk=cenario.f1.pk))
    assert 'criar_sub_area' not in efetivas
    assert 'renomear' not in efetivas
    assert {'ver', 'desarquivar'} <= efetivas


def test_custo_da_checagem_de_arquivamento_so_em_escrita_permitida(pessoa, cenario, conceder_direto):
    # Medido na T2.2 (tasks.md): escrita permitida custa até 3 consultas (empresa, fazenda, sub-áreas); leitura e
    # negado não consultam o arquivamento.
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.f1)
    pessoa = _recarregar(pessoa)
    assert pode(pessoa, 'ver', cenario.t1) is True
    with CaptureQueriesContext(connection) as leitura:
        assert pode(pessoa, 'ver', cenario.t1) is True
    with CaptureQueriesContext(connection) as negada:
        assert pode(pessoa, 'criar_sub_area', cenario.fy) is False
    with CaptureQueriesContext(connection) as escrita:
        assert pode(pessoa, 'criar_sub_area', cenario.t1) is True
    assert (len(leitura), len(negada), len(escrita)) == (0, 0, 3)


# --- helper de alcance por empresa (005 Q1): plataforma ou empresa inteira, nunca fazenda ou sub-área ---


def test_helper_de_empresa_vale_para_plataforma_e_administrador_de_empresa(plataforma, fabrica_pessoa, conceder_direto, cenario):
    admin_x = fabrica_pessoa('Admin de X')
    conceder_direto(admin_x, cenario.cargos_x['administrador'], cenario.x)
    assert age_na_plataforma_ou_em_empresa(plataforma, 'ver_auditoria') is True
    assert age_na_plataforma_ou_em_empresa(admin_x, 'ver_auditoria') is True


def test_helper_de_empresa_nega_administrador_so_de_fazenda_e_sub_area(fabrica_pessoa, conceder_direto, cenario):
    so_fazenda = fabrica_pessoa('Admin de F1')
    conceder_direto(so_fazenda, cenario.cargos_x['administrador'], cenario.f1)
    so_sub_area = fabrica_pessoa('Admin de G1')
    conceder_direto(so_sub_area, cenario.cargos_x['administrador'], cenario.g1)
    assert age_na_plataforma_ou_em_empresa(so_fazenda, 'ver_auditoria') is False
    assert age_na_plataforma_ou_em_empresa(so_sub_area, 'ver_auditoria') is False


def test_helper_de_empresa_nega_quem_nao_tem_a_acao_ou_nenhuma_concessao(fabrica_pessoa, conceder_direto, cenario, plataforma):
    curador_x = fabrica_pessoa('Curador de X')
    conceder_direto(curador_x, cenario.cargos_x['curador'], cenario.x)
    sem_nada = fabrica_pessoa('Sem acesso')
    assert age_na_plataforma_ou_em_empresa(curador_x, 'ver_auditoria') is False
    assert age_na_plataforma_ou_em_empresa(sem_nada, 'ver_auditoria') is False
    assert age_na_plataforma_ou_em_empresa(sem_nada, 'acao_que_nao_existe') is False


def test_helper_sem_acao_nao_concede_nem_a_plataforma(plataforma):
    assert age_na_plataforma_ou_em_empresa(plataforma) is False


# --- 016 T2.4: categoria de documento, eliminação, cota e armazenamento da plataforma (R7, R21, R23, R24, R26) ----------


def test_curador_de_uma_fazenda_gerencia_a_categoria_da_empresa(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['curador'], cenario.f1)
    assert pode_gerenciar_categoria(pessoa, cenario.x.pk) is True


@pytest.mark.parametrize('escopo', ['empresa', 'sub_area'])
def test_curador_de_uma_empresa_ou_sub_area_gerencia_a_categoria(pessoa, cenario, conceder_direto, escopo):
    """Uma concessão por execução: empresa inteira e sub-área, cada uma sozinha, gerenciam a categoria da empresa."""
    alvo = cenario.x if escopo == 'empresa' else cenario.g1
    assert conceder_direto(pessoa, cenario.cargos_x['curador'], alvo).pk is not None
    assert pode_gerenciar_categoria(_recarregar(pessoa), cenario.x.pk) is True


def test_tecnico_e_usuario_sem_a_acao_nao_gerenciam_a_categoria(pessoa, cenario, conceder_direto, fabrica_pessoa):
    conceder_direto(pessoa, cenario.cargos_x['tecnico'], cenario.x)
    assert pode_gerenciar_categoria(pessoa, cenario.x.pk) is False
    usuario = fabrica_pessoa('Usuária sem acesso de escrita')
    conceder_direto(usuario, cenario.cargos_x['usuario'], cenario.x)
    assert pode_gerenciar_categoria(usuario, cenario.x.pk) is False


def test_curador_de_outra_empresa_nao_gerencia_a_categoria_desta(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_y['curador'], cenario.y)
    assert pode_gerenciar_categoria(pessoa, cenario.x.pk) is False
    assert pode_gerenciar_categoria(pessoa, cenario.y.pk) is True


def test_concessao_vencida_ou_revogada_nao_gerencia_a_categoria(pessoa, cenario, conceder_direto, fabrica_pessoa):
    agora = timezone.now()
    conceder_direto(pessoa, cenario.cargos_x['curador'], cenario.f1, inicio=agora - timedelta(days=2),
                    fim=agora - timedelta(days=1))
    assert pode_gerenciar_categoria(_recarregar(pessoa), cenario.x.pk) is False
    outro = fabrica_pessoa('Curador revogado')
    concessao = conceder_direto(outro, cenario.cargos_x['curador'], cenario.f1)
    concessao.revogada_em = timezone.now()
    concessao.revogada_por = fabrica_pessoa('Quem revoga categoria')
    concessao.save()
    assert pode_gerenciar_categoria(_recarregar(outro), cenario.x.pk) is False


def test_concessao_em_escopo_arquivado_nao_gerencia_a_categoria(pessoa, cenario, conceder_direto, plataforma):
    conceder_direto(pessoa, cenario.cargos_x['curador'], cenario.f1)
    arquivar(plataforma, cenario.f1)
    assert pode_gerenciar_categoria(_recarregar(pessoa), cenario.x.pk) is False


def test_sem_concessao_ou_anonimo_nao_gerenciam_a_categoria(pessoa, cenario):
    assert pode_gerenciar_categoria(pessoa, cenario.x.pk) is False
    assert pode_gerenciar_categoria(AnonymousUser(), cenario.x.pk) is False


def test_plataforma_gerencia_a_categoria_de_qualquer_empresa(plataforma, cenario):
    assert pode_gerenciar_categoria(plataforma, cenario.x.pk) is True
    assert pode_gerenciar_categoria(plataforma, cenario.y.pk) is True


def test_plataforma_nao_gerencia_categoria_de_empresa_arquivada(plataforma, cenario):
    arquivar(plataforma, cenario.x)
    assert pode_gerenciar_categoria(plataforma, cenario.x.pk) is False
    with pytest.raises(PermissionDenied):
        with com_permissao_categoria(plataforma, cenario.x.pk):
            pass
    assert pode_gerenciar_categoria(plataforma, cenario.y.pk) is True


def test_empresa_inexistente_nao_gerencia_categoria_nem_a_plataforma(plataforma, cenario):
    assert pode_gerenciar_categoria(plataforma, 999999999) is False
    assert pode_gerenciar_categoria(_recarregar(plataforma), cenario.x.pk) is True


def test_com_permissao_categoria_recusa_sem_a_acao_e_abre_o_contexto_com_ela(pessoa, cenario, conceder_direto):
    conceder_direto(pessoa, cenario.cargos_x['tecnico'], cenario.x)
    with pytest.raises(PermissionDenied):
        with com_permissao_categoria(pessoa, cenario.x.pk):
            pass
    conceder_direto(pessoa, cenario.cargos_x['curador'], cenario.f1)
    with com_permissao_categoria(_recarregar(pessoa), cenario.x.pk):
        with connection.cursor() as consulta:
            consulta.execute("SELECT current_setting('app.empresas_categoria', true)")
            assert consulta.fetchone()[0] == str(cenario.x.pk)
    with connection.cursor() as consulta:  # ao sair, a variável volta ao que era (vazia)
        consulta.execute("SELECT coalesce(current_setting('app.empresas_categoria', true), '')")
        assert consulta.fetchone()[0] == ''


def test_eliminar_documento_so_o_administrador(pessoa, cenario, conceder_direto, fabrica_pessoa):
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    assert pode(pessoa, 'eliminar_documento', cenario.f1) is True
    for cargo in ('curador', 'tecnico', 'usuario'):
        outra = fabrica_pessoa(f'Sem eliminar {cargo}')
        conceder_direto(outra, cenario.cargos_x[cargo], cenario.x)
        assert pode(outra, 'eliminar_documento', cenario.f1) is False, cargo
    assert Permissao.objects.get(codigo='eliminar_documento').delegavel is False


def test_ajustar_cota_so_o_administrador_da_empresa_inteira_e_a_plataforma(pessoa, cenario, conceder_direto, plataforma,
                                                                           fabrica_pessoa):
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    assert pode(pessoa, 'ajustar_cota_armazenamento', Empresa(pk=cenario.x.pk)) is True
    assert pode(plataforma, 'ajustar_cota_armazenamento', Empresa(pk=cenario.x.pk)) is True


def test_ajustar_cota_negado_a_admin_so_de_fazenda_ou_sub_area_e_a_outros_perfis(
        pessoa, cenario, conceder_direto, fabrica_pessoa):
    so_fazenda = fabrica_pessoa('Admin só de fazenda')
    conceder_direto(so_fazenda, cenario.cargos_x['administrador'], cenario.f1)
    assert pode(so_fazenda, 'ajustar_cota_armazenamento', Empresa(pk=cenario.x.pk)) is False
    so_sub_area = fabrica_pessoa('Admin só de sub-área')
    conceder_direto(so_sub_area, cenario.cargos_x['administrador'], cenario.g1)
    assert pode(so_sub_area, 'ajustar_cota_armazenamento', Empresa(pk=cenario.x.pk)) is False
    for cargo in ('curador', 'tecnico', 'usuario'):
        outra = fabrica_pessoa(f'Sem cota {cargo}')
        conceder_direto(outra, cenario.cargos_x[cargo], cenario.x)
        assert pode(outra, 'ajustar_cota_armazenamento', Empresa(pk=cenario.x.pk)) is False, cargo
    conceder_direto(pessoa, cenario.cargos_y['administrador'], cenario.y)
    assert pode(pessoa, 'ajustar_cota_armazenamento', Empresa(pk=cenario.x.pk)) is False  # de outra empresa
    assert Permissao.objects.get(codigo='ajustar_cota_armazenamento').delegavel is False


def test_ajustar_cota_negado_em_empresa_arquivada(pessoa, cenario, conceder_direto, plataforma):
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    arquivar(plataforma, cenario.x)
    assert pode(_recarregar(pessoa), 'ajustar_cota_armazenamento', Empresa(pk=cenario.x.pk)) is False


def test_ver_armazenamento_plataforma_so_a_plataforma_e_sem_cargo(plataforma, pessoa, cenario, conceder_direto):
    assert 'ver_armazenamento_plataforma' in ACOES_DA_PLATAFORMA
    assert pode(plataforma, 'ver_armazenamento_plataforma') is True
    conceder_direto(pessoa, cenario.cargos_x['administrador'], cenario.x)
    assert pode(pessoa, 'ver_armazenamento_plataforma') is False  # sem alvo: nem o Administrador de empresa
    assert pode(pessoa, 'ver_armazenamento_plataforma', cenario.x) is False
    assert not CargoPermissao.objects.filter(permissao_id='ver_armazenamento_plataforma').exists()


def test_gerenciar_categoria_entra_so_no_curador_de_base_e_no_administrador(cenario):
    de_curador = set(CargoPermissao.objects.filter(cargo=cenario.cargos_x['curador'], permissao_id='gerenciar_categoria_documento'))
    assert de_curador
    assert not CargoPermissao.objects.filter(cargo=cenario.cargos_x['tecnico'], permissao_id='gerenciar_categoria_documento').exists()
    assert not CargoPermissao.objects.filter(cargo=cenario.cargos_x['usuario'], permissao_id='gerenciar_categoria_documento').exists()
