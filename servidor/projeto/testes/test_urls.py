from wsgiref.util import setup_testing_defaults

import pytest

from projeto.wsgi import application


# O ciclo de requisição do Django fecha conexões antigas, então o teste precisa liberar o banco.
@pytest.mark.django_db
def test_aplicacao_wsgi_responde_404_para_rota_inexistente():
    # Sem ROOT_URLCONF a aplicação devolvia 500 (medido no contêiner); com `urlpatterns`, rota inexistente dá 404.
    ambiente = {'REQUEST_METHOD': 'GET', 'PATH_INFO': '/rota-inexistente'}
    setup_testing_defaults(ambiente)
    # Host do teste (`testserver`, liberado pelo runner do Django): com CommonMiddleware, 127.0.0.1 sem ALLOWED_HOSTS daria 400 (spec 011 R8).
    ambiente['HTTP_HOST'] = 'testserver'
    estados = []

    def iniciar_resposta(estado, cabecalhos, informacao=None):
        estados.append(estado)
        return lambda corpo: None

    list(application(ambiente, iniciar_resposta))
    assert estados[0].startswith('404')


def test_rotas_de_anexo_resolvem_no_molde_de_016():
    # 016 T4.1: o envio aninhado e as ações pelo `publico_id` casam com o URLconf e com a regex do limite de corpo.
    from django.urls import reverse

    assert reverse('documentos_fazenda', kwargs={'empresa_id': 1, 'fazenda_id': 2}) == '/empresa/1/fazenda/2/documentos'
    assert reverse('documentos_estudo', kwargs={
        'empresa_id': 1, 'fazenda_id': 2, 'estudo_id': 3}) == '/empresa/1/fazenda/2/estudo/3/documentos'
    assert reverse('documentos_revisao', kwargs={
        'empresa_id': 1, 'fazenda_id': 2, 'estudo_id': 3, 'revisao_id': 4
    }) == '/empresa/1/fazenda/2/estudo/3/revisao/4/documentos'
    publico = '00000000-0000-0000-0000-000000000001'
    assert reverse('anexo_baixar', kwargs={'publico_id': publico}) == f'/anexos/{publico}/baixar'
    assert reverse('anexo_arquivar', kwargs={'publico_id': publico}) == f'/anexos/{publico}/arquivar'
    assert reverse('anexo_validade', kwargs={'publico_id': publico}) == f'/anexos/{publico}/validade'
    assert reverse('anexo_eliminar', kwargs={'publico_id': publico}) == f'/anexos/{publico}/eliminar'
    assert reverse('documentos_categorias', kwargs={'empresa_id': 1}) == '/empresa/1/categorias-de-documento'
    assert reverse('empresa_armazenamento', kwargs={'empresa_id': 1}) == '/empresa/1/armazenamento'
    assert reverse('empresa_armazenamento_fazenda', kwargs={
        'empresa_id': 1, 'fazenda_id': 2}) == '/empresa/1/armazenamento/fazenda/2'
    assert reverse('armazenamento_plataforma') == '/armazenamento-plataforma'


def test_tratador_do_erro_500_aponta_para_a_pagina_propria():
    # O `test_csp` usa um URLconf próprio; aqui vale o binding real do projeto (CodeRabbit, PR #19).
    from django.urls import get_resolver

    from projeto import paginas

    assert get_resolver().resolve_error_handler(500) is paginas.erro_500
