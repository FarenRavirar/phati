import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { lerIcone } from './icones';
import Icone from './Icone.svelte';

describe('lerIcone', () => {
	it('caso feliz: lê o Lucide do build do Django com viewBox e miolo', () => {
		const icone = lerIcone('map');
		expect(icone.viewBox).toBe('0 0 24 24');
		expect(icone.miolo).toContain('<path');
		expect(icone.miolo).not.toContain('<svg');
	});

	it('infeliz: nome inexistente falha alto, sem devolver vazio', () => {
		expect(() => lerIcone('nao-existe')).toThrow('ícone inexistente: nao-existe');
	});

	it('infeliz: nome com barra, ponto ou maiúscula é recusado antes da leitura', () => {
		for (const ruim of ['../map', 'map.svg', 'Map', '', 'a/b']) {
			expect(() => lerIcone(ruim)).toThrow('nome de ícone inválido');
		}
	});
});

describe('componente Icone', () => {
	it('sem rótulo é decorativo: aria-hidden, sem role', () => {
		const { body } = render(Icone, { props: { nome: 'share-2' } });
		expect(body).toContain('class="ag-icone"');
		expect(body).toContain('aria-hidden="true"');
		expect(body).not.toContain('role="img"');
		expect(body).toContain('stroke-width="1.75"');
		expect(body).toContain('width="16"');
	});

	it('com rótulo é imagem com nome e sem aria-hidden', () => {
		const { body } = render(Icone, { props: { nome: 'share-2', rotulo: 'Compartilhar', tamanho: 14 } });
		expect(body).toContain('role="img"');
		expect(body).toContain('aria-label="Compartilhar"');
		expect(body).not.toContain('aria-hidden');
		expect(body).toContain('width="14"');
	});

	it('infeliz: nome inválido derruba a renderização em vez de sair sem ícone', () => {
		// render do svelte/server é preguiçoso: o erro aparece ao ler `body`, não ao chamar render.
		expect(() => render(Icone, { props: { nome: 'x/../y' } }).body).toThrow('nome de ícone inválido');
	});
});
