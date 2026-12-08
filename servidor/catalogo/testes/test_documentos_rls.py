"""Serviço de anexos sob o papel `app` (016 R6, R24, T3.5): a RLS vale para o que o serviço lê e grava.

Banco transacional com os dois aliases; o ORM roda como `app` pelo fixture `como_app`. Dado sintético. Caso negativo:
empresa B não lê nem baixa documento da A, e a plataforma vê o total das duas."""

from datetime import date, datetime, timezone

import pytest

from catalogo import documentos
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
from catalogo.models import CategoriaDocumento, CotaArmazenamento, Estudo, RevisaoEstudo, Tema
from permissao.models import CategoriaDado
from permissao.pode import com_permissao, esquecer

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

AGORA = datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)
PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def mundo(catalogo_da_corrida, cenario, fabrica_pessoa, conceder_direto, plataforma, arm):
    admin_x = fabrica_pessoa('Administrador X')
    conceder_direto(admin_x, cenario.cargos_x['administrador'], cenario.x)
    admin_y = fabrica_pessoa('Administrador Y')
    conceder_direto(admin_y, cenario.cargos_y['administrador'], cenario.y)
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=None)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')
    documento = documentos.enviar_documento(admin_x, cenario.f1, PDF, 'laudo.pdf', categoria, dado, agora=AGORA)
    return {'cenario': cenario, 'admin_x': admin_x, 'admin_y': admin_y, 'plataforma': plataforma,
            'documento': documento, 'categoria': categoria, 'dado': dado, 'estudo': estudo}


@pytest.fixture
def gestor_sem_ver(mundo, fabrica_pessoa, conceder_direto):
    """Cargo com `gerenciar_categoria_documento` e sem `ver`, criado como dono (antes do `como_app`): #11."""
    from permissao.models import Cargo, CargoPermissao

    gestor = fabrica_pessoa('Gestor sem ver')
    cargo = Cargo.objects.create(empresa=mundo['cenario'].x, nome='Só categoria', base='curador', de_base=False)
    CargoPermissao.objects.create(cargo=cargo, permissao_id='gerenciar_categoria_documento')
    conceder_direto(gestor, cargo, mundo['cenario'].x)
    return gestor


def test_administrador_da_empresa_le_o_proprio_documento_pelo_papel_app(mundo, como_app):
    esquecer(mundo['admin_x'])
    listados = documentos.listar_documentos(mundo['admin_x'], mundo['cenario'].f1)
    assert [d.pk for d in listados] == [mundo['documento'].pk]


def test_empresa_b_nao_lista_nem_baixa_o_documento_da_a_pelo_papel_app(mundo, como_app):
    esquecer(mundo['admin_y'])
    from django.core.exceptions import PermissionDenied

    assert documentos.listar_documentos(mundo['admin_y'], mundo['cenario'].f1) == []
    with pytest.raises(PermissionDenied):
        documentos.baixar_documento(mundo['admin_y'], mundo['documento'].publico_id)


def test_cota_gravada_pelo_administrador_da_empresa_e_lida_pelo_papel_app(mundo, como_app):
    esquecer(mundo['admin_x'])
    documentos.ajustar_cota(mundo['admin_x'], mundo['cenario'].f1, 500)
    # `uso_bytes` só enxerga dentro do contexto de RLS: fora dele o papel `app` devolve zero (zero falso, ausente ≠ zero).
    with com_permissao(mundo['admin_x'], 'ajustar_cota_armazenamento'):
        assert documentos.uso_bytes(mundo['cenario'].f1) == len(PDF)
        assert CotaArmazenamento.objects.get(fazenda=mundo['cenario'].f1).cota_bytes == 500


def test_plataforma_ve_o_total_das_duas_empresas_pelo_papel_app(mundo, como_app):
    esquecer(mundo['plataforma'])
    resumo = documentos.resumo_da_plataforma(mundo['plataforma'])
    por_nome = {e['nome']: e for e in resumo['empresas']}
    assert por_nome['Empresa X']['uso_bytes'] == len(PDF)
    assert por_nome['Empresa Y']['uso_bytes'] == 0
    assert resumo['uso_total_bytes'] == len(PDF)


def test_eliminacao_do_administrador_da_empresa_le_a_sombra_pelo_papel_app(mundo, como_app):
    """A recarga do registro-sombra fica dentro do contexto: fora dele, sob o papel `app`, a RLS esconde a linha e a
    eliminação já feita quebra ao devolver o objeto (achado A)."""
    esquecer(mundo['admin_x'])
    eliminado = documentos.eliminar_documento(mundo['admin_x'], mundo['documento'], 'Justificativa sintética')
    assert eliminado.estado == 'eliminado'
    assert eliminado.cloud_public_id is None


