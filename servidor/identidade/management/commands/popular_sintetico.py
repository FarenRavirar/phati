"""Popula o ambiente de teste de navegador com dado inventado (R20; T5.1). Nunca roda em ambiente real.

Cria duas empresas, fazendas com sub-áreas, pessoas com CPF sintético válido e convites pendentes. Escreve na saída
padrão (JSON) os CPFs, a senha e os ids que os testes de navegador usam. A senha é sorteada a cada execução. Roda com
as credenciais do dono do banco (serviço `migracao` do compose): o papel `app` não passa pela RLS de criação de empresa.
"""

import json
import os
import secrets
import uuid
from datetime import timedelta
from types import SimpleNamespace

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from django.utils import timezone

from catalogo.envios import criar_envio
from catalogo.models import (
    Camada, CategoriaDocumento, CotaArmazenamento, Documento, EnvioCamada, Estudo, Feicao, ItemRevisao, RevisaoEstudo, Tema,
    VersaoCamada,
)
from comum.sintetico import cpf_sintetico
from django.contrib.gis.geos import GEOSGeometry
from identidade import senha
from identidade.models import Pessoa
from pacote.sintetico import instalar_referencia
from permissao import convite, delegacao
from permissao.models import Cargo, CargoPermissao, CategoriaDado
from territorio import cadastro
from territorio.models import Empresa

NOME_EMPRESA_A = 'Empresa Inventada A'
# Cada projeto do Playwright (tamanho de tela) tem as próprias pessoas: os testes aceitam convite, trocam senha e
# erram a senha, e o segundo projeto não pode encontrar o estado que o primeiro deixou.
TURMAS = ('computador', 'celular')
# Nomes de todas as pessoas do seed. A senha é uma só para todas: o validador (R3) recusa senha que contenha palavra do
# nome, então o sorteio confere estes nomes. `test_nomes_do_seed_cobrem_as_pessoas_gravadas` garante que a lista está completa.
NOMES_DAS_PESSOAS = (
    'Plataforma Inventada', 'Administradora Alfa', 'Administrador Beta', 'Pessoa Delta',
    *(f'{papel} {turma}' for turma in TURMAS for papel in ('Usuaria Gama', 'Pessoa Troca', 'Pessoa Errada', 'Tecnico Gama')),
    'Curador Empresa Sintetico', 'Curador Fazenda Sintetico', 'Curador Vencido Sintetico', 'Curador Revogado Sintetico',
    'Tecnico Com Baixar Sintetico', 'Tecnico Sem Baixar Sintetico', 'Administrador Fazenda Sintetico',
    'Curador Arquivado Sintetico', 'Tecnico Com Categoria A3 Sintetico', 'Tecnico Sem Baixar A3 Sintetico',
)
TETO_DE_SORTEIOS = 100  # um sorteio recusado é raro (uma palavra de 4 letras em 24 caracteres); o teto evita laço sem fim


def _gerar_credencial():
    """Sorteia a credencial do seed até o validador aceitar contra todos os nomes do seed.

    Antes o sorteio era `secrets.token_urlsafe(18)` sem conferência: de vez em quando ele trazia uma palavra do nome
    (ex.: 'gama', de 'Usuaria Gama') e `definir_senha` recusava a pessoa, quebrando o seed. Agora o sorteio recusado é refeito.
    """
    for _ in range(TETO_DE_SORTEIOS):
        candidata = secrets.token_urlsafe(18)
        try:
            for nome in NOMES_DAS_PESSOAS:
                senha.validar_senha(candidata, SimpleNamespace(nome=nome))
        except ValidationError:
            continue
        return candidata
    raise CommandError('credencial_nao_gerada')


def _pessoa(nome, sequencia, credencial, administrador_plataforma=False):
    pessoa = Pessoa.objects.criar(nome, f'pessoa{sequencia}@exemplo.test', cpf_sintetico(sequencia))
    if administrador_plataforma:
        pessoa.administrador_plataforma = True
        pessoa.save(update_fields=['administrador_plataforma'])
    senha.definir_senha(pessoa, credencial)
    return pessoa


def _empresa(plataforma, nome, nome_administrador, sequencia, credencial):
    empresa, administrador, _ = cadastro.criar_empresa(
        plataforma, nome, nome_administrador, f'pessoa{sequencia}@exemplo.test', cpf_sintetico(sequencia)
    )
    senha.definir_senha(administrador, credencial)
    return empresa, administrador


