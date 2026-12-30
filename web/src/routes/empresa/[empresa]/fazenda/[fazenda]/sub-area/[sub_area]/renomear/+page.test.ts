import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estado = vi.hoisted(() => ({ params: { empresa: '10', fazenda: '20', sub_area: '101' } as Record<string, string> }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL('https://local.invalido/empresa/10/fazenda/20/sub-area/101/renomear');
		},
		get params() {
			return estado.params;
		}
	}
}));

describe('renomear sub-área: tela', () => {
	it('antes da carga, mostra carregando e o botão desligado', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Renomear sub-área');
		expect(body).toContain('Carregando sub-área');
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Salvar</);
	});
});

describe('renomear sub-área: load dos ids da URL', () => {
	const sairDoLoad = (params: Partial<Record<string, string>>): { status?: number } | null => {
		try {
			rota.load({ params } as never);
		} catch (erro) {
			return erro as { status?: number };
		}
		return null;
	};

	it('três ids válidos carregam', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: '20', sub_area: '101' })).toBeNull();
	});

	it('sub-área fora da forma sai 404 (letra, zero, caminho)', () => {
		for (const sub_area of ['abc', '0', '1/../x', '']) {
			expect(sairDoLoad({ empresa: '10', fazenda: '20', sub_area })?.status).toBe(404);
		}
	});
});

// Salvar troca de tela por recarga completa: a CSP do satélite vem do documento, então goto() (cliente) não serve.
describe('salvar: recarga completa', () => {
	it('navega com window.location.assign e sem goto', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('window.location.assign(`/empresa/${empresa}/fazenda/${fazenda}/sub-area/${subArea}`)');
		expect(fonte).not.toContain('goto(');
	});
});
