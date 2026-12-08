"""Migração dos anexos (016 T2.2, R6, R22, R24): tabelas com RLS, privilégios do papel `app` e contexto assinado da categoria.

Roda com o banco já migrado pela suíte (a 0007 editada). Lê o estado com a conexão dona e exercita a RLS com o papel
`app`, como a produção. Dado sintético: nomes inventados, nenhuma rede, nenhum arquivo real. A reversão e a reaplicação
da 0007 e da 0015 rodam de verdade no fim do arquivo (016 T2.2 e T2.4)."""

from pathlib import Path

import pytest
from django.conf import settings
from django.db import DatabaseError, IntegrityError, connections, transaction
from django.db.migrations.executor import MigrationExecutor

from catalogo.models import CategoriaDocumento, CotaArmazenamento, Documento
from comum.compat_migracao import verificar_arquivo
from permissao.contexto import fixar_categoria, fixar_contexto
from permissao.models import CategoriaDado
from territorio.models import Empresa, Fazenda

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

MIGRACOES = Path(__file__).resolve().parents[1] / 'migrations'
TABELAS_NOVAS = ('catalogo_categoria_documento', 'catalogo_documento', 'catalogo_cota_armazenamento')


@pytest.fixture
def anexos(fabrica_pessoa):
    """Duas empresas, uma fazenda em cada, um documento e uma cota na X; categoria de documento em cada empresa."""
    pessoa = fabrica_pessoa('Pessoa Sintética')
    x, y = Empresa.objects.create(nome='Empresa X'), Empresa.objects.create(nome='Empresa Y')
    f1, fy = Fazenda.objects.create(empresa=x, nome='F1'), Fazenda.objects.create(empresa=y, nome='FY')
    dado = CategoriaDado.objects.create(empresa=x, nome='Dado sintético')
    cat_x = CategoriaDocumento.objects.create(empresa=x, nome='Categoria X')
    cat_y = CategoriaDocumento.objects.create(empresa=y, nome='Categoria Y')
    documento = Documento.objects.create(
        empresa=x, fazenda=f1, categoria_documento=cat_x, categoria_dado=dado, estado='ativo', tamanho_bytes=512,
        nome_exibicao='Documento sintético', extensao='pdf', mime='application/pdf', sha256='b' * 64,
        cloud_public_id='anexos/00000000-0000-0000-0000-000000000001', cloud_resource_type='image',
        cloud_type='authenticated', cloud_format='pdf', criado_por=pessoa,
    )
    cota = CotaArmazenamento.objects.create(fazenda=f1, empresa=x, cota_bytes=100, ajustado_por=pessoa)
    return {'x': x, 'y': y, 'f1': f1, 'fy': fy, 'cat_x': cat_x, 'cat_y': cat_y, 'documento': documento, 'cota': cota,
            'pessoa': pessoa}


def _dono(sql, parametros=()):
    with connections['default'].cursor() as consulta:
        consulta.execute(sql, parametros)
        return consulta.fetchall()


def _papel(sql, parametros=()):
    """Roda como `app` dentro de uma transação; o chamador fixa o contexto antes, na mesma conexão."""
    with connections['app'].cursor() as consulta:
        consulta.execute(sql, parametros)
        return consulta.fetchall()


# --- Caminho feliz: o estado do banco ------------------------------------------------------------------------------------


def test_tabelas_novas_tem_rls_ligada(anexos):
    linhas = _dono('SELECT relname, relrowsecurity FROM pg_class WHERE relname = ANY(%s)', [list(TABELAS_NOVAS)])
    assert sorted(linhas) == [(tabela, True) for tabela in sorted(TABELAS_NOVAS)]


def test_politicas_de_cada_tabela_nova_estao_no_banco(anexos):
    esperadas = {
        'catalogo_documento': {'escopo'},
        'catalogo_categoria_documento': {'leitura', 'escrita_insert', 'escrita_update'},
        'catalogo_cota_armazenamento': {'leitura', 'escrita_insert', 'escrita_update'},
    }
    for tabela, nomes in esperadas.items():
        obtidas = {linha[0] for linha in _dono('SELECT policyname FROM pg_policies WHERE tablename = %s', [tabela])}
        assert nomes <= obtidas, tabela


