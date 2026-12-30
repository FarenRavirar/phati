import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estado = vi.hoisted(() => ({ params: { empresa: '10' } as Record<string, string> }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL('https://local.invalido/empresa/10/novo-cartorio');
		},
		get params() {
			return estado.params;
		}
	}
}));

describe('novo cartório: tela', () => {
	it('mostra o formulário com o botão desligado até ter token', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Novo cartório');
		expect(body).toContain('Comarca');
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Cadastrar cartório/);
	});

	it('não tem estilo inline', () => {
		expect(render(Pagina).body).not.toContain('style="');
	});
});

describe('novo cartório: load do id da empresa', () => {
	const sairDoLoad = (params: Partial<Record<string, string>>): { status?: number } | null => {
		try {
			rota.load({ params } as never);
		} catch (erro) {
			return erro as { status?: number };
		}
		return null;
	};

	it('empresa válida carrega', () => {
		expect(sairDoLoad({ empresa: '10' })).toBeNull();
	});

	it('empresa fora da forma sai 404', () => {
		expect(sairDoLoad({ empresa: 'x' })?.status).toBe(404);
		expect(sairDoLoad({ empresa: '0' })?.status).toBe(404);
	});
});
