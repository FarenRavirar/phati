"""Comando `popular_sintetico` (R20; T5.1): o ambiente de navegador nasce com dado inventado e acessos distintos."""

import json
from io import StringIO

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError

from catalogo.models import Camada, EnvioCamada, Estudo, Feicao, ItemRevisao, RevisaoEstudo
from django.utils import timezone
from identidade import login
from identidade.models import Pessoa
from pacote.models import VersaoPacote
from permissao.convite import convites_da_pessoa
from territorio.listagem import fazendas_autorizadas
from territorio.models import Empresa, Fazenda, SubArea


@pytest.fixture(autouse=True)
def _camadas_em_tmp(settings, tmp_path):
    # O envio vencido do seed grava o original no disco privado de camadas: tmp, como os testes de catalogo/testes.
    settings.CAMADAS_DIR = tmp_path / 'camadas'
    settings.CAMADAS_DIR.mkdir()


@pytest.fixture
def dados(db, monkeypatch, settings, tmp_path):
    settings.PACOTES_DIR = tmp_path / 'pacotes'  # o comando instala o pacote de referência numa fazenda
    monkeypatch.setenv('PHATI_AMBIENTE', 'teste')
    saida = StringIO()
    call_command('popular_sintetico', stdout=saida)
    return json.loads(saida.getvalue())


def _pessoa(dados, cpf):
    return login.autenticar(cpf, dados['senha'])


def test_pessoas_com_senha_definida_entram_sem_troca_pendente(dados):
    cpfs = [dados[papel]['cpf'] for papel in ('plataforma', 'administradora_a', 'administrador_b', 'sem_acesso')]
    cpfs += [turma[papel]['cpf'] for turma in dados['turmas'].values() for papel in ('usuaria', 'tecnico')]
    pessoas = [_pessoa(dados, cpf) for cpf in cpfs]
    entraram = [pessoa for pessoa in pessoas if pessoa is not None]
    assert len(entraram) == len(cpfs)
    assert not any(pessoa.deve_trocar_senha for pessoa in entraram)


def test_pessoa_de_troca_entra_so_com_a_senha_temporaria_e_deve_trocar(dados):
    for turma in dados['turmas'].values():
        pessoa = login.autenticar(turma['troca']['cpf'], turma['troca']['senha_temporaria'])
        assert pessoa is not None
        assert pessoa.deve_trocar_senha
        assert _pessoa(dados, turma['troca']['cpf']) is None


def test_cada_turma_tem_pessoas_proprias(dados):
    cpfs = [turma[papel]['cpf'] for turma in dados['turmas'].values() for papel in ('usuaria', 'tecnico', 'troca', 'errada')]
    assert len(set(cpfs)) == len(cpfs)
    assert len(cpfs) == 8
    assert Pessoa.objects.count() == 4 + len(cpfs)


def test_cada_turma_tem_tecnico_na_a2_sem_as_acoes_das_telas_novas(dados):
    # O Técnico serve ao acesso negado da 014 (h): entra, vê a A2 e não tem `gerenciar_tipo_estudo` nem `criar_estudo`.
    from permissao.pode import pode

    for turma in dados['turmas'].values():
        tecnico = _pessoa(dados, turma['tecnico']['cpf'])
        assert [fazenda.pk for fazenda in fazendas_autorizadas(tecnico)] == [dados['fazendas_a'][1]]
        assert not pode(tecnico, 'gerenciar_tipo_estudo', Empresa.objects.get(pk=dados['empresa_a']))
        assert not pode(tecnico, 'criar_estudo', Fazenda.objects.get(pk=dados['fazendas_a'][1]))


def test_conta_errada_existe_e_so_entra_com_a_senha_certa(dados):
    for turma in dados['turmas'].values():
        assert _pessoa(dados, turma['errada']['cpf']) is not None
        assert login.autenticar(turma['errada']['cpf'], 'senha-qualquer-errada') is None


