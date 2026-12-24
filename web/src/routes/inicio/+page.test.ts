import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';

// SSR só mostra a casca: a lista de fazendas vem de /escopo no navegador. A checagem de sessão é do axum (`GET /`).
describe('tela de início do SvelteKit (T6.1, decisão de 2026-12-23)', () => {
	const { body } = render(Pagina);

	it('tem a casca com a navegação e o texto de início', () => {
		expect(body).toContain('aria-label="Navegação"');
		expect(body).toContain('<h1>Início</h1>');
		expect(body).toContain('Escolha uma fazenda na lista ao lado para abrir o mapa.');
	});

	it('não traz fazenda nem empresa no HTML estático (dado só depois da sessão)', () => {
		expect(body).not.toContain('/empresa/');
	});
});
