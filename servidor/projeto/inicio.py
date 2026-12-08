"""Início (R9, 003 R7; spec 012 R19, R28, T8.4): saudação, indicadores e convites da pessoa, fazendas e atividade da empresa escolhida
e os atalhos. Aceitar e Recusar chamam os mesmos serviços da API (`permissao.convite`); o id só alcança convite dirigido a quem chama,
e outro id dá 404."""

import re
from urllib.parse import urlencode

from django.contrib import messages
from django.core.exceptions import PermissionDenied, ValidationError
from django.http import Http404, HttpResponseBadRequest
from django.shortcuts import redirect
from django.urls import reverse
from django.utils import timezone
from django.views.decorators.http import require_GET, require_POST

from catalogo.pendencias import fazendas_que_publicam
from permissao import convite
from permissao.atividade import ACAO as ACAO_ATIVIDADE, atividade_visivel, pode_ver_atividade
from permissao.models import Convite
from permissao.pode import com_permissao
from permissao.uso import definir_estado
from projeto.escopo import CHAVE_EMPRESA, empresa_lembrada
from projeto.paginas_autenticadas import PROPRIA_PESSOA, destino_seguro, exige_acao, exige_entrada, renderizar_na_casca
from projeto.menu import ACOES_DE_ATALHO, atalhos_da_pessoa
from territorio.indicadores import indicadores_do_escopo
from territorio.listagem import empresas_com_nova_fazenda, empresas_autorizadas, fazendas_recentes

# Empresa do seletor: só dígitos e no máximo 18 (cabe no inteiro do banco); outro texto é recusado antes de consultar.
EMPRESA_DO_SELETOR = re.compile(r'\d{1,18}')
ESCOPO_DE_EMPRESA = re.compile(r'/empresa/(\d{1,18})(?:/|$)')  # o escopo que a URL põe no destino (`proximo`)

# A recusa volta ao Início por redirecionamento (`/?erro=<código>`): recarregar a página não repete o POST. O texto vem
# desta tabela, nunca do parâmetro. Convite sem autoridade de quem convidou não revela o motivo à pessoa convidada.
TEXTOS_DO_CONVITE = {
    'convite_encerrado': 'Convite já respondido.',
    'convite_vencido': 'Convite vencido.',
    'convite_indisponivel': 'Não foi possível responder ao convite.',
}
LIMITE_DA_ATIVIDADE = 5  # telas.md §2 não fixa; o painel mostra as últimas cinco ações visíveis (inferência a confirmar)


def saudacao(nome, hora):
    """'Bom dia, <primeiro nome>' até 11h59, 'Boa tarde' até 17h59 e 'Boa noite' depois (telas.md §2). Sem nome, só o período."""
    if hora < 12:
        periodo = 'Bom dia'
    elif hora < 18:
        periodo = 'Boa tarde'
    else:
        periodo = 'Boa noite'
    partes = (nome or '').split()
    return f'{periodo}, {partes[0]}' if partes else periodo


def _ptbr(valor, casas):
    """Número no padrão do produto: ponto de milhar e vírgula decimal (telas.md, R6)."""
    return f'{valor:,.{casas}f}'.translate(str.maketrans(',.', '.,'))


def _fazendas(quantidade):
    return f'{quantidade} fazenda' if quantidade == 1 else f'{quantidade} fazendas'


def _rodape_da_area(area):
    """Rodapé do indicador de área: quantidade de fazendas e, quando há uma só procedência, a fonte e a data da área."""
    rodape = _fazendas(area.fazendas)
    if area.valor is None or area.fonte is None:
        return f'{rodape} · Sem informação'
    data = area.data.strftime('%d/%m/%Y') if area.data else 'Sem informação'
    return f'{rodape} · {area.fonte} · {data}'


