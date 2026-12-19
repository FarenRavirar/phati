"""Visibilidade do resultado de regra (spec 017, T2.9b e T2.10; R52, R12, R43; decisões 19, 22 e 27). Dado sintético.

Caminho feliz: administrador, Curador de fábrica e cargo personalizado com `ver_resultado_conferencia` recebem a lista.
Caminho infeliz: técnico, usuário, Curador personalizado sem a ação, outra empresa e fazenda inexistente recebem 404
(pela API, que é a URL direta); revisão em análise sem `ver_revisao_em_analise` não aparece; feição sem alcance sai do
detalhe e vira contagem, e o valor da matrícula nunca sai. O motor é o de `catalogo/regras.py`; o detalhe de `pares` entre
fazendas é regravado no teste com o formato que `_entre_matriculas` grava.
"""

import pytest
from django.test import Client

from catalogo.models import Camada, Estudo, Feicao, ResultadoRegra, Tema, VersaoCamada
from catalogo.regras import _filtrar_detalhe
from catalogo.testes.test_excecoes_regra import QUADRADO, _execucao, _regra, mundo  # noqa: F401 (fixture e helpers)
from identidade import sessao
from permissao.models import Cargo, CargoPermissao

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])
NAO_ENCONTRADO = {'detalhe': 'nao_encontrado'}
VALOR_MATRICULA = 'MAT-SINTETICA-42'


def _cabecalho(pessoa):
    return {'Authorization': f'Bearer {sessao.emitir_acesso(pessoa, "teste")}'}


def _ler(pessoa, fazenda_id):
    return Client().get(f'/api/v1/fazendas/{fazenda_id}/resultados', headers=_cabecalho(pessoa))


def _pessoa_com_acoes(m, fabrica_pessoa, conceder_direto, nome, base, acoes, fazenda):
    cargo = Cargo.objects.create(empresa=m.x, nome=nome, base=base, de_base=False)
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in acoes)
    pessoa = fabrica_pessoa(nome)
    conceder_direto(pessoa, cargo, fazenda)
    return pessoa


def _feicao_de_outra_fazenda(m):
    """Feição da fazenda F2 (outra matrícula da mesma empresa), para o detalhe de `pares` que cruza fazendas."""
    tema = Tema.objects.create(empresa=m.x, nome='Solo da outra fazenda')
    estudo = Estudo.objects.create(empresa=m.x, fazenda=m.cenario.f2, tema=tema, nome='Estudo F2')
    camada = Camada.objects.create(estudo=estudo, empresa=m.x, fazenda=m.cenario.f2, nome='Camada F2')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=m.x, fazenda=m.cenario.f2, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='d' * 64, caminho_original='originais/f2.bin', enviada_por=m.admin,
    )
    return Feicao.objects.create(versao=versao, empresa=m.x, fazenda=m.cenario.f2, geometria=QUADRADO, valores={})


@pytest.fixture
def cenario_resultado(mundo):
    """Duas feições da F1 com a mesma matrícula: a regra de unicidade dá 'não atendido' com `grupos` de ids (aninhado em
    `modos`). Os valores da matrícula ficam só na feição, nunca no resultado."""
    m = mundo
    m.feicao.valores = {'matricula': VALOR_MATRICULA}
    m.feicao.save(update_fields=['valores'])
    m.segunda = Feicao.objects.create(versao=m.versao, empresa=m.x, fazenda=m.cenario.f1, geometria=QUADRADO,
                                      valores={'matricula': VALOR_MATRICULA})
    _regra(m, 'unica_matricula', 'alerta_de_regra', tipo='unicidade', parametros={'atributo': 'matricula'})
    _execucao(m)
    m.resultado = ResultadoRegra.objects.get(execucao__alvo_revisao=m.revisao, regra__codigo='unica_matricula')
    m.grupos_esperados = [sorted([m.feicao.pk, m.segunda.pk])]
    return m