def _turma(indice, credencial, administrador_a, administrador_b, empresa_a, empresa_b, fazendas_a):
    base = 10 + indice * 3
    usuaria = _pessoa(f'Usuaria Gama {TURMAS[indice]}', base, credencial)
    delegacao.conceder(administrador_a, usuaria, Cargo.objects.get(empresa=empresa_a, base='usuario'), fazendas_a[0])
    # A pessoa já existe: os dois convites ficam pendentes no Início dela (a empresa B e a fazenda A2).
    convite.convidar_por_cpf(
        administrador_b, usuaria.nome, usuaria.email, cpf_sintetico(base),
        Cargo.objects.get(empresa=empresa_b, base='usuario'), empresa_b,
    )
    convite.convidar_por_cpf(
        administrador_a, usuaria.nome, usuaria.email, cpf_sintetico(base),
        Cargo.objects.get(empresa=empresa_a, base='usuario'), fazendas_a[1],
    )
    troca = Pessoa.objects.criar(f'Pessoa Troca {TURMAS[indice]}', f'pessoa{base + 1}@exemplo.test', cpf_sintetico(base + 1))
    # Conta que só serve para errar a senha: a falha de login não pode bloquear as pessoas dos outros testes.
    _pessoa(f'Pessoa Errada {TURMAS[indice]}', base + 2, credencial)
    # Técnico da empresa A com concessão na A2 (não na A1: a A1 segue sem estudo e sem mudança para os outros testes). Sem
    # `gerenciar_tipo_estudo` nem `criar_estudo`, prova o acesso negado das telas novas por URL direta.
    tecnico = _pessoa(f'Tecnico Gama {TURMAS[indice]}', 40 + indice, credencial)
    delegacao.conceder(administrador_a, tecnico, Cargo.objects.get(empresa=empresa_a, base='tecnico', de_base=True), fazendas_a[1])
    return {
        'usuaria': {'cpf': cpf_sintetico(base)},
        'tecnico': {'cpf': cpf_sintetico(40 + indice)},
        'troca': {'cpf': cpf_sintetico(base + 1), 'senha_temporaria': senha.emitir_senha_temporaria(troca)},
        'errada': {'cpf': cpf_sintetico(base + 2)},
    }


def _envio_vencido(administrador, fazenda):
    """Envio sintético já vencido na fazenda A1: a tela de camadas mostra o aviso de expiração sem alteração posterior no banco."""
    conteudo = json.dumps({'type': 'FeatureCollection', 'features': [
        {'type': 'Feature', 'properties': {'valor': 1}, 'geometry': {'type': 'Point', 'coordinates': [-48.3, -10.7]}},
    ]}).encode()
    envio = criar_envio(administrador, fazenda, conteudo, nome_original='camada_vencida_sintetica.geojson',
                        nome_camada='Camada vencida sintética')
    EnvioCamada.objects.filter(pk=envio.pk).update(expira_em=timezone.now() - timedelta(minutes=1))
    return str(envio.publico_id)


def _documento_sintetico(empresa, fazenda, administrador, categoria, nome, **campos):
    """Documento sintético (016 T2.3, T7.1). Sem rede e sem objeto no adaptador: o `public_id` é inventado e não existe no
    provedor, e o nome, o hash e o tamanho são de mentira. Serve à listagem e aos selos; o download real fica para o envio
    feito pelo próprio spec (o adaptador em memória vive só no processo que o recebe). Nunca dado de cliente."""
    dado, _ = CategoriaDado.objects.get_or_create(empresa=empresa, nome='Dado sintético')
    base = {
        'empresa': empresa, 'fazenda': fazenda, 'categoria_documento': categoria, 'categoria_dado': dado, 'estado': 'ativo',
        'nome_exibicao': nome, 'extensao': 'pdf', 'mime': 'application/pdf', 'tamanho_bytes': TAMANHO_DOCUMENTO_SINTETICO,
        'sha256': '0' * 64, 'cloud_public_id': f'anexos/{uuid.uuid4()}', 'cloud_resource_type': 'image',
        'cloud_type': 'authenticated', 'cloud_format': 'pdf', 'criado_por': administrador,
    }
    return Documento.objects.create(**(base | campos))


