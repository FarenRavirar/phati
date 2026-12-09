"""Atividade recente do Início (012 R28, Q8; T8.3): uma só função de escopo e de texto para o painel.

Molde de `permissao/auditoria_leitura.py`: as exclusões (convite sem vínculo, recusa, consulta de auditoria) e o texto
(`rotulo_e_resumo`) são os da auditoria. Diferença: o escopo vale pelo lugar do evento (empresa, fazenda, sub-área), e o
autor precisa ter nível menor que o do leitor naquele lugar (`NIVEL_DA_BASE`). Sem `ver_atividade` no lugar, nada sai.

Chame dentro de `com_permissao` (o painel já o faz): os nomes de fazenda e sub-área passam pela RLS delas, então um nome
fora do escopo do leitor não aparece. Os nomes de pessoa só saem de eventos já aprovados pela regra de nível.
"""

from dataclasses import dataclass

from catalogo.alcance import (
    ACAO_REVISAO_EM_ANALISE, documentos_com_revisao_visivel, estados_de_revisoes, exige_ver_revisao_em_analise,
    versoes_aprovadas,
)
from catalogo.models import CategoriaDocumento, Documento
from comum.auditoria_rotulos import rotulo_e_resumo
from comum.models import EventoAuditoria
from identidade.models import Pessoa
from permissao.auditoria_leitura import CONVITE_SEM_VINCULO, REMOVIDA, SISTEMA
from permissao.models import BASES_COM_CATEGORIA, NIVEL_DA_BASE, CategoriaDado
from permissao.pode import Alvo, concede_gerenciar_categoria_dado, escopos_da_acao, memoria_de
from territorio.models import Empresa, Fazenda, SubArea

ACAO = 'ver_atividade'
# Lista fechada (012 R28): ação nova do catálogo de auditoria fica de fora até entrar aqui. Ficam de fora de propósito:
# recusa de convite (`convite_recusado`), consulta da auditoria (`auditoria_consultada`) e os eventos de acesso e de
# senha (`redefinicao_*`, `conta_bloqueada`, `acesso_reutilizado`), que são de segurança e não de atividade.
ACOES_DA_ATIVIDADE = frozenset({
    'empresa_criada', 'fazenda_criada', 'sub_area_criada', 'pessoa_criada', 'concessao_criada', 'concessao_revogada',
    'titularidade_transferida', 'cargo_alterado', 'convite_criado', 'convite_aceito', 'convite_cancelado',
    'empresa_renomeada', 'fazenda_renomeada', 'sub_area_renomeada', 'territorio_arquivado', 'territorio_desarquivado',
    'nivel_definido', 'pacote_gerado', 'dados_exportados', 'camada_publicada', 'sistema_confirmado', 'no_trocado',
    'atributo_ocultado',
    # Estudos por fazenda (014 R10): criar, editar, arquivar e restaurar tipo, camada esperada e estudo.
    'tipo_estudo_criado', 'tipo_estudo_alterado', 'tipo_estudo_arquivado', 'tipo_estudo_desarquivado',
    'camada_esperada_criada', 'camada_esperada_alterada', 'camada_esperada_arquivada', 'camada_esperada_desarquivada',
    'estudo_criado', 'estudo_alterado', 'estudo_arquivado', 'estudo_desarquivado',
    # Revisão de estudo (spec 015, R17): a visibilidade do evento segue a situação da revisão (`_exige_analise`).
    'revisao_aberta', 'revisao_alterada', 'revisao_item_retirado', 'revisao_tornada_vigente', 'revisao_recusada',
    'revisao_conferida',
    # Anexos de fazenda e cota (016 R16, R24). Visibilidade própria em `_acesso_ao_anexo`: o evento de documento só sai
    # para quem lê o documento (`baixar_documento` no lugar, em cargo sem restrição de categoria), o de categoria para quem
    # gere categoria, e o de cota só para o Administrador da empresa inteira. Nome, URL e hash nunca saem (CAMPOS_PERMITIDOS).
    'documento_enviado', 'documento_baixado', 'documento_arquivado', 'documento_desarquivado', 'documento_validade_alterada',
    'documento_eliminado', 'documento_categoria_criada', 'documento_categoria_alterada', 'documento_categoria_arquivada',
    'documento_categoria_desarquivada', 'cota_armazenamento_alterada',
    'categoria_dado_criada', 'categoria_dado_alterada', 'categoria_dado_arquivada', 'categoria_dado_desarquivada',
    # Acervo (017 R42, decisão do mantenedor 2026-12-08): visibilidade pela regra padrão (nível e escopo do lugar). O detalhe
    # só traz ids, tipo, versão e contagem (CAMPOS_PERMITIDOS), então valor de atributo restrito nunca sai aqui.
    'esquema_alterado', 'regra_alterada', 'validacao_executada', 'excecao_registrada', 'quadro_alterado',
    'certificacao_registrada', 'cruzamento_executado', 'atributo_proposto', 'atributo_validado', 'atributo_recusado',
    'lote_proposto', 'lote_decidido', 'mapeamento_salvo', 'restricao_alterada', 'rotulo_alterado',
    'data_referencia_alterada',
})
ACOES_DE_DOCUMENTO = frozenset({
    'documento_enviado', 'documento_baixado', 'documento_arquivado', 'documento_desarquivado', 'documento_validade_alterada',
    'documento_eliminado',
})
ACOES_DE_CATEGORIA = frozenset({
    'documento_categoria_criada', 'documento_categoria_alterada', 'documento_categoria_arquivada',
    'documento_categoria_desarquivada',
})
# Categoria de dado (016 R34, decisão de 2026-12-08): mesma visibilidade, de quem gere categoria de dado da empresa.
ACOES_DE_CATEGORIA_DADO = frozenset({
    'categoria_dado_criada', 'categoria_dado_alterada', 'categoria_dado_arquivada', 'categoria_dado_desarquivada',
})
ACOES_DE_COTA = frozenset({'cota_armazenamento_alterada'})
_NIVEL_ADMINISTRADOR = NIVEL_DA_BASE['administrador']
# shortcut: lotes de 100 eventos, lidos até achar `limite` visíveis; cada lote acrescenta leituras de pessoa e de sub-área.
# Subir o lote, ou indexar (fazenda_id, -id), quando o painel ficar lento em empresa com muito evento.
TAMANHO_DO_LOTE = 100
# Categorias nomeadas (K): o nome sai pela RLS de quem lê, como o de fazenda; sem visibilidade, fica só o rótulo.
_NOMEADOS = {'Empresa': Empresa, 'Fazenda': Fazenda, 'SubArea': SubArea,
             'CategoriaDado': CategoriaDado, 'CategoriaDocumento': CategoriaDocumento}