def test_papel_app_nao_tem_delete_em_nenhuma_tabela_nova(anexos):
    usuario = settings.DATABASES['app']['USER']
    for tabela in TABELAS_NOVAS:
        assert _dono('SELECT has_table_privilege(%s, %s, %s)', [usuario, tabela, 'DELETE']) == [(False,)], tabela


def test_papel_app_so_atualiza_as_colunas_mutaveis(anexos):
    usuario = settings.DATABASES['app']['USER']
    mutaveis = [('catalogo_documento', 'estado'), ('catalogo_documento', 'arquivado_em'),
                ('catalogo_cota_armazenamento', 'cota_bytes'), ('catalogo_categoria_documento', 'nome')]
    for tabela, coluna in mutaveis:
        assert _dono('SELECT has_column_privilege(%s, %s, %s, %s)', [usuario, tabela, coluna, 'UPDATE']) == [(True,)], coluna


# --- Caminho infeliz: colunas que o `app` não altera e leitura/escrita de outra empresa ----------------------------------


def test_papel_app_nao_atualiza_identidade_nem_chave_do_anexo_ou_da_cota(anexos):
    usuario = settings.DATABASES['app']['USER']
    proibidas = [('catalogo_documento', 'sha256'), ('catalogo_documento', 'cloud_public_id'),
                 ('catalogo_documento', 'tamanho_bytes'), ('catalogo_documento', 'criado_por_id'),
                 ('catalogo_documento', 'empresa_id'), ('catalogo_cota_armazenamento', 'fazenda_id'),
                 ('catalogo_cota_armazenamento', 'empresa_id'), ('catalogo_categoria_documento', 'empresa_id'),
                 ('catalogo_documento', 'origem'), ('catalogo_documento', 'link_url')]  # 016 T7B.1: o app não troca o tipo nem o link
    for tabela, coluna in proibidas:
        assert _dono('SELECT has_column_privilege(%s, %s, %s, %s)', [usuario, tabela, coluna, 'UPDATE']) == [(False,)], coluna


def test_chave_envio_nao_e_atualizavel_pelo_app_e_tem_unique_parcial(anexos):
    """Idempotência do envio (achado 11): o `app` só grava `chave_envio` no INSERT e a UNIQUE parcial existe no banco."""
    usuario = settings.DATABASES['app']['USER']
    assert _dono('SELECT has_column_privilege(%s, %s, %s, %s)', [usuario, 'catalogo_documento', 'chave_envio', 'UPDATE']) == [(False,)]
    definicao = _dono("SELECT indexdef FROM pg_indexes WHERE indexname = 'documento_chave_envio_unica'")
    assert len(definicao) == 1, 'UNIQUE documento_chave_envio_unica ausente'
    assert 'UNIQUE' in definicao[0][0]
    assert '(fazenda_id, chave_envio)' in definicao[0][0]
    assert 'estado' in definicao[0][0]  # condição parcial: falhou e eliminado saem do índice


def test_app_sem_escopo_nao_le_documento_nem_cota_de_outra_empresa(anexos):
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(anexos['y'].pk), '', '')
        assert _papel('SELECT id FROM catalogo_documento') == []
        assert _papel('SELECT id FROM catalogo_cota_armazenamento') == []


def test_app_da_fazenda_le_a_cota_mas_nao_altera_por_update(anexos):
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', '', str(anexos['f1'].pk))
        assert _papel('SELECT cota_bytes FROM catalogo_cota_armazenamento') == [(100,)]  # o envio lê a cota
        # `UPDATE` de quem só tem a fazenda: a política de escrita (USING) não casa a linha, então nada muda.
        consulta.execute('UPDATE catalogo_cota_armazenamento SET cota_bytes = 1')
        assert consulta.rowcount == 0
    assert _dono('SELECT cota_bytes FROM catalogo_cota_armazenamento') == [(100,)]