def _estudo(empresa, fazenda):
    """Estudo sintético na fazenda A3: a tela de publicação mostra o formulário. A A1 fica sem estudo de propósito."""
    tema = Tema.objects.create(empresa=empresa, nome='Tema sintético')
    return Estudo.objects.create(empresa=empresa, fazenda=fazenda, tema=tema, nome='Estudo sintético')


TAMANHO_DOCUMENTO_SINTETICO = 1024
# Cota da A2 acima do uso (1 MiB contra 1 KiB) e da A3 abaixo (1 byte contra 2 KiB); a A1 fica sem linha (sem limite).
COTA_ACIMA_DO_USO = 1024 * 1024
COTA_ABAIXO_DO_USO = 1


def _revisao_em_analise(administrador, empresa, fazenda, estudo, vigente):
    """Segunda revisão do estudo, em análise (016 T7.1): convive com a vigente de `_divisao_da_a3` (uma de cada estado).
    `base` e `precedente` são a vigente, como `catalogo.revisao.abrir_em_analise` grava (R1, R7); sem isso a seed teria
    uma revisão em análise sem origem, que o produto nunca cria."""
    return RevisaoEstudo.objects.create(
        empresa=empresa, fazenda=fazenda, estudo=estudo, numero=2, estado='em_analise',
        base=vigente, precedente=vigente,
        criada_por=administrador, resumo_mudanca='Revisão em análise sintética', edicao=1,
    )


def _papeis_de_acesso(administrador_a, empresa_a, fazenda_a1, fazenda_a3, fazenda_arquivada, credencial):
    """Pessoas dos papéis da 016 T7.1, cada uma com a própria concessão (nenhuma compartilha conta com outro papel).

    Concessão vencida e revogada são gravadas como o produto grava (início e fim no passado; revogação com quem revogou),
    para o acesso negado por URL direta. Técnico sem `baixar_documento` usa cargo personalizado de base `tecnico` com as
    permissões do técnico de fábrica menos esse código (copiadas do cargo de fábrica, não listadas à mão).
    Curador com concessão só na fazenda arquivada: a concessão é gravada antes do arquivamento (depois dele `conceder`
    recusa, e o escopo arquivado nega tudo sem apagar a concessão, R11). Técnicos da A3 recebem a categoria de dado do
    seed, para o positivo com `baixar_documento` e o negativo sem ele."""
    agora = timezone.now()
    dado, _ = CategoriaDado.objects.get_or_create(empresa=empresa_a, nome='Dado sintético')
    # `de_base=True`: o cargo-base de fábrica, não o personalizado de mesma base criado logo abaixo.
    curador = Cargo.objects.get(empresa=empresa_a, base='curador', de_base=True)
    tecnico = Cargo.objects.get(empresa=empresa_a, base='tecnico', de_base=True)
    cargo_administrador = Cargo.objects.get(empresa=empresa_a, base='administrador', de_base=True)
    sem_baixar = Cargo.objects.create(empresa=empresa_a, nome='Técnico sem baixar sintético', base='tecnico')
    # As permissões do técnico de fábrica menos `baixar_documento`: sem `ver`, a fazenda nem aparece na lista.
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=sem_baixar, permissao=permissao.permissao)
        for permissao in CargoPermissao.objects.filter(cargo=tecnico).exclude(permissao_id='baixar_documento')
    )
    papeis = {}
    concessoes = {}

    def papel(chave, sequencia, nome, cargo, escopo, categorias=(), **periodo):
        pessoa = _pessoa(nome, sequencia, credencial)
        concessoes[chave] = delegacao.conceder(administrador_a, pessoa, cargo, escopo, categorias=categorias, **periodo)
        papeis[chave] = {'cpf': cpf_sintetico(sequencia)}

    papel('curador_empresa', 4, 'Curador Empresa Sintetico', curador, empresa_a)
    papel('curador_fazenda', 6, 'Curador Fazenda Sintetico', curador, fazenda_a1)
    papel('curador_vencido', 7, 'Curador Vencido Sintetico', curador, fazenda_a1,
          inicio=agora - timedelta(days=2), fim=agora - timedelta(days=1))
    papel('curador_revogado', 8, 'Curador Revogado Sintetico', curador, fazenda_a1)
    delegacao.revogar_concessao(administrador_a, concessoes['curador_revogado'])
    papel('tecnico_com_baixar', 9, 'Tecnico Com Baixar Sintetico', tecnico, fazenda_a1)
    papel('tecnico_sem_baixar', 16, 'Tecnico Sem Baixar Sintetico', sem_baixar, fazenda_a1)
    papel('administrador_fazenda', 17, 'Administrador Fazenda Sintetico', cargo_administrador, fazenda_a1)
    papel('curador_arquivado', 18, 'Curador Arquivado Sintetico', curador, fazenda_arquivada)
    cadastro.arquivar(administrador_a, fazenda_arquivada)
    papel('tecnico_com_categoria_a3', 19, 'Tecnico Com Categoria A3 Sintetico', tecnico, fazenda_a3, categorias=(dado,))
    papel('tecnico_sem_baixar_a3', 20, 'Tecnico Sem Baixar A3 Sintetico', sem_baixar, fazenda_a3, categorias=(dado,))
    return papeis


