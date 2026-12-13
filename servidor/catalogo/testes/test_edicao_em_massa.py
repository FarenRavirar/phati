"""Edição em massa de atributo (spec 017, fase 7b; R47 a R50, A16, C5; T7.9 a T7.11). Dado sintético.

Caminho feliz: lote no limite exato, uma proposta por feição agrupada no lote, validação em lote que aceita os itens sem
conflito, item em conflito que fica pendente, decisão repetida sem linha nova, chave de envio repetida que devolve o lote e
histórico próprio por feição. Caminho infeliz: limite + 1 (422 sem gravar), lote vazio, feição repetida, camadas misturadas,
feição fora do alcance ou inexistente (mesma mensagem), atributo restrito sem categoria (mesma mensagem que o inexistente),
valor fora do tipo, quem propôs o lote tentando validar (T7.10, mutação), item fora do lote, tudo ou nada na decisão, sem
ação (404) e rotas com corpo inválido, geometria e acesso negado.
"""

import json
import uuid
from types import SimpleNamespace

import pytest
from django.conf import settings
from django.db import IntegrityError, connection, transaction
from django.test import Client

from catalogo import atributos
from catalogo.atributos import (FEICAO_NAO_ENCONTRADA, ITEM_FORA_DO_LOTE, LOTE_ACIMA, LOTE_MISTO, LOTE_VAZIO, NAO_ENCONTRADO,
                                RecusaAtributo)
from catalogo.models import (AtributoEsperado, AtributoVersao, CamadaEsperada, EsquemaCamada, Feicao, LoteEdicao, PropostaAtributo,
                             ValorAtributoValidado)
from catalogo.padroes_pessoais import carregar_padroes_pessoais
from catalogo.testes.suporte_area import feicao as nova_feicao, item as nova_item, nova_camada, revisao as nova_revisao
from identidade import sessao
from permissao.categorias_dado import NOME_CATEGORIA_PESSOAL
from permissao.models import CategoriaDado

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

NOME_RESTRITO = 'cpf_titular'  # restrito pelo padrão de fábrica 'cpf' (decisão 28), sem categoria para quem não a tem


@pytest.fixture(autouse=True)
def _catalogo_recarregado(catalogo_da_corrida):
    """O teste transacional esvazia o catálogo de permissões; recarrega antes do `cenario` (conftest)."""


@pytest.fixture
def base(cenario, fabrica_pessoa, conceder_direto, settings):
    """Camada da F1 com três atributos (numérico, texto restrito e booleano) e uma feição sem nó; pessoas com cada cargo de
    fábrica, um técnico só no nó G1 e um técnico só na F2."""
    settings.LOTE_EDICAO_MAXIMO = 200  # limite fixado: os negativos não dependem do ambiente (achado CodeRabbit); o teste de fronteira sobrescreve
    m = SimpleNamespace(cenario=cenario, f1=cenario.f1, f2=cenario.f2, g1=cenario.g1, g2=cenario.g2)
    m.admin = fabrica_pessoa('Administradora de lote')
    conceder_direto(m.admin, cenario.cargos_x['administrador'], cenario.x)
    m.curador = fabrica_pessoa('Curadora de lote')
    conceder_direto(m.curador, cenario.cargos_x['curador'], cenario.x)
    m.tecnico = fabrica_pessoa('Técnica de lote')
    conceder_direto(m.tecnico, cenario.cargos_x['tecnico'], cenario.x)
    m.outra_tecnica = fabrica_pessoa('Outra técnica de lote')
    conceder_direto(m.outra_tecnica, cenario.cargos_x['tecnico'], cenario.x)
    m.usuario = fabrica_pessoa('Usuária sem ação de lote')
    conceder_direto(m.usuario, cenario.cargos_x['usuario'], cenario.x)
    m.tecnico_g1 = fabrica_pessoa('Técnico só do nó G1 de lote')
    conceder_direto(m.tecnico_g1, cenario.cargos_x['tecnico'], cenario.g1)
    m.tecnico_f2 = fabrica_pessoa('Técnico só da F2 de lote')
    conceder_direto(m.tecnico_f2, cenario.cargos_x['tecnico'], cenario.f2)
    carregar_padroes_pessoais(cenario.x)
    m.categoria = CategoriaDado.objects.get(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL)
    m.tecnica_com_categoria = fabrica_pessoa('Técnica com a categoria pessoal de lote')
    conceder_direto(m.tecnica_com_categoria, cenario.cargos_x['tecnico'], cenario.x, categorias=(m.categoria,))
    m.estudo, m.camada, m.versao = nova_camada(cenario.f1, m.admin)
    nova_item(nova_revisao(m.estudo, m.admin), m.camada, m.versao)  # consultável para o histórico (achado 15)
    _atributo(m.versao, 'area_ha', 'numero', unidade='ha')
    _atributo(m.versao, NOME_RESTRITO, 'texto')
    _atributo(m.versao, 'ativo', 'booleano')
    m.feicao = nova_feicao(m.versao, valores={'area_ha': 10})
    return m


