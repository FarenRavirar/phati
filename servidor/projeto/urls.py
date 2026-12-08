from django.contrib import admin
from django.urls import include, path

from projeto import auditoria_paginas, busca, camadas_paginas, cargos_paginas, categorias_dado_paginas, documentos_paginas, empresas, estudos_paginas, fazenda, inicio, mapa, monitor_google, paginas, paginas_acesso, pessoas_paginas, revisoes_paginas, saude, sino, termos, territorio_paginas, tipos_estudo_paginas
from projeto.api import api

_EMPRESA = 'empresa/<int:empresa_id>/'
_FAZENDA = _EMPRESA + 'fazenda/<int:fazenda_id>/'
_SUB_AREA = _FAZENDA + 'sub-area/<int:sub_area_id>/'
# Telas de gestão do território (003 R9 a R11): renomear, arquivar e desarquivar repetem o molde nos três níveis.
TERRITORIO = [
    path(_FAZENDA + 'camadas.geojson', mapa.camadas, name='mapa_camadas'),
    path(_SUB_AREA, fazenda.sub_area, name='sub_area'),
    path(_EMPRESA + 'niveis', territorio_paginas.niveis_da_empresa, name='empresa_niveis'),
    path(_EMPRESA + 'fazenda/nova', territorio_paginas.fazenda_nova, name='fazenda_nova'),
    path(_FAZENDA + 'sub-area/nova', territorio_paginas.sub_area_nova, name='sub_area_nova'),
    *(
        path(base + final, visao, name=f'{nome}_{final}')
        for nome, base in (('empresa', _EMPRESA), ('fazenda', _FAZENDA), ('sub_area', _SUB_AREA))
        for final, visao in (('editar', territorio_paginas.renomear), ('arquivar', territorio_paginas.arquivar), ('desarquivar', territorio_paginas.desarquivar))
    ),
]

# Telas de pessoas (003 R13 a R16): tudo sob a empresa, a mesma regra de escopo na URL (D063).
PESSOAS = [
    path(_EMPRESA + 'pessoas/', pessoas_paginas.pessoas, name='pessoas'),
    path(_EMPRESA + 'pessoas/convidar', pessoas_paginas.convidar, name='pessoas_convidar'),
    path(_EMPRESA + 'pessoas/convidar/sub-area/', pessoas_paginas.convidar_sub_area, name='convidar_sub_area'),
    path(_EMPRESA + 'pessoas/convidar/sub-area/<int:fazenda_id>/', pessoas_paginas.convidar_sub_area, name='convidar_sub_area_fazenda'),
    path(_EMPRESA + 'pessoas/convites', pessoas_paginas.convites_enviados, name='pessoas_convites'),
    path(_EMPRESA + 'pessoas/convites/<int:convite_id>/cancelar', pessoas_paginas.cancelar_convite, name='convite_cancelar'),
    path(_EMPRESA + 'pessoas/convites/<int:convite_id>/reenviar', pessoas_paginas.reenviar_convite, name='convite_reenviar'),
    path(_EMPRESA + 'pessoa/<int:pessoa_id>/revogar/<int:concessao_id>', pessoas_paginas.revogar, name='pessoa_revogar'),
    path(_EMPRESA + 'pessoa/<int:pessoa_id>/redefinir-senha', pessoas_paginas.redefinir_senha, name='pessoa_redefinir_senha'),
    path(_EMPRESA + 'titularidade', pessoas_paginas.titularidade, name='titularidade'),
    path(_EMPRESA + 'pessoa/<int:pessoa_id>/conceder', pessoas_paginas.conceder, name='pessoa_conceder'),
]

# Telas de camadas (008 T4.1): envio, prévia e publicação, só para quem publica na fazenda (`publicar_camada`).
CAMADAS = [
    path(_FAZENDA + 'camadas/novo', camadas_paginas.envio, name='camadas_novo'),
    path(_FAZENDA + 'camadas/envio/<uuid:envio_id>', camadas_paginas.previa, name='camadas_previa'),
    path(_FAZENDA + 'camadas/envio/<uuid:envio_id>/publicar', camadas_paginas.confirmacao, name='camadas_confirmacao'),
]

# Telas de cargos (003 R18): da empresa, não da fazenda.
CARGOS = [
    path(_EMPRESA + 'cargos/', cargos_paginas.cargos, name='cargos'),
    path(_EMPRESA + 'cargos/novo', cargos_paginas.cargo_novo, name='cargo_novo'),
    path(_EMPRESA + 'cargos/<int:cargo_id>/editar', cargos_paginas.cargo_editar, name='cargo_editar'),
]

