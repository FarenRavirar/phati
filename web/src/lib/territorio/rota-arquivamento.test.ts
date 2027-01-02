import { describe, expect, it } from 'vitest';
import { carregarEmpresa, carregarFazenda, carregarSubarea } from './rota-arquivamento';

type Parametros = Partial<Record<'empresa' | 'fazenda' | 'sub_area', string>>;

const chamar = (funcao: (evento: never) => unknown, params: Parametros): void => {
	funcao({ params } as never);
};

describe('loads das rotas de arquivar/desarquivar', () => {
	it('ids positivos passam sem erro', () => {
		expect(chamar(carregarEmpresa, { empresa: '10' })).toBeUndefined();
		expect(chamar(carregarFazenda, { empresa: '10', fazenda: '20' })).toBeUndefined();
		expect(chamar(carregarSubarea, { empresa: '10', fazenda: '20', sub_area: '30' })).toBeUndefined();
	});

	it('id hostil, zero ou ausente lança 404', () => {
		for (const params of [{ empresa: '0' }, { empresa: 'abc' }, {}]) {
			expect(() => chamar(carregarEmpresa, params)).toThrow();
		}
		expect(() => chamar(carregarFazenda, { empresa: '10', fazenda: '0' })).toThrow();
		expect(() => chamar(carregarSubarea, { empresa: '10', fazenda: '20', sub_area: 'x' })).toThrow();
	});
});