def _atributo(versao, nome, tipo, *, unidade=''):
    return AtributoVersao.objects.create(versao=versao, empresa_id=versao.empresa_id, fazenda_id=versao.fazenda_id, nome=nome,
                                         tipo=tipo, unidade=unidade)


def _com_formato(base, nome, formato):
    """Atributo de texto da versão ligado a um `AtributoEsperado` com máscara, para a regra do esquema valer no lote."""
    esperada = CamadaEsperada.objects.create(tema=base.estudo.tema, empresa=base.cenario.x, sigla='FMT', nome='Formato',
                                             geometrias=['poligono'], obrigatoriedade='opcional', ordem_cadastro=8, ordem_desenho=8)
    esquema = EsquemaCamada.objects.create(empresa=base.cenario.x, camada_esperada=esperada, versao=1)
    esperado = AtributoEsperado.objects.create(esquema=esquema, empresa=base.cenario.x, nome=nome, rotulo='Formato',
                                               tipo='texto', formato=formato)
    base.versao.atributos.filter(nome=nome).update(esquema_atributo=esperado)


def _feicoes(base, quantidade, versao=None):
    versao = versao or base.versao
    return [nova_feicao(versao, valores={'area_ha': 1}) for _ in range(quantidade)]


def _token(pessoa):
    return {'Authorization': f'Bearer {sessao.emitir_acesso(pessoa, "teste")}'}


def _ids(feicoes):
    return [feicao.pk for feicao in feicoes]


def _propostas_do_lote(lote):
    return list(PropostaAtributo.objects.filter(lote_id=lote.pk).order_by('feicao_id'))


def _itens(propostas, aceitar=True, justificativa=''):
    return [{'proposta_id': proposta.pk, 'aceitar': aceitar, 'justificativa': justificativa} for proposta in propostas]


def _itens_json(propostas):
    return [{'proposta_id': proposta.pk, 'aceitar': True} for proposta in propostas]


# ---------------------------------------------------------------- caminho feliz (serviço, T7.9 e T7.10)


def test_lote_no_limite_exato_e_aceito(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 2)]
    lote = atributos.propor_em_massa(base.tecnico, _ids(feicoes), 'area_ha', 12.5)
    assert lote.total_feicoes == 3
    assert len(_propostas_do_lote(lote)) == 3


def test_uma_proposta_por_feicao_agrupadas_no_lote_sem_mexer_nos_valores(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 1)]
    valores_antes = {feicao.pk: dict(feicao.valores) for feicao in feicoes}
    lote = atributos.propor_em_massa(base.tecnico, _ids(feicoes), 'area_ha', 12.5)
    propostas = _propostas_do_lote(lote)
    assert sorted(p.feicao_id for p in propostas) == sorted(_ids(feicoes))
    assert all(p.estado == 'proposto' and p.valor_proposto == 12.5 and p.proposto_por_id == base.tecnico.pk for p in propostas)
    assert {f.pk: f.valores for f in Feicao.objects.filter(pk__in=_ids(feicoes))} == valores_antes


def test_validacao_em_lote_aceita_os_itens_sem_conflito(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 2)]
    lote = atributos.propor_em_massa(base.tecnico, _ids(feicoes), 'area_ha', 12.5)
    resultado = atributos.decidir_lote(base.curador, lote.pk, _itens(_propostas_do_lote(lote)))
    assert [item['estado'] for item in resultado['itens']] == ['validado'] * 3
    assert ValorAtributoValidado.objects.filter(proposta__lote_id=lote.pk).count() == 3


def test_item_em_conflito_fica_pendente_e_os_demais_sao_validados(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 1)]
    atributos.propor_valor(base.outra_tecnica, base.feicao.pk, 'area_ha', 9)  # proposta aberta antes do lote
    lote = atributos.propor_em_massa(base.tecnico, _ids(feicoes), 'area_ha', 12.5)
    por_feicao = {p.feicao_id: p for p in _propostas_do_lote(lote)}
    assert por_feicao[base.feicao.pk].estado == 'conflito'
    resultado = atributos.decidir_lote(base.curador, lote.pk, _itens(_propostas_do_lote(lote)))
    estados = {item['proposta_id']: item['estado'] for item in resultado['itens']}
    assert estados[por_feicao[base.feicao.pk].pk] == 'conflito'
    assert estados[por_feicao[feicoes[1].pk].pk] == 'validado'
    assert not ValorAtributoValidado.objects.filter(proposta=por_feicao[base.feicao.pk]).exists()


def test_reenvio_da_decisao_do_lote_nao_duplica_valor_validado(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 1)]
    lote = atributos.propor_em_massa(base.tecnico, _ids(feicoes), 'area_ha', 12.5)
    itens = _itens(_propostas_do_lote(lote))
    primeira = atributos.decidir_lote(base.curador, lote.pk, itens)
    repetida = atributos.decidir_lote(base.curador, lote.pk, itens)
    assert primeira == repetida
    assert ValorAtributoValidado.objects.filter(proposta__lote_id=lote.pk).count() == 2