# Tipos de estudo e camadas esperadas (014 R1, R2, R9, T3.1): da empresa, no molde de Cargos.
_TIPOS = _EMPRESA + 'tipos-de-estudo/'
_TIPO = _TIPOS + '<int:tema_id>/'
_CAMADA_ESPERADA = _TIPO + 'camadas/<int:camada_esperada_id>/'
TIPOS_DE_ESTUDO = [
    path(_TIPOS, tipos_estudo_paginas.tipos_de_estudo, name='tipos_de_estudo'),
    path(_TIPOS + 'novo', tipos_estudo_paginas.tipo_estudo_novo, name='tipo_estudo_novo'),
    path(_TIPO, tipos_estudo_paginas.tipo_estudo, name='tipo_estudo'),
    path(_TIPO + 'editar', tipos_estudo_paginas.tipo_estudo_editar, name='tipo_estudo_editar'),
    path(_TIPO + 'arquivar', tipos_estudo_paginas.tipo_estudo_arquivar, name='tipo_estudo_arquivar'),
    path(_TIPO + 'desarquivar', tipos_estudo_paginas.tipo_estudo_desarquivar, name='tipo_estudo_desarquivar'),
    path(_TIPO + 'camadas/nova', tipos_estudo_paginas.camada_esperada_nova, name='camada_esperada_nova'),
    path(_CAMADA_ESPERADA + 'editar', tipos_estudo_paginas.camada_esperada_editar, name='camada_esperada_editar'),
    path(_CAMADA_ESPERADA + 'arquivar', tipos_estudo_paginas.camada_esperada_arquivar, name='camada_esperada_arquivar'),
    path(_CAMADA_ESPERADA + 'desarquivar', tipos_estudo_paginas.camada_esperada_desarquivar, name='camada_esperada_desarquivar'),
]

# Estudos da fazenda (014 R5, R6, R10, T3.2 e T3.3): a janela lê com `ver`; criar, arquivar e restaurar pedem `criar_estudo`.
_ESTUDOS = _FAZENDA + 'estudo/'
ESTUDOS = [
    path(_ESTUDOS + 'novo', estudos_paginas.estudo_novo, name='estudo_novo'),
    path(_ESTUDOS + '<int:estudo_id>', estudos_paginas.estudo, name='estudo'),
    path(_ESTUDOS + '<int:estudo_id>/exportar.geojson', territorio_paginas.estudo_exportar, name='estudo_exportar'),
    path(_ESTUDOS + '<int:estudo_id>/editar', estudos_paginas.estudo_editar, name='estudo_editar'),
    path(_ESTUDOS + '<int:estudo_id>/arquivar', estudos_paginas.estudo_arquivar, name='estudo_arquivar'),
    path(_ESTUDOS + '<int:estudo_id>/desarquivar', estudos_paginas.estudo_desarquivar, name='estudo_desarquivar'),
    # Histórico e revisão do estudo (spec 015, R11, R23, R25, T5.1).
    path(_ESTUDOS + '<int:estudo_id>/historico', revisoes_paginas.historico, name='estudo_historico'),
    path(_ESTUDOS + '<int:estudo_id>/revisoes/<int:numero>', revisoes_paginas.revisao, name='estudo_revisao'),
    path(_ESTUDOS + '<int:estudo_id>/revisoes/<int:numero>/tornar-vigente', revisoes_paginas.tornar_vigente_pagina, name='estudo_revisao_tornar'),
    path(_ESTUDOS + '<int:estudo_id>/revisoes/<int:numero>/recusar', revisoes_paginas.recusar_pagina, name='estudo_revisao_recusar'),
    path(_ESTUDOS + '<int:estudo_id>/revisoes/<int:numero>/conferir', revisoes_paginas.conferir, name='estudo_revisao_conferir'),
    path(_ESTUDOS + '<int:estudo_id>/revisoes/<int:numero>/editar', revisoes_paginas.editar, name='estudo_revisao_editar'),
    path(_ESTUDOS + '<int:estudo_id>/revisoes/<int:numero>/nova', revisoes_paginas.nova, name='estudo_revisao_nova'),
    path(_ESTUDOS + '<int:estudo_id>/revisoes/<int:numero>/itens/<int:item_id>/editar', revisoes_paginas.item_editar, name='estudo_revisao_item_editar'),
    path(_ESTUDOS + '<int:estudo_id>/revisoes/<int:numero>/itens/<int:item_id>/retirar', revisoes_paginas.item_retirar, name='estudo_revisao_item_retirar'),
]

