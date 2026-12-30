import { describe, expect, it } from 'vitest';
import { ehId, ehObjeto, lerLista } from './validacao';

describe('validacao (leitores comuns de respostas externas)', () => {
	it('ehObjeto aceita só objeto simples, não nulo, array ou primitivo', () => {
		expect(ehObjeto({ chave: 1 })).toBe(true);
		expect(ehObjeto({})).toBe(true);
		expect(ehObjeto(null)).toBe(false);
		expect(ehObjeto([])).toBe(false);
		expect(ehObjeto('texto')).toBe(false);
		expect(ehObjeto(7)).toBe(false);
		expect(ehObjeto(undefined)).toBe(false);
	});

	it('ehId aceita inteiro positivo seguro e recusa o resto', () => {
		expect(ehId(1)).toBe(true);
		expect(ehId(Number.MAX_SAFE_INTEGER)).toBe(true);
		for (const valor of [0, -1, 1.5, '1', null, undefined, NaN, Infinity]) {
			expect(ehId(valor)).toBe(false);
		}
	});

	it('lerLista caminho feliz: lê cada item e devolve a lista', () => {
		const corpo = [{ id: 1 }, { id: 2 }];
		expect(lerLista(corpo, (item) => (ehObjeto(item) ? Number(item.id) : null))).toEqual([1, 2]);
		expect(lerLista([], (item) => (ehObjeto(item) ? Number(item.id) : null))).toEqual([]);
	});

	it('lerLista infeliz: corpo não é lista ou um item fora da forma derruba a lista inteira', () => {
		const ler = (item: unknown) => (ehObjeto(item) && ehId(item.id) ? Number(item.id) : null);
		expect(lerLista('texto', ler)).toBeNull();
		expect(lerLista(null, ler)).toBeNull();
		expect(lerLista({ itens: [] }, ler)).toBeNull();
		expect(lerLista([{ id: 1 }, { id: 0 }], ler)).toBeNull();
		expect(lerLista([{ id: 1 }, 'quebrado'], ler)).toBeNull();
	});
});