def test_reenvio_do_lote_com_a_mesma_chave_devolve_o_mesmo_lote(base):
    chave = uuid.uuid4()
    primeiro = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 12.5, chave_envio=chave)
    segundo = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 12.5, chave_envio=chave)
    assert segundo.pk == primeiro.pk
    assert LoteEdicao.objects.filter(criado_por_id=base.tecnico.pk).count() == 1
    assert PropostaAtributo.objects.filter(lote_id=primeiro.pk).count() == 1


def test_cada_feicao_do_lote_tem_historico_proprio(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 1)]
    lote = atributos.propor_em_massa(base.tecnico, _ids(feicoes), 'area_ha', 12.5)
    atributos.decidir_lote(base.curador, lote.pk, _itens(_propostas_do_lote(lote)))
    for feicao in feicoes:
        historico = atributos.historico(base.curador, feicao.pk, 'area_ha')['historico']
        assert [item['estado'] for item in historico] == ['validado']


# ---------------------------------------------------------------- limite (T7.9, ALTO-4)


def test_limite_mais_um_e_recusado_por_inteiro_e_nada_e_gravado(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 3)]
    ids = _ids(feicoes)
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_em_massa(base.tecnico, ids, 'area_ha', 12.5)
    assert recusa.value.erros == [LOTE_ACIMA.format(3)]
    assert not PropostaAtributo.objects.exists()
    assert not LoteEdicao.objects.exists()



# ---------------------------------------------------------------- caminho infeliz do serviço (T7.11, C5)


def test_lote_vazio_e_recusado(base):
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_em_massa(base.tecnico, [], 'area_ha', 12.5)
    assert recusa.value.erros == [LOTE_VAZIO]


def test_feicao_repetida_no_lote_e_recusada_e_nada_e_gravado(base):
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_em_massa(base.tecnico, [base.feicao.pk, base.feicao.pk], 'area_ha', 12.5)
    assert recusa.value.erros == ['feição repetida no lote']
    assert not PropostaAtributo.objects.exists()


def test_usuario_sem_propor_em_nenhum_alcance_recebe_404_e_nada_e_gravado(base):
    with pytest.raises(Feicao.DoesNotExist):
        atributos.propor_em_massa(base.usuario, [base.feicao.pk], 'area_ha', 12.5)
    assert not LoteEdicao.objects.exists()
    assert not PropostaAtributo.objects.exists()
    assert not ValorAtributoValidado.objects.exists()


def test_feicao_fora_do_alcance_recusa_o_lote_com_a_mesma_mensagem_de_inexistente(base):
    feicao_de_nos = nova_feicao(base.versao, sub_area=base.g1, valores={'area_ha': 1})
    with pytest.raises(RecusaAtributo) as fora:
        atributos.propor_em_massa(base.tecnico_g1, [feicao_de_nos.pk, base.feicao.pk], 'area_ha', 12.5)
    with pytest.raises(RecusaAtributo) as inexistente:
        atributos.propor_em_massa(base.tecnico_g1, [feicao_de_nos.pk, 999999], 'area_ha', 12.5)
    assert fora.value.erros == inexistente.value.erros == [FEICAO_NAO_ENCONTRADA]
    assert not PropostaAtributo.objects.exists()


def test_feicao_de_outra_fazenda_recusa_o_lote_inteiro(base):
    versao_f2 = nova_camada(base.f2, base.admin)[2]
    _atributo(versao_f2, 'area_ha', 'numero')
    feicao_f2 = nova_feicao(versao_f2, valores={})
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_em_massa(base.tecnico_f2, [feicao_f2.pk, base.feicao.pk], 'area_ha', 12.5)
    assert recusa.value.erros == [FEICAO_NAO_ENCONTRADA]
    assert not PropostaAtributo.objects.exists()


def test_atributo_restrito_sem_categoria_recusa_o_lote_igual_ao_inexistente(base):
    with pytest.raises(RecusaAtributo) as restrito:
        atributos.propor_em_massa(base.tecnico, [base.feicao.pk], NOME_RESTRITO, 'sintetico')
    with pytest.raises(RecusaAtributo) as inexistente:
        atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'nao_existe', 'sintetico')
    assert restrito.value.erros == inexistente.value.erros == [NAO_ENCONTRADO]
    assert not PropostaAtributo.objects.exists()


def test_atributo_restrito_com_categoria_entra_no_lote(base):
    lote = atributos.propor_em_massa(base.tecnica_com_categoria, [base.feicao.pk], NOME_RESTRITO, 'sintetico novo')
    assert lote.total_feicoes == 1


def test_lote_de_camadas_diferentes_e_recusado(base):
    versao_outra = nova_camada(base.f1, base.admin)[2]
    _atributo(versao_outra, 'area_ha', 'numero')
    feicao_outra = nova_feicao(versao_outra, valores={})
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_em_massa(base.tecnico, [base.feicao.pk, feicao_outra.pk], 'area_ha', 12.5)
    assert recusa.value.erros == [LOTE_MISTO]
    assert not PropostaAtributo.objects.exists()


