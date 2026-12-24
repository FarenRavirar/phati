import { describe, expect, it } from 'vitest';
import {
	lerRasters,
	lerRespostaCoordenada,
	textoDoEstadoCoordenada,
	urlCoordenada,
	urlDoTileRaster,
	validarCoordenadaDigitada
} from './raster';

const valorRaster = {
	raster_id: 3,
	camada: 'MDT sintetico',
	atributo: 'banda 1',
	sub_area_id: null,
	valor: 412.5,
	unidade: 'm',
	fonte: 'Levantamento sintetico',
	data_referencia: '2026-01-15',
	metodo: 'interpolacao',
	origem: 'Estimativa'
};

describe('lerRespostaCoordenada (R21, R24, R25)', () => {
	it('caso feliz: valor traz unidade, fonte, data, método e origem da estimativa', () => {
		const lida = lerRespostaCoordenada({ estado: 'valor', crs: 'EPSG:4326', lon: -48, lat: -15, valor: valorRaster });
		expect(lida.estado).toBe('valor');
		expect(lida.valor?.valor).toBe(412.5);
		expect(lida.valor?.origem).toBe('Estimativa');
		expect(lida.valor?.metodo).toBe('interpolacao');
	});

	it('nodata, fora da extensão e ausente não têm valor: nunca viram zero', () => {
		for (const estado of ['nodata', 'fora_da_extensao', 'ausente']) {
			const lida = lerRespostaCoordenada({ estado, crs: 'EPSG:4674', lon: 1, lat: 2, valor: null });
			expect(lida.valor).toBeNull();
			expect(lida.crs).toBe('EPSG:4674');
		}
	});

	it('infeliz: estado fora da lista, valor sem número ou resposta sem coordenada são recusados', () => {
		expect(() => lerRespostaCoordenada({ estado: 'zero', crs: 'EPSG:4326', lon: 1, lat: 2, valor: null })).toThrow('coordenada fora da forma');
		expect(() => lerRespostaCoordenada({ estado: 'valor', crs: 'EPSG:4326', lon: 1, lat: 2, valor: { raster_id: 3 } })).toThrow('coordenada fora da forma');
		expect(() => lerRespostaCoordenada({ estado: 'valor', crs: 'EPSG:4326', valor: valorRaster })).toThrow('coordenada fora da forma');
	});

	it('textos de cada estado são distintos (nodata, fora da extensão e ausente)', () => {
		const textos = new Set(['valor', 'nodata', 'fora_da_extensao', 'ausente'].map((e) => textoDoEstadoCoordenada(e as never)));
		expect(textos.size).toBe(4);
	});

	it('nodata mostra "Sem dado neste ponto." sem o marcador técnico (decisão do mantenedor, 2026-12-23)', () => {
		expect(textoDoEstadoCoordenada('nodata')).toBe('Sem dado neste ponto.');
	});
});

describe('validarCoordenadaDigitada (R24)', () => {
	it('caso feliz: coordenada decimal dentro da faixa passa', () => {
		expect(validarCoordenadaDigitada('-48.1234567', '-15.5')).toBeNull();
	});

	it('infeliz: vazio, texto, mais de 7 casas, mais de 12 caracteres e fora da faixa são recusados', () => {
		expect(validarCoordenadaDigitada('', '1')).toBe('Longitude é obrigatória.');
		expect(validarCoordenadaDigitada('1', 'abc')).toBe('Latitude deve ser um número decimal.');
		expect(validarCoordenadaDigitada('1.12345678', '1')).toBe('Longitude tem mais de 7 casas decimais.');
		expect(validarCoordenadaDigitada('-1234567.1234', '1')).toBe('Longitude tem mais de 12 caracteres.');
		expect(validarCoordenadaDigitada('181', '1')).toBe('Longitude fora da faixa.');
		expect(validarCoordenadaDigitada('1', '-91')).toBe('Latitude fora da faixa.');
	});
});

describe('urlDoTileRaster e urlCoordenada (R22, R24)', () => {
	it('tile e consulta vão pela rota da fazenda, com CRS e coordenada no formato do contrato', () => {
		expect(urlDoTileRaster('10', '20', 3)).toBe('/empresa/10/fazenda/20/raster/3/tile/{z}/{x}/{y}');
		expect(urlDoTileRaster('9007199254740993', '20', 3)).toBe('/empresa/9007199254740993/fazenda/20/raster/3/tile/{z}/{x}/{y}');
		expect(urlCoordenada('10', '20', 'EPSG:4326', -48, -15.5)).toBe(
			'/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=-48.0000000&lat=-15.5000000'
		);
	});
});

describe('lerRasters (R22)', () => {
	it('caso feliz e lista ausente; item fora da forma derruba a leitura', () => {
		expect(lerRasters(undefined)).toEqual([]);
		const [lido] = lerRasters([{ id: 3, nome: 'MDT', sub_area_id: null, fonte: 'F', data_referencia: '2026-01-15', unidade: 'm', metodo: 'm' }]);
		expect(lido.nome).toBe('MDT');
		expect(lido.subAreaId).toBeNull();
		expect(() => lerRasters([{ nome: 'sem id' }])).toThrow('raster fora da forma');
		expect(() => lerRasters('x')).toThrow('rasters fora da forma');
	});
});
