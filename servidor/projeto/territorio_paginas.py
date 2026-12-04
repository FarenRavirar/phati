"""Telas de gestão do território (003 R9 a R12): criar, renomear, níveis, arquivar e desarquivar.

Nenhuma regra de negócio aqui (R28): a view resolve o escopo da URL (fora do alcance, 404 igual ao de inexistente),
pergunta a permissão (com alcance e sem a ação, 403) e chama a mesma função de serviço que a API chama. O texto de erro vem
da exceção do serviço. Arquivar e desarquivar têm tela de confirmação que diz o que o ato atinge; nada é apagado.
"""

import json

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.core.paginator import Paginator
from django.http import Http404, HttpResponse, HttpResponseBadRequest
from django.shortcuts import redirect
from django.urls import reverse
from django.views.decorators.http import require_GET

from catalogo.exportacao_area import RecusaExportacao, exportar_area, mensagem_de_recusa
from catalogo.models import Estudo
from permissao.pode import com_permissao, permissoes_efetivas, unir_escopos
from permissao.uso import registrar_uso
from projeto.escopo import resolver_escopo
from projeto.paginas_autenticadas import campo, confirmacao, exige_acao, exige_entrada, exigir, formulario, pagina, renderizar_na_casca, texto_do_erro
from projeto.painel import ACOES_DE_PESSOAS
from territorio import cadastro, niveis
from territorio.exportacao import csv_das_fazendas, registrar_exportacao
from territorio.listagem import ITENS_POR_PAGINA, empresas_autorizadas, exportar_fazendas, fazendas_autorizadas, sub_areas_da_fazenda
from territorio.models import Empresa, Fazenda, SubArea

ROTULO_CADASTRAR_FAZENDA = 'Cadastrar fazenda'
TITULO_NIVEIS = 'Nomes dos níveis da divisão'


def caminho_de(alvo):
    """Página própria do alvo: empresa, fazenda e sub-área têm uma."""
    if isinstance(alvo, Empresa):
        return reverse('empresa', kwargs={'empresa_id': alvo.pk})
    if isinstance(alvo, SubArea):
        return reverse('sub_area', kwargs=_argumentos(alvo))
    return reverse('fazenda', kwargs=_argumentos(alvo))


def _argumentos(alvo):
    if isinstance(alvo, Empresa):
        return {'empresa_id': alvo.pk}
    if isinstance(alvo, Fazenda):
        return {'empresa_id': alvo.empresa_id, 'fazenda_id': alvo.pk}
    return {'empresa_id': alvo.empresa_id, 'fazenda_id': alvo.fazenda_id, 'sub_area_id': alvo.pk}


# (ação do catálogo, texto, nome da URL, objeto só vale abaixo do nível 3): o que cada página oferece, por tipo de alvo.
_ACOES_DA_PAGINA = {
    Empresa: (
        ('criar_fazenda', ROTULO_CADASTRAR_FAZENDA, 'fazenda_nova'),
        (ACOES_DE_PESSOAS, 'Pessoas', 'pessoas'),
        ('gerenciar_cargo', 'Cargos', 'cargos'),
        ('gerenciar_tipo_estudo', 'Tipos de estudo', 'tipos_de_estudo'),
        ('renomear', 'Renomear empresa', 'empresa_editar'),
        ('configurar_niveis_divisao', TITULO_NIVEIS, 'empresa_niveis'),
        ('arquivar', 'Arquivar empresa', 'empresa_arquivar'),
    ),
    Fazenda: (
        ('criar_sub_area', 'Cadastrar sub-área', 'sub_area_nova'),
        (ACOES_DE_PESSOAS, 'Pessoas', 'pessoas'),
        ('renomear', 'Renomear fazenda', 'fazenda_editar'),
        ('publicar_camada', 'Publicar camada', 'camadas_novo'),
        ('arquivar', 'Arquivar fazenda', 'fazenda_arquivar'),
    ),
    SubArea: (
        ('criar_sub_area', 'Cadastrar dentro desta', 'sub_area_nova'),
        ('renomear', 'Renomear sub-área', 'sub_area_editar'),
        ('arquivar', 'Arquivar sub-área', 'sub_area_arquivar'),
    ),
}
_DESARQUIVAR = {Empresa: 'empresa_desarquivar', Fazenda: 'fazenda_desarquivar', SubArea: 'sub_area_desarquivar'}


