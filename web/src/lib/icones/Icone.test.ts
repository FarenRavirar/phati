import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Icone from './Icone.svelte';

describe('componente Icone (props)', () => {
	it('caso feliz: classe extra é somada à base ag-icone', () => {
		const { body } = render(Icone, { props: { nome: 'map', classe: 'destaque' } });
		expect(body).toContain('class="ag-icone destaque"');
	});

	it('caso feliz: sem tamanho nem traço, usa 16 px e traço 1.75', () => {
		const { body } = render(Icone, { props: { nome: 'map' } });
		expect(body).toContain('width="16"');
		expect(body).toContain('height="16"');
		expect(body).toContain('stroke-width="1.75"');
	});

	it('caso feliz: com rótulo vira imagem com nome, sem aria-hidden', () => {
		const { body } = render(Icone, { props: { nome: 'map', rotulo: 'Mapa' } });
		expect(body).toContain('role="img"');
		expect(body).toContain('aria-label="Mapa"');
		expect(body).not.toContain('aria-hidden');
	});

	it('caso feliz: traço e tamanho informados substituem o padrão', () => {
		const { body } = render(Icone, { props: { nome: 'map', traco: 2.5, tamanho: 24 } });
		expect(body).toContain('stroke-width="2.5"');
		expect(body).toContain('width="24"');
		expect(body).toContain('height="24"');
	});

	it('caso feliz: o viewBox do ícone lido vai para o svg', () => {
		const { body } = render(Icone, { props: { nome: 'map' } });
		expect(body).toContain('viewBox="0 0 24 24"');
		expect(body).toContain('stroke="currentColor"');
	});

	it('infeliz: sem classe, a saída não carrega classe vazia', () => {
		const { body } = render(Icone, { props: { nome: 'map' } });
		expect(body).toContain('class="ag-icone"');
		expect(body).not.toContain('class=""');
	});

	it('infeliz: nome inexistente derruba a renderização em vez de sair sem ícone', () => {
		expect(() => render(Icone, { props: { nome: 'nao-existe' } }).body).toThrow('ícone inexistente: nao-existe');
	});

	it('infeliz: nome com caminho é recusado antes de qualquer leitura de arquivo', () => {
		expect(() => render(Icone, { props: { nome: '../../etc/passwd' } }).body).toThrow('nome de ícone inválido');
	});
});
