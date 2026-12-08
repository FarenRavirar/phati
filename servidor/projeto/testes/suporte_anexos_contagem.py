"""Suporte dos testes de contagem de anexos (ficha da fazenda e lista de fazendas). Dados sintéticos; nada de cliente."""

import re
from uuid import uuid4

from django.test import Client

from catalogo import documentos
from catalogo.models import CategoriaDocumento, Documento
from identidade.models import Pessoa
from permissao.models import Cargo, CargoPermissao, CategoriaDado
from projeto.testes.conftest import SENHA


def cliente_com_concessao(cpf_novo, conceder_direto, cargo, escopo, categorias=()):
    """Cliente logado com uma concessão de `cargo` em `escopo`, com `categorias` de dado opcionais (o padrão de test_anexos_paginas)."""
    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Pessoa sintética', email='fulana@exemplo.test', cpf=cpf)
    pessoa.set_password(SENHA)
    pessoa.save()
    conceder_direto(pessoa, cargo, escopo, categorias)
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    return cliente


def cargo_sem_baixar(cenario):
    """Técnico de fábrica menos `baixar_documento`: vê as fazendas, mas não os anexos."""
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Técnico sem baixar sintético', base='tecnico', de_base=False)
    CargoPermissao.objects.bulk_create(
        CargoPermissao(cargo=cargo, permissao=permissao.permissao)
        for permissao in CargoPermissao.objects.filter(cargo=cenario.cargos_x['tecnico']).exclude(permissao_id='baixar_documento')
    )
    return cargo


def anexo(cenario, fazenda, autor=None):
    """Anexo `ativo` sintético (campos como o seed). Sem dado de cliente. Empresa = a da fazenda: a FK composta exige."""
    empresa = fazenda.empresa
    dado, _ = CategoriaDado.objects.get_or_create(empresa=empresa, nome='Dado sintético')
    categoria, _ = CategoriaDocumento.objects.get_or_create(empresa=empresa, nome='Laudo')
    return Documento.objects.create(
        empresa=empresa, fazenda=fazenda, categoria_documento=categoria, categoria_dado=dado, estado='ativo',
        nome_exibicao='Anexo sintético', extensao='pdf', mime='application/pdf', tamanho_bytes=10, sha256='0' * 64,
        cloud_public_id=f'anexos/{uuid4()}', cloud_resource_type='image', cloud_type='authenticated', cloud_format='pdf',
        criado_por=autor,
    )


def anexo_link(cenario, fazenda, autor):
    """Anexo de link criado pelo serviço real (`enviar_link`, sem armazenamento). Link sintético; sem dado de cliente."""
    empresa = fazenda.empresa
    dado, _ = CategoriaDado.objects.get_or_create(empresa=empresa, nome='Dado sintético')
    categoria, _ = CategoriaDocumento.objects.get_or_create(empresa=empresa, nome='Laudo')
    return documentos.enviar_link(autor, fazenda, 'https://drive.google.com/file/d/ID_SINTETICO/view', 'Link sintético',
                                  categoria, dado)


def anexo_arquivado(cenario, fazenda, autor):
    """Anexo arquivado pelo serviço real (grava a data e quem arquivou; a constraint exige)."""
    documento = anexo(cenario, fazenda, autor=autor)
    documentos.arquivar_documento(autor, documento)
    return documento


def anexo_eliminado(cenario, fazenda, autor):
    """Anexo eliminado pelo serviço real (registro-sombra, decisão 3)."""
    documento = anexo(cenario, fazenda, autor=autor)
    documentos.eliminar_documento(autor, documento, 'Motivo sintético')
    return documento


def contagens(html):
    """Textos de contagem de anexos no conteúdo da página (`N anexo`/`N anexos`), fora do menu lateral."""
    return re.findall(r'\d+ anexos?\b', html.split('<main')[1])