def acoes_do_alvo(alvo, efetivas, sem=(), pessoa=None):
    """Links de gestão da página do alvo, só os que a permissão efetiva permite (o servidor decide de novo ao clicar).
    Arquivado: só `desarquivar`, o resto seria negado pela regra de permissão (R11). `sem` tira ações (a tela de renomear não se oferece).
    `pessoa` deixa o link Pessoas valer também para quem só alcança uma sub-área daqui: a permissão efetiva da empresa ou da
    fazenda não a enxerga (CodeRabbit, PR #30)."""
    tipo = type(alvo)
    argumentos = _argumentos(alvo)
    if alvo.arquivada_em is not None:
        return [{'rotulo': 'Desarquivar', 'destino': reverse(_DESARQUIVAR[tipo], kwargs=argumentos)}] if 'desarquivar' in efetivas else []
    acoes = []
    for acao, rotulo, nome in _ACOES_DA_PAGINA[tipo]:
        if not _oferecida(acao, alvo, efetivas, sem, pessoa):
            continue
        destino = _destino_da_acao(nome, argumentos)
        acoes.append({'rotulo': rotulo, 'destino': f'{destino}?pai={alvo.pk}' if nome == 'sub_area_nova' and tipo is SubArea else destino})
    return acoes


def _gestao_de_pessoas_em(pessoa, alvo):
    """A pessoa tem alguma ação de pessoas na empresa ou na fazenda do alvo, inclusive só numa sub-área dela."""
    escopos = unir_escopos(pessoa, *ACOES_DE_PESSOAS)
    if escopos.plataforma:
        return True
    if isinstance(alvo, Empresa):
        return alvo.pk in escopos.empresas | escopos.empresas_das_fazendas
    return alvo.empresa_id in escopos.empresas or alvo.pk in escopos.fazendas | escopos.fazendas_das_sub_areas


def _oferecida(acao, alvo, efetivas, sem, pessoa=None):
    """A página oferece a ação se a pessoa tem alguma das ações exigidas, a tela não a tirou e há onde cadastrar."""
    exigidas = (acao,) if isinstance(acao, str) else acao
    if acao in sem or not (efetivas.intersection(exigidas) or (acao is ACOES_DE_PESSOAS and pessoa is not None and _gestao_de_pessoas_em(pessoa, alvo))):
        return False
    return not (acao == 'criar_sub_area' and isinstance(alvo, SubArea) and alvo.nivel >= cadastro.NIVEL_MAXIMO)


def _destino_da_acao(nome, argumentos):
    # As telas de cadastro ("_nova") vivem na fazenda ou na empresa, e a de pessoas é da empresa: levam só o que o endereço tem.
    if nome.endswith('_nova'):
        argumentos = {k: v for k, v in argumentos.items() if k != 'sub_area_id'}
    elif nome in ('pessoas', 'cargos'):
        argumentos = {'empresa_id': argumentos['empresa_id']}
    return reverse(nome, kwargs=argumentos)


def _resolver(requisicao, empresa_id, fazenda_id=None, sub_area_id=None):
    """`(empresa, fazenda, alvo)`; o alvo é a sub-área, a fazenda ou a empresa mais específica da URL. Escopo arquivado
    resolve (a leitura segue valendo) e a regra de permissão nega a escrita."""
    empresa, fazenda = resolver_escopo(requisicao.user, empresa_id, fazenda_id)
    if sub_area_id is None:
        return empresa, fazenda, fazenda or empresa
    sub_area = next((s for s in sub_areas_da_fazenda(requisicao.user, fazenda, arquivadas=None) if s.pk == sub_area_id), None)
    if sub_area is None:
        raise Http404
    return empresa, fazenda, sub_area