def _indicadores(indicadores):
    """Os quatro indicadores do Início (telas.md §2). Ausente sai como `None` e o template mostra "Sem dados"; zero é número."""
    if indicadores is None:
        return None
    ortofoto = indicadores.ultima_ortofoto
    pendentes = indicadores.camadas_pendentes
    return [
        {
            'icone': 'map', 'rotulo': 'Área mapeada', 'unidade': 'ha', 'rodape': _rodape_da_area(indicadores.area),
            'valor': None if indicadores.area.valor is None else _ptbr(indicadores.area.valor, 1),
        },
        {
            'icone': 'grid-2x2', 'rotulo': 'Talhões', 'valor': indicadores.talhoes.valor,
            'rodape': f'em {_fazendas(indicadores.talhoes.fazendas)}',
        },
        {
            'icone': 'layers', 'rotulo': 'Camadas pendentes', 'valor': pendentes,
            'rodape': 'Revisar agora' if pendentes else None,
            'destino': reverse('camadas_pendencias') if pendentes else None,
        },
        {
            'icone': 'image', 'rotulo': 'Última ortofoto',
            'valor': ortofoto.capturada_em.strftime('%d/%m/%Y') if ortofoto.capturada_em else None,
            'rodape': ortofoto.fazenda if ortofoto.capturada_em else 'Nenhuma ortofoto enviada',
        },
    ]


def _tabela_de_fazendas(linhas):
    """Fazendas recentes (telas.md §2): Fazenda com o município na segunda linha, Área (ha) à direita e Situação (Selo, como na
    tela Fazendas); cada linha leva à fazenda. Só fazendas de trabalho chegam aqui (`fazendas_recentes`)."""
    return [
        {
            'nome': linha.fazenda.nome,
            'municipio': linha.fazenda.municipio or 'Sem dados',
            'area': 'Sem dados' if linha.area is None else _ptbr(linha.area.valor, 1),
            'url': reverse('fazenda', kwargs={'empresa_id': linha.fazenda.empresa_id, 'fazenda_id': linha.fazenda.pk}),
        }
        for linha in linhas
    ]


def _acoes(pessoa, empresa):
    """Botões do cabeçalho (telas.md §2). "Enviar camada": uma fazenda que a pessoa publica na empresa escolhida leva direto ao
    envio; várias levam à escolha (T8.4a). "Nova fazenda": com `criar_fazenda` na empresa escolhida (o seletor decide a empresa)."""
    if empresa is None:
        return []
    acoes = []
    publicaveis = [fazenda for fazenda in fazendas_que_publicam(pessoa) if fazenda.empresa_id == empresa.pk]
    if len(publicaveis) == 1:
        destino = reverse('camadas_novo', kwargs={'empresa_id': empresa.pk, 'fazenda_id': publicaveis[0].pk})
    elif publicaveis:
        destino = f"{reverse('camadas_escolher_fazenda')}?empresa={empresa.pk}"
    else:
        destino = None
    if destino:
        acoes.append({'rotulo': 'Enviar camada', 'destino': destino, 'variante': 'secundario', 'icone': 'upload'})
    if any(nova.pk == empresa.pk for nova in empresas_com_nova_fazenda(pessoa)):
        acoes.append({'rotulo': 'Nova fazenda', 'destino': reverse('fazenda_nova', kwargs={'empresa_id': empresa.pk}), 'variante': 'primario', 'icone': 'plus'})
    return acoes


def alvo_visivel(alvo):
    """Alvo com nome ("Fazenda: F1") sai; o rótulo nu ("Acesso", "Pessoa") só repetiria o que a linha já diz, e some."""
    return alvo if ': ' in alvo else ''


def _atividade(pessoa, empresa):
    """Eventos visíveis da empresa escolhida. `None` quando a pessoa não tem `ver_atividade` nela (o painel some, Q8); lista
    vazia quando tem e não há evento."""
    if empresa is None or not pode_ver_atividade(pessoa, empresa.pk):
        return None
    with com_permissao(pessoa, ACAO_ATIVIDADE):
        linhas = atividade_visivel(pessoa, empresa.pk, limite=LIMITE_DA_ATIVIDADE)
    return [{**linha, 'alvo': alvo_visivel(linha['alvo'])} for linha in linhas]