def test_categoria_do_gestor_funciona_pelo_papel_app_sem_contexto_do_teste(mundo, como_app):
    """#10: `com_permissao_categoria` abre o contexto comum antes da checagem e da escrita. Sem isso, o papel `app`
    não lê a empresa e recusa o gestor autorizado (e o RETURNING/UPDATE não teria a política de SELECT)."""
    esquecer(mundo['admin_x'])
    categoria = documentos.criar_categoria(mundo['admin_x'], mundo['cenario'].x, 'Categoria nova', 30)
    assert categoria.nome == 'Categoria nova'
    editada = documentos.editar_categoria(mundo['admin_x'], categoria, 'Categoria editada', None,
                                          nome_visto='Categoria nova', validade_vista=30)
    assert editada.nome == 'Categoria editada'
    arquivada = documentos.arquivar_categoria(mundo['admin_x'], editada, agora=AGORA)
    assert arquivada.arquivada_em is not None
    assert all(c.pk != categoria.pk for c in documentos.listar_categorias(mundo['admin_x'], mundo['cenario'].x))


def test_categoria_de_gestor_sem_ver_funciona_pelo_papel_app(mundo, gestor_sem_ver, como_app):
    """#11: cargo com `gerenciar_categoria_documento` e sem `ver` não pode ser negado pela leitura da empresa. O contexto
    de leitura precisa unir o escopo da ação de categoria."""
    esquecer(gestor_sem_ver)
    categoria = documentos.criar_categoria(gestor_sem_ver, mundo['cenario'].x, 'Categoria do gestor', 15)
    assert categoria.nome == 'Categoria do gestor'


def test_envio_do_administrador_funciona_pelo_papel_app(mundo, como_app):
    """#14: exercita `enviar_documento` sob o papel `app` (INSERT e UPDATE do documento sujeitos à RLS), não só a
    leitura montada pelo fixture."""
    esquecer(mundo['admin_x'])
    novo = documentos.enviar_documento(
        mundo['admin_x'], mundo['cenario'].f1, PDF, 'laudo-2.pdf', mundo['categoria'], mundo['dado'], agora=AGORA)
    assert novo.estado == 'ativo'
    assert novo.fazenda_id == mundo['cenario'].f1.pk


def test_arquivar_e_alterar_validade_funcionam_pelo_papel_app(mundo, como_app):
    """#6: `select_for_update(of=('self',))` sob o papel `app`: travar só a linha do documento, sem exigir trava nas
    tabelas relacionadas, e devolver o estado gravado."""
    esquecer(mundo['admin_x'])
    alterado = documentos.alterar_validade(mundo['admin_x'], mundo['documento'], date(2027, 1, 1))
    assert alterado.validade_em == date(2027, 1, 1)
    arquivado = documentos.arquivar_documento(mundo['admin_x'], alterado, agora=AGORA)
    assert arquivado.estado == 'arquivado'


@pytest.fixture
def revisao_vigente(mundo):
    """Revisão vigente criada como dono, antes do `como_app` (a ordem dos fixtures conta)."""
    return RevisaoEstudo.objects.create(
        empresa=mundo['cenario'].x, fazenda=mundo['cenario'].f1, estudo=mundo['estudo'], numero=1, criada_por=mundo['admin_x'],
        estado='vigente', decidida_por=mundo['admin_x'], decidida_em=AGORA, justificativa='Vigente sintético',
        resumo_mudanca='Resumo sintético')


def test_envio_em_revisao_vigente_pelo_papel_app_ativa_com_a_revisao_travada(mundo, revisao_vigente, como_app):
    """A ativação trava a revisão com `select_for_update` sob o papel `app`: a linha tem de estar visível pela RLS,
    senão o envio em revisão seria recusado na ativação (016 R8, R11)."""
    esquecer(mundo['admin_x'])
    novo = documentos.enviar_documento(
        mundo['admin_x'], mundo['cenario'].f1, PDF, 'laudo-revisao.pdf', mundo['categoria'], mundo['dado'],
        estudo=mundo['estudo'], revisao=revisao_vigente, agora=AGORA)
    assert (novo.estado, novo.revisao_id) == ('ativo', revisao_vigente.pk)


def test_envio_com_estudo_trava_a_linha_do_estudo_pelo_papel_app(mundo, como_app):
    """A ativação trava a linha do estudo com `select_for_update` sob o papel `app`: a linha precisa estar visível pela
    RLS do contexto de `subir_documento`, senão o envio com estudo seria recusado na ativação."""
    esquecer(mundo['admin_x'])
    novo = documentos.enviar_documento(
        mundo['admin_x'], mundo['cenario'].f1, PDF, 'laudo-com-estudo.pdf', mundo['categoria'], mundo['dado'],
        estudo=mundo['estudo'], agora=AGORA)
    assert novo.estado == 'ativo'
    assert novo.estudo_id == mundo['estudo'].pk
