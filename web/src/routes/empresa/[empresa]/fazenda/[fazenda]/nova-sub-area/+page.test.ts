import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estado = vi.hoisted(() => ({
	params: { empresa: '10', fazenda: '20' } as Record<string, string>,
	url: 'https://local.invalido/empresa/10/fazenda/20/nova-sub-area'
}));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL(estado.url);
		},
		get params() {
			return estado.params;
		}
	}
}));

describe('nova sub-área: tela', () => {
	it('sem token, mostra nome e pai opcional, com o botão de criar desligado', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Nova sub-área');
		expect(body).toContain('Sub-área pai (número, opcional)');
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Criar sub-área/);
	});
});

describe('nova sub-área: pai preenchido pela URL (?pai=)', () => {
	it('caso feliz: ?pai=101 preenche o campo pai', () => {
		estado.url = 'https://local.invalido/empresa/10/fazenda/20/nova-sub-area?pai=101';
		const { body } = render(Pagina);
		expect(body).toMatch(/id="pai"[^>]*value="101"/);
		estado.url = 'https://local.invalido/empresa/10/fazenda/20/nova-sub-area';
	});

	it('caso infeliz: pai hostil ou vazio não preenche o campo', () => {
		for (const valor of ['abc', '0', '1/../x', '']) {
			estado.url = `https://local.invalido/empresa/10/fazenda/20/nova-sub-area?pai=${encodeURIComponent(valor)}`;
			const { body } = render(Pagina);
			expect(body).toMatch(/id="pai"[^>]*value=""/);
		}
		estado.url = 'https://local.invalido/empresa/10/fazenda/20/nova-sub-area';
	});
});

describe('nova sub-área: load dos ids da URL', () => {
	const sairDoLoad = (params: Partial<Record<string, string>>): { status?: number } | null => {
		try {
			rota.load({ params } as never);
		} catch (erro) {
			return erro as { status?: number };
		}
		return null;
	};

	it('ids válidos carregam', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: '20' })).toBeNull();
	});

	it('fazenda fora da forma sai 404', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: '0' })?.status).toBe(404);
	});
});

// Salvar troca de tela por recarga completa: a CSP do satélite vem do documento, então goto() (cliente) não serve.
describe('salvar: recarga completa', () => {
	it('navega com window.location.assign e sem goto', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('window.location.assign(`/empresa/${empresa}/fazenda/${fazenda}/sub-area/${resultado.id}`)');
		expect(fonte).not.toContain('goto(');
	});
});