def _cotas(administrador_a, empresa_a, fazendas_a):
    """Uma fazenda sem cota (A1, sem linha: "Sem limite"), uma com cota acima do uso (A2) e uma abaixo do uso (A3)."""
    _, acima, abaixo = fazendas_a
    CotaArmazenamento.objects.create(fazenda=acima, empresa=empresa_a, cota_bytes=COTA_ACIMA_DO_USO, ajustado_por=administrador_a)
    CotaArmazenamento.objects.create(fazenda=abaixo, empresa=empresa_a, cota_bytes=COTA_ABAIXO_DO_USO, ajustado_por=administrador_a)


# Divisão sintética da A3 (008 R7): dois nós adjacentes. As coordenadas ficam aqui e são exportadas em `dados.json`, para o
# Playwright montar o GeoJSON sem número solto no spec. Os anéis são WGS 84 (SRID 4674 é o do banco, mesma origem).
NOS_DA_A3 = (
    ('Talhão A3-1', ((-48.31, -10.71), (-48.30, -10.71), (-48.30, -10.70), (-48.31, -10.70), (-48.31, -10.71))),
    ('Talhão A3-2', ((-48.30, -10.71), (-48.29, -10.71), (-48.29, -10.70), (-48.30, -10.70), (-48.30, -10.71))),
)
# Feição que cruza os dois nós (maior parte no nó 1: sugestão pela maior área) e feição fora de todo nó.
FEICAO_QUE_CRUZA = ((-48.3075, -10.7050), (-48.2975, -10.7050), (-48.2975, -10.6950), (-48.3075, -10.6950), (-48.3075, -10.7050))
FEICAO_FORA_DE_NOS = ((-48.50, -10.90), (-48.49, -10.90), (-48.49, -10.89), (-48.50, -10.89), (-48.50, -10.90))
# Feição em empate: metade sobre cada nó, mesma área (R7: sem sugestão, a pessoa escolhe).
# Ponto dentro do nó 1 (vai ao nó que o contém, sem lista) e linha que cruza os dois nós (maior comprimento: nó 1).
PONTO_NO_1 = (-48.305, -10.705)
LINHA_QUE_CRUZA = ((-48.3075, -10.705), (-48.2975, -10.705))
FEICAO_EM_EMPATE = ((-48.305, -10.705), (-48.295, -10.705), (-48.295, -10.695), (-48.305, -10.695), (-48.305, -10.705))


def _divisao_da_a3(administrador, empresa, fazenda, estudo):
    """Divisão da A3: camada com `coluna_no` (marca a divisão, D119), uma versão e as feições dos dois nós. Nó criado por
    `cadastro`; a feição de cada nó leva o nó (`sub_area`), e a divisão é a união deles (`contornos_da_divisao`)."""
    nos = []
    for nome, anel in NOS_DA_A3:
        no = cadastro.criar_sub_area(administrador, fazenda, nome)
        nos.append((no, GEOSGeometry('POLYGON((%s))' % ', '.join(f'{x} {y}' for x, y in anel), srid=4674)))
    camada = Camada.objects.create(estudo=estudo, empresa=empresa, fazenda=fazenda, nome='Divisão sintética')
    versao = VersaoCamada.objects.create(camada=camada, empresa=empresa, fazenda=fazenda, numero=1,
                                         sistema_original='WGS 84', origem='Divisão sintética', enviada_por=administrador)
    # Spec 015, R19: revisão nasce em análise, recebe o item e só então vira vigente; a marca de divisão vai só no item
    # (Fase 2, T2.5: `Camada.coluna_no` deixa de ser gravado; leitores usam o item da revisão).
    revisao = RevisaoEstudo.objects.create(
        empresa=empresa, fazenda=fazenda, estudo=estudo, numero=1, estado='em_analise',
        criada_por=administrador, resumo_mudanca='Revisão inicial sintética', edicao=1,
    )
    ItemRevisao.objects.create(
        revisao=revisao, camada=camada, versao=versao, estudo=estudo, empresa=empresa, fazenda=fazenda,
        coluna_no='no', limite=False,
    )
    RevisaoEstudo.objects.filter(pk=revisao.pk).update(
        estado='vigente', decidida_por=administrador, decidida_em=timezone.now(),
        justificativa='Carga sintética para o ambiente de teste',
    )
    VersaoCamada.objects.filter(pk=versao.pk).update(revisao_de_entrada=revisao, estudo=estudo)
    for no, geometria in nos:
        Feicao.objects.create(versao=versao, empresa=empresa, fazenda=fazenda, sub_area=no, geometria=geometria, valores={'no': no.nome})
    return [no.pk for no, _ in nos]