def test_valor_fora_do_tipo_recusa_o_lote_e_nada_e_gravado(base):
    ids = _ids([base.feicao, *_feicoes(base, 1)])
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_em_massa(base.tecnico, ids, 'area_ha', 'abc')
    assert recusa.value.erros == ['número fora do tipo']
    assert not PropostaAtributo.objects.exists()


def test_formato_do_esquema_e_conferido_na_edicao_em_massa(base):
    # Achado: o lote aceitava texto fora da máscara do esquema. A validação é a do esquema (`_erros_de_atributo`), a mesma
    # da edição individual e da importação: valor fora de AA-000 recusa o lote inteiro; o valor na máscara entra.
    _atributo(base.versao, 'codigo', 'texto')
    _com_formato(base, 'codigo', 'AA-000')
    ids = _ids([base.feicao, *_feicoes(base, 1)])
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.propor_em_massa(base.tecnico, ids, 'codigo', 'invalido')
    assert recusa.value.erros == ['linha 1: codigo: formato diferente do esquema']
    assert not PropostaAtributo.objects.exists()
    lote = atributos.propor_em_massa(base.tecnico, ids, 'codigo', 'AB-123')
    assert lote.total_feicoes == 2


def test_quem_propos_o_lote_nao_valida_nenhum_item(base, monkeypatch):
    # T7.10 (R48): mutação verificada — removendo a checagem de quem propôs em `decidir_proposta`, este teste falha.
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    lote = atributos.propor_em_massa(base.curador, _ids([base.feicao, *_feicoes(base, 1)]), 'area_ha', 12.5)
    itens = _itens(_propostas_do_lote(lote))
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.decidir_lote(base.curador, lote.pk, itens)
    assert recusa.value.erros == ['quem propôs não valida a própria proposta']
    assert not ValorAtributoValidado.objects.exists()


def test_quem_propos_o_lote_nao_valida_nem_quando_o_lote_inteiro_esta_em_conflito(base):
    atributos.propor_valor(base.outra_tecnica, base.feicao.pk, 'area_ha', 9)
    lote = atributos.propor_em_massa(base.curador, [base.feicao.pk], 'area_ha', 12.5)
    itens = _itens(_propostas_do_lote(lote))
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.decidir_lote(base.curador, lote.pk, itens)
    assert recusa.value.erros == ['quem propôs não valida a própria proposta']


def test_tecnico_sem_validar_recebe_404_na_decisao_do_lote(base):
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 12.5)
    itens = _itens(_propostas_do_lote(lote))
    with pytest.raises(LoteEdicao.DoesNotExist):
        atributos.decidir_lote(base.tecnico, lote.pk, itens)
    assert not ValorAtributoValidado.objects.exists()


def test_decisao_com_item_fora_do_lote_e_recusada(base):
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 12.5)
    avulsa = atributos.propor_valor(base.tecnico, nova_feicao(base.versao, valores={}).pk, 'area_ha', 3)
    itens = _itens([avulsa])
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.decidir_lote(base.curador, lote.pk, itens)
    assert recusa.value.erros == [ITEM_FORA_DO_LOTE]


def test_recusa_sem_justificativa_no_meio_do_lote_desfaz_o_lote_inteiro(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 1)]
    lote = atributos.propor_em_massa(base.tecnico, _ids(feicoes), 'area_ha', 12.5)
    propostas = _propostas_do_lote(lote)
    itens = [{'proposta_id': propostas[0].pk, 'aceitar': True, 'justificativa': ''},
             {'proposta_id': propostas[1].pk, 'aceitar': False, 'justificativa': '  '}]
    with pytest.raises(RecusaAtributo) as recusa:
        atributos.decidir_lote(base.curador, lote.pk, itens)
    assert recusa.value.erros == ['recusa exige justificativa']
    assert not ValorAtributoValidado.objects.exists()
    assert all(p.estado == 'proposto' for p in PropostaAtributo.objects.filter(lote_id=lote.pk))


# ---------------------------------------------------------------- rotas (T7.11, R39, R11)


def test_lote_id_tem_indice_no_banco(base):
    # Achado Sourcery (1070): a decisão e a leitura em lote filtram `lote_id`; o índice é do modelo e da migração.
    with connection.cursor() as consulta:
        consulta.execute("SELECT indexdef FROM pg_indexes WHERE tablename = 'catalogo_proposta_atributo'")
        definicoes = [linha[0] for linha in consulta.fetchall()]
    assert any('(lote_id)' in definicao for definicao in definicoes), definicoes


def test_total_de_feicoes_zero_barrado_pela_constraint_do_banco(base):
    # R47/C6: o lote não existe vazio. A constraint `lote_total_positivo` barra o INSERT direto no banco, não só o serviço.
    # Mutação: trocar a condição da constraint para `gte=0` na migração 0009 (o teste roda sobre as migrações) faz este teste
    # falhar; restaurada a condição, volta a passar.
    with transaction.atomic():
        with pytest.raises(IntegrityError) as erro:
            LoteEdicao.objects.create(empresa_id=base.cenario.x.pk, fazenda_id=base.f1.pk, versao=base.versao,
                                      nome_atributo='area_ha', total_feicoes=0, criado_por_id=base.tecnico.pk)
    assert 'lote_total_positivo' in str(erro.value)