# Anexos de documento (016 R7, R9, R10, R21, R24, R25, R26; T4.1): envio no molde aninhado, ações pelo `publico_id`,
# categorias e armazenamento na empresa e a tela global da plataforma. A tela completa é a Fase 6.
DOCUMENTOS = [
    path(_FAZENDA + 'documentos', documentos_paginas.documentos_fazenda, name='documentos_fazenda'),
    path(_ESTUDOS + '<int:estudo_id>/documentos', documentos_paginas.documentos_estudo, name='documentos_estudo'),
    path(_ESTUDOS + '<int:estudo_id>/revisao/<int:revisao_id>/documentos', documentos_paginas.documentos_revisao,
         name='documentos_revisao'),
    path(_EMPRESA + 'categorias-de-documento', documentos_paginas.categorias, name='documentos_categorias'),
    path(_EMPRESA + 'categorias-de-documento/<int:categoria_id>/editar', documentos_paginas.categoria_editar,
         name='documento_categoria_editar'),
    path(_EMPRESA + 'categorias-de-documento/<int:categoria_id>/arquivar', documentos_paginas.categoria_arquivar,
         name='documento_categoria_arquivar'),
    path(_EMPRESA + 'categorias-de-documento/<int:categoria_id>/desarquivar', documentos_paginas.categoria_desarquivar,
         name='documento_categoria_desarquivar'),
    # Categorias de dado (spec 016, decisão de 2026-12-08): tela e ações no molde das de documento.
    path(_EMPRESA + 'categorias-de-dado', categorias_dado_paginas.categorias, name='categorias_dado'),
    path(_EMPRESA + 'categorias-de-dado/<int:categoria_id>/editar', categorias_dado_paginas.categoria_editar,
         name='categoria_dado_editar'),
    path(_EMPRESA + 'categorias-de-dado/<int:categoria_id>/arquivar', categorias_dado_paginas.categoria_arquivar,
         name='categoria_dado_arquivar'),
    path(_EMPRESA + 'categorias-de-dado/<int:categoria_id>/desarquivar', categorias_dado_paginas.categoria_desarquivar,
         name='categoria_dado_desarquivar'),
    path(_EMPRESA + 'armazenamento', documentos_paginas.armazenamento, name='empresa_armazenamento'),
    path(_EMPRESA + 'armazenamento/fazenda/<int:fazenda_id>', documentos_paginas.armazenamento_fazenda,
         name='empresa_armazenamento_fazenda'),
    path('anexos/<uuid:publico_id>', documentos_paginas.ficha, name='anexo_ficha'),
    path('anexos/<uuid:publico_id>/baixar', documentos_paginas.baixar, name='anexo_baixar'),
    path('anexos/<uuid:publico_id>/arquivar', documentos_paginas.arquivar, name='anexo_arquivar'),
    path('anexos/<uuid:publico_id>/desarquivar', documentos_paginas.desarquivar, name='anexo_desarquivar'),
    path('anexos/<uuid:publico_id>/validade', documentos_paginas.validade, name='anexo_validade'),
    path('anexos/<uuid:publico_id>/eliminar', documentos_paginas.eliminar, name='anexo_eliminar'),
    path('armazenamento-plataforma', documentos_paginas.armazenamento_plataforma, name='armazenamento_plataforma'),
]

urlpatterns = [path('api/v1/', api.urls), path('painel/', admin.site.urls),
               path('redefinir-senha', paginas.redefinir_senha, name='redefinir_senha'),
               path('saude', saude.saude, name='saude'),
               path('entrar', paginas_acesso.entrar, name='entrar'),
               path('sair', paginas_acesso.sair, name='sair'),
               path('trocar-senha', paginas_acesso.trocar_senha, name='trocar_senha'),
               path('esqueci-senha', paginas_acesso.esqueci_senha, name='esqueci_senha'),
               path('', inicio.inicio, name='inicio'),
               path('fazendas.csv', territorio_paginas.fazendas_csv, name='fazendas_csv'),
               path('convites/<int:convite_id>/aceitar', inicio.aceitar_convite, name='aceitar_convite'),
               path('convites/<int:convite_id>/recusar', inicio.recusar_convite, name='recusar_convite'),
               path('atalhos/<str:acao>', inicio.escolher_atalho, name='escolher_atalho'),
               path('sino/', sino.sino, name='sino'),  # 012 R32: fragmento do sino do topo
               path('busca/', busca.busca, name='busca'),  # 012 R33: fragmento da busca do topo (`?q=`)
               path('escolher-empresa', inicio.escolher_empresa, name='escolher_empresa'),
               path('empresas/', empresas.empresas, name='empresas'),
               path('empresas/nova', territorio_paginas.empresa_nova, name='empresa_nova'),
               path('fazendas/nova/', empresas.escolher_empresa_nova_fazenda, name='fazenda_escolher_empresa'),
               path('arquivadas/', territorio_paginas.arquivadas, name='arquivadas'),
               path('empresa/<int:empresa_id>/', empresas.empresa, name='empresa'),
               path('empresa/<int:empresa_id>/fazenda/<int:fazenda_id>/', fazenda.fazenda, name='fazenda'),
               path('termos', termos.pagina, {'secao': 'termos'}, name='termos'),
               path('privacidade', termos.pagina, {'secao': 'privacidade'}, name='privacidade'),
               path('monitor-google', monitor_google.monitor, name='monitor_google'),
               path('auditoria/', auditoria_paginas.auditoria, name='auditoria'),
               path('camadas/', camadas_paginas.pendencias, name='camadas_pendencias'),  # 012 R25: envios aguardando publicação
               path('camadas/nova/', camadas_paginas.escolher_fazenda, name='camadas_escolher_fazenda'),  # 012 T8.4a: fazenda antes do envio
               path('', include('pacote.urls')),
               *TERRITORIO, *CAMADAS, *PESSOAS, *CARGOS, *TIPOS_DE_ESTUDO, *ESTUDOS, *DOCUMENTOS]

# O padrão do Django renderiza o 500 sem a requisição, e sem ela o molde não leva o nonce da política de conteúdo.
handler500 = 'projeto.paginas.erro_500'
