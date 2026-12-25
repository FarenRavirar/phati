import { describe, expect, it } from 'vitest';
import { abasDaFazenda, lerAba } from './abas';

describe('lerAba (spec 012 R21; Django fazenda.py:102)', () => {
	it('caso feliz: as três abas conhecidas passam', () => {
		expect(lerAba('mapa')).toBe('mapa');
		expect(lerAba('divisao')).toBe('divisao');
		expect(lerAba('camadas')).toBe('camadas');
	});

	it('caso infeliz: desconhecida, vazia, ausente e a aba Estudos (spec 024) caem no Mapa', () => {
		expect(lerAba('estudos')).toBe('mapa');
		expect(lerAba('DIVISAO')).toBe('mapa');
		expect(lerAba('')).toBe('mapa');
		expect(lerAba(null)).toBe('mapa');
		expect(lerAba(undefined)).toBe('mapa');
		expect(lerAba('<script>alert(1)</script>')).toBe('mapa');
	});
});

describe('abasDaFazenda', () => {
	it('caso feliz: três links ?aba=, contadores de Divisão e Camadas, só a atual com aria-current', () => {
		const abas = abasDaFazenda('divisao', { divisao: 3, camadas: 2 });
		expect(abas.map((aba) => aba.href)).toEqual(['?aba=mapa', '?aba=divisao', '?aba=camadas']);
		expect(abas.map((aba) => aba.rotulo)).toEqual(['Mapa', 'Divisão', 'Camadas']);
		expect(abas.map((aba) => aba.contador)).toEqual([null, 3, 2]);
		expect(abas.map((aba) => aba.icone)).toEqual(['map', 'git-fork', 'layers']);
		expect(abas.filter((aba) => aba.atual).map((aba) => aba.valor)).toEqual(['divisao']);
	});

	it('caso infeliz: contador ausente fica null (não vira zero)', () => {
		const abas = abasDaFazenda('mapa', { divisao: null, camadas: null });
		expect(abas.map((aba) => aba.contador)).toEqual([null, null, null]);
		expect(abas.find((aba) => aba.atual)?.valor).toBe('mapa');
	});
});
