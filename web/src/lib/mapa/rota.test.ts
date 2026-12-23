import { describe, expect, it } from 'vitest';
import { lerParametrosDaFazenda } from './rota';

describe('lerParametrosDaFazenda (ids da URL são dado externo)', () => {
	it('caso feliz: ids numéricos positivos passam como texto', () => {
		expect(lerParametrosDaFazenda({ empresa: '10', fazenda: '20' })).toEqual({ empresa: '10', fazenda: '20' });
	});

	it('caso infeliz: zero, negativo, vazio, ausente, letras e caminho são recusados', () => {
		expect(lerParametrosDaFazenda({ empresa: '0', fazenda: '1' })).toBeNull();
		expect(lerParametrosDaFazenda({ empresa: '-1', fazenda: '1' })).toBeNull();
		expect(lerParametrosDaFazenda({ empresa: '', fazenda: '1' })).toBeNull();
		expect(lerParametrosDaFazenda({ fazenda: '1' })).toBeNull();
		expect(lerParametrosDaFazenda({ empresa: '1', fazenda: '1/../x' })).toBeNull();
		expect(lerParametrosDaFazenda({ empresa: '<script>alert(1)</script>', fazenda: '1' })).toBeNull();
	});

	it('caso infeliz: id maior que 19 dígitos é recusado antes de virar número', () => {
		expect(lerParametrosDaFazenda({ empresa: '1'.repeat(20), fazenda: '1' })).toBeNull();
	});
});
