import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import * as layout from './+layout';
import Pagina from './+layout.svelte';

// Telas autenticadas são só do navegador: o /escopo é conferido pelo axum antes de qualquer dado.
describe('telas autenticadas (empresa/…)', () => {
	it('caminho feliz: o layout não renderiza no servidor (ssr desligado)', () => {
		expect(layout.ssr).toBe(false);
	});

	it('caminho feliz: o layout monta a casca e entrega o conteúdo da tela', () => {
		const conteudo = createRawSnippet(() => ({ render: () => '<p>TELA-DA-FAZENDA</p>' }));
		const { body } = render(Pagina, { props: { children: conteudo } });
		expect(body).toContain('Buscar fazenda');
		expect(body).toContain('TELA-DA-FAZENDA');
	});
});