def resolver_sub_area(requisicao, empresa_id, fazenda_id, sub_area_id):
    """`(empresa, fazenda, sub_area)` do endereço; fora do alcance da pessoa, `Http404`."""
    return _resolver(requisicao, empresa_id, fazenda_id, sub_area_id)


# --- criar ---


@pagina('criar_empresa')
def empresa_nova(requisicao):
    with com_permissao(requisicao.user, 'criar_empresa', 'ver'):
        exigir(requisicao, 'criar_empresa')
        dados = requisicao.POST if requisicao.method == 'POST' else {}
        campos = [
            campo('nome', 'Nome da empresa', dados.get('nome', ''), obrigatorio=True),
            campo('nome_administrador', 'Nome do primeiro Administrador', dados.get('nome_administrador', ''), obrigatorio=True, autocomplete='name'),
            campo('email_administrador', 'E-mail do Administrador', dados.get('email_administrador', ''), tipo='email', obrigatorio=True, autocomplete='email'),
            campo('cpf_administrador', 'CPF do Administrador', dados.get('cpf_administrador', ''), obrigatorio=True, teclado='numeric'),
        ]
        cancelar = reverse('empresas')
        if requisicao.method == 'GET':
            return formulario(requisicao, 'Nova empresa', campos, 'Criar empresa', cancelar)
        try:
            empresa, administrador, temporaria = cadastro.criar_empresa(
                requisicao.user, dados.get('nome', ''), dados.get('nome_administrador', ''),
                dados.get('email_administrador', ''), dados.get('cpf_administrador', ''),
            )
        except ValidationError as erro:
            return formulario(requisicao, 'Nova empresa', campos, 'Criar empresa', cancelar, erro=texto_do_erro(erro), codigo_http=400)
        # A senha temporária aparece uma vez, no corpo desta resposta: nunca em redirecionamento nem em sessão.
        resposta = renderizar_na_casca(requisicao, 'empresa_criada.html', {
            'administrador': administrador, 'senha_temporaria': temporaria, 'destino': caminho_de(empresa),
        }, empresa=empresa)
        resposta['Cache-Control'] = 'no-store'
        return resposta


def _marcar_erro(campos, erro):
    """O erro vai no campo de que trata (município ou nome); o texto vem da exceção do serviço."""
    nome_do_campo = 'municipio' if getattr(erro, 'code', None) == 'municipio_invalido' else 'nome'
    next(c for c in campos if c['nome'] == nome_do_campo)['erro'] = texto_do_erro(erro)


@pagina('criar_fazenda')
def fazenda_nova(requisicao, empresa_id):
    empresa, _, _ = _resolver(requisicao, empresa_id)
    with com_permissao(requisicao.user, 'criar_fazenda', 'ver'):
        exigir(requisicao, 'criar_fazenda', empresa)
        nome = requisicao.POST.get('nome', '') if requisicao.method == 'POST' else ''
        municipio = requisicao.POST.get('municipio', '') if requisicao.method == 'POST' else ''
        campos = [campo('nome', 'Nome da fazenda', nome, obrigatorio=True), campo('municipio', 'Município', municipio)]
        cancelar = caminho_de(empresa)
        if requisicao.method == 'GET':
            return formulario(requisicao, 'Nova fazenda', campos, ROTULO_CADASTRAR_FAZENDA, cancelar, empresa=empresa)
        try:
            fazenda = cadastro.criar_fazenda(requisicao.user, empresa, nome, municipio)
        except ValidationError as erro:
            _marcar_erro(campos, erro)
            return formulario(requisicao, 'Nova fazenda', campos, ROTULO_CADASTRAR_FAZENDA, cancelar, empresa=empresa, codigo_http=400)
        registrar_uso(requisicao.user, 'criar_fazenda')
        return redirect(caminho_de(fazenda))


