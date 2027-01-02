import { describe, expect, it } from 'vitest';
import { pedirRecarregarEscopo, versaoDoEscopo } from './versao.svelte';

describe('versaoDoEscopo', () => {
	it('caminho feliz: cada pedido de recarga aumenta a versão, que a casca observa', () => {
		const antes = versaoDoEscopo.valor;
		pedirRecarregarEscopo();
		expect(versaoDoEscopo.valor).toBe(antes + 1);
	});

	it('caminho infeliz: pedidos seguidos continuam contando, sem repetir a versão', () => {
		const antes = versaoDoEscopo.valor;
		pedirRecarregarEscopo();
		const meio = versaoDoEscopo.valor;
		pedirRecarregarEscopo();
		expect(meio).toBeGreaterThan(antes);
		expect(versaoDoEscopo.valor).toBeGreaterThan(meio);
	});
});