# ---------------------------------------------------------------- positivo: quem tem a ação recebe a lista (R52)


def test_administrador_recebe_a_lista_com_os_ids_do_detalhe(cenario_resultado):
    m = cenario_resultado
    corpo = _ler(m.admin, m.cenario.f1.pk).json()
    assert corpo['itens'][0]['regra'] == 'unica_matricula'
    assert corpo['itens'][0]['estado'] == 'nao_atendido'
    assert [sorted(g) for g in corpo['itens'][0]['detalhe']['modos'][0]['grupos']] == m.grupos_esperados
    assert corpo['itens'][0]['fora_do_seu_alcance'] == 0


def test_curador_de_fabrica_recebe_a_lista_sem_concessao_manual(cenario_resultado, fabrica_pessoa, conceder_direto):
    m = cenario_resultado
    curador = fabrica_pessoa('Curador de fábrica')
    conceder_direto(curador, m.cenario.cargos_x['curador'], m.cenario.x)
    assert _ler(curador, m.cenario.f1.pk).status_code == 200
    assert _ler(curador, m.cenario.f1.pk).json()['itens'][0]['regra'] == 'unica_matricula'


def test_cargo_personalizado_com_a_acao_recebe_a_lista(cenario_resultado, fabrica_pessoa, conceder_direto):
    m = cenario_resultado
    pessoa = _pessoa_com_acoes(m, fabrica_pessoa, conceder_direto, 'Consulta de resultado', 'tecnico',
                               ['ver_resultado_conferencia', 'ver_revisao_em_analise'], m.cenario.f1)
    assert _ler(pessoa, m.cenario.f1.pk).json()['itens'][0]['regra'] == 'unica_matricula'


# ---------------------------------------------------------------- negativo: sem a ação, 404 pela API e pela URL direta


@pytest.mark.parametrize('base', ['tecnico', 'usuario', 'curador'])
def test_cargo_personalizado_sem_a_acao_recebe_404(cenario_resultado, fabrica_pessoa, conceder_direto, base):
    # Negativo R52/R43: técnico e usuário de fábrica não têm a ação; Curador personalizado sem a ação também não.
    m = cenario_resultado
    pessoa = _pessoa_com_acoes(m, fabrica_pessoa, conceder_direto, f'{base} sem a ação', base, ['ver', 'ver_revisao_em_analise'],
                               m.cenario.f1)
    resposta = _ler(pessoa, m.cenario.f1.pk)
    assert resposta.status_code == 404
    assert resposta.json() == NAO_ENCONTRADO


@pytest.mark.parametrize('base', ['tecnico', 'usuario'])
def test_tecnico_e_usuario_de_fabrica_recebem_404_mesmo_lendo_a_fazenda(cenario_resultado, fabrica_pessoa, conceder_direto, base):
    m = cenario_resultado
    pessoa = fabrica_pessoa(f'{base} de fábrica')
    conceder_direto(pessoa, m.cenario.cargos_x[base], m.cenario.x)
    assert _ler(pessoa, m.cenario.f1.pk).status_code == 404


def test_outra_empresa_e_fazenda_inexistente_recebem_o_mesmo_404(cenario_resultado, fabrica_pessoa, conceder_direto):
    m = cenario_resultado
    intrusa = fabrica_pessoa('Administradora de Y')
    conceder_direto(intrusa, m.cenario.cargos_y['administrador'], m.cenario.y)
    assert _ler(intrusa, m.cenario.f1.pk).json() == NAO_ENCONTRADO
    assert _ler(m.admin, 999_999_999).json() == NAO_ENCONTRADO


def test_sem_credencial_nao_le_a_lista():
    assert Client().get('/api/v1/fazendas/1/resultados').status_code == 401


# ---------------------------------------------------------------- revisão em análise e alcance (R9, decisão 22)


