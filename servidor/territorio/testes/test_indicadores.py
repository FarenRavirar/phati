"""Indicadores do Início (spec 012 T8.1; R19, Q9, Q18): `indicadores_do_escopo` (territorio/indicadores.py).

Caminho feliz, outra empresa, sem permissão, só sub-área, fazenda arquivada, sem dado (área, ortofoto), pessoa sem empresa,
pacote inválido, sem fundo ou não vigente, e a contagem de pendências igual à do menu. Dado sintético (AGENTS.md §Testes).
"""

import uuid
from datetime import date, timedelta

import pytest
from django.utils import timezone

from catalogo.area import area_da_fazenda
from catalogo.models import EnvioCamada
from catalogo.pendencias import contar_pendencias
from catalogo.testes.suporte_area import feicao, item, nova_camada, revisao
from pacote.models import VersaoPacote
from permissao.models import Cargo, CargoPermissao
from territorio.cadastro import arquivar
from territorio.indicadores import indicadores_do_escopo
from territorio.models import SubArea

pytestmark = pytest.mark.django_db


def _indicadores(pessoa, empresa):
    """Indicadores de uma empresa que existe: `None` só quando não há empresa (caso testado à parte)."""
    indicadores = indicadores_do_escopo(pessoa, empresa)
    assert indicadores is not None
    return indicadores


def _talhao(fazenda, nome):
    """Grupo de nível 1 e talhão de nível 2 dentro da fazenda (o gatilho preenche `caminho`)."""
    grupo = SubArea.objects.create(empresa=fazenda.empresa, fazenda=fazenda, nivel=1, nome=f'Grupo {nome}')
    talhao = SubArea.objects.create(empresa=fazenda.empresa, fazenda=fazenda, pai=grupo, nivel=2, nome=nome)
    talhao.refresh_from_db()
    return talhao


def _manifesto(fazenda, capturada_em, papeis):
    arquivos = []
    if 'fundo' in papeis:
        arquivos.append({
            'nome': 'fundo.pmtiles', 'papel': 'fundo', 'bytes': 1, 'sha256': '0' * 64, 'zoom_minimo': 0, 'zoom_maximo': 15,
            'atribuicao': 'Fundo sintetico', 'licenca': 'Teste', 'capturada_em': None,
        })
    if 'ortofoto' in papeis:
        arquivos.append({
            'nome': 'ortofoto.pmtiles', 'papel': 'ortofoto', 'bytes': 1, 'sha256': '0' * 64, 'zoom_minimo': 14, 'zoom_maximo': 17,
            'atribuicao': 'Ortofoto sintetica', 'licenca': 'Teste', 'capturada_em': capturada_em.isoformat(),
        })
    return {
        'formato_versao': 1, 'fazenda_id': fazenda.pk, 'versao': 1, 'gerado_em': '2026-11-06T02:00:00Z',
        'zoom_maximo_ortofoto': 17, 'arquivos': arquivos, 'camadas': [],
    }


def _pacote(fazenda, capturada_em=date(2026, 1, 15), numero=1, vigente=True, papeis=('fundo', 'ortofoto'), manifesto=None):
    VersaoPacote.objects.create(
        empresa_id=fazenda.empresa_id, fazenda=fazenda, numero=numero, vigente=vigente,
        manifesto=manifesto or _manifesto(fazenda, capturada_em, papeis),
    )


def _envio(pessoa, fazenda, expira_em):
    return EnvioCamada.objects.create(
        criado_por=pessoa, empresa=fazenda.empresa, fazenda=fazenda, arquivo_temporario=f'{uuid.uuid4().hex}.bin',
        hash_original='0' * 64, expira_em=expira_em, nome_camada='Camada sintetica',
    )


def _cargo_sem_ver(empresa):
    cego = Cargo.objects.create(empresa=empresa, nome='Sem ver', base='tecnico')
    CargoPermissao.objects.create(cargo=cego, permissao_id='criar_registro_campo')
    return cego


def test_administrador_ve_area_sem_dado_talhoes_e_a_ortofoto_mais_recente(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin da X')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    _talhao(cenario.f2, 'T2')
    _pacote(cenario.f1, date(2026, 1, 15))
    _pacote(cenario.f2, date(2026, 3, 2))

    indicadores = _indicadores(admin, cenario.x)

    assert indicadores.area.valor is None  # área ainda sem vigência: sem dado, nunca zero
    assert indicadores.area.fazendas == 2
    assert indicadores.talhoes.valor == 2  # T1 em F1 e T2 em F2
    assert indicadores.talhoes.fazendas == 2
    assert indicadores.camadas_pendentes == 0  # zero real: nenhum envio
    assert indicadores.ultima_ortofoto.capturada_em == date(2026, 3, 2)
    assert indicadores.ultima_ortofoto.fazenda == 'F2'


def test_area_soma_tudo_ou_nada_e_sem_limite_vira_sem_dados(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin da area')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    feicao(versao)
    item(revisao(estudo, admin), camada, versao, limite=True)

    parcial = _indicadores(admin, cenario.x)
    assert parcial.area.valor is None  # F2 sem área: o total é "Sem dados", nunca a soma parcial

    estudo2, camada2, versao2 = nova_camada(cenario.f2, admin)
    feicao(versao2)
    item(revisao(estudo2, admin), camada2, versao2, limite=True)
    completo = _indicadores(admin, cenario.x)

    f1 = area_da_fazenda(admin, cenario.f1)
    f2 = area_da_fazenda(admin, cenario.f2)
    assert f1 is not None
    assert f2 is not None
    assert completo.area.valor == pytest.approx(f1.valor + f2.valor)


def test_camadas_pendentes_e_a_mesma_contagem_do_menu_sem_envio_vencido(cenario, fabrica_pessoa, conceder_direto):
    publicador = fabrica_pessoa('Publicador')
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Publicador', base='curador')
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=acao) for acao in ('ver', 'publicar_camada'))
    conceder_direto(publicador, cargo, cenario.f1)
    agora = timezone.now()
    _envio(publicador, cenario.f1, agora + timedelta(hours=24))
    _envio(publicador, cenario.f1, agora - timedelta(hours=1))  # vencido: fora do menu e do indicador

    indicadores = _indicadores(publicador, cenario.x)

    assert indicadores.camadas_pendentes == 1
    assert indicadores.camadas_pendentes == contar_pendencias(publicador)


