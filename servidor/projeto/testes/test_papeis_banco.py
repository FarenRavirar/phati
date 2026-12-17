"""Estático de `banco/papeis.sql` (spec 009, R15, T5.3): papel `replicador` sem senha literal, com BYPASSRLS e concessões no `phati`.

A execução real num PostgreSQL descartável foi medida à parte (saída citada no relatório); aqui o texto é conferido.
"""

import re
from pathlib import Path

from django.conf import settings

PAPEIS = (Path(settings.DIRETORIO_BASE) / 'banco' / 'papeis.sql').read_text(encoding='utf-8')
LINHAS = PAPEIS.splitlines()


def _sem_comentarios(texto):
    return '\n'.join(linha for linha in texto.splitlines() if not linha.lstrip().startswith('--'))


def _tem_senha_literal(sql):
    # Senha escrita no texto: `PASSWORD '...'` ou `PASSWORD "..."`. `PASSWORD %L` (valor vindo do psql) não conta.
    return re.search(r"PASSWORD\s+['\"]", sql, re.IGNORECASE) is not None


def _tokens(linha):
    return linha.replace('(', ' ').split()


def _pode_replicar(linha):
    # Papel só recebe replicação com o atributo REPLICATION (e LOGIN para conectar).
    tokens = _tokens(linha)
    return 'REPLICATION' in tokens and 'LOGIN' in tokens


def _pode_ler_sob_rls(linha):
    # BYPASSRLS: o replicador lê todas as linhas. Sem o atributo, as políticas de RLS filtram a cópia inicial e a replicação.
    return 'BYPASSRLS' in _tokens(linha)


def _linha_do_replicador():
    achadas = [linha for linha in LINHAS if 'CREATE ROLE %I LOGIN REPLICATION' in linha]
    assert len(achadas) == 1, achadas
    return achadas[0]


def _linha_do_alter():
    achadas = [linha for linha in LINHAS if 'ALTER ROLE %I' in linha and 'REPLICATION' in linha]
    assert len(achadas) == 1, achadas
    return achadas[0]


def _linha_da_migracao():
    achadas = [linha for linha in LINHAS if "CREATE ROLE %I NOLOGIN NOSUPERUSER BYPASSRLS" in linha]
    assert len(achadas) == 1, achadas
    return achadas[0]


def _migracao_restrita(linha):
    # Papel das migrações: NOLOGIN, NOSUPERUSER e BYPASSRLS, sem os atributos opostos.
    tokens = _tokens(linha)
    exigidos = ('NOLOGIN', 'NOSUPERUSER', 'BYPASSRLS')
    proibidos = ('LOGIN', 'SUPERUSER', 'NOBYPASSRLS')
    return all(token in tokens for token in exigidos) and not any(token in tokens for token in proibidos)


GRANT_MIGRACAO_AO_DONO = re.compile(
    r"SELECT\s+format\(\s*'GRANT\s+%I\s+TO\s+%I'\s*,\s*:usuario_migracao_sql\s*,\s*:'usuario_dono'\s*\)",
    re.IGNORECASE,
)


def _migracao_concede_ao_dono(sql):
    # O destinatário tem de estar no mesmo comando GRANT do remetente, não só em outra linha do arquivo.
    return GRANT_MIGRACAO_AO_DONO.search(sql) is not None


def _migracao_nao_mexe_em_papeis(sql):
    return re.search(r'\b(?:CREATE|ALTER)\s+ROLE\b', sql, re.IGNORECASE) is None


def test_papeis_cria_replicador_com_replication_e_login():
    assert _pode_replicar(_linha_do_replicador())


def test_replicador_tem_bypassrls_para_o_modo_logico():
    assert _pode_ler_sob_rls(_linha_do_replicador())


def test_replicador_recebe_senha_do_ambiente_e_nao_literal():
    linha = _linha_do_replicador()
    assert 'PASSWORD %L' in linha
    assert ":'senha_replicador'" in linha
    assert not _tem_senha_literal(_sem_comentarios(PAPEIS))


def test_nome_do_replicador_vem_de_variavel_psql_e_nao_se_repete():
    # Sonar: o literal `replicador` aparecia três vezes. Agora fica um só, no `\set`; o resto usa :'usuario_replicador'.
    sql = _sem_comentarios(PAPEIS)
    assert '\\set usuario_replicador replicador' in PAPEIS
    assert len(re.findall(r'\breplicador\b', sql)) == 1
    assert sql.count(":'usuario_replicador'") + sql.count(':"usuario_replicador"') >= 4