def test_app_da_fazenda_nao_insere_cota(anexos):
    """Fazenda NOVA da mesma empresa, ainda sem cota: o contexto só de fazenda não cria a linha (escrita exige a
    empresa inteira, `app.empresas`). Isola a regra de escopo, sem cruzar empresa."""
    nova = Fazenda.objects.create(empresa=anexos['x'], nome='F1 nova sem cota')
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', '', '', str(nova.pk))
        with pytest.raises(DatabaseError), transaction.atomic(using='app'):
            consulta.execute(
                'INSERT INTO catalogo_cota_armazenamento (fazenda_id, empresa_id, cota_bytes, ajustado_por_id, ajustado_em, criado_em) '
                'VALUES (%s, %s, 5, %s, now(), now())',
                [nova.pk, anexos['x'].pk, anexos['pessoa'].pk],
            )


# --- Categoria: escrita só pela variável assinada `app.empresas_categoria` (016 A2) -----------------------------------


def _criar_categoria_como_app(empresa, *, contexto, assinada_para=None):
    """Tenta criar categoria da `empresa` como `app`. `contexto` escolhe o que a sessão tem:
    'assinado' (leitura e escrita da empresa, variável assinada), 'so_fazenda' (só `app.empresas_de_fazendas`, sem
    assinatura de categoria), 'sem_assinatura' (variável de categoria solta, sem assinatura)."""
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        if contexto == 'so_fazenda':
            fixar_contexto(consulta, '', '', str(empresa.pk), '')
        else:
            fixar_contexto(consulta, '', str(empresa.pk), str(empresa.pk), '')
        if contexto == 'assinado':
            fixar_categoria(consulta, str(assinada_para.pk if assinada_para else empresa.pk))
        elif contexto == 'sem_assinatura':
            consulta.execute("SELECT set_config('app.empresas_categoria', %s, true)", [str(empresa.pk)])
        consulta.execute(
            'INSERT INTO catalogo_categoria_documento (empresa_id, nome, criada_em) VALUES (%s, %s, now()) RETURNING id',
            [empresa.pk, f'Nova {empresa.pk} {contexto}'],
        )
        return consulta.fetchall()


def test_categoria_com_contexto_assinado_da_empresa_e_gravada(anexos):
    assert _criar_categoria_como_app(anexos['x'], contexto='assinado')  # RETURNING devolve o id da categoria nova


def test_categoria_so_com_escopo_de_fazenda_nao_e_gravada(anexos):
    with pytest.raises(DatabaseError):
        _criar_categoria_como_app(anexos['x'], contexto='so_fazenda')


def test_categoria_com_variavel_sem_assinatura_nao_e_gravada(anexos):
    with pytest.raises(DatabaseError):
        _criar_categoria_como_app(anexos['x'], contexto='sem_assinatura')


def test_categoria_assinada_para_outra_empresa_nao_grava_na_empresa_alheia(anexos):
    with pytest.raises(DatabaseError):
        _criar_categoria_como_app(anexos['x'], contexto='assinado', assinada_para=anexos['y'])


def test_categoria_de_outra_empresa_nao_e_lida_sem_o_escopo_dela(anexos):
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(anexos['x'].pk), '', '')
        ids = {linha[0] for linha in _papel('SELECT id FROM catalogo_categoria_documento')}
    assert anexos['cat_x'].pk in ids
    assert anexos['cat_y'].pk not in ids


# --- Compatibilidade: o verificador do repositório aceita as migrações editadas (R22) ----------------------------------


@pytest.mark.parametrize('arquivo', ['0007_revisao_estudo.py'])
def test_migracao_editada_passa_no_verificador_de_compatibilidade(arquivo):
    assert verificar_arquivo(str(MIGRACOES / arquivo)) == []


# --- Carga da permissão (0015, T2.4): cada ação vai só aos cargos da base certa, também nos que já existem em produção ---