def test_outra_empresa_nao_entra_mesmo_com_pacote_e_talhao_la(cenario, fabrica_pessoa, conceder_direto):
    usuario = fabrica_pessoa('Usuario X')
    conceder_direto(usuario, cenario.cargos_x['usuario'], cenario.x)
    _pacote(cenario.fy, date(2026, 4, 1))
    _talhao(cenario.fy, 'TY')

    indicadores = _indicadores(usuario, cenario.y)

    assert indicadores.area.fazendas == 0
    assert indicadores.area.valor is None
    assert indicadores.talhoes.valor == 0
    assert indicadores.talhoes.fazendas == 0
    assert indicadores.ultima_ortofoto.capturada_em is None


def test_sem_permissao_ve_zero_fazendas_e_sem_ortofoto(cenario, fabrica_pessoa, conceder_direto):
    cego = fabrica_pessoa('Sem ver')
    conceder_direto(cego, _cargo_sem_ver(cenario.x), cenario.x)
    _pacote(cenario.f1, date(2026, 1, 15))

    indicadores = _indicadores(cego, cenario.x)

    assert indicadores.area.fazendas == 0
    assert indicadores.talhoes.valor == 0
    assert indicadores.camadas_pendentes == 0
    assert indicadores.ultima_ortofoto.capturada_em is None


def test_concessao_so_de_sub_area_ve_o_talhao_dela_mas_nao_a_ortofoto(cenario, fabrica_pessoa, conceder_direto):
    _talhao(cenario.f2, 'T2')  # fora da sub-área concedida: não conta
    _talhao(cenario.f1, 'T1b')  # na mesma fazenda, mas fora da sub-área concedida: não conta
    _pacote(cenario.f1, date(2026, 1, 15))
    sub = fabrica_pessoa('So Sub Area')
    conceder_direto(sub, cenario.cargos_x['usuario'], cenario.t1)

    indicadores = _indicadores(sub, cenario.x)

    assert indicadores.area.fazendas == 1  # a fazenda que contém a sub-área aparece
    assert indicadores.talhoes.valor == 1  # só T1
    assert indicadores.talhoes.fazendas == 1
    assert indicadores.ultima_ortofoto.capturada_em is None  # sem `ver` na fazenda inteira, sem ortofoto


def test_fazenda_arquivada_fica_de_fora_dos_indicadores(cenario, fabrica_pessoa, conceder_direto, plataforma):
    admin = fabrica_pessoa('Admin da X')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    _talhao(cenario.f2, 'T2')
    _pacote(cenario.f1, date(2026, 1, 15))
    _pacote(cenario.f2, date(2026, 3, 2))
    arquivar(plataforma, cenario.f2)

    indicadores = _indicadores(admin, cenario.x)

    assert indicadores.area.fazendas == 1
    assert indicadores.talhoes.valor == 1  # o talhão da F2 arquivada não conta
    assert indicadores.ultima_ortofoto.capturada_em == date(2026, 1, 15)  # a F2, mais nova, não entra
    assert indicadores.ultima_ortofoto.fazenda == 'F1'


def test_sem_pacote_a_ortofoto_e_sem_dado_e_nao_zero(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin da X')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)

    indicadores = _indicadores(admin, cenario.x)

    assert indicadores.ultima_ortofoto.capturada_em is None
    assert indicadores.ultima_ortofoto.fazenda is None
    assert indicadores.area.valor is None


def test_pacote_sem_ortofoto_ou_com_manifesto_invalido_nao_conta(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin da X')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    _pacote(cenario.f1, papeis=('fundo',))  # sem ortofoto
    _pacote(cenario.f2, manifesto={'formato_versao': 1})  # fora do esquema

    indicadores = _indicadores(admin, cenario.x)

    assert indicadores.ultima_ortofoto.capturada_em is None


def test_pacote_sem_fundo_nao_conta_como_a_pagina(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin da X')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    _pacote(cenario.f1, date(2026, 5, 1), papeis=('ortofoto',))  # `pacote/pagina.py` recusa pacote sem fundo

    assert _indicadores(admin, cenario.x).ultima_ortofoto.capturada_em is None


def test_versao_nao_vigente_nao_conta(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin da X')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    _pacote(cenario.f1, date(2026, 1, 15), numero=1)
    _pacote(cenario.f1, date(2026, 5, 1), numero=2, vigente=False)  # mais nova, mas não vigente

    indicadores = _indicadores(admin, cenario.x)

    assert indicadores.ultima_ortofoto.capturada_em == date(2026, 1, 15)


def test_pessoa_sem_empresa_nao_tem_indicadores(cenario, fabrica_pessoa, plataforma):
    assert indicadores_do_escopo(fabrica_pessoa('Sem Empresa'), None) is None
    assert indicadores_do_escopo(plataforma, None) is None
