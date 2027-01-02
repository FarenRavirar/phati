import { describe, expect, it } from 'vitest';
import { estado, paginaFalsa, sairDoLoad } from './apoio-teste';

describe('apoio dos testes de tela', () => {
	it('o mock de página lê params e url do estado mutável', () => {
		estado.params = { empresa: '10' };
		estado.url = 'https://local.invalido/empresa/10';
		expect(paginaFalsa.params).toEqual({ empresa: '10' });
		expect(paginaFalsa.url.pathname).toBe('/empresa/10');
	});

	it('sairDoLoad devolve null quando o load passa e o status quando lança', () => {
		expect(sairDoLoad(() => undefined, { empresa: '10' })).toBeNull();
		expect(
			sairDoLoad(() => {
				throw { status: 404 };
			}, { empresa: 'x' })
		).toEqual({ status: 404 });
	});
});