def test_replicador_concede_select_e_default_privileges_no_phati():
    sql = _sem_comentarios(PAPEIS)
    assert 'GRANT SELECT ON ALL TABLES IN SCHEMA public TO :"usuario_replicador";' in sql
    assert 'ALTER DEFAULT PRIVILEGES FOR ROLE :"usuario_dono" IN SCHEMA public GRANT SELECT ON TABLES TO :"usuario_replicador";' in sql


def test_alter_idempotente_com_bypassrls_sem_trocar_senha():
    # Banco que já tem o papel (criado sem BYPASSRLS): o ALTER põe o atributo e não mexe na senha.
    alter = _linha_do_alter()
    assert _pode_ler_sob_rls(alter)
    assert _pode_replicar(alter)
    assert 'PASSWORD' not in alter


def test_concessoes_so_depois_de_conectar_no_banco_do_app():
    sql = _sem_comentarios(PAPEIS)
    conexao = sql.index('\\connect :"nome_banco"')
    assert conexao < sql.index('GRANT SELECT ON ALL TABLES')
    assert conexao < sql.index('ALTER DEFAULT PRIVILEGES')


def test_replicador_so_e_criado_com_senha_preenchida():
    # Senha vazia ou ausente: o papel não é criado e o init não falha (o `banco` do compose sobe sem a variável).
    sql = _sem_comentarios(PAPEIS)
    inicio = sql.index('\\if :tem_senha_replicador')
    assert inicio < sql.index('CREATE ROLE %I LOGIN REPLICATION') < sql.index('\\endif', inicio)
    assert inicio < sql.index('ALTER ROLE %I LOGIN REPLICATION') < sql.index('\\endif', inicio)
    assert "\\echo 'papel de replicação não criado: PHATI_BANCO_REPLICADOR_SENHA vazia'" in sql


def test_concessoes_do_replicador_tambem_so_com_senha():
    sql = _sem_comentarios(PAPEIS)
    inicio = sql.index('\\if :tem_senha_replicador', sql.index('\\connect'))
    fim = sql.index('\\else', inicio)
    assert inicio < sql.index('GRANT SELECT ON ALL TABLES') < fim
    assert inicio < sql.index('ALTER DEFAULT PRIVILEGES') < fim


def test_papeis_e_banco_sao_idempotentes():
    # Rodar de novo num banco existente (homologação) não pode falhar: cada criação tem guarda.
    sql = _sem_comentarios(PAPEIS)
    criacoes = re.findall(r'CREATE (?:ROLE|DATABASE) .*', sql)
    assert len(criacoes) == 5
    guardadas = re.findall(r'\)\s*WHERE NOT EXISTS', sql)
    assert len(guardadas) == 5


def test_papel_migracao_criado_sem_login_com_bypassrls_e_sem_superuser():
    linha = _linha_da_migracao()
    assert _migracao_restrita(linha)
    assert not _tem_senha_literal(_sem_comentarios(PAPEIS))


def test_papel_migracao_tem_alter_idempotente_e_dono_recebe_adesao():
    sql = _sem_comentarios(PAPEIS)
    assert "ALTER ROLE %I NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE" in sql
    assert _migracao_concede_ao_dono(sql)


def test_nome_do_papel_migracao_vem_de_variavel_psql_e_nao_repete_literal():
    # Sonar: o literal `usuario_migracao` entre aspas repetia 4 vezes. Fica só no \set; o resto usa a variável pronta.
    sql = _sem_comentarios(PAPEIS)
    assert '\\set usuario_migracao phati_migracao' in PAPEIS
    assert "\\set usuario_migracao_sql :'usuario_migracao'" in sql
    assert sql.count("'usuario_migracao'") == 1
    assert sql.count(':usuario_migracao_sql') >= 4


def test_migracao_nao_cria_nem_altera_papeis():
    migracao = (Path(settings.DIRETORIO_BASE).parent / 'crates' / 'banco' / 'migrations' / '0001_base.sql').read_text(encoding='utf-8')
    sql = _sem_comentarios(migracao)
    assert _migracao_nao_mexe_em_papeis(sql)


