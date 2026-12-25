import { describe, expect, it } from 'vitest';
import { definirTrilhaDoTopo, trilhaDoTopo } from './trilha.svelte';

describe('trilhaDoTopo', () => {
	it('caso feliz: a definição troca as partes pela lista nova, na ordem recebida', () => {
		definirTrilhaDoTopo(['Empresa Sintetica', 'Fazenda Fixture']);
		expect(trilhaDoTopo.partes).toEqual(['Empresa Sintetica', 'Fazenda Fixture']);

		definirTrilhaDoTopo(['Só uma']);
		expect(trilhaDoTopo.partes).toEqual(['Só uma']);
	});

	it('caso feliz: lista vazia zera a trilha, que some na casca', () => {
		definirTrilhaDoTopo(['Empresa Sintetica']);
		definirTrilhaDoTopo([]);
		expect(trilhaDoTopo.partes).toEqual([]);
		expect(trilhaDoTopo.partes.length).toBe(0);
	});

	it('infeliz: a lista guardada é cópia; mudar o array de origem depois não altera a trilha', () => {
		const origem = ['Empresa Sintetica', 'Fazenda Fixture'];
		definirTrilhaDoTopo(origem);
		origem.push('Sub-área Fixture');
		origem[0] = 'Outra empresa';
		expect(trilhaDoTopo.partes).toEqual(['Empresa Sintetica', 'Fazenda Fixture']);
	});

	it('infeliz: definir de novo não mistura com a trilha anterior', () => {
		definirTrilhaDoTopo(['A', 'B', 'C']);
		definirTrilhaDoTopo(['X']);
		expect(trilhaDoTopo.partes).not.toContain('A');
		expect(trilhaDoTopo.partes).toEqual(['X']);
	});
});