def _post(url, pessoa, corpo):
    return Client().post(url, data=json.dumps(corpo), content_type='application/json', headers=_token(pessoa))


def test_rota_propoe_lote_201_com_a_permissao(base):
    resposta = _post('/api/v1/lotes-edicao', base.tecnico, {'feicao_ids': [base.feicao.pk], 'nome': 'area_ha', 'valor': 12.5})
    assert resposta.status_code == 201
    assert resposta.json()['total_feicoes'] == 1


def test_rota_propor_lote_sem_permissao_responde_404_e_nada_e_gravado(base):
    resposta = _post('/api/v1/lotes-edicao', base.usuario, {'feicao_ids': [base.feicao.pk], 'nome': 'area_ha', 'valor': 12.5})
    assert resposta.status_code == 404
    assert not LoteEdicao.objects.exists()
    assert not PropostaAtributo.objects.exists()
    assert not ValorAtributoValidado.objects.exists()


def test_rota_recusa_lote_acima_do_limite_com_422(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 1)
    feicoes = [base.feicao, *_feicoes(base, 1)]
    resposta = _post('/api/v1/lotes-edicao', base.tecnico, {'feicao_ids': _ids(feicoes), 'nome': 'area_ha', 'valor': 12.5})
    assert resposta.status_code == 422
    assert resposta.json()['erros'] == [LOTE_ACIMA.format(1)]
    assert not PropostaAtributo.objects.exists()


def test_rota_recusa_geometria_no_lote_com_422(base):
    corpo = {'feicao_ids': [base.feicao.pk], 'nome': 'area_ha', 'valor': 12.5, 'geometria': {'type': 'Point', 'coordinates': [0, 0]}}
    resposta = _post('/api/v1/lotes-edicao', base.tecnico, corpo)
    assert resposta.status_code == 422
    assert not LoteEdicao.objects.exists()


def test_rota_recusa_ids_fora_do_tipo_com_422(base):
    resposta = _post('/api/v1/lotes-edicao', base.tecnico, {'feicao_ids': 'abc', 'nome': 'area_ha', 'valor': 12.5})
    assert resposta.status_code == 422


def test_rota_decide_lote_200_e_sem_validar_responde_404(base):
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 12.5)
    proposta = _propostas_do_lote(lote)[0]
    negada = _post(f'/api/v1/lotes-edicao/{lote.pk}/decisao', base.tecnico, {'itens': [{'proposta_id': proposta.pk, 'aceitar': True}]})
    assert negada.status_code == 404
    assert PropostaAtributo.objects.get(pk=proposta.pk).estado == 'proposto'
    assert not ValorAtributoValidado.objects.exists()
    decidida = _post(f'/api/v1/lotes-edicao/{lote.pk}/decisao', base.curador, {'itens': [{'proposta_id': proposta.pk, 'aceitar': True}]})
    assert decidida.status_code == 200
    assert decidida.json() == {'lote_id': lote.pk, 'itens': [{'proposta_id': proposta.pk, 'estado': 'validado'}]}


def test_rota_decisao_com_campo_fora_do_contrato_e_422(base):
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 12.5)
    proposta = _propostas_do_lote(lote)[0]
    corpo = {'itens': [{'proposta_id': proposta.pk, 'aceitar': True, 'estado': 'validado'}]}
    assert _post(f'/api/v1/lotes-edicao/{lote.pk}/decisao', base.curador, corpo).status_code == 422


# ---------------------------------------------------------------- dono do lote, limite da decisão, ids e rotas (achados 1 a 3 do CodeRabbit)


def test_quem_propos_o_lote_nao_decide_mas_outro_curador_pode(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 1)]
    lote = atributos.propor_em_massa(base.curador, _ids(feicoes), 'area_ha', 12.5)
    itens = _itens(_propostas_do_lote(lote))
    with pytest.raises(RecusaAtributo) as dono:
        atributos.decidir_lote(base.curador, lote.pk, itens)
    assert dono.value.erros == [atributos.QUEM_PROPOS]
    assert all(p.estado == 'proposto' for p in _propostas_do_lote(lote))  # nada decidido pelo dono
    resultado = atributos.decidir_lote(base.admin, lote.pk, _itens(_propostas_do_lote(lote)))
    assert [item['estado'] for item in resultado['itens']] == ['validado'] * 2