def test_senha_e_sorteada_e_nao_e_um_valor_fixo_do_repositorio(dados):
    assert len(dados['senha']) >= 24


def test_usuaria_ve_so_a_fazenda_a1_e_tem_dois_convites_pendentes(dados):
    for turma in dados['turmas'].values():
        usuaria = _pessoa(dados, turma['usuaria']['cpf'])
        assert [fazenda.pk for fazenda in fazendas_autorizadas(usuaria)] == [dados['fazendas_a'][0]]
        assert len(convites_da_pessoa(usuaria)) == 2


def test_cpf_inexistente_e_valido_e_de_ninguem(dados):
    assert _pessoa(dados, dados['inexistente']['cpf']) is None
    assert dados['inexistente']['cpf'] not in {dados[p]['cpf'] for p in ('plataforma', 'administradora_a', 'administrador_b', 'sem_acesso')}


def test_pessoa_sem_acesso_nao_ve_fazenda_nem_convite(dados):
    pessoa = _pessoa(dados, dados['sem_acesso']['cpf'])
    assert list(fazendas_autorizadas(pessoa)) == []
    assert convites_da_pessoa(pessoa) == []


def test_territorio_criado_tem_duas_empresas_quatro_fazendas_e_arvore_de_tres_niveis(dados):
    assert Empresa.objects.count() == 2
    assert Fazenda.objects.count() == 4
    # A árvore de três níveis da A1 mais os dois nós de nível 1 da divisão da A3 (008 R7, `_divisao_da_a3`).
    assert sorted(SubArea.objects.values_list('nivel', flat=True)) == [1, 1, 1, 2, 3]


@pytest.mark.parametrize('ambiente', [None, 'producao', 'qualquer', ''])
def test_fora_dos_ambientes_de_teste_recusa_e_nada_e_criado(db, monkeypatch, ambiente):
    # Ausente vale `producao` (004 R21): só `local`, `homologacao` e `teste` populam.
    if ambiente is None:
        monkeypatch.delenv('PHATI_AMBIENTE', raising=False)
    else:
        monkeypatch.setenv('PHATI_AMBIENTE', ambiente)
    saida = StringIO()
    with pytest.raises(CommandError, match='so_em_ambiente_de_teste'):
        call_command('popular_sintetico', stdout=saida)
    assert Pessoa.objects.count() == 0


@pytest.mark.parametrize('ambiente', ['local', 'homologacao', 'teste'])
def test_os_tres_ambientes_de_teste_populam(db, monkeypatch, settings, tmp_path, ambiente):
    settings.PACOTES_DIR = tmp_path / 'pacotes'
    monkeypatch.setenv('PHATI_AMBIENTE', ambiente)
    call_command('popular_sintetico', stdout=StringIO())
    assert Empresa.objects.count() == 2


@pytest.mark.parametrize('existente', ['pessoa', 'empresa'])
def test_banco_com_dado_que_nao_e_do_seed_recusa_mesmo_em_ambiente_de_teste(db, monkeypatch, existente, fabrica_pessoa):
    # Achado do Qodo (PR #35): o rótulo do ambiente sozinho não prova que o banco é descartável.
    monkeypatch.setenv('PHATI_AMBIENTE', 'homologacao')
    if existente == 'pessoa':
        fabrica_pessoa('Pessoa que já estava aqui')
    else:
        Empresa.objects.create(nome='Empresa que já estava aqui')
    antes = (Pessoa.objects.count(), Empresa.objects.count())
    saida = StringIO()
    with pytest.raises(CommandError, match='banco_nao_vazio'):
        call_command('popular_sintetico', stdout=saida)
    assert (Pessoa.objects.count(), Empresa.objects.count()) == antes


def test_segunda_execucao_recusa_com_ja_populado(dados):
    saida = StringIO()
    with pytest.raises(CommandError, match='ja_populado'):
        call_command('popular_sintetico', stdout=saida)


