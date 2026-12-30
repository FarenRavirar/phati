import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estado = vi.hoisted(() => ({ params: { empresa: '10' } as Record<string, string> }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL('https://local.invalido/empresa/10/nova-fazenda');
		},
		get params() {
			return estado.params;
		}
	}
}));

describe('nova fazenda: tela', () => {
	it('sem token, mostra o formulário com o botão de criar desligado', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Nova fazenda');
		expect(body).toContain('Município');
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Criar fazenda/);
	});

	it('não tem HTML cru nem estilo inline', () => {
		expect(render(Pagina).body).not.toContain('style="');
	});
});

describe('nova fazenda: load do id da empresa', () => {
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

// Salvar troca de tela por recarga completa: a CSP do satélite vem do documento, então goto() (cliente) não serve.
describe('salvar: recarga completa', () => {
	it('navega com window.location.assign e sem goto', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('window.location.assign(`/empresa/${empresa}/fazenda/${resultado.id}`)');
		expect(fonte).not.toContain('goto(');
	});
});
