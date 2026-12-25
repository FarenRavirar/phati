import { describe, expect, it } from 'vitest';
import { erroDoMapaEhFatal } from './erro';

// Erro do motor (mapa.js:223): erro de tile é da imagem e não derruba o mapa; qualquer outro erro é fatal e mostra o aviso.
describe('erroDoMapaEhFatal (aviso "Não foi possível abrir o mapa", componentes/mapa.html:31)', () => {
	it('caso feliz: erro de tile não é fatal, o mapa segue', () => {
		expect(erroDoMapaEhFatal({ tile: { z: 1, x: 0, y: 0 } })).toBe(false);
	});

	it('caso infeliz: erro sem tile (estilo, fonte, motor) é fatal', () => {
		expect(erroDoMapaEhFatal({ error: new Error('estilo inválido') })).toBe(true);
	});

	it('caso infeliz: evento ausente é fatal (nunca silenciar um erro sem informação)', () => {
		expect(erroDoMapaEhFatal(undefined)).toBe(true);
		expect(erroDoMapaEhFatal(null)).toBe(true);
	});
});
