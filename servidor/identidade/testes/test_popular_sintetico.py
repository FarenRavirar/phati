"""Comando `popular_sintetico` (R20; T5.1): o ambiente de navegador nasce com dado inventado e acessos distintos."""

import json
from io import StringIO
from types import SimpleNamespace

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db.models import Sum

from catalogo.models import (
    Camada, CategoriaDocumento, CotaArmazenamento, Documento, EnvioCamada, Estudo, Feicao, ItemRevisao, RevisaoEstudo,
)
from django.utils import timezone
from identidade import login
from identidade.models import Pessoa
from pacote.models import VersaoPacote
from permissao.models import CargoPermissao, CategoriaDado, Concessao
from permissao.convite import convites_da_pessoa
from permissao.pode import pode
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
    cpfs += [papel['cpf'] for papel in dados['papeis'].values()]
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
    # 4 pessoas fixas (plataforma, administradoras, sem acesso), os papéis da 016 T7.1 e as duas turmas.
    assert Pessoa.objects.count() == 4 + len(dados['papeis']) + len(cpfs)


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
    assert Fazenda.objects.count() == 5  # quatro da 016 T7.1 e antes (A1 a A3, B1) mais a arquivada A4 (`fazenda_arquivada`)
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
    é inventado (`public_id` com prefixo `anexos/`), nunca dado de cliente."""
    documento = Documento.objects.get(publico_id=dados['documentos']['ativo_a2'])
    assert documento.estado == 'ativo'
    assert documento.fazenda_id == dados['fazendas_a'][1]
    assert documento.cloud_type == 'authenticated'
    assert documento.cloud_public_id.startswith('anexos/')
    assert documento.categoria_documento.nome == 'Categoria sintética'
    assert documento.nome_exibicao == 'Documento sintético'


def test_categoria_de_documento_e_unica_na_empresa_a(dados):
    # Feliz: os seis documentos usam a mesma categoria (016 T7.1); nome ativo é único por empresa, então uma só linha.
    assert CategoriaDocumento.objects.filter(empresa_id=dados['empresa_a'], nome='Categoria sintética').count() == 1


def test_documentos_t71_cobrem_ativo_arquivado_e_vencido_na_a1(dados):
    a1 = dados['fazendas_a'][0]
    documentos = dados['documentos']
    assert Documento.objects.count() == 6  # um na A2 (016 T2.3), três na A1 e dois na A3 (revisão em análise e vigente)
    ativo = Documento.objects.get(publico_id=documentos['ativo_a1'])
    assert (ativo.estado, ativo.fazenda_id, ativo.validade_em) == ('ativo', a1, None)
    arquivado = Documento.objects.get(publico_id=documentos['arquivado_a1'])
    assert arquivado.estado == 'arquivado'
    assert arquivado.arquivado_em is not None
    assert arquivado.arquivado_por_id is not None
    assert arquivado.fazenda_id == a1
    vencido = Documento.objects.get(publico_id=documentos['vencido_a1'])
    assert vencido.estado == 'ativo'
    assert vencido.validade_em < timezone.now().date()  # validade passada: selo "Vencido"


def test_documentos_da_a3_ficam_na_revisao_em_analise_e_na_vigente(dados):
    a3 = dados['fazendas_a'][2]
    em_analise = Documento.objects.get(publico_id=dados['documentos']['em_analise_a3'])
    vigente = Documento.objects.get(publico_id=dados['documentos']['vigente_a3'])
    assert (em_analise.revisao.estado, vigente.revisao.estado) == ('em_analise', 'vigente')
    assert em_analise.estudo_id == vigente.estudo_id
    assert em_analise.fazenda_id == vigente.fazenda_id == a3
    # Negativo: o anexo da em análise não é o da vigente (cada revisão tem o seu).
    assert em_analise.revisao_id != vigente.revisao_id


def test_a3_tem_uma_revisao_em_analise_e_uma_vigente(dados):
    estudo = Estudo.objects.get(fazenda_id=dados['fazendas_a'][2], nome='Estudo sintético')
    assert RevisaoEstudo.objects.filter(estudo=estudo).count() == 2
    assert RevisaoEstudo.objects.get(estudo=estudo, estado='em_analise').decidida_por_id is None
    assert RevisaoEstudo.objects.get(estudo=estudo, estado='vigente').decidida_por_id is not None


def test_revisao_em_analise_da_seed_tem_a_vigente_como_base_e_precedente(dados):
    """Item (d), CodeRabbit: a seed grava base e precedente como `abrir_em_analise` (a vigente), não NULL (R1, R7)."""
    estudo = Estudo.objects.get(fazenda_id=dados['fazendas_a'][2], nome='Estudo sintético')
    vigente = RevisaoEstudo.objects.get(estudo=estudo, estado='vigente')
    em_analise = RevisaoEstudo.objects.get(estudo=estudo, estado='em_analise')
    assert em_analise.base_id == vigente.pk
    assert em_analise.precedente_id == vigente.pk
    assert em_analise.base_id != em_analise.pk  # negativo: a em análise não aponta para si mesma


def test_cotas_t71_a1_sem_limite_a2_acima_do_uso_e_a3_abaixo(dados):
    a1, a2, a3 = dados['fazendas_a']
    assert dados['cotas'] == {'sem_limite': a1, 'acima_do_uso': a2, 'abaixo_do_uso': a3}
    # Feliz: A1 sem linha é "Sem limite"; A2 tem cota acima do uso (um documento de 1 KiB) e A3 abaixo (dois, 2 KiB).
    assert not CotaArmazenamento.objects.filter(fazenda_id=a1).exists()
    assert CotaArmazenamento.objects.get(fazenda_id=a2).cota_bytes == 1024 * 1024
    assert CotaArmazenamento.objects.get(fazenda_id=a3).cota_bytes == 1
    assert Documento.objects.filter(fazenda_id=a2).aggregate(total=Sum('tamanho_bytes'))['total'] < 1024 * 1024
    assert Documento.objects.filter(fazenda_id=a3).aggregate(total=Sum('tamanho_bytes'))['total'] > 1
    assert CotaArmazenamento.objects.count() == 2


def test_papeis_t71_entram_com_a_senha_da_execucao_e_negam_a_senha_errada(dados):
    # Feliz: cada papel entra com a senha da execução. Infeliz: com outra senha ninguém entra.
    for papel, pessoa in dados['papeis'].items():
        assert _pessoa(dados, pessoa['cpf']) is not None, papel
        assert login.autenticar(pessoa['cpf'], 'senha-qualquer-errada') is None, papel


def test_escopo_de_cada_papel_t71(dados):
    a1, a2, a3 = dados['fazendas_a']

    def fazendas(papel):
        return {fazenda.pk for fazenda in fazendas_autorizadas(_pessoa(dados, dados['papeis'][papel]['cpf']))}

    assert fazendas('curador_empresa') == {a1, a2, a3}
    assert fazendas('curador_fazenda') == {a1}
    # Negativo: concessão vencida e revogada não dá fazenda nenhuma.
    assert fazendas('curador_vencido') == set()
    assert fazendas('curador_revogado') == set()
    assert fazendas('administrador_fazenda') == {a1}
    assert fazendas('tecnico_com_baixar') == {a1}
    assert fazendas('tecnico_sem_baixar') == {a1}
    assert fazendas('tecnico_com_categoria_a3') == {a3}
    assert fazendas('tecnico_sem_baixar_a3') == {a3}
    # Negativo: o Curador só tem concessão na fazenda arquivada, então não vê nenhuma fazenda ativa nem a arquivada na lista.
    assert fazendas('curador_arquivado') == set()


def test_curador_com_concessao_so_em_fazenda_arquivada_fica_sem_permissao_de_categoria(dados):
    # Feliz: a concessão existe e não foi revogada (R11: arquivar não apaga concessão). Negativo: o escopo arquivado nega
    # `gerenciar_categoria_documento`, que é a ação do caso "categoria em escopo arquivado negada".
    fazenda = Fazenda.objects.get(pk=dados['fazenda_arquivada'])
    assert fazenda.arquivada_em is not None
    curador = _pessoa(dados, dados['papeis']['curador_arquivado']['cpf'])
    assert curador is not None
    assert not pode(curador, 'gerenciar_categoria_documento', Empresa.objects.get(pk=dados['empresa_a']))
    # Escrita na fazenda arquivada negada (`subir_documento`); a leitura do arquivado segue como o produto a define (R11).
    assert not pode(curador, 'subir_documento', fazenda)
    assert Concessao.objects.filter(pessoa=curador, fazenda_id=fazenda.pk, revogada_em__isnull=True).exists()


def test_tecnico_com_categoria_a3_baixa_so_com_a_categoria_de_dado(dados):
    # Feliz: o Técnico de fábrica (com `baixar_documento`) lê a lista da A3 na categoria do seed.
    # Negativo: outra categoria de dado da mesma empresa não é concedida.
    a3 = Fazenda.objects.get(pk=dados['fazendas_a'][2])
    tecnico = _pessoa(dados, dados['papeis']['tecnico_com_categoria_a3']['cpf'])
    dado = CategoriaDado.objects.get(empresa_id=dados['empresa_a'], nome='Dado sintético')
    outro = CategoriaDado.objects.create(empresa_id=dados['empresa_a'], nome='Outro dado sintetico')
    assert pode(tecnico, 'baixar_documento', a3, dado)
    assert not pode(tecnico, 'baixar_documento', a3, outro)


def test_tecnico_sem_baixar_a3_nao_baixa_mesmo_com_a_categoria(dados):
    # Negativo: o cargo sem `baixar_documento` nega a lista da A3 mesmo com a categoria de dado concedida.
    a3 = Fazenda.objects.get(pk=dados['fazendas_a'][2])
    tecnico = _pessoa(dados, dados['papeis']['tecnico_sem_baixar_a3']['cpf'])
    dado = CategoriaDado.objects.get(empresa_id=dados['empresa_a'], nome='Dado sintético')
    assert not pode(tecnico, 'baixar_documento', a3, dado)
    assert pode(tecnico, 'ver', a3)


def test_tecnico_sem_baixar_tem_as_permissoes_de_fabrica_menos_baixar_documento(dados):
    # Feliz: vê a fazenda A1 e tem exatamente o conjunto do técnico de fábrica, sem `baixar_documento` (016 T7.1).
    empresa_id = dados['empresa_a']
    de_fabrica = set(CargoPermissao.objects.filter(cargo__empresa_id=empresa_id, cargo__base='tecnico', cargo__de_base=True)
                     .values_list('permissao_id', flat=True))
    sem_baixar = set(CargoPermissao.objects.filter(cargo__empresa_id=empresa_id, cargo__nome='Técnico sem baixar sintético')
                     .values_list('permissao_id', flat=True))
    assert 'baixar_documento' in de_fabrica  # controle: o de fábrica tem o código que o outro não pode ter
    assert sem_baixar == de_fabrica - {'baixar_documento'}
    pessoa = _pessoa(dados, dados['papeis']['tecnico_sem_baixar']['cpf'])
    assert [fazenda.pk for fazenda in fazendas_autorizadas(pessoa)] == [dados['fazendas_a'][0]]


def test_so_o_tecnico_com_o_cargo_de_fabrica_baixa_documento(dados):
    a1 = Fazenda.objects.get(pk=dados['fazendas_a'][0])
    assert pode(_pessoa(dados, dados['papeis']['tecnico_com_baixar']['cpf']), 'baixar_documento', a1)
    # Negativo: cargo personalizado de base técnico, sem `baixar_documento`.
    assert not pode(_pessoa(dados, dados['papeis']['tecnico_sem_baixar']['cpf']), 'baixar_documento', a1)


def test_segunda_execucao_nao_duplica_documento_cota_nem_revisao(dados):
    # Infeliz e idempotência: a segunda execução recusa e não acrescenta nenhuma linha (016 T7.1).
    contagens = _contagens()
    with pytest.raises(CommandError, match='ja_populado'):
        call_command('popular_sintetico', stdout=StringIO())
    assert _contagens() == contagens


def _contagens():
    return (Pessoa.objects.count(), Documento.objects.count(), CotaArmazenamento.objects.count(),
            RevisaoEstudo.objects.count(), CategoriaDocumento.objects.count())


def test_credencial_com_palavra_do_nome_e_sorteada_de_novo(db, monkeypatch, settings, tmp_path):
    # 'gama' vem de 'Usuaria Gama': o validador (R3) recusa essa senha. O sorteio refeito é o que o seed usa.
    from identidade.management.commands import popular_sintetico as comando

    settings.PACOTES_DIR = tmp_path / 'pacotes'
    monkeypatch.setenv('PHATI_AMBIENTE', 'teste')
    sorteio_real = comando.secrets.token_urlsafe
    sorteios = iter(['abcgamaXYZ0123456789abc'])
    monkeypatch.setattr(comando, 'secrets', SimpleNamespace(token_urlsafe=lambda n: next(sorteios, None) or sorteio_real(n)))
    saida = StringIO()
    call_command('popular_sintetico', stdout=saida)
    credencial = json.loads(saida.getvalue())['senha']
    assert 'gama' not in credencial.casefold()
    assert credencial != 'abcgamaXYZ0123456789abc'


def test_credencial_recusada_em_todo_sorteio_levanta_no_teto_sem_gravar_nada(db, monkeypatch):
    from identidade.management.commands import popular_sintetico as comando

    monkeypatch.setenv('PHATI_AMBIENTE', 'teste')
    sorteios = []

    def sempre_com_palavra(n):
        sorteios.append(n)
        return 'gama' + 'a' * 20

    monkeypatch.setattr(comando, 'secrets', SimpleNamespace(token_urlsafe=sempre_com_palavra))
    with pytest.raises(CommandError, match='credencial_nao_gerada'):
        call_command('popular_sintetico', stdout=StringIO())
    assert len(sorteios) == comando.TETO_DE_SORTEIOS
    assert not Pessoa.objects.exists()


def test_nomes_do_seed_cobrem_as_pessoas_gravadas(dados):
    # Se o seed ganhar uma pessoa e a lista de nomes não, o sorteio deixa de conferir o nome dela.
    from identidade.management.commands.popular_sintetico import NOMES_DAS_PESSOAS

    gravados = set(Pessoa.objects.values_list('nome', flat=True))
    assert gravados <= set(NOMES_DAS_PESSOAS)