def test_so_a_segunda_fazenda_da_empresa_a_recebe_o_pacote_de_referencia(dados, settings):
    com_pacote = list(VersaoPacote.objects.filter(vigente=True).values_list('fazenda_id', flat=True))
    assert com_pacote == [dados['fazendas_a'][1]]
    assert (settings.PACOTES_DIR / str(dados['fazendas_a'][1]) / 'v1' / 'fundo.pmtiles').is_file()


def test_so_a_fazenda_a3_tem_estudo_para_a_publicacao(dados):
    assert Estudo.objects.filter(fazenda_id=dados['fazendas_a'][2], nome='Estudo sintético').count() == 1
    assert Estudo.objects.filter(fazenda_id=dados['fazendas_a'][0]).count() == 0  # A1: estado vazio da publicação


def test_envio_vencido_da_tela_de_camadas_ja_nasce_vencido(dados):
    envio = EnvioCamada.objects.get(publico_id=dados['camadas']['envio_vencido'])
    assert envio.expira_em <= timezone.now()  # a tela mostra o aviso de expiração sem alteração posterior no banco



def test_a3_tem_divisao_com_dois_nos_e_feicoes_que_cruzam_e_ficam_fora(dados):
    # Feliz: a divisão da A3 tem os dois nós, a marca no item da revisão, e a exportação traz as coordenadas do Playwright.
    nos = dados['camadas']['nos_a3']
    assert len(nos) == 2
    assert SubArea.objects.filter(pk__in=nos, fazenda_id=dados['fazendas_a'][2]).count() == 2
    assert ItemRevisao.objects.filter(revisao__estudo__fazenda_id=dados['fazendas_a'][2], coluna_no='no').count() == 1
    assert Feicao.objects.filter(versao__camada__fazenda_id=dados['fazendas_a'][2], sub_area__isnull=False).count() == 2
    assert len(dados['camadas']['cruza']) == 5  # anel de cinco posições
    assert dados['camadas']['cruza'][0] == dados['camadas']['cruza'][-1]  # anel fechado
    assert dados['camadas']['fora'] != dados['camadas']['cruza']
    assert len(dados['camadas']['empate']) == 5  # feição em empate exportada para o Playwright (R7)
    assert len(dados['camadas']['linha']) == 2  # linha que cruza os dois nós (R7)
    assert len(dados['camadas']['ponto']) == 2  # ponto dentro do nó 1 (R7)


def test_a3_tem_revisao_vigente_com_item_e_marca_so_no_item(dados):
    # Spec 015, R19 e T2.5: a revisão nasce em análise, recebe o item e vira vigente; a marca vive só no item.
    revisao = RevisaoEstudo.objects.get(estudo__fazenda_id=dados['fazendas_a'][2], estado='vigente')
    item = ItemRevisao.objects.get(revisao=revisao)
    assert revisao.numero == 1
    assert revisao.resumo_mudanca
    assert revisao.decidida_por_id is not None
    assert item.coluna_no == 'no'
    assert item.limite is False
    assert item.versao.revisao_de_entrada_id == revisao.pk
    assert Camada.objects.get(pk=item.camada_id).coluna_no is None


def test_popular_cria_categoria_e_documento_ativo_sinteticos_na_a2(dados):
    """016 T2.3: o comando cria uma categoria e um documento `ativo` sintéticos na A2, sem chamar o provedor. O documento
    é o único do banco e o `public_id` é inventado (prefixo `anexos/`), nunca dado de cliente."""
    from catalogo.models import Documento

    assert Documento.objects.count() == 1
    documento = Documento.objects.get(publico_id=dados['documentos']['ativo_a2'])
    assert documento.estado == 'ativo'
    assert documento.fazenda_id == dados['fazendas_a'][1]
    assert documento.cloud_type == 'authenticated'
    assert documento.cloud_public_id.startswith('anexos/')
    assert documento.categoria_documento.nome == 'Categoria sintética'
    assert documento.nome_exibicao == 'Documento sintético'
