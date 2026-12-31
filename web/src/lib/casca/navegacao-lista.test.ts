import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Link da casca para /lista-fazendas (página SPA servida pelo axum em GET). Sem recarga forçada: a navegação do cliente chega a ela.
const fonte = readFileSync(new URL('./Casca.svelte', import.meta.url), 'utf8');

describe('casca: link para a lista de fazendas', () => {
	it('caminho feliz: o item segue o padrão ag-nav-item e aponta para /lista-fazendas', () => {
		expect(fonte).toContain('<a class="ag-nav-item" href="/lista-fazendas">Lista de fazendas</a>');
	});

	it('infeliz: o link da lista não usa data-sveltekit-reload', () => {
		const linha = fonte.split('\n').find((texto) => texto.includes('href="/lista-fazendas"')) ?? '';
		expect(linha).not.toBe('');
		expect(linha).not.toContain('data-sveltekit-reload');
	});
});
