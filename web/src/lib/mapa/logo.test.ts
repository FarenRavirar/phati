import { describe, expect, it } from 'vitest';
import { LOGO_GOOGLE } from './logo';

describe('logo do Google do crédito (paridade com mapa.html:35)', () => {
	// Mutação medida: apontar o glob para outro arquivo deixa LOGO_GOOGLE vazio e este teste falha.
	it('aponta para o SVG do Django, resolvido pelo build', () => {
		expect(LOGO_GOOGLE).toMatch(/google-maps-logo[^/]*\.svg$/);
	});
});