def test_carga_da_0015_liga_cada_acao_de_documento_so_aos_cargos_da_base_certa(catalogo_da_corrida):
    """O banco de teste nasce sem cargo, então a carga é chamada direto sobre cargos criados antes dela (como em produção)."""
    import importlib

    from django.apps import apps

    from permissao.cargos_base import criar_cargos_base
    from permissao.models import Cargo, CargoPermissao
    from territorio.models import Empresa as EmpresaModelo

    carga = importlib.import_module('permissao.migrations.0015_ver_revisao_em_analise')
    empresa = EmpresaModelo.objects.create(nome='Empresa da carga')
    carga.carregar_acoes_documento(apps, None)  # cria as linhas de `permissao` antes de os cargos existirem
    cargos = criar_cargos_base(empresa)
    personalizado_admin = Cargo.objects.create(empresa=empresa, nome='Admin personalizado', base='administrador')
    personalizado_curador = Cargo.objects.create(empresa=empresa, nome='Curador personalizado', base='curador')
    codigos = [codigo for codigo, _, _ in carga.ACOES_DOCUMENTO]
    CargoPermissao.objects.filter(permissao_id__in=codigos).delete()  # estado antes da carga
    carga.carregar_acoes_documento(apps, None)

    def tem(cargo, codigo):
        return CargoPermissao.objects.filter(cargo=cargo, permissao_id=codigo).exists()

    assert tem(cargos['administrador'], 'eliminar_documento')
    assert tem(cargos['administrador'], 'ajustar_cota_armazenamento')
    assert tem(cargos['administrador'], 'gerenciar_categoria_documento')
    assert tem(cargos['curador'], 'gerenciar_categoria_documento')
    assert not tem(cargos['curador'], 'eliminar_documento')
    assert not tem(cargos['curador'], 'ajustar_cota_armazenamento')
    assert not tem(cargos['tecnico'], 'gerenciar_categoria_documento')
    assert not tem(cargos['usuario'], 'gerenciar_categoria_documento')
    assert tem(personalizado_admin, 'ajustar_cota_armazenamento')  # base Administrador, inclusive personalizado
    assert not tem(personalizado_curador, 'gerenciar_categoria_documento')  # curador só de base (de_base=True)
    assert not any(tem(cargo, 'ver_armazenamento_plataforma') for cargo in (*cargos.values(), personalizado_admin))


def test_carga_da_0015_e_repetivel_sem_duplicar(catalogo_da_corrida):
    import importlib

    from django.apps import apps

    from permissao.cargos_base import criar_cargos_base
    from permissao.models import CargoPermissao
    from territorio.models import Empresa as EmpresaModelo

    carga = importlib.import_module('permissao.migrations.0015_ver_revisao_em_analise')
    carga.carregar_acoes_documento(apps, None)
    cargos = criar_cargos_base(EmpresaModelo.objects.create(nome='Empresa repetida'))
    antes = CargoPermissao.objects.filter(cargo=cargos['administrador'], permissao_id='eliminar_documento').count()
    carga.carregar_acoes_documento(apps, None)  # `ignore_conflicts`: roda de novo sem erro nem linha extra
    assert CargoPermissao.objects.filter(cargo=cargos['administrador'], permissao_id='eliminar_documento').count() == antes


# --- Eliminação (plan.md §Modelo de dados): função `documento_eliminar` como dono, com o escopo assinado checado dentro ----


def _eliminar_como_app(anexos, *, plataforma='', empresas='', de_fazendas='', fazendas='', assinado=True,
                       justificativa='Motivo sintético'):
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        if assinado:
            fixar_contexto(consulta, plataforma, empresas, de_fazendas, fazendas)
        else:  # variável solta, sem assinatura: a função não lê o escopo
            consulta.execute("SELECT set_config('app.empresas', %s, true)", [empresas])
        consulta.execute('SELECT documento_eliminar(%s, %s, %s)',
                         [anexos['documento'].pk, anexos['pessoa'].pk, justificativa])
        return consulta.fetchone()[0]


def _estado_do_documento(anexos):
    linhas = _dono('SELECT estado, tamanho_bytes, nome_exibicao, extensao, mime, sha256, cloud_public_id, cloud_resource_type, '
                   'cloud_type, cloud_format, eliminado_por_id, justificativa_eliminacao FROM catalogo_documento WHERE id = %s',
                   [anexos['documento'].pk])
    return linhas[0]


def test_eliminar_com_escopo_de_empresa_zera_campos_pessoais_e_grava_marcadores(anexos):
    assert _eliminar_como_app(anexos, empresas=str(anexos['x'].pk)) is True
    assert _estado_do_documento(anexos) == (
        'eliminado', 0, '', '', '', '', None, '', '', '', anexos['pessoa'].pk, 'Motivo sintético')