def test_decisao_em_lote_acima_do_limite_recusa_antes_de_consultar(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    lote = atributos.propor_em_massa(base.tecnico, _ids([base.feicao, *_feicoes(base, 1)]), 'area_ha', 12.5)
    itens = [{'proposta_id': 10_000 + i, 'aceitar': True, 'justificativa': ''} for i in range(4)]
    with pytest.raises(RecusaAtributo) as acima:
        atributos.decidir_lote(base.curador, lote.pk, itens)
    assert acima.value.erros == [atributos.LOTE_ACIMA.format(3)]
    assert all(p.estado == 'proposto' for p in _propostas_do_lote(lote))


def test_resposta_do_lote_traz_a_proposta_de_cada_feicao_e_a_decisao_usa_esses_ids(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 1)]
    resposta = _post('/api/v1/lotes-edicao', base.tecnico, {'feicao_ids': _ids(feicoes), 'nome': 'area_ha', 'valor': 12.5})
    assert resposta.status_code == 201
    propostas = resposta.json()['propostas']
    assert sorted(p['feicao_id'] for p in propostas) == sorted(_ids(feicoes))
    decisao = _post(f"/api/v1/lotes-edicao/{resposta.json()['lote_id']}/decisao", base.curador,
                    {'itens': [{'proposta_id': p['proposta_id'], 'aceitar': True} for p in propostas]})
    assert decisao.status_code == 200
    assert [item['estado'] for item in decisao.json()['itens']] == ['validado'] * len(feicoes)


def test_rota_do_lote_sem_a_acao_responde_404_mesmo_com_corpo_invalido(base):
    # R49a: sem `propor_alteracao_atributo` em nenhum alcance, 404 antes de olhar o corpo; com a ação e corpo inválido, 422.
    resposta_sem_acao = _post('/api/v1/lotes-edicao', base.usuario, {'corpo': 'invalido'})
    assert resposta_sem_acao.status_code == 404
    resposta_com_acao = _post('/api/v1/lotes-edicao', base.tecnico, {'corpo': 'invalido'})
    assert resposta_com_acao.status_code == 422


