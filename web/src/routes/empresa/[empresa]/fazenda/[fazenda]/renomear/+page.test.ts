import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estado = vi.hoisted(() => ({ params: { empresa: '10', fazenda: '20' } as Record<string, string> }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL('https://local.invalido/empresa/10/fazenda/20/renomear');
		},
		get params() {
			return estado.params;
		}
	}
}));

describe('renomear fazenda: tela', () => {
	it('antes da carga, mostra carregando e o botão desligado', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Renomear fazenda');
		expect(body).toContain('Carregando fazenda');
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Salvar</);
	});
});

describe('renomear fazenda: load dos ids da URL', () => {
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

	it('qualquer id fora da forma sai 404 (caminho infeliz)', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: 'abc' })?.status).toBe(404);
		expect(sairDoLoad({ empresa: 'x', fazenda: '20' })?.status).toBe(404);
		expect(sairDoLoad({ empresa: '10', fazenda: '-1' })?.status).toBe(404);
	});
});

// Salvar troca de tela por recarga completa: a CSP do satélite vem do documento, então goto() (cliente) não serve.
describe('salvar: recarga completa', () => {
	it('navega com window.location.assign e sem goto', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('window.location.assign(`/empresa/${empresa}/fazenda/${fazenda}`)');
		expect(fonte).not.toContain('goto(');
	});
});
