import { describe, expect, it } from 'vitest';
import { SEM_INFORMACAO } from './modelo';
import { lerAreaDaUrl, lerFichaDaArea, linhasDaFicha, urlDaFichaDaArea } from './ficha-area';

const forma = {
	id: 101,
	nome: 'Subarea Sintetica Filha',
	arquivada: false,
	rotulo_pai: 'Quadra',
	pai: 'Subarea Sintetica Raiz',
	area: null,
	cultura: null,
	fonte: null
};

describe('lerAreaDaUrl', () => {
	it('aceita número positivo do ?area=', () => {
		expect(lerAreaDaUrl('101')).toBe(101);
	});

	it('recusa ausente, vazio, zero, sinal, texto, injeção e número longo', () => {
		for (const bruto of [null, undefined, '', '0', '-1', '1.5', 'abc', '1 OR 1=1', '1234567890123456789', '01']) {
			expect(lerAreaDaUrl(bruto), String(bruto)).toBeNull();
		}
	});
});

describe('urlDaFichaDaArea', () => {
	it('monta a rota do servidor com os ids já validados', () => {
		expect(urlDaFichaDaArea('10', '20', 101)).toBe('/empresa/10/fazenda/20/area/101');
	});
});

describe('lerFichaDaArea', () => {
	it('lê a forma do servidor', () => {
		const ficha = lerFichaDaArea(forma);
		expect(ficha.nome).toBe('Subarea Sintetica Filha');
		expect(ficha.rotuloPai).toBe('Quadra');
	});

	it('forma errada lança erro (caminho infeliz)', () => {
		expect(() => lerFichaDaArea({ ...forma, nome: 7 })).toThrow('fora da forma');
		expect(() => lerFichaDaArea({ ...forma, arquivada: 'nao' })).toThrow('fora da forma');
		expect(() => lerFichaDaArea(null)).toThrow('fora da forma');
	});
});

describe('linhasDaFicha', () => {
	it('mostra Área com "Sem dados" e os demais com "Sem informação" quando ausentes', () => {
		const linhas = linhasDaFicha(lerFichaDaArea(forma));
		expect(linhas).toEqual([
			['Área', 'Sem dados'],
			['Cultura', SEM_INFORMACAO],
			['Quadra', 'Subarea Sintetica Raiz'],
			['Fonte', SEM_INFORMACAO]
		]);
	});

	it('nível pai ausente e pai oculto saem como "Sem informação", nunca vazio', () => {
		const linhas = linhasDaFicha(lerFichaDaArea({ ...forma, rotulo_pai: null, pai: '   ' }));
		expect(linhas[2]).toEqual([SEM_INFORMACAO, SEM_INFORMACAO]);
	});

	it('valor de texto com HTML sai literal, sem interpretar', () => {
		const linhas = linhasDaFicha(lerFichaDaArea({ ...forma, pai: '<script>alert(1)</script>' }));
		expect(linhas[2][1]).toBe('<script>alert(1)</script>');
	});
});
