import { describe, expect, it } from 'vitest';
import { ajustarMargemDaCamera, centralizarNoToque, enquadrarFazenda } from './camera';
import { margemDaCamera } from './enquadramento';

// Mapa falso: registra as chamadas que a câmera faria no MapLibre.
function mapaFalso(padding: Record<string, number> = { top: 24, right: 24, bottom: 24, left: 336 }) {
	const chamadas: { metodo: string; args: unknown[] }[] = [];
	return {
		chamadas,
		getPadding: () => padding,
		easeTo: (opcoes: Record<string, unknown>) => chamadas.push({ metodo: 'easeTo', args: [opcoes] }),
		fitBounds: (caixa: unknown, opcoes: Record<string, unknown>) => chamadas.push({ metodo: 'fitBounds', args: [caixa, opcoes] }),
	};
}

describe('centralizarNoToque (mapa.js:665)', () => {
	it('em tela estreita vai para o ponto tocado com a folha aberta (75% embaixo)', () => {
		const mapa = mapaFalso();
		centralizarNoToque(mapa, { lng: -47, lat: -15 }, 320, 568, true);
		expect(mapa.chamadas).toEqual([{ metodo: 'easeTo', args: [{ center: { lng: -47, lat: -15 }, padding: margemDaCamera(320, 568, true) }] }]);
	});

	it('acima de 768 px não centraliza (o toque não move a câmera)', () => {
		const mapa = mapaFalso();
		centralizarNoToque(mapa, { lng: -47, lat: -15 }, 1280, 720, true);
		expect(mapa.chamadas).toEqual([]);
	});
});

describe('ajustarMargemDaCamera (mapa.js:415-420)', () => {
	it('abrir a ficha em tela estreita põe a folha embaixo', () => {
		const mapa = mapaFalso({ top: 24, right: 24, left: 24, bottom: 258 });
		ajustarMargemDaCamera(mapa, 320, 568, true);
		expect(mapa.chamadas).toEqual([{ metodo: 'easeTo', args: [{ padding: margemDaCamera(320, 568, true) }] }]);
	});

	it('sem diferença de margem não anima', () => {
		const mapa = mapaFalso(margemDaCamera(320, 568, false));
		ajustarMargemDaCamera(mapa, 320, 568, false);
		expect(mapa.chamadas).toEqual([]);
	});
});

describe('enquadrarFazenda (mapa.js:572 e :640)', () => {
	it('a margem é absoluta: não soma a que a câmera já guarda', () => {
		const mapa = mapaFalso({ top: 24, right: 24, bottom: 24, left: 336 });
		enquadrarFazenda(mapa, [[0, 0], [1, 1]], 1280, 720, false);
		expect(mapa.chamadas).toEqual([
			{ metodo: 'fitBounds', args: [[[0, 0], [1, 1]], { padding: margemDaCamera(1280, 720, false), absolutePadding: true, maxZoom: 16 }] },
		]);
	});
});
