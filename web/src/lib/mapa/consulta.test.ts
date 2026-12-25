import { describe, expect, it } from 'vitest';
import { TEXTO_FICHA_VAZIA, textoDasCoordenadasDaConsulta } from './consulta';

describe('textoDasCoordenadasDaConsulta (mapa.js:461)', () => {
	it('mostra latitude e longitude com 5 casas, em pt-BR', () => {
		expect(textoDasCoordenadasDaConsulta(-15, -48)).toBe('Latitude -15,00000, longitude -48,00000');
	});

	it('o texto da ficha vazia é o mesmo do modelo do Django', () => {
		expect(TEXTO_FICHA_VAZIA).toBe('A ficha, as fontes e as ressalvas aparecem aqui.');
	});
});