_ROTULO_DO_ALVO = {
    'Empresa': 'Empresa', 'Fazenda': 'Fazenda', 'SubArea': 'Sub-área', 'Concessao': 'Acesso', 'Convite': 'Convite',
    'Pessoa': 'Pessoa', 'Cargo': 'Cargo', 'NivelDivisao': 'Nível', 'VersaoCamada': 'Camada',
    'Tema': 'Tipo de estudo', 'CamadaEsperada': 'Camada esperada', 'Estudo': 'Estudo', 'RevisaoEstudo': 'Revisão',
    'Documento': 'Documento', 'CotaArmazenamento': 'Cota de armazenamento', 'CategoriaDocumento': 'Categoria de documento',
    'CategoriaDado': 'Categoria de dado',
}


@dataclass(frozen=True)
class _Leitor:
    pessoa: object
    plataforma: bool
    concessoes: tuple  # vínculos com `ver_atividade`: são eles que dão o escopo e o nível de quem lê
    analise: tuple  # vínculos com `ver_revisao_em_analise`: o evento de revisão em análise exige um deles no lugar
    todos: tuple  # todos os vínculos da pessoa: as ações de anexo e categoria valem em qualquer um, não só nos de `ver_atividade`


def _nivel_no_lugar(vinculos, lugar):
    """Maior nível (`NIVEL_DA_BASE`) dos vínculos que cobrem o lugar; 0 quando nenhum cobre."""
    return max((NIVEL_DA_BASE[vinculo.base] for vinculo in vinculos if vinculo.cobre(lugar)), default=0)


def _lugar(evento, caminhos):
    """Alvo do evento para `Vinculo.cobre`. Sub-área sem caminho conhecido (a RLS não a mostrou) fica com caminho vazio:
    só casa a própria sub-área, nunca as descendentes (lado seguro)."""
    caminho = '/' if evento.sub_area_id is None else caminhos.get(evento.sub_area_id, '')
    return Alvo(evento.empresa_id, evento.fazenda_id, evento.sub_area_id, caminho)


