import { describe, expect, it } from 'vitest';
import { acoesDaFazenda, acoesDaEmpresa } from './acoes';
import type { EmpresaEscopo, FazendaEscopo } from '../escopo/escopo';

const MENU_EMPRESA_VAZIO = {
	pessoas: false,
	cargos: false,
	categorias: false,
	nova_fazenda: false,
	editar_empresa: false,
	novo_cartorio: false,
	arquivar: false
};

const MENU_FAZENDA_VAZIO = {
	renomear_fazenda: false,
	nova_sub_area: false,
	lancar_matricula: false,
	tornar_revisao_vigente: false,
	camadas_pendentes: false,
	arquivar: false
};

function empresa(menu: Partial<EmpresaEscopo['menu']> = {}, fazendas: FazendaEscopo[] = []): EmpresaEscopo {
	return { id: 10, nome: 'Empresa Sintetica', menu: { ...MENU_EMPRESA_VAZIO, ...menu }, fazendas };
}

function fazenda(id: number, menu: Partial<FazendaEscopo['menu']> = {}): FazendaEscopo {
	return { id, nome: `Fazenda ${id}`, municipio: null, menu: { ...MENU_FAZENDA_VAZIO, ...menu } };
}

describe('ações da empresa na lista de fazendas', () => {
	it('caminho feliz: mostra as três ações quando o servidor libera as três permissões', () => {
		const acoes = acoesDaEmpresa(
			empresa({ nova_fazenda: true, editar_empresa: true, novo_cartorio: true })
		);
		expect(acoes).toEqual([
			{ rotulo: 'Nova fazenda', href: '/empresa/10/nova-fazenda' },
			{ rotulo: 'Editar empresa', href: '/empresa/10/editar' },
			{ rotulo: 'Novo cartório', href: '/empresa/10/novo-cartorio' }
		]);
	});

	it('acesso negado: sem permissão do servidor, a ação correspondente fica escondida', () => {
		expect(acoesDaEmpresa(empresa({ editar_empresa: true }))).toEqual([
			{ rotulo: 'Editar empresa', href: '/empresa/10/editar' }
		]);
		expect(acoesDaEmpresa(empresa())).toEqual([]);
	});

	it('empresa sem fazenda continua oferecendo as ações que a pessoa pode usar', () => {
		expect(acoesDaEmpresa(empresa({ nova_fazenda: true }))).toEqual([
			{ rotulo: 'Nova fazenda', href: '/empresa/10/nova-fazenda' }
		]);
	});
});

describe('ações da fazenda na lista de fazendas', () => {
	it('caminho feliz: mostra as três ações com as permissões que o servidor mandou para a fazenda', () => {
		const empresas = [
			empresa({}, [
				fazenda(20, { renomear_fazenda: true, nova_sub_area: true, lancar_matricula: true })
			])
		];
		expect(acoesDaFazenda(empresas, 10, 20)).toEqual([
			{ rotulo: 'Renomear fazenda', href: '/empresa/10/fazenda/20/renomear' },
			{ rotulo: 'Nova sub-área', href: '/empresa/10/fazenda/20/nova-sub-area' },
			{ rotulo: 'Lançar matrícula', href: '/empresa/10/fazenda/20/lancar-matricula' }
		]);
	});

	it('acesso negado: flag falsa do servidor esconde o link (só Nova sub-área aparece)', () => {
		const empresas = [empresa({}, [fazenda(20, { nova_sub_area: true })])];
		expect(acoesDaFazenda(empresas, 10, 20)).toEqual([
			{ rotulo: 'Nova sub-área', href: '/empresa/10/fazenda/20/nova-sub-area' }
		]);
	});

	it('caminho feliz: mostra Camadas pendentes só quando o servidor libera publicar_camada', () => {
		const liberado = [empresa({}, [fazenda(20, { camadas_pendentes: true })])];
		expect(acoesDaFazenda(liberado, 10, 20)).toEqual([
			{ rotulo: 'Camadas pendentes', href: '/empresa/10/fazenda/20/camadas-pendentes' }
		]);
		const negado = [empresa({}, [fazenda(20)])];
		expect(acoesDaFazenda(negado, 10, 20)).toEqual([]);
	});

	it('caminho infeliz: fazenda fora do /escopo não ganha ação por palpite', () => {
		const empresas = [empresa({}, [fazenda(20, { renomear_fazenda: true })])];
		expect(acoesDaFazenda(empresas, 10, 21)).toEqual([]);
		expect(acoesDaFazenda(empresas, 11, 20)).toEqual([]);
	});

	it('Arquivar empresa e Arquivar fazenda só aparecem quando o servidor manda arquivar', () => {
		expect(acoesDaEmpresa(empresa({ arquivar: true }))).toEqual([
			{ rotulo: 'Arquivar empresa', href: '/empresa/10/arquivar' }
		]);
		const empresas = [empresa({}, [fazenda(20, { arquivar: true })])];
		expect(acoesDaFazenda(empresas, 10, 20)).toEqual([
			{ rotulo: 'Arquivar fazenda', href: '/empresa/10/fazenda/20/arquivar' }
		]);
	});
});
