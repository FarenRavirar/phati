import { describe, expect, it } from 'vitest';
import { textoDaCoordenadaDoPonteiro } from './ponteiro';

describe('textoDaCoordenadaDoPonteiro (telas.md 012, linha 134)', () => {
	it('caso feliz: lat e long com 5 casas em pt-BR, lat primeiro', () => {
		expect(textoDaCoordenadaDoPonteiro(-15, -48)).toBe('-15,00000, -48,00000');
	});

	it('arredonda na quinta casa decimal', () => {
		expect(textoDaCoordenadaDoPonteiro(-15.123456789, -47.987654321)).toBe('-15,12346, -47,98765');
	});

	it('zero é valor real e sai como zero', () => {
		expect(textoDaCoordenadaDoPonteiro(0, 0)).toBe('0,00000, 0,00000');
	});

	it('caminho infeliz: NaN ou infinito devolve null, sem texto inventado', () => {
		expect(textoDaCoordenadaDoPonteiro(Number.NaN, -48)).toBeNull();
		expect(textoDaCoordenadaDoPonteiro(-15, Number.POSITIVE_INFINITY)).toBeNull();
		expect(textoDaCoordenadaDoPonteiro(Number.NEGATIVE_INFINITY, Number.NaN)).toBeNull();
	});
});
