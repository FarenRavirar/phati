import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Versões fixadas pela decisão da 020 (plan.md, "Front web SvelteKit"): sem faixa (^, ~, >=).
const FIXADAS: Record<string, string> = {
	'@sveltejs/kit': '3.5.3',
	svelte: '5.62.0',
	'@sveltejs/adapter-static': '4.0.1',
	'maplibre-gl': '6.23.0',
	vite: '8.4.4',
	typescript: '7.1.2'
};

const pacote = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
};
const todas = { ...pacote.dependencies, ...pacote.devDependencies };

describe('versões fixas do front', () => {
	it('cada pacote da decisão está na versão exata', () => {
		for (const [nome, versao] of Object.entries(FIXADAS)) {
			expect(todas[nome], nome).toBe(versao);
		}
	});

	it('uma faixa de versão é recusada (caso infeliz)', () => {
		const faixas = Object.values(todas).filter((v) => /^[\^~<>*]|x$/.test(v));
		expect(faixas).toEqual([]);
	});
});
