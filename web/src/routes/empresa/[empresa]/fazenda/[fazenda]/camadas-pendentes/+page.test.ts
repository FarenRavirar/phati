import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import Pagina from './+page.svelte';
import * as rota from './+page';
import type { Pendencias } from '../../../../../../lib/territorio/pendencias';

const estado = vi.hoisted(() => ({ params: { empresa: '10', fazenda: '20' } as Record<string, string> }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL('https://local.invalido/empresa/10/fazenda/20/camadas-pendentes');
		},
		get params() {
			return estado.params;
		}
	}
}));

describe('camadas pendentes: tela', () => {
	it('antes da resposta, mostra o carregando (não a lista vazia)', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Carregando camadas');
		expect(body).not.toContain('Nenhuma camada aguardando publicação');
	});

	it('não duplica a Casca: a navegação vem de empresa/+layout.svelte', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toContain('<Casca');
		expect(render(Pagina).body).not.toContain('aria-label="Navegação"');
	});

	it('o texto de apoio é o do Django', () => {
		expect(render(Pagina).body).toContain('Nada é publicado antes da confirmação da pessoa que publica.');
	});

	const item = {
		publico_id: 'a1b2',
		nome_original: 'arquivo.geojson',
		nome_camada: 'Camada Sintetica',
		tipo: 'GPKG',
		criado_em: '2026-12-28T14:30:05Z',
		expira_em: '2027-01-04T14:30:05Z',
		criado_por: 'Autora Sintetica'
	};
	const renderEstado = (estadoInicial: {
		carregando?: boolean;
		motivo?: '' | 'sessao' | 'nao_encontrado' | 'acesso_negado' | 'falha';
		dados?: Pendencias | null;
	}) => render(Pagina, { props: { estadoInicial } }).body;

	it('liga estado vazio, falha de carga com tentativa e negações 403/404 a estados distintos', () => {
		const vazio = renderEstado({ carregando: false, motivo: '', dados: { total: 0, pagina: 1, totalPaginas: 0, itens: [] } });
		expect(vazio).toContain('Nenhuma camada aguardando publicação');
		expect(vazio).not.toContain('Carregando camadas');

		const falha = renderEstado({ carregando: false, motivo: 'falha', dados: null });
		expect(falha).toContain('Não foi possível carregar as camadas. Tente novamente.');
		expect(falha).toContain('Tentar de novo');
		expect(falha).not.toContain('Nenhuma camada aguardando publicação');

		const negado = renderEstado({ carregando: false, motivo: 'acesso_negado', dados: null });
		expect(negado).toContain('Acesso negado.');
		expect(negado).not.toContain('Não encontrado.');

		const naoEncontrado = renderEstado({ carregando: false, motivo: 'nao_encontrado', dados: null });
		expect(naoEncontrado).toContain('Não encontrado.');
		expect(naoEncontrado).not.toContain('Acesso negado.');

		const sessao = renderEstado({ carregando: false, motivo: 'sessao', dados: null });
		expect(sessao).toContain('Sua sessão venceu.');
		expect(sessao).toContain('href="/entrar"');
	});

	it('lista pendências de verdade com tabela, autoria, datas e paginação', () => {
		const lista = renderEstado({
			carregando: false,
			motivo: '',
			dados: { total: 1, pagina: 1, totalPaginas: 1, itens: [item] }
		});
		expect(lista).toContain('<caption>Camadas aguardando publicação</caption>');
		expect(lista).toContain('Camada Sintetica');
		expect(lista).toContain('Autora Sintetica');
		expect(lista).toContain('Página 1 de 1');
		expect(lista).toContain('Anterior');
		expect(lista).toContain('Próxima');
		expect(lista).not.toContain('Nenhuma camada aguardando publicação');
	});
});

describe('camadas pendentes: load dos ids de URL', () => {
	const sairDoLoad = (params: Partial<Record<string, string>>): { status?: number } | null => {
		try {
			rota.load({ params } as never);
		} catch (erro) {
			return erro as { status?: number };
		}
		return null;
	};

	it('empresa e fazenda válidas carregam', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: '20' })).toBeNull();
	});

	it('empresa ou fazenda fora da forma sai 404', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: '0' })?.status).toBe(404);
		expect(sairDoLoad({ empresa: '1/x', fazenda: '20' })?.status).toBe(404);
	});
});