def test_rota_de_decisao_do_lote_sem_a_acao_responde_404_mesmo_com_corpo_invalido(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    lote = atributos.propor_em_massa(base.tecnico, _ids([base.feicao, *_feicoes(base, 1)]), 'area_ha', 12.5)
    assert _post(f'/api/v1/lotes-edicao/{lote.pk}/decisao', base.usuario, {'itens': 'invalido'}).status_code == 404
    assert _post(f'/api/v1/lotes-edicao/{lote.pk}/decisao', base.curador, {'itens': 'invalido'}).status_code == 422


def test_reenvio_do_lote_com_mesma_chave_devolve_o_lote_e_outro_conteudo_recusa(base, monkeypatch):
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    feicoes = [base.feicao, *_feicoes(base, 1)]
    chave = uuid.uuid4()
    ids = _ids(feicoes)
    primeiro = atributos.propor_em_massa(base.tecnico, ids, 'area_ha', 12.5, chave_envio=chave)
    assert atributos.propor_em_massa(base.tecnico, ids, 'area_ha', 12.5, chave_envio=chave).pk == primeiro.pk
    with pytest.raises(RecusaAtributo) as outro_valor:
        atributos.propor_em_massa(base.tecnico, ids, 'area_ha', 13, chave_envio=chave)
    assert outro_valor.value.erros == [atributos.CHAVE_EM_USO]
    ids_uma = _ids([base.feicao])
    with pytest.raises(RecusaAtributo) as outras_feicoes:
        atributos.propor_em_massa(base.tecnico, ids_uma, 'area_ha', 12.5, chave_envio=chave)
    assert outras_feicoes.value.erros == [atributos.CHAVE_EM_USO]


def test_decisao_em_lote_grava_a_auditoria_com_contagem_e_conflitos(base, monkeypatch):
    from comum.models import EventoAuditoria
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    lote = atributos.propor_em_massa(base.tecnico, _ids([base.feicao, *_feicoes(base, 1)]), 'area_ha', 12.5)
    atributos.decidir_lote(base.curador, lote.pk, _itens(_propostas_do_lote(lote)))
    evento = EventoAuditoria.objects.filter(acao='lote_decidido', alvo_tipo='LoteEdicao', alvo_id=lote.pk).latest('id')
    assert evento.detalhes['contagem'] == 2
    assert evento.detalhes['conflitos'] == 0
    assert evento.detalhes['ids_em_conflito'] == []


def test_decisao_repetida_nao_grava_evento_de_lote(base, monkeypatch):
    from comum.models import EventoAuditoria
    monkeypatch.setattr(settings, 'LOTE_EDICAO_MAXIMO', 3)
    lote = atributos.propor_em_massa(base.tecnico, _ids([base.feicao, *_feicoes(base, 1)]), 'area_ha', 12.5)
    atributos.decidir_lote(base.curador, lote.pk, _itens(_propostas_do_lote(lote)))
    antes = EventoAuditoria.objects.filter(acao='lote_decidido', alvo_tipo='LoteEdicao', alvo_id=lote.pk).count()
    atributos.decidir_lote(base.curador, lote.pk, _itens(_propostas_do_lote(lote)))  # tudo já decidido
    assert EventoAuditoria.objects.filter(acao='lote_decidido', alvo_tipo='LoteEdicao', alvo_id=lote.pk).count() == antes


def test_lote_de_outra_fazenda_e_404_para_quem_valida_so_em_outra_e_igual_ao_inexistente(base, fabrica_pessoa, conceder_direto):
    """Achado 3 (rodada de 2026-12-11): quem valida só na F2 não vê lote da F1; a resposta é igual à de lote inexistente."""
    validadora_f2 = fabrica_pessoa('Curadora só da F2 de lote')
    conceder_direto(validadora_f2, base.cenario.cargos_x['curador'], base.cenario.f2)
    lote_f1 = atributos.propor_em_massa(base.tecnico, _ids([base.feicao, *_feicoes(base, 1)]), 'area_ha', 12.5)
    itens = _itens(_propostas_do_lote(lote_f1))
    recusa = _post(f'/api/v1/lotes-edicao/{lote_f1.pk}/decisao', validadora_f2, {'itens': itens})
    inexistente = _post('/api/v1/lotes-edicao/999999/decisao', validadora_f2, {'itens': itens})
    assert recusa.status_code == 404
    assert inexistente.status_code == 404
    assert recusa.json() == inexistente.json()
    with pytest.raises(LoteEdicao.DoesNotExist):
        atributos.decidir_lote(validadora_f2, lote_f1.pk, itens)
    assert all(p.estado == 'proposto' for p in _propostas_do_lote(lote_f1))  # nada decidido


def test_lote_da_propria_fazenda_e_decidido_por_quem_valida_nela(base, fabrica_pessoa, conceder_direto):
    validadora_f2 = fabrica_pessoa('Curadora só da F2 de lote (positivo)')
    conceder_direto(validadora_f2, base.cenario.cargos_x['curador'], base.cenario.f2)
    estudo, camada, versao_f2 = nova_camada(base.f2, base.admin)
    nova_item(nova_revisao(estudo, base.admin), camada, versao_f2)
    _atributo(versao_f2, 'area_ha', 'numero', unidade='ha')
    feicoes_f2 = [nova_feicao(versao_f2, valores={'area_ha': 1}), nova_feicao(versao_f2, valores={'area_ha': 2})]
    lote = atributos.propor_em_massa(base.tecnico, _ids(feicoes_f2), 'area_ha', 12.5)
    resultado = atributos.decidir_lote(validadora_f2, lote.pk, _itens(_propostas_do_lote(lote)))
    assert [item['estado'] for item in resultado['itens']] == ['validado'] * 2


# ---------------------------------------------------------------- revisão do CodeRabbit na PR 172 (rodada 2026-12-12)


def test_rota_decide_lote_com_item_fora_do_alcance_recusa_tudo_e_nao_valida_nenhum(base, fabrica_pessoa, conceder_direto, settings):
    # Achado: a pessoa valida só no nó G1; o lote tem um item em G1 e outro em G2. A decisão pela URL direta recusa o lote
    # inteiro (422 com ITEM_FORA_DO_LOTE) e nenhum item fica validado: tudo ou nada.
    settings.LOTE_EDICAO_MAXIMO = 10
    curador_g1 = fabrica_pessoa('Curadora só do G1 de lote')
    conceder_direto(curador_g1, base.cenario.cargos_x['curador'], base.g1)
    feicao_g1 = nova_feicao(base.versao, valores={'area_ha': 1}, sub_area=base.g1)
    feicao_g2 = nova_feicao(base.versao, valores={'area_ha': 1}, sub_area=base.g2)
    lote = atributos.propor_em_massa(base.tecnico, _ids([feicao_g1, feicao_g2]), 'area_ha', 12.5)
    url = f'/api/v1/lotes-edicao/{lote.pk}/decisao'
    recusada = _post(url, curador_g1, {'itens': _itens_json(_propostas_do_lote(lote))})
    assert recusada.status_code == 422
    assert recusada.json()['erros'] == [ITEM_FORA_DO_LOTE]
    assert PropostaAtributo.objects.filter(lote_id=lote.pk, estado='validado').count() == 0
    # Positivo com uma feição distinta: `feicao_g1` ainda tem a proposta aberta do lote recusado, então renová-la viraria
    # conflito e o 200 não provaria validação. A feição nova, sem proposta aberta, é validada de fato.
    feicao_g1b = nova_feicao(base.versao, valores={'area_ha': 1}, sub_area=base.g1)
    so_g1 = atributos.propor_em_massa(base.tecnico, _ids([feicao_g1b]), 'area_ha', 12.5)
    proposta_g1 = _propostas_do_lote(so_g1)[0]
    decidida = _post(f'/api/v1/lotes-edicao/{so_g1.pk}/decisao', curador_g1, {'itens': _itens_json([proposta_g1])})
    assert decidida.status_code == 200
    assert decidida.json()['itens'] == [{'proposta_id': proposta_g1.pk, 'estado': 'validado'}]
    assert PropostaAtributo.objects.get(pk=proposta_g1.pk).estado == 'validado'
    assert ValorAtributoValidado.objects.filter(proposta_id=proposta_g1.pk).exists()


def test_auditoria_do_lote_traz_contagem_conflito_e_o_id_pendente(base, settings):
    # Achado: o teste anterior só via zeros. Um item decidido e outro em conflito: o evento tem contagem 1, conflitos 1 e o
    # ID da proposta que ficou pendente.
    from comum.models import EventoAuditoria
    settings.LOTE_EDICAO_MAXIMO = 3
    segunda = nova_feicao(base.versao, valores={'area_ha': 1})
    atributos.propor_valor(base.outra_tecnica, segunda.pk, 'area_ha', 9)  # proposta aberta: a do lote vira conflito nela
    lote = atributos.propor_em_massa(base.tecnico, _ids([base.feicao, segunda]), 'area_ha', 12.5)
    propostas = {proposta.feicao_id: proposta for proposta in _propostas_do_lote(lote)}
    assert propostas[segunda.pk].estado == 'conflito'
    atributos.decidir_lote(base.curador, lote.pk, _itens([propostas[base.feicao.pk], propostas[segunda.pk]]))
    evento = EventoAuditoria.objects.filter(acao='lote_decidido', alvo_tipo='LoteEdicao', alvo_id=lote.pk).latest('id')
    assert evento.detalhes['contagem'] == 1
    assert evento.detalhes['conflitos'] == 1
    assert evento.detalhes['ids_em_conflito'] == [propostas[segunda.pk].pk]
    assert PropostaAtributo.objects.get(pk=propostas[base.feicao.pk].pk).estado == 'validado'


def test_colisao_de_chave_com_mesmo_conteudo_devolve_o_lote_gravado(base, settings):
    # Achado: reenvio concorrente que perdeu a corrida na unicidade. Mesmo conteúdo devolve o gravado; outro conteúdo recusa.
    settings.LOTE_EDICAO_MAXIMO = 10
    chave = uuid.uuid4()
    gravado = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 12.5, chave_envio=chave)
    feicoes = list(Feicao.objects.select_related('versao').filter(pk=base.feicao.pk))
    assert atributos._cria_lote(base.tecnico, feicoes, 'area_ha', 12.5, chave).pk == gravado.pk
    assert LoteEdicao.objects.filter(chave_envio=chave).count() == 1
    with pytest.raises(RecusaAtributo) as diferente:
        atributos._cria_lote(base.tecnico, feicoes, 'area_ha', 13, chave)
    assert diferente.value.erros == [atributos.CHAVE_EM_USO]


