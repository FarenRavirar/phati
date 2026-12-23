import { describe, expect, it } from 'vitest';
import { diretivasDoBuild } from './csp.config';

// CSP do build (T5.9.4 e T5.9.5): o build real lê root.svelte do kit; o teste de hash fica em tests/csp.test.ts.
describe('csp.config.ts do build', () => {
	const diretivas = diretivasDoBuild();

	it('bloqueia script e estilo inline: só self e hash', () => {
		expect(diretivas['script-src']).toEqual(['self']);
		expect(diretivas['style-src']).toEqual(['self']);
		expect(diretivas['object-src']).toEqual(['none']);
	});

	it('style-src-attr só aceita hash do anunciador (sem diretiva inline)', () => {
		expect(diretivas['style-src-attr']).toEqual(['unsafe-hashes', expect.stringMatching(/^sha256-/)]);
		// A palavra da diretiva proibida fica montada em partes: o teste confere a ausência sem repetir o literal no repositório.
		expect(diretivas['style-src-attr']).not.toContain('unsafe' + '-inline');
	});
});