@pagina('criar_sub_area')
def sub_area_nova(requisicao, empresa_id, fazenda_id):
    empresa, fazenda, _ = _resolver(requisicao, empresa_id, fazenda_id)
    with com_permissao(requisicao.user, 'criar_sub_area', 'ver'):
        pai_id = requisicao.POST.get('pai', '') if requisicao.method == 'POST' else requisicao.GET.get('pai', '')
        pai = None
        if pai_id:
            if not (pai_id.isascii() and pai_id.isdigit()):
                raise Http404
            pai = next((s for s in sub_areas_da_fazenda(requisicao.user, fazenda, arquivadas=None) if s.pk == int(pai_id)), None)
            if pai is None or pai.nivel >= cadastro.NIVEL_MAXIMO:
                raise Http404  # a divisão tem no máximo 3 níveis: não há filha de nível 3
        exigir(requisicao, 'criar_sub_area', pai or fazenda)
        nivel = 1 if pai is None else pai.nivel + 1
        nome_do_nivel = niveis.nome_do_nivel(empresa, nivel) if nivel <= cadastro.NIVEL_MAXIMO else ''
        nome = requisicao.POST.get('nome', '') if requisicao.method == 'POST' else ''
        campos = [campo('nome', f'Nome de {nome_do_nivel.lower()}', nome, obrigatorio=True)]
        titulo = 'Nova sub-área'
        subtitulo = f'{nome_do_nivel}' + (f', dentro de {pai.nome}' if pai else '')
        botao = f'Cadastrar {nome_do_nivel.lower()}'
        cancelar = caminho_de(fazenda)
        escondido = {'pai': pai.pk} if pai else {}
        if requisicao.method == 'GET':
            return formulario(requisicao, titulo, campos, botao, cancelar, subtitulo=subtitulo, empresa=empresa, fazenda=fazenda, escondidos=escondido)
        try:
            cadastro.criar_sub_area(requisicao.user, fazenda, nome, pai)
        except ValidationError as erro:
            campos[0]['erro'] = texto_do_erro(erro)
            return formulario(requisicao, titulo, campos, botao, cancelar, subtitulo=subtitulo, empresa=empresa, fazenda=fazenda, escondidos=escondido, codigo_http=400)
        return redirect(caminho_de(fazenda))


# --- renomear e níveis ---


@pagina('renomear')
def renomear(requisicao, empresa_id, fazenda_id=None, sub_area_id=None):
    empresa, fazenda, alvo = _resolver(requisicao, empresa_id, fazenda_id, sub_area_id)
    with com_permissao(requisicao.user, 'renomear', 'criar_sub_area', 'arquivar', 'desarquivar', 'ver'):
        exigir(requisicao, 'renomear', alvo)
        nome = requisicao.POST.get('nome', alvo.nome) if requisicao.method == 'POST' else alvo.nome
        campos = [campo('nome', 'Nome', nome, obrigatorio=True)]
        funcao = {Empresa: cadastro.renomear_empresa, Fazenda: cadastro.renomear_fazenda, SubArea: cadastro.renomear_sub_area}[type(alvo)]
        # Município só existe na fazenda: a edição dela leva o campo, e o serviço grava os dois no mesmo evento.
        extra = {}
        if isinstance(alvo, Fazenda):
            # Campo ausente no POST é None: o serviço não mexe no município; '' enviado limpa. Na reexibição do 400 sem o
            # campo, mostra o município atual do alvo (o serviço não o altera quando é None, então o objeto segue íntegro).
            municipio = requisicao.POST.get('municipio') if requisicao.method == 'POST' else alvo.municipio
            campos.append(campo('municipio', 'Município', (alvo.municipio if municipio is None else municipio) or ''))
            extra = {'municipio': municipio}
        sub_area = alvo if isinstance(alvo, SubArea) else None  # trilha: Fazendas / fazenda / sub-área
        # Sem faixa de ações: as ações do alvo ficam em "Mais ações" (telas.md §4, §7: molde único de formulário).
        if requisicao.method == 'POST':
            try:
                funcao(requisicao.user, alvo, nome, **extra)
            except ValidationError as erro:
                _marcar_erro(campos, erro)
                return formulario(requisicao, f'Renomear {alvo.nome}', campos, 'Salvar nome', caminho_de(alvo), empresa=empresa, fazenda=fazenda, sub_area=sub_area, codigo_http=400)
            return redirect(caminho_de(alvo))
        return formulario(requisicao, f'Renomear {alvo.nome}', campos, 'Salvar nome', caminho_de(alvo), empresa=empresa, fazenda=fazenda, sub_area=sub_area)


