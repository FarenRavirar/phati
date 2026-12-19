"""Modelo do acervo: tipos de estudo 01 a 06 e as camadas que cada um prevê (spec 014, R4).

Dado versionado, só conteúdo técnico e legal genérico (nome do tipo, sigla, geometria, obrigatoriedade). A ordem da
lista é a ordem da especificação do acervo: `ordem_cadastro` é a posição, e `ordem_desenho` começa igual.
O tipo 07 (Gestão Agrícola) fica para a frente H (safra) e não entra aqui.

`carregar_modelo_acervo` cria a carga na empresa e é idempotente. A migração `catalogo/0004_modelo_acervo` tem uma cópia
congelada destes dados (não importa este módulo): depois da migração, a empresa é dona da própria cópia editável.
"""

from django.db import DEFAULT_DB_ALIAS, connections, transaction

from catalogo.models import CamadaEsperada, Tema
from permissao.categorias_dado import CHAVE_CATEGORIA_PESSOAL

# (sigla, nome, descrição curta, geometrias, obrigatoriedade). Siglas sem valor na especificação são derivadas (ver relatório).
TIPOS = (
    ('Cadastro Documental e Fundiário',
     'Limites da propriedade, divisões por matrícula e certificações fundiárias.', (
        ('APR', 'Perímetro Total', 'Limite integral da propriedade; referência de conferência.', ('poligono',), 'obrigatoria'),
        ('GP', 'Divisão de Grupos', 'Recortes internos de gestão, com matrículas vinculadas.', ('poligono',), 'opcional'),
        ('MAT', 'Divisão de Matrículas', 'Geometrias individualizadas por matrícula.', ('poligono',), 'obrigatoria'),
        ('SIGEF', 'Certificações SIGEF', 'Poligonais oficiais certificadas, com código e situação.', ('poligono',), 'quando_aplicavel'),
        ('SNCI', 'Certificações SNCI', 'Geometrias e dados do sistema anterior, quando existentes.', ('poligono',), 'quando_aplicavel'),
    )),
    ('Uso e Ocupação do Solo',
     'Áreas de preservação, reserva legal, vegetação, autorização florestal e áreas úteis.', (
        ('SERV', 'Servidão administrativa', 'Área sujeita a restrição por infraestrutura de utilidade pública.', ('poligono',), 'opcional'),
        ('HID', 'Hidrografia', 'Corpos hídricos, sem buffer.', ('poligono',), 'quando_aplicavel'),
        ('APP', 'Área de Preservação Permanente', 'Áreas classificadas como APP, de todos os tipos.', ('poligono',), 'quando_aplicavel'),
        ('ARLR', 'Área de Reserva Legal Regular', 'Reserva Legal conforme os percentuais do bioma e da localização.', ('poligono',), 'quando_aplicavel'),
        ('ARLS', 'Área de Reserva Legal Suplementar', 'Reserva Legal adicional por abertura após o marco temporal de 22/07/2008.', ('poligono',), 'quando_aplicavel'),
        ('ARLC', 'Área de Reserva Legal Averbada', 'Reserva Legal destinada à compensação de obrigação ambiental.', ('poligono',), 'opcional'),
        ('AVR', 'Área de Vegetação Remanescente', 'Vegetação nativa com potencial de incorporação à área útil, condicionada à viabilidade ambiental.', ('poligono',), 'quando_aplicavel'),
        ('AEF', 'Autorização de Exploração Florestal', 'Poligonal integral da autorização, aberta ou não.', ('poligono',), 'quando_aplicavel'),
        ('AEF Aberta', 'Autorização de Exploração Florestal Aberta', 'Parcela autorizada já aberta, que pode integrar talhões.', ('poligono',), 'quando_aplicavel'),
        ('ARD', 'Área Requerida para Desmatamento', 'Saldo autorizado em AEF ainda fechada, com vegetação nativa.', ('poligono',), 'quando_aplicavel'),
        ('AUA Consolidada', 'Área de Uso Alternativo Consolidada', 'Área útil com ocupação anterior ao marco temporal de 22/07/2008.', ('poligono',), 'obrigatoria'),
        ('AUA Antropizada', 'Área de Uso Alternativo Antropizada', 'Área útil antropizada após o marco temporal.', ('poligono',), 'obrigatoria'),
        ('TALH', 'Talhonamento', 'Áreas individualizadas de produção agrícola ou florestal.', ('poligono',), 'quando_aplicavel'),
        ('AUA', 'Demais Áreas de Uso Alternativo', 'Acessos, sede, aceiros, pátios e demais usos úteis não talhonados.', ('poligono',), 'quando_aplicavel'),
    )),
    ('Infraestrutura',
     'Estrutura de campo, pontos de apoio, acessos e áreas de cascalho e de descarte.', (
        ('SEDE', 'Localização da Sede', 'Estrutura administrativa principal.', ('ponto',), 'quando_aplicavel'),
        ('APOI', 'Pontos de Apoio', 'Instalações secundárias de campo.', ('ponto',), 'quando_aplicavel'),
        ('TORR', 'Torres de Radiocomunicação', 'Infraestrutura de comunicação.', ('ponto',), 'quando_aplicavel'),
        ('PLUV', 'Pluviômetros', 'Monitoramento pluviométrico.', ('ponto',), 'quando_aplicavel'),
        ('CASC', 'Cascalheiras Autorizadas', 'Limite autorizado; vincula o documento de autorização.', ('poligono',), 'quando_aplicavel'),
        ('CALC', 'Disposição de Calcário e Manobra', 'Locais de descarga e manobra de veículos.', ('ponto',), 'quando_aplicavel'),
        ('EROS', 'Ocorrências de Erosão', 'Registro de processos erosivos.', ('ponto',), 'quando_aplicavel'),
        ('PEDR', 'Disposição de Pedras', 'Locais de concentração das pedras retiradas dos talhões.', ('ponto',), 'quando_aplicavel'),
        ('ESTR', 'Rede de Estradas e Acessos Internos', 'Representação da rede viária interna.', ('linha',), 'quando_aplicavel'),
    )),
    ('Caracterização Topográfica',
     'Relevo e drenagem superficial, para planejamento operacional e prevenção de erosão.', (
        ('CURV', 'Curvas de nível', 'Pontos de mesma altitude, com equidistância vertical definida.', ('linha',), 'quando_aplicavel'),
        ('HIPS', 'Hipsometria', 'Distribuição espacial das classes de altitude do terreno.', ('raster', 'poligono'), 'quando_aplicavel'),
        ('DECL', 'Declividade', 'Distribuição espacial das classes de inclinação do terreno.', ('raster', 'poligono'), 'quando_aplicavel'),
        ('MDE', 'Modelo Digital de Elevação', 'Representação matricial das elevações do terreno.', ('raster',), 'quando_aplicavel'),
        ('ESCO', 'Escoamento superficial', 'Caminhos preferenciais de escoamento e áreas de concentração do fluxo.', ('linha', 'raster'), 'quando_aplicavel'),
    )),
    ('Estudos Geoestatísticos',
     'Distribuição espacial do percentual de argila, com amostras, interpolação e resultado vetorizado.', (
        ('PAMO', 'Pontos de coleta de amostras', 'Localização das amostras, com identificação e teor de argila.', ('ponto',), 'quando_aplicavel'),
        ('KRIG', 'Superfície interpolada por krigagem', 'Raster resultante da interpolação dos pontos.', ('raster',), 'quando_aplicavel'),
        ('ARGI', 'Distribuição espacial do percentual de argila', 'Resultado final vetorizado por classe de percentual.', ('poligono',), 'quando_aplicavel'),
    )),
    ('Prevenção e Combate a Incêndios',
     'Zoneamento de risco e pontos de apoio para prevenção, monitoramento e combate a incêndios florestais.', (
        ('ZRIN', 'Zoneamento de risco de incêndios', 'Classes de risco, conforme o produto do estudo.', ('poligono', 'raster'), 'quando_aplicavel'),
        ('CAGU', 'Captação de água para combate a incêndios', 'Pontos de abastecimento dos equipamentos de combate.', ('ponto',), 'quando_aplicavel'),
        ('SFVI', 'Localização das sedes de fazendas vizinhas', 'Sedes das propriedades vizinhas.', ('ponto',), 'quando_aplicavel'),
    )),
)