def test_eliminar_pela_plataforma_passa(anexos):
    assert _eliminar_como_app(anexos, plataforma='1') is True


def test_eliminar_de_outra_empresa_devolve_falso_e_nao_altera(anexos):
    assert _eliminar_como_app(anexos, empresas=str(anexos['y'].pk)) is False
    assert _estado_do_documento(anexos)[0] == 'ativo'


def test_eliminar_de_outra_empresa_nao_trava_a_linha(anexos):
    """#17: a autorização entra no WHERE do `SELECT ... FOR UPDATE`, então a linha de outra empresa não é travada.
    A segunda conexão (dono) consegue travar a linha com NOWAIT; sem a correção, ficaria bloqueada."""
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(anexos['y'].pk), '', '')
        consulta.execute('SELECT documento_eliminar(%s, %s, %s)',
                         [anexos['documento'].pk, anexos['pessoa'].pk, 'Motivo sintético'])
        assert consulta.fetchone()[0] is False
        with connections['default'].cursor() as outra:
            outra.execute('SELECT id FROM catalogo_documento WHERE id = %s FOR UPDATE NOWAIT', [anexos['documento'].pk])
            assert outra.fetchone() == (anexos['documento'].pk,)


def test_eliminar_so_com_escopo_de_fazenda_devolve_falso(anexos):
    assert _eliminar_como_app(anexos, fazendas=str(anexos['f1'].pk)) is False
    assert _estado_do_documento(anexos)[0] == 'ativo'


def test_eliminar_sem_contexto_devolve_falso(anexos):
    assert _eliminar_como_app(anexos) is False
    assert _estado_do_documento(anexos)[0] == 'ativo'


def test_eliminar_com_variavel_sem_assinatura_devolve_falso(anexos):
    assert _eliminar_como_app(anexos, empresas=str(anexos['x'].pk), assinado=False) is False
    assert _estado_do_documento(anexos)[0] == 'ativo'


def test_eliminar_documento_inexistente_devolve_falso(anexos):
    with transaction.atomic(using='app'), connections['app'].cursor() as consulta:
        fixar_contexto(consulta, '', str(anexos['x'].pk), '', '')
        consulta.execute('SELECT documento_eliminar(%s, %s, %s)', [0, anexos['pessoa'].pk, 'Motivo sintético'])
        assert consulta.fetchone()[0] is False


def test_eliminar_ja_eliminado_devolve_falso_na_segunda_vez(anexos):
    assert _eliminar_como_app(anexos, empresas=str(anexos['x'].pk)) is True
    assert _eliminar_como_app(anexos, empresas=str(anexos['x'].pk)) is False


def test_justificativa_vazia_e_recusada_pelo_banco_e_nao_altera(anexos):
    empresas = str(anexos['x'].pk)
    with pytest.raises(DatabaseError):
        _eliminar_como_app(anexos, empresas=empresas, justificativa='   ')
    assert _estado_do_documento(anexos)[0] == 'ativo'


def test_papel_app_executa_a_funcao_e_publico_nao(anexos):
    usuario = settings.DATABASES['app']['USER']
    assert _dono('SELECT has_function_privilege(%s, %s, %s)',
                 [usuario, 'documento_eliminar(bigint,bigint,text)', 'EXECUTE']) == [(True,)]
    assert _dono("SELECT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a "
                 "WHERE p.proname = 'documento_eliminar' AND a.grantee = 0)") == [(False,)]


def test_funcao_eliminar_e_security_definer_com_search_path_fixo(anexos):
    linhas = _dono("SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'documento_eliminar'")
    assert linhas[0][0] is True
    assert any(config.startswith('search_path=') for config in linhas[0][1])


# --- Chave composta da categoria de dado (plan.md: FK composta `(categoria_dado_id, empresa_id)`) ---------------------------


def test_categoria_dado_tem_unique_e_documento_tem_fk_composta(anexos):
    assert _existe_restricao('categoria_dado', 'categoria_dado_chave_composta', 'u')
    assert _existe_restricao('catalogo_documento', 'documento_categoria_dado_da_empresa', 'f')