def _gravar_niveis(pessoa, empresa, campos, valores, atuais):
    """Grava os nomes alterados, tudo ou nada: um nome inválido desfaz os outros. Devolve se gravou; o erro de cada
    campo fica em `campos`. Em branco limpa o nome."""
    with transaction.atomic():
        for campo, (nivel, valor) in zip(campos, valores.items()):
            if valor.strip() == atuais.get(nivel, ''):
                continue
            try:
                if valor.strip():
                    niveis.definir_nivel(pessoa, empresa, nivel, valor)
                else:
                    niveis.limpar_nivel(pessoa, empresa, nivel)
            except ValidationError as erro:
                campo['erro'] = texto_do_erro(erro)
        falhou = any(campo['erro'] for campo in campos)
        if falhou:
            transaction.set_rollback(True)
    return not falhou


@pagina('configurar_niveis_divisao')
def niveis_da_empresa(requisicao, empresa_id):
    empresa, _, _ = _resolver(requisicao, empresa_id)
    with com_permissao(requisicao.user, 'configurar_niveis_divisao', 'ver'):
        exigir(requisicao, 'configurar_niveis_divisao', empresa)
        atuais = niveis.nomes_configurados(empresa)
        enviados = requisicao.POST if requisicao.method == 'POST' else {}
        valores = {n: enviados.get(f'nivel_{n}', atuais.get(n, '')) for n in range(1, cadastro.NIVEL_MAXIMO + 1)}
        campos = [
            campo(f'nivel_{n}', f'Nome do nível {n}', valores[n], ajuda='Em branco, a tela mostra "Nível %d".' % n)
            for n in valores
        ]
        cancelar = caminho_de(empresa)
        if requisicao.method == 'POST':
            if _gravar_niveis(requisicao.user, empresa, campos, valores, atuais):
                return redirect(cancelar)
            return formulario(requisicao, TITULO_NIVEIS, campos, 'Salvar nomes', cancelar, empresa=empresa, codigo_http=400)
        return formulario(requisicao, TITULO_NIVEIS, campos, 'Salvar nomes', cancelar, empresa=empresa)


# --- arquivar e desarquivar ---


def _confirmacao(requisicao, empresa, fazenda, alvo, **resto):
    return confirmacao(requisicao, caminho_de(alvo), empresa=empresa, fazenda=fazenda, **resto)


def _plural(n, singular, plural):
    return f'{n} {singular if n == 1 else plural}'


def _efeitos_confirmados(requisicao):
    """O que a tela de confirmação mostrou, devolvido no POST; ausente ou malformado nunca bate com o real."""
    partes = requisicao.POST.get('efeitos', '').split(',')
    if len(partes) == 3 and all(p.isascii() and p.isdigit() for p in partes):
        return tuple(int(p) for p in partes)
    return (-1, -1, -1)