def carregar_modelo_acervo(empresa):
    """Cria os tipos e as camadas esperadas da empresa. Idempotente: tipo ativo com o mesmo nome (sem caixa) e camada
    ativa com a mesma sigla no tipo não se duplicam. Chamar dentro da transação de quem cria a empresa; a RLS do
    papel `app` vale para a gravação, como em `criar_cargos_base`."""
    for nome, descricao, camadas in TIPOS:
        tema, _ = Tema.objects.get_or_create(
            empresa=empresa, nome__iexact=nome, arquivada_em__isnull=True,
            defaults={'nome': nome, 'descricao': descricao},
        )
        for posicao, (sigla, nome_camada, descricao_camada, geometrias, obrigatoriedade) in enumerate(camadas, start=1):
            CamadaEsperada.objects.get_or_create(
                tema=tema, sigla__iexact=sigla, arquivada_em__isnull=True,
                defaults={
                    'empresa': empresa, 'sigla': sigla, 'nome': nome_camada, 'descricao': descricao_camada,
                    'geometrias': list(geometrias), 'obrigatoriedade': obrigatoriedade,
                    'ordem_cadastro': posicao, 'ordem_desenho': posicao,
                },
            )


# Spec 017, fase 1 (R3, R4; E8 do Rev06): esquema inicial da camada MAT (Divisão de Matrículas). Só o nome, o rótulo, o
# tipo, a unidade e o domínio de escolha; obrigatoriedade fica na camada (APR e MAT já são obrigatórias na carga acima).
# Titularidade é restrita (R33): a marca vai em `MarcaAtributo`, não na versão (C3).
ATRIBUTOS_MAT = (
    ('id_interno', 'ID interno permanente', 'texto', '', None),
    ('numero_matricula', 'Número da matrícula', 'texto', '', None),
    ('cartorio', 'Cartório', 'texto', '', None),
    ('cns', 'CNS', 'texto', '', None),
    ('municipio', 'Município', 'texto', '', None),
    ('uf', 'UF', 'texto', '', None),
    ('titularidade', 'Titularidade', 'texto', '', None),
    ('area_registral', 'Área registral', 'numero', 'ha', None),
    ('area_espacial', 'Área espacial', 'numero', 'ha', None),
    ('situacao_registral', 'Situação registral', 'texto', '', None),
    ('sistema', 'Sistema de certificação', 'escolha', '', ['SIGEF', 'SNCI']),
    ('codigo_parcela', 'Código da parcela', 'texto', '', None),
    ('area_certificada', 'Área certificada', 'numero', 'ha', None),
    ('situacao_certificacao', 'Situação da certificação', 'texto', '', None),
    ('data_consulta', 'Data da consulta', 'data', '', None),
    ('fonte', 'Fonte', 'texto', '', None),
    ('origem', 'Origem', 'texto', '', None),
    ('revisao_geometria', 'Revisão da geometria', 'texto', '', None),
    ('matricula_antecessora', 'Matrícula antecessora', 'texto', '', None),
    ('matricula_sucessora', 'Matrícula sucessora', 'texto', '', None),
    ('observacoes', 'Observações', 'texto', '', None),
)
SIGLA_MAT = 'MAT'
NOME_ATRIBUTO_RESTRITO_MAT = 'titularidade'