@require_GET
@exige_entrada
@exige_acao(PROPRIA_PESSOA)
def inicio(requisicao):
    pessoa = requisicao.user
    empresa = empresa_lembrada(requisicao)
    atalhos, atalhos_ocultos, atalhos_disponiveis = atalhos_da_pessoa(pessoa, empresa)
    convites = convite.convites_da_pessoa(pessoa)
    fazendas = fazendas_recentes(pessoa, empresa.pk) if empresa else None
    contexto = {
        'saudacao': saudacao(pessoa.nome, timezone.localtime().hour),
        'descricao': f'O que precisa da sua atenção na {empresa.nome}.' if empresa else 'O que precisa da sua atenção.',
        'acoes': _acoes(pessoa, empresa),
        'indicadores': _indicadores(indicadores_do_escopo(pessoa, empresa)),
        'convites': convites,
        'convites_subtitulo': f'{len(convites)} aguardando resposta',
        'fazendas': None if fazendas is None else _tabela_de_fazendas(fazendas),
        'acoes_fazendas': [{'rotulo': 'Ver todas', 'destino': reverse('empresa', kwargs={'empresa_id': empresa.pk}), 'variante': 'fantasma', 'icone': 'arrow-right'}] if empresa else [],
        'atividade': _atividade(pessoa, empresa),
        'atalhos': atalhos,
        'atalhos_ocultos': atalhos_ocultos,
        'atalhos_disponiveis': atalhos_disponiveis,
        'vazio': not (convites or empresa or atalhos or atalhos_ocultos or atalhos_disponiveis),
        'erro': TEXTOS_DO_CONVITE.get(requisicao.GET.get('erro', '')),
    }
    return renderizar_na_casca(requisicao, 'inicio.html', contexto)


@require_POST
@exige_entrada
@exige_acao(PROPRIA_PESSOA)
def escolher_empresa(requisicao):
    """Grava a empresa do seletor de escopo na sessão (R17). Só empresa que a pessoa alcança, revalidada agora; o destino
    (`proximo`) volta só para endereço do próprio site (`destino_seguro`), nunca para outro host."""
    valor = requisicao.POST.get('escolhida', '')
    if not EMPRESA_DO_SELETOR.fullmatch(valor):
        raise Http404
    empresa = next(iter(empresas_autorizadas(requisicao.user, pk=int(valor))), None)
    if empresa is None:
        raise Http404
    requisicao.session[CHAVE_EMPRESA] = empresa.pk
    destino = destino_seguro(requisicao.POST.get('proximo'))
    # A URL prevalece sobre a sessão (D063): destino de outra empresa levaria de volta à antiga e a troca não teria efeito.
    escopo = ESCOPO_DE_EMPRESA.match(destino)
    if escopo and int(escopo.group(1)) != empresa.pk:
        destino = '/'
    return redirect(destino)


# Fixar e Ocultar são exclusivos: fixar tira da lista de ocultos e ocultar desfixa (R27). O estado vem desta tabela, nunca cru do POST.
ESTADOS_DO_ATALHO = {
    'fixar': {'fixado': True, 'oculto': False},
    'desafixar': {'fixado': False},
    'ocultar': {'fixado': False, 'oculto': True},
    'mostrar': {'oculto': False},
}


def _recusado(codigo):
    codigo = codigo if codigo in TEXTOS_DO_CONVITE else 'convite_indisponivel'
    return redirect(f'/?{urlencode({"erro": codigo})}')


def _aceito(concessao):
    return f'Convite aceito. A {concessao.empresa.nome} já aparece no seletor.'


def _responder(requisicao, convite_id, resposta, aviso):
    """Resposta ao convite. O aviso de sucesso sai do que o serviço devolveu (o nome da empresa vem do banco, não do pedido)."""
    try:
        resultado = resposta(requisicao.user, convite_id)
    except Convite.DoesNotExist as ausente:
        raise Http404 from ausente
    except ValidationError as erro:
        return _recusado(erro.code)
    except PermissionDenied:
        return _recusado(None)
    messages.success(requisicao, aviso(resultado))
    return redirect('/')


@require_POST
@exige_entrada
@exige_acao(PROPRIA_PESSOA)
def aceitar_convite(requisicao, convite_id):
    return _responder(requisicao, convite_id, convite.aceitar, _aceito)


@require_POST
@exige_entrada
@exige_acao(PROPRIA_PESSOA)
def recusar_convite(requisicao, convite_id):
    return _responder(requisicao, convite_id, convite.recusar, lambda _: 'Convite recusado.')


@require_POST
@exige_entrada
@exige_acao(PROPRIA_PESSOA)
def escolher_atalho(requisicao, acao):
    """Fixar, desafixar, ocultar e mostrar um atalho do Início; grava só na linha da própria pessoa (R26)."""
    if acao not in ACOES_DE_ATALHO:
        raise Http404
    estado = ESTADOS_DO_ATALHO.get(requisicao.POST.get('estado', ''))
    if estado is None:
        return HttpResponseBadRequest('Escolha inválida.')
    definir_estado(requisicao.user, acao, **estado)
    return redirect('/')