def test_papeis_provisiona_todas_as_extensoes_da_migracao_no_banco_do_app():
    migracao = (Path(settings.DIRETORIO_BASE).parent / 'crates' / 'banco' / 'migrations' / '0001_base.sql').read_text(encoding='utf-8')
    extensoes = re.findall(r'CREATE EXTENSION IF NOT EXISTS ([a-z0-9_]+)', _sem_comentarios(migracao), re.IGNORECASE)
    assert extensoes, 'migração sem extensões para provisionar'
    sql = _sem_comentarios(PAPEIS)
    conexao = sql.index('\\connect :"nome_banco"')
    depois = sql[conexao:]
    for extensao in extensoes:
        assert re.search(rf'CREATE EXTENSION IF NOT EXISTS {extensao}\s*;', depois, re.IGNORECASE), extensao
    assert not re.search(r'CREATE EXTENSION (?!IF NOT EXISTS)', _sem_comentarios(migracao), re.IGNORECASE)


def test_pg_hba_necessario_documentado_sem_ser_aplicado():
    # O pg_hba não é gerenciado pelo repositório: a linha fica só no comentário, não vira configuração.
    texto = PAPEIS
    assert 'host replication replicador <sub-rede-interna> scram-sha-256' in texto
    assert 'host <banco> replicador <sub-rede-interna> scram-sha-256' in texto


# Caso infeliz: o detector precisa reprovar o que deve reprovar, senão o teste acima não vale nada.

def test_senha_literal_no_sql_reprova():
    sql_ruim = "SELECT format('CREATE ROLE replicador LOGIN REPLICATION PASSWORD ''abc''') \\gexec\nCREATE ROLE x PASSWORD 'abc';"
    assert _tem_senha_literal(sql_ruim)


def test_papel_sem_replication_reprova_a_checagem_do_replicador():
    assert not _pode_replicar('CREATE ROLE %I LOGIN NOREPLICATION PASSWORD %L')
    assert not _pode_replicar('CREATE ROLE %I NOLOGIN REPLICATION PASSWORD %L')


def test_papel_sem_bypassrls_reprova_a_checagem_do_replicador():
    # NOBYPASSRLS explícito, ou atributo ausente (o padrão do PostgreSQL): a leitura passaria pelas políticas de RLS.
    assert not _pode_ler_sob_rls('CREATE ROLE %I LOGIN REPLICATION NOBYPASSRLS PASSWORD %L')
    assert not _pode_ler_sob_rls('CREATE ROLE %I LOGIN REPLICATION NOSUPERUSER PASSWORD %L')


def test_papel_migracao_sem_atributos_restritivos_reprova():
    assert _migracao_restrita('CREATE ROLE %I NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE')
    for ruim in [
        'CREATE ROLE %I NOSUPERUSER BYPASSRLS',
        'CREATE ROLE %I NOLOGIN BYPASSRLS',
        'CREATE ROLE %I NOLOGIN NOSUPERUSER',
        'CREATE ROLE %I LOGIN NOSUPERUSER BYPASSRLS',
    ]:
        assert not _migracao_restrita(ruim), ruim


def test_papel_migracao_sem_concessao_ao_dono_reprova():
    assert _migracao_concede_ao_dono("SELECT format('GRANT %I TO %I', :usuario_migracao_sql, :'usuario_dono') \\gexec")
    assert not _migracao_concede_ao_dono('SELECT 1;')
    assert not _migracao_concede_ao_dono("SELECT format('GRANT %I TO %I', :usuario_migracao_sql, :'usuario_app') \\gexec")


def test_mutacao_do_destinatario_do_grant_no_arquivo_completo_reprova():
    linha = "SELECT format('GRANT %I TO %I', :usuario_migracao_sql, :'usuario_dono') \\gexec"
    assert linha in PAPEIS
    mutado = PAPEIS.replace(
        linha,
        "SELECT format('GRANT %I TO %I', :usuario_migracao_sql, :'usuario_app') \\gexec",
    )
    assert not _migracao_concede_ao_dono(_sem_comentarios(mutado))


def test_migracao_com_create_ou_alter_role_de_migracao_reprova():
    assert _migracao_nao_mexe_em_papeis('SELECT 1;')
    assert not _migracao_nao_mexe_em_papeis('CREATE ROLE phati_migracao NOLOGIN;')
    assert not _migracao_nao_mexe_em_papeis('ALTER ROLE phati_migracao NOLOGIN;')