@pagina('arquivar')
def arquivar(requisicao, empresa_id, fazenda_id=None, sub_area_id=None):
    empresa, fazenda, alvo = _resolver(requisicao, empresa_id, fazenda_id, sub_area_id)
    with com_permissao(requisicao.user, 'arquivar', 'ver'):
        exigir(requisicao, 'arquivar', alvo)
        erro_de_efeitos = None
        if requisicao.method == 'POST':
            try:
                cadastro.arquivar(requisicao.user, alvo, _efeitos_confirmados(requisicao))
            except ValidationError as erro:
                erro_de_efeitos = texto_do_erro(erro)  # o que o ato atinge mudou: mostra os números novos e pede nova confirmação
            else:
                return redirect(caminho_de(alvo))
        contagem = cadastro.efeitos_do_arquivamento(alvo)
        fazendas, sub_areas, convites = contagem
        # decisão do mantenedor (2026-12-01): contagem zero não entra na lista; "Nada é apagado..." sempre entra
        efeitos = []
        if fazendas:
            efeitos.append(f'{_plural(fazendas, "fazenda arquivada junto", "fazendas arquivadas junto")}.')
        if sub_areas:
            efeitos.append(f'{_plural(sub_areas, "sub-área arquivada junto", "sub-áreas arquivadas junto")}.')
        if convites == 1:
            efeitos.append('1 convite pendente cancelado; ele não volta ao desarquivar.')
        elif convites:
            efeitos.append(f'{convites} convites pendentes cancelados; eles não voltam ao desarquivar.')
        efeitos.append('Nada é apagado. Acessos e dados ficam como estão, só em leitura.')
        return _confirmacao(
            requisicao, empresa, fazenda, alvo, titulo=f'Arquivar {alvo.nome}?', efeitos=efeitos, botao='Arquivar', perigo=True,
            texto='Arquivado, o item sai das listas de trabalho e não aceita mais alteração, mas segue consultável.',
            escondidos={'efeitos': ','.join(str(n) for n in contagem)}, erro=erro_de_efeitos, codigo_http=409 if erro_de_efeitos else 200,
        )


@pagina('desarquivar')
def desarquivar(requisicao, empresa_id, fazenda_id=None, sub_area_id=None):
    empresa, fazenda, alvo = _resolver(requisicao, empresa_id, fazenda_id, sub_area_id)
    with com_permissao(requisicao.user, 'desarquivar', 'ver'):
        exigir(requisicao, 'desarquivar', alvo)
        if requisicao.method == 'POST':
            try:
                cadastro.desarquivar(requisicao.user, alvo)
            except ValidationError as erro:
                return _recusa(requisicao, empresa, fazenda, alvo, erro)
            return redirect(caminho_de(alvo))
        return _confirmacao(
            requisicao, empresa, fazenda, alvo, titulo=f'Desarquivar {alvo.nome}?',
            texto='Volta às listas de trabalho junto com o que foi arquivado no mesmo ato.',
            efeitos=['Convites cancelados no arquivamento não voltam; o Administrador reenvia.'], botao='Desarquivar',
        )


def _recusa(requisicao, empresa, fazenda, alvo, erro):
    resposta = _confirmacao(
        requisicao, empresa, fazenda, alvo, titulo=f'Desarquivar {alvo.nome}?', texto=texto_do_erro(erro), efeitos=[], botao='Tentar de novo',
    )
    resposta.status_code = 400
    return resposta


# --- seção Arquivadas ---