def test_documento_com_categoria_dado_de_outra_empresa_e_recusado(anexos):
    dado_de_y = CategoriaDado.objects.create(empresa=anexos['y'], nome='Dado da Y')
    with pytest.raises(IntegrityError), transaction.atomic():
        # Documento válido em tudo (identidade completa, estado ativo): só a categoria de dado é de outra empresa.
        Documento.objects.create(
            empresa=anexos['x'], fazenda=anexos['f1'], categoria_documento=anexos['cat_x'], categoria_dado=dado_de_y,
            estado='ativo', tamanho_bytes=1, nome_exibicao='Documento sintético', extensao='pdf', mime='application/pdf',
            sha256='d' * 64, cloud_public_id='anexos/fk-sintetico', cloud_resource_type='image',
            cloud_type='authenticated', cloud_format='pdf', criado_por=anexos['pessoa'],
        )


def _existe_restricao(tabela, nome, tipo):
    return _dono('SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = %s::regclass AND conname = %s AND contype = %s)',
                 [tabela, nome, tipo]) == [(True,)]


# --- Reversão e reaplicação (T2.2 e T2.4): roda a 0007 e a 0015 de ida e volta no banco de teste --------------------------


def _existe_funcao(nome):
    return _dono('SELECT EXISTS (SELECT 1 FROM pg_proc WHERE proname = %s)', [nome]) == [(True,)]


def _existe_tabela(nome):
    return _dono('SELECT to_regclass(%s) IS NOT NULL', [nome]) == [(True,)]


def _existe_politica(tabela, nome):
    return _dono('SELECT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = %s AND policyname = %s)', [tabela, nome]) == [(True,)]


def _migrar(alvos):
    executor = MigrationExecutor(connections['default'])
    executor.migrate(alvos)


def test_migracao_0007_reverte_e_reaplica_tabelas_funcao_politicas_e_chaves():
    try:
        _migrar([('catalogo', '0006_envio_camada_vinculada')])
        assert not any(_existe_tabela(tabela) for tabela in TABELAS_NOVAS)
        assert not _existe_funcao('documento_eliminar')
        assert not _existe_funcao('app_categoria_empresas')
        assert not _existe_restricao('categoria_dado', 'categoria_dado_chave_composta', 'u')
        executor = MigrationExecutor(connections['default'])
        _migrar(executor.loader.graph.leaf_nodes())
        assert all(_existe_tabela(tabela) for tabela in TABELAS_NOVAS)
        assert _existe_funcao('documento_eliminar')
        assert _existe_funcao('app_categoria_empresas')
        assert _existe_politica('catalogo_documento', 'escopo')
        assert _existe_politica('catalogo_cota_armazenamento', 'escrita_update')
        assert _existe_restricao('categoria_dado', 'categoria_dado_chave_composta', 'u')
        assert _existe_restricao('catalogo_documento', 'documento_categoria_dado_da_empresa', 'f')
    finally:
        executor = MigrationExecutor(connections['default'])
        _migrar(executor.loader.graph.leaf_nodes())


def test_migracao_0015_reverte_com_noop_e_reaplica_sem_duplicar(catalogo_da_corrida):
    import importlib

    from django.apps import apps

    from permissao.cargos_base import criar_cargos_base
    from permissao.models import CargoPermissao
    from territorio.models import Empresa as EmpresaModelo

    carga = importlib.import_module('permissao.migrations.0015_ver_revisao_em_analise')
    cargos = criar_cargos_base(EmpresaModelo.objects.create(nome='Empresa reversão 0015'))
    carga.carregar_acoes_documento(apps, None)

    def tem():
        return CargoPermissao.objects.filter(cargo=cargos['administrador'], permissao_id='eliminar_documento').count()

    try:
        assert tem() == 1
        _migrar([('permissao', '0014_acoes_estudo')])
        assert tem() == 1  # reverso é noop: a carga fica no banco
        executor = MigrationExecutor(connections['default'])
        _migrar(executor.loader.graph.leaf_nodes())
        assert tem() == 1  # `ignore_conflicts`: reaplicar não duplica
    finally:
        executor = MigrationExecutor(connections['default'])
        _migrar(executor.loader.graph.leaf_nodes())