def _acesso_ao_anexo(evento, leitor, lugar, documentos_visiveis):
    """Evento de anexo, categoria ou cota só existe para quem o acessa (016 R16, R24). Lado seguro: na dúvida, some.

    Documento: `baixar_documento` cobrindo o lugar, em cargo que não restringe por categoria (o evento não carrega a
    categoria do dado, então o restrito fica de fora), e a revisão dele visível pela regra de leitura (`catalogo/alcance`).
    Categoria: `gerenciar_categoria_documento` na empresa do evento. Cota: só o Administrador da empresa inteira.
    As ações de anexo e categoria são avaliadas em TODOS os vínculos da pessoa, não só nos que dão `ver_atividade`; o
    escopo e o nível de leitura continuam por `leitor.concessoes` (em `_pode_ver`)."""
    if evento.acao in ACOES_DE_DOCUMENTO:
        return evento.alvo_id in documentos_visiveis and any(
            vinculo.tem('baixar_documento') and vinculo.cobre(lugar) and vinculo.base not in BASES_COM_CATEGORIA
            for vinculo in leitor.todos
        )
    if evento.acao in ACOES_DE_CATEGORIA:
        return any(vinculo.tem('gerenciar_categoria_documento') and vinculo.concessao.empresa_id == evento.empresa_id
                   for vinculo in leitor.todos)
    if evento.acao in ACOES_DE_CATEGORIA_DADO:  # a mesma regra do serviço (`pode_gerenciar_categoria_dado`), não uma cópia
        return any(concede_gerenciar_categoria_dado(vinculo, evento.empresa_id) for vinculo in leitor.todos)
    if evento.acao in ACOES_DE_COTA:
        return any(vinculo.base == 'administrador' and vinculo.concessao.fazenda_id is None
                   and vinculo.concessao.empresa_id == evento.empresa_id for vinculo in leitor.concessoes)
    return True


def _pode_ver(evento, leitor, caminhos, autores, documentos_visiveis, exige_analise=False):
    if leitor.plataforma:
        return True
    lugar = _lugar(evento, caminhos)
    if not _acesso_ao_anexo(evento, leitor, lugar, documentos_visiveis):
        return False
    if exige_analise and not any(vinculo.cobre(lugar) for vinculo in leitor.analise):
        return False  # sem `ver_revisao_em_analise` no lugar do evento, o evento de revisão em análise não existe
    nivel_do_leitor = _nivel_no_lugar(leitor.concessoes, lugar)
    if nivel_do_leitor == 0:  # fora do escopo; evento antigo (sem fazenda) só passa a quem cobre a empresa inteira
        return False
    if nivel_do_leitor == _NIVEL_ADMINISTRADOR or evento.pessoa_id == leitor.pessoa.pk:
        return True  # Administrador vê todo o escopo; as próprias ações o leitor sempre vê
    if evento.pessoa_id is None or evento.pessoa_id not in autores:
        return False  # sistema, ou autor que não é mais pessoa: sem nível para comparar
    nivel_do_autor = _nivel_no_lugar(memoria_de(autores[evento.pessoa_id]).vinculos, lugar)
    return 0 < nivel_do_autor < nivel_do_leitor


def _candidatos(empresa_id, escopos):
    eventos = EventoAuditoria.objects.filter(empresa_id=empresa_id, acao__in=ACOES_DA_ATIVIDADE).exclude(CONVITE_SEM_VINCULO)
    if not escopos.plataforma and empresa_id not in escopos.empresas:
        # Filtro grosso só para não ler lote inteiro de outra fazenda; a decisão é `_pode_ver`, lugar a lugar.
        eventos = eventos.filter(fazenda_id__in=escopos.fazendas | escopos.fazendas_das_sub_areas)
    return eventos