@require_GET
@exige_entrada
@exige_acao('ver')
def arquivadas(requisicao):
    """Empresas e fazendas arquivadas que a pessoa alcançava (R11); desarquivar só aparece a quem pode."""
    itens = []
    empresas = empresas_autorizadas(requisicao.user, arquivadas=True)
    empresas_arquivadas = {e.pk for e in empresas}
    todos = [*empresas, *fazendas_autorizadas(requisicao.user, arquivadas=True)]
    pagina = Paginator(todos, ITENS_POR_PAGINA).get_page(requisicao.GET.get('pagina'))
    for alvo in pagina:
        # Item cujo ancestral segue arquivado só volta depois dele (`ancestral_arquivado`): sem botão que falha.
        acoes = [] if getattr(alvo, 'empresa_id', None) in empresas_arquivadas else acoes_do_alvo(alvo, permissoes_efetivas(requisicao.user, alvo), pessoa=requisicao.user)
        itens.append({'nome': alvo.nome, 'tipo': 'Empresa' if isinstance(alvo, Empresa) else 'Fazenda', 'caminho': caminho_de(alvo), 'acoes': acoes})
    return renderizar_na_casca(requisicao, 'arquivadas.html', {'itens': itens, 'pagina': pagina})


# --- exportação CSV (spec 012, R30) ---


@require_GET
@exige_entrada
@exige_acao('exportar_dados')
def fazendas_csv(requisicao):
    """CSV das fazendas que a pessoa vê e pode exportar, com o filtro da listagem; negado é 403 (`exportar_fazendas`)."""
    empresa = requisicao.GET.get('empresa', '')
    # Limite de 18 dígitos: `int()` levanta ValueError acima de 4300 dígitos (500), e id de empresa não passa disso.
    if empresa and (not empresa.isdecimal() or len(empresa) > 18):
        return HttpResponseBadRequest('Empresa inválida.')
    linhas = exportar_fazendas(
        requisicao.user, requisicao.GET.get('busca', ''), requisicao.GET.get('situacao', 'todas'), int(empresa) if empresa else None,
    )
    registrar_exportacao(requisicao.user, linhas)
    resposta = HttpResponse(csv_das_fazendas(linhas), content_type='text/csv; charset=utf-8')
    resposta['Content-Disposition'] = 'attachment; filename="fazendas.csv"'
    return resposta


setattr(fazendas_csv, 'dados_da_web', True)  # entra na matriz de cobertura: a resposta é dado (R21)


# --- exportação de área em GeoJSON (spec 015, R16) ---


@require_GET
@exige_entrada
def estudo_exportar(requisicao, empresa_id, fazenda_id, estudo_id):
    """GeoJSON da divisão ou do limite vigente do estudo. Sem `exportar_dados` a resposta é 404 (D063), igual à de alvo
    inexistente; acima do teto, 400 com a mensagem. A rota não usa `exige_permissao` (403) nem `exige_acao`, que só
    declara a ação: a checagem fica em `exportar_area`, a mesma dos demais serviços."""
    _, fazenda = resolver_escopo(requisicao.user, empresa_id, fazenda_id)
    assert fazenda is not None
    # O estudo é lido sob o contexto de `ver`: com o papel `app`, fora de `com_permissao` a RLS devolve nenhuma linha.
    with com_permissao(requisicao.user, 'ver'):
        estudo = Estudo.objects.filter(pk=estudo_id, fazenda_id=fazenda.pk, empresa_id=empresa_id).first()
    if estudo is None:
        raise Http404
    try:
        colecao = exportar_area(requisicao.user, estudo, requisicao.GET.get('tipo', 'divisao'))
    except PermissionDenied:
        raise Http404 from None
    except RecusaExportacao as erro:
        # Resposta com mensagem fixa do módulo: o texto da exceção não vira corpo da resposta (CodeQL).
        return HttpResponseBadRequest(mensagem_de_recusa(erro))
    resposta = HttpResponse(json.dumps(colecao, ensure_ascii=False), content_type='application/geo+json')
    resposta['Content-Disposition'] = 'attachment; filename="area.geojson"'
    return resposta


setattr(estudo_exportar, 'dados_da_web', True)  # a resposta é dado: entra na matriz de cobertura (R21)
setattr(estudo_exportar, 'acao_exigida', 'exportar_dados')  # a varredura de views lê a ação, mas não a checa sozinha
