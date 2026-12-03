"""`recarregar_catalogo` reproduz no banco toda ação das migrações (barreira contra fixture divergente, spec 015)."""

from importlib import import_module

from permissao.models import CargoPermissao, Permissao
from permissao.testes.suporte import migracoes_com_acoes, recarregar_catalogo


def test_descobre_todas_as_migracoes_com_acoes():
    nomes = migracoes_com_acoes()
    assert 'permissao.migrations.0014_acoes_estudo' in nomes
    assert 'permissao.migrations.0015_ver_revisao_em_analise' in nomes
    assert 'permissao.migrations.0003_rls' not in nomes  # migração sem `ACOES` fica de fora


def test_recarrega_toda_acao_declarada_e_e_idempotente(db):
    declaradas = {
        codigo
        for nome in migracoes_com_acoes()
        for codigo, _descricao, _delegavel in import_module(nome).ACOES
    }
    recarregar_catalogo()
    recarregar_catalogo()
    gravadas = set(Permissao.objects.values_list('codigo', flat=True))
    assert declaradas <= gravadas
    assert Permissao.objects.filter(codigo='ver_revisao_em_analise').count() == 1

    # Falta e volta: uma ação declarada sem vínculo de cargo é apagada e o recarregamento a recria.
    sem_vinculo = (Permissao.objects.filter(codigo__in=declaradas)
                   .exclude(codigo__in=CargoPermissao.objects.values('permissao_id')).first())
    assert sem_vinculo is not None
    codigo = sem_vinculo.codigo
    sem_vinculo.delete()
    assert not Permissao.objects.filter(codigo=codigo).exists()
    recarregar_catalogo()
    assert Permissao.objects.filter(codigo=codigo).exists()
