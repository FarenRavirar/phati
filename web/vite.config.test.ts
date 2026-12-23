import { describe, expect, it } from 'vitest';
import config from './vite.config';

// Configuração do Vite (T5.9.4): o build sai em build/ para o axum, com CSP por hash e os testes em tests/ e src/.
describe('vite.config.ts do front', () => {
	const plugins = (config.plugins ?? []).flat() as { name?: string }[];

	it('liga pelo menos um plugin (o do SvelteKit)', () => {
		expect(plugins.length).toBeGreaterThan(0);
	});

	it('inclui os testes de tests/ e os de src/ e na raiz', () => {
		const incluidos = (config.test?.include ?? []) as string[];
		expect(incluidos).toContain('tests/**/*.test.ts');
		expect(incluidos).toContain('src/**/*.test.ts');
		expect(incluidos).toContain('*.test.ts');
	});

	it('não inclui spec do Playwright no vitest (caso infeliz)', () => {
		const incluidos = (config.test?.include ?? []) as string[];
		expect(incluidos.some((padrao) => padrao.includes('spec'))).toBe(false);
	});
});