def test_chave_de_envio_vale_por_empresa(base, cenario, conceder_direto):
    # Achado: a chave repetida em outra empresa é outro envio (a unicidade é por empresa). Na mesma empresa, a recuperação segue.
    conceder_direto(base.tecnico, cenario.cargos_y['tecnico'], cenario.y)
    _estudo, _camada, versao_y = nova_camada(cenario.fy, base.admin)
    _atributo(versao_y, 'area_ha', 'numero', unidade='ha')
    feicao_y = nova_feicao(versao_y, valores={'area_ha': 1})
    chave = uuid.uuid4()
    lote_x = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 5, chave_envio=chave)
    lote_y = atributos.propor_em_massa(base.tecnico, [feicao_y.pk], 'area_ha', 5, chave_envio=chave)
    assert lote_y.pk != lote_x.pk
    assert lote_y.empresa_id == cenario.y.pk
    assert atributos.propor_em_massa(base.tecnico, [feicao_y.pk], 'area_ha', 5, chave_envio=chave).pk == lote_y.pk


def test_rota_recusa_ids_e_aceitar_fora_do_tipo_json(base, settings):
    # Achado: IDs e `aceitar` no modo normal do pydantic aceitam "2" e true. O contrato é inteiro e booleano JSON.
    settings.LOTE_EDICAO_MAXIMO = 10
    assert _post('/api/v1/lotes-edicao', base.tecnico,
                 {'feicao_ids': [str(base.feicao.pk)], 'nome': 'area_ha', 'valor': 12.5}).status_code == 422
    lote = atributos.propor_em_massa(base.tecnico, [base.feicao.pk], 'area_ha', 12.5)
    proposta = _propostas_do_lote(lote)[0]
    url = f'/api/v1/lotes-edicao/{lote.pk}/decisao'
    assert _post(url, base.curador, {'itens': [{'proposta_id': str(proposta.pk), 'aceitar': True}]}).status_code == 422
    assert _post(url, base.curador, {'itens': [{'proposta_id': proposta.pk, 'aceitar': 'yes'}]}).status_code == 422
    assert PropostaAtributo.objects.filter(lote_id=lote.pk, estado='validado').count() == 0
    assert _post(url, base.curador, {'itens': [{'proposta_id': proposta.pk, 'aceitar': True}]}).status_code == 200


def test_resposta_201_do_lote_traz_os_ids_que_a_decisao_pede(base, settings):
    # Achado: o contrato 201 traz `lote_id` e `propostas[].proposta_id`, e a resposta é a que a rota devolve.
    settings.LOTE_EDICAO_MAXIMO = 10
    resposta = _post('/api/v1/lotes-edicao', base.tecnico, {'feicao_ids': [base.feicao.pk], 'nome': 'area_ha', 'valor': 12.5})
    assert resposta.status_code == 201
    corpo = resposta.json()
    assert set(corpo) == {'lote_id', 'total_feicoes', 'propostas'}
    proposta = _propostas_do_lote(LoteEdicao.objects.get(pk=corpo['lote_id']))[0]
    assert corpo['propostas'] == [{'feicao_id': base.feicao.pk, 'proposta_id': proposta.pk}]