def popular():
    """Devolve o dicionário que os testes de navegador leem.

    Recusa quando `PHATI_AMBIENTE` não é `local`, `homologacao` ou `teste` (ausente vale `producao`): ele cria logins com
    CPF conhecido, e a checagem do nome da empresa sozinha não distingue um banco descartável de um real (achado do Qodo,
    PR #22). Um conceito de ambiente só (004 R21). Segunda trava, por conteúdo (achado do Qodo, PR #35): só semeia banco
    sem pessoa nem empresa, porque um banco real rotulado `homologacao` por engano sempre tem dado. Levanta
    `CommandError` se já foi populado.
    """
    if os.environ.get('PHATI_AMBIENTE', 'producao') not in settings.AMBIENTES_DE_TESTE:
        raise CommandError('so_em_ambiente_de_teste')
    if Empresa.objects.filter(nome=NOME_EMPRESA_A).exists():
        raise CommandError('ja_populado')
    if Pessoa.objects.exists() or Empresa.objects.exists():
        raise CommandError('banco_nao_vazio')
    credencial = _gerar_credencial()
    with transaction.atomic():
        plataforma = _pessoa('Plataforma Inventada', 1, credencial, administrador_plataforma=True)
        empresa_a, administrador_a = _empresa(plataforma, NOME_EMPRESA_A, 'Administradora Alfa', 2, credencial)
        empresa_b, administrador_b = _empresa(plataforma, 'Empresa Inventada B', 'Administrador Beta', 3, credencial)
        fazendas_a = [cadastro.criar_fazenda(administrador_a, empresa_a, f'Fazenda Inventada A{n}') for n in (1, 2, 3)]
        fazenda_b = cadastro.criar_fazenda(administrador_b, empresa_b, 'Fazenda Inventada B1')
        # 016 T7.1: fazenda da empresa A que é arquivada depois de dar acesso a um Curador (`_papeis_de_acesso`). Arquivada,
        # fica fora das listas padrão (`fazendas_autorizadas` com `arquivadas=False`), então as contagens das outras specs não mudam.
        fazenda_arquivada = cadastro.criar_fazenda(administrador_a, empresa_a, 'Fazenda Inventada A4 arquivada')
        envio_vencido = _envio_vencido(administrador_a, fazendas_a[0])
        # 016 T2.3 e T7.1: uma categoria e um documento de cada estado, sem rede e sem objeto no adaptador (ver `_documento_sintetico`).
        categoria = CategoriaDocumento.objects.create(empresa=empresa_a, nome='Categoria sintética', validade_usual_dias=30)
        documento_a2 = _documento_sintetico(empresa_a, fazendas_a[1], administrador_a, categoria, 'Documento sintético')
        documentos_a1 = {
            'ativo_a1': _documento_sintetico(empresa_a, fazendas_a[0], administrador_a, categoria, 'Documento ativo sintético'),
            'arquivado_a1': _documento_sintetico(
                empresa_a, fazendas_a[0], administrador_a, categoria, 'Documento arquivado sintético',
                estado='arquivado', arquivado_por=administrador_a, arquivado_em=timezone.now(),
            ),
            'vencido_a1': _documento_sintetico(
                empresa_a, fazendas_a[0], administrador_a, categoria, 'Documento vencido sintético',
                validade_em=timezone.now().date() - timedelta(days=30),
            ),
        }
        estudo_a3 = _estudo(empresa_a, fazendas_a[2])  # estudo na A3 para a publicação (008 T4.2); a A1 segue sem estudo (estado vazio)
        nos_a3 = _divisao_da_a3(administrador_a, empresa_a, fazendas_a[2], estudo_a3)
        revisao_vigente = RevisaoEstudo.objects.get(estudo=estudo_a3, estado='vigente')
        revisao_em_analise = _revisao_em_analise(administrador_a, empresa_a, fazendas_a[2], estudo_a3, revisao_vigente)
        documentos_a3 = {
            'em_analise_a3': _documento_sintetico(
                empresa_a, fazendas_a[2], administrador_a, categoria, 'Anexo da revisão em análise',
                estudo=estudo_a3, revisao=revisao_em_analise,
            ),
            'vigente_a3': _documento_sintetico(
                empresa_a, fazendas_a[2], administrador_a, categoria, 'Anexo da revisão vigente',
                estudo=estudo_a3, revisao=revisao_vigente,
            ),
        }
        _cotas(administrador_a, empresa_a, fazendas_a)
        papeis = _papeis_de_acesso(administrador_a, empresa_a, fazendas_a[0], fazendas_a[2], fazenda_arquivada, credencial)
        instalar_referencia(fazendas_a[1])  # pacote de referência só na A2: as fazendas A1 e A3 seguem sem pacote (testes do mapa da 004 e da 004b)
        raiz = cadastro.criar_sub_area(administrador_a, fazendas_a[0], 'Talhao 1')
        filha = cadastro.criar_sub_area(administrador_a, fazendas_a[0], 'Gleba 1', raiz)
        cadastro.criar_sub_area(administrador_a, fazendas_a[0], 'Lote 1', filha)
        _pessoa('Pessoa Delta', 5, credencial)  # sem nenhum acesso nem convite
        turmas = {
            nome: _turma(i, credencial, administrador_a, administrador_b, empresa_a, empresa_b, fazendas_a)
            for i, nome in enumerate(TURMAS)
        }
    return {
        'senha': credencial,
        'plataforma': {'cpf': cpf_sintetico(1)},
        'administradora_a': {'cpf': cpf_sintetico(2)},
        'administrador_b': {'cpf': cpf_sintetico(3)},
        'turmas': turmas,
        'sem_acesso': {'cpf': cpf_sintetico(5)},
        'inexistente': {'cpf': cpf_sintetico(99)},  # CPF válido que ninguém tem: falha de login sem bloquear pessoa real
        'documentos': {  # 016 T2.3 e T7.1: `ativo_a2` é o de sempre; os demais cobrem cada estado e cada revisão
            'ativo_a2': str(documento_a2.publico_id),
            **{chave: str(documento.publico_id) for chave, documento in {**documentos_a1, **documentos_a3}.items()},
        },
        'papeis': papeis,  # 016 T7.1: uma pessoa por papel, com o CPF de cada uma (a senha é a mesma da execução)
        'cotas': {'sem_limite': fazendas_a[0].pk, 'acima_do_uso': fazendas_a[1].pk, 'abaixo_do_uso': fazendas_a[2].pk},
        'empresa_a': empresa_a.pk,
        'empresa_b': empresa_b.pk,
        'fazendas_a': [fazenda.pk for fazenda in fazendas_a],
        'fazenda_b': fazenda_b.pk,
        'fazenda_arquivada': fazenda_arquivada.pk,  # 016 T7.1: Curador `curador_arquivado` só tem concessão nela (arquivada)
        'estudos': {'a3': estudo_a3.pk},  # 016 T7.1: janela do estudo da A3 (seção Anexos do estudo)
        'camadas': {
            'envio_vencido': envio_vencido,  # tela de camadas (008 T4.2): aviso de envio expirado sem mexer no banco depois
            'nos_a3': nos_a3,
            'cruza': [list(p) for p in FEICAO_QUE_CRUZA],
            'fora': [list(p) for p in FEICAO_FORA_DE_NOS],
            'empate': [list(p) for p in FEICAO_EM_EMPATE],
            'ponto': list(PONTO_NO_1),
            'linha': [list(p) for p in LINHA_QUE_CRUZA],
        },
    }


class Command(BaseCommand):
    help = 'Popula o ambiente de teste de navegador com dado inventado. Nunca use em ambiente real.'

    def handle(self, *args, **opcoes):
        self.stdout.write(json.dumps(popular(), indent=2))