def _visiveis(lote, leitor):
    caminhos = dict(SubArea.objects.filter(pk__in={e.sub_area_id for e in lote if e.sub_area_id is not None}).values_list('pk', 'caminho'))
    autores = {
        pessoa.pk: pessoa
        for pessoa in Pessoa.objects.filter(pk__in={e.pessoa_id for e in lote if e.pessoa_id is not None} - {leitor.pessoa.pk})
    }
    # Duas consultas fixas por lote, independentes do número de eventos (spec 015, §"Atividade recente"), na regra de alcance.
    aprovadas = versoes_aprovadas({e.alvo_id for e in lote if e.alvo_tipo == 'VersaoCamada'})
    estados = estados_de_revisoes({e.alvo_id for e in lote if e.alvo_tipo == 'RevisaoEstudo'})
    # Anexos: a visibilidade da revisão do documento segue a regra de leitura, em lote por fazenda (016 R8/R16).
    documentos_visiveis = documentos_com_revisao_visivel(leitor.pessoa, Documento.objects.filter(
        pk__in={e.alvo_id for e in lote if e.alvo_tipo == 'Documento'}).values_list('pk', 'revisao_id', 'fazenda_id'))
    return [e for e in lote if _pode_ver(e, leitor, caminhos, autores, documentos_visiveis,
                                         exige_ver_revisao_em_analise(e.alvo_tipo, e.alvo_id, aprovadas, estados))]


def _alvo_texto(evento, nomes_do_alvo):
    rotulo = _ROTULO_DO_ALVO.get(evento.alvo_tipo, '')
    if evento.alvo_tipo not in _NOMEADOS:
        return rotulo  # pessoa, cargo e convite: sem nome, porque o nome pode ser de fora do escopo de quem lê
    nome = nomes_do_alvo[evento.alvo_tipo].get(evento.alvo_id)
    return f'{rotulo}: {nome}' if nome else rotulo


def _formatar(eventos):
    nomes_de_pessoa = dict(Pessoa.objects.filter(pk__in={e.pessoa_id for e in eventos if e.pessoa_id is not None}).values_list('pk', 'nome'))
    nomes_do_alvo = {
        tipo: dict(modelo.objects.filter(pk__in={e.alvo_id for e in eventos if e.alvo_tipo == tipo}).values_list('pk', 'nome'))
        for tipo, modelo in _NOMEADOS.items()
    }
    linhas = []
    for evento in eventos:
        rotulo, resumo = rotulo_e_resumo(evento.acao, evento.detalhes)
        if evento.pessoa_id is None:
            quem = SISTEMA
        else:
            quem = nomes_de_pessoa.get(evento.pessoa_id, REMOVIDA)
        linhas.append({
            'id': evento.pk, 'hora': evento.hora_servidor, 'acao': evento.acao, 'rotulo': rotulo, 'resumo': resumo,
            'quem': quem, 'alvo': _alvo_texto(evento, nomes_do_alvo),
        })
    return linhas


def pode_ver_atividade(pessoa, empresa_id):
    """Tem `ver_atividade` em algum lugar da empresa `empresa_id` (ou é Administrador da plataforma). Quem não tem, o painel
    do Início some; quem tem e não vê evento nenhum recebe lista vazia (telas.md §2, Q8)."""
    escopos = escopos_da_acao(pessoa, ACAO)
    return escopos.plataforma or empresa_id in escopos.empresas | escopos.empresas_das_fazendas


def atividade_visivel(pessoa, empresa_id, limite=20):
    """Até `limite` eventos da empresa `empresa_id` que `pessoa` pode ver, do mais recente ao mais antigo, como dicts
    (`id`, `hora`, `acao`, `rotulo`, `resumo`, `quem`, `alvo`). Sem `ver_atividade` na empresa, lista vazia: o painel some.
    """
    if limite < 1:
        raise ValueError('limite precisa ser pelo menos 1')
    if not pode_ver_atividade(pessoa, empresa_id):
        return []
    escopos = escopos_da_acao(pessoa, ACAO)
    vinculos = memoria_de(pessoa).vinculos
    concessoes = tuple(vinculo for vinculo in vinculos if ACAO in vinculo.permissoes)
    analise = tuple(vinculo for vinculo in vinculos if ACAO_REVISAO_EM_ANALISE in vinculo.permissoes)
    leitor = _Leitor(pessoa, escopos.plataforma, concessoes, analise, vinculos)
    base = _candidatos(empresa_id, escopos)
    achados, cursor = [], None
    while len(achados) < limite:
        lote = base if cursor is None else base.filter(pk__lt=cursor)
        linhas = list(lote.order_by('-id')[:TAMANHO_DO_LOTE])
        if not linhas:
            break
        achados += _visiveis(linhas, leitor)
        cursor = linhas[-1].pk
        if len(linhas) < TAMANHO_DO_LOTE:
            break
    return _formatar(achados[:limite])