def carregar_esquema_rev06(empresa):
    """Cria o esquema inicial da MAT e a restrição de titularidade. Idempotente: camada com esquema fica como está.
    Chamar depois de `carregar_padroes_pessoais` (a categoria `pessoal` nasce ali). Grava com a identidade da empresa
    (`fixar_contexto`), como a carga de padrões."""
    # Import local: esquema.py importa o modelo, e este módulo é importado pelo cadastro antes das outras cargas.
    from catalogo.esquema import criar_esquema, esquema_atual
    from catalogo.models import MarcaAtributo
    from permissao.contexto import fixar_contexto, ler_contexto, restaurar_contexto
    from permissao.models import CategoriaDado

    mat = CamadaEsperada.objects.filter(empresa=empresa, sigla__iexact=SIGLA_MAT, arquivada_em__isnull=True).first()
    if mat is None or esquema_atual(mat) is not None:
        return
    criar_esquema(empresa, mat, [
        {'nome': nome, 'rotulo': rotulo, 'tipo': tipo, 'unidade': unidade, 'dominio': dominio, 'ordem': posicao}
        for posicao, (nome, rotulo, tipo, unidade, dominio) in enumerate(ATRIBUTOS_MAT, start=1)
    ])
    with transaction.atomic(), connections[DEFAULT_DB_ALIAS].cursor() as consulta:
        anteriores = ler_contexto(consulta)
        fixar_contexto(consulta, '', str(empresa.pk), '', '')
        pessoal = CategoriaDado.objects.get(empresa=empresa, chave=CHAVE_CATEGORIA_PESSOAL)
        MarcaAtributo.objects.get_or_create(
            empresa=empresa, camada_esperada=mat, nome=NOME_ATRIBUTO_RESTRITO_MAT,
            defaults={'categoria_dado': pessoal, 'rotulo_do_mapa': False, 'definida_por_id': None},
        )
        restaurar_contexto(consulta, anteriores)


# Spec 017, fase 3 (R20): esquema v1 da AEF. Validade e emissão são data; condicionantes, texto. O vínculo com documento
# não é atributo: é `VinculoDocumentoFeicao` (R21). Validade ausente é não informado (R22), nunca zero: sem padrão.
ATRIBUTOS_AEF = (
    ('processo', 'Processo', 'texto', '', None),
    ('orgao_emissor', 'Órgão emissor', 'texto', '', None),
    ('data_emissao', 'Data de emissão', 'data', '', None),
    ('validade', 'Validade', 'data', '', None),
    ('condicionantes', 'Condicionantes', 'texto', '', None),
)
SIGLA_AEF = 'AEF'


def carregar_esquema_aef(empresa):
    """Cria o esquema v1 de cada camada AEF ativa da empresa. Idempotente: camada com esquema fica como está. Sem camada
    AEF, não faz nada. Mesma forma de `carregar_esquema_rev06`, sem a marca (a AEF não tem atributo restrito)."""
    # Import local: esquema.py importa o modelo, e este módulo é importado pelo cadastro antes das outras cargas.
    from catalogo.esquema import criar_esquema, esquema_atual

    for aef in CamadaEsperada.objects.filter(empresa=empresa, sigla__iexact=SIGLA_AEF, arquivada_em__isnull=True):
        if esquema_atual(aef) is None:
            criar_esquema(empresa, aef, [
                {'nome': nome, 'rotulo': rotulo, 'tipo': tipo, 'unidade': unidade, 'dominio': dominio, 'ordem': posicao}
                for posicao, (nome, rotulo, tipo, unidade, dominio) in enumerate(ATRIBUTOS_AEF, start=1)
            ])