def test_revisao_em_analise_nao_aparece_sem_ver_revisao_em_analise(cenario_resultado, fabrica_pessoa, conceder_direto):
    m = cenario_resultado
    pessoa = _pessoa_com_acoes(m, fabrica_pessoa, conceder_direto, 'Só resultado', 'tecnico', ['ver_resultado_conferencia'],
                               m.cenario.f1)
    assert _ler(pessoa, m.cenario.f1.pk).json() == {'itens': []}


def test_feicao_sem_alcance_sai_do_detalhe_e_vira_contagem(cenario_resultado, fabrica_pessoa, conceder_direto):
    # Sem `ver` na fazenda, o alcance é vazio: os grupos com feição da própria fazenda saem; a contagem fica.
    m = cenario_resultado
    pessoa = _pessoa_com_acoes(m, fabrica_pessoa, conceder_direto, 'Sem alcance', 'tecnico',
                               ['ver_resultado_conferencia', 'ver_revisao_em_analise'], m.cenario.f1)
    item = _ler(pessoa, m.cenario.f1.pk).json()['itens'][0]
    assert item['detalhe']['modos'][0]['grupos'] == []
    assert item['fora_do_seu_alcance'] == 1
    assert VALOR_MATRICULA not in str(item)


def test_par_com_feicao_de_outra_fazenda_nao_vaza_ao_quem_nao_le_a_outra(cenario_resultado, fabrica_pessoa, conceder_direto):
    m = cenario_resultado
    outra = _feicao_de_outra_fazenda(m)
    ResultadoRegra.objects.filter(pk=m.resultado.pk).update(detalhe={'pares': [[m.feicao.pk, outra.pk]], 'fora_do_alcance': 0})
    pessoa = _pessoa_com_acoes(m, fabrica_pessoa, conceder_direto, 'Ver só a própria fazenda', 'tecnico',
                               ['ver', 'ver_resultado_conferencia', 'ver_revisao_em_analise'], m.cenario.f1)
    item = _ler(pessoa, m.cenario.f1.pk).json()['itens'][0]
    assert item['detalhe'] == {'pares': [], 'fora_do_alcance': 0}
    assert item['fora_do_seu_alcance'] == 1
    assert str(outra.pk) not in str(item['detalhe'])


def test_par_com_feicao_de_outra_fazenda_aparece_a_quem_le_as_duas(cenario_resultado):
    m = cenario_resultado
    outra = _feicao_de_outra_fazenda(m)
    ResultadoRegra.objects.filter(pk=m.resultado.pk).update(detalhe={'pares': [[m.feicao.pk, outra.pk]], 'fora_do_alcance': 0})
    item = _ler(m.admin, m.cenario.f1.pk).json()['itens'][0]
    assert item['detalhe']['pares'] == [[m.feicao.pk, outra.pk]]
    assert item['fora_do_seu_alcance'] == 0


# ---------------------------------------------------------------- função pura: a forma do detalhe (T2.10)


def test_filtro_do_detalhe_tira_id_oculto_e_grupo_com_id_oculto_inteiro():
    detalhe = {'modos': [{'feicoes': [1, 2], 'grupos': [[1, 3], [1, 2]]}], 'fora_do_alcance': 4, 'bruto': 'x'}
    filtrado, retirados = _filtrar_detalhe(detalhe, {1, 2})
    assert filtrado == {'modos': [{'feicoes': [1, 2], 'grupos': [[1, 2]]}], 'fora_do_alcance': 4, 'bruto': 'x'}
    assert retirados == 1


def test_filtro_sem_id_devolve_o_detalhe_igual_e_zero_retirado():
    detalhe = {'lacuna_m2': '0.00', 'excesso_m2': '0.00', 'bordas_invalidas': 0}
    assert _filtrar_detalhe(detalhe, set()) == (detalhe, 0)


def test_detalhe_vazio_nao_quebra_e_nao_conta_nada():
    assert _filtrar_detalhe({}, set()) == ({}, 0)
