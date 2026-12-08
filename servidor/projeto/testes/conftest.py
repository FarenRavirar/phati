from types import SimpleNamespace

import pytest
from django.test import Client

SENHA = 'cavalo azul sobe o morro'  # com espaços: R3 aceita


def entrar_como(cpf_novo, conceder_direto, cargo, escopo):
    """Pessoa sintética com o cargo no escopo, logada pela tela de entrar. Devolve pessoa e o cliente logado."""
    from identidade.models import Pessoa

    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Pessoa sintética', email='fulana@exemplo.test', cpf=cpf)
    pessoa.set_password(SENHA)
    pessoa.save()
    conceder_direto(pessoa, cargo, escopo)
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    return SimpleNamespace(pessoa=pessoa, cliente=cliente)


@pytest.fixture
def conta(fabrica_pessoa, cpf_novo):
    """Pessoa com senha definitiva e o CPF em texto, para a tela de login."""
    from identidade.models import Pessoa

    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Fulana Sintetica', email='fulana@exemplo.test', cpf=cpf)
    pessoa.set_password(SENHA)
    pessoa.save()
    return SimpleNamespace(pessoa=pessoa, cpf=cpf, senha=SENHA)


@pytest.fixture
def arm(monkeypatch):
    """Armazenamento ligado em memória: sem ele a seção de anexos fica desligada (`anexos_ligados`)."""
    from catalogo import documentos
    from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria

    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def cliente_logado(conta):
    cliente = Client()
    resposta = cliente.post('/entrar', {'cpf': conta.cpf, 'senha': conta.senha})
    assert resposta.status_code == 302
    return cliente


@pytest.fixture
def convite_pendente(cenario, conta, fabrica_pessoa, conceder_direto):
    """Convite da `conta` para o cargo Usuário na fazenda F1 de X, feito por um Administrador de X."""
    from permissao import convite
    from permissao.models import Convite

    admin = fabrica_pessoa('Admin de X')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    convite.convidar_por_cpf(admin, 'Fulana', 'fulana@exemplo.test', conta.cpf, cenario.cargos_x['usuario'], cenario.f1)
    return Convite.objects.get(pessoa=conta.pessoa)


@pytest.fixture
def catalogo(db):
    """Teste transacional esvazia o catálogo carregado pela migração; recria antes do `cenario`."""
    from permissao.testes.suporte import recarregar_catalogo

    recarregar_catalogo()
