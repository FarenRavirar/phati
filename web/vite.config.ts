import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';
import { diretivasDoBuild } from './csp.config.ts';

// SvelteKit 3 lê a configuração pelo plugin do Vite (svelte.config.js não é mais aceito).
// Saída estática em `build/`, servida pelo axum; sem Node em produção.
export default defineConfig({
	plugins: [
		sveltekit({
			adapter: adapter({ pages: 'build', assets: 'build', fallback: 'spa.html', strict: true }),
			csp: { mode: 'hash', directives: diretivasDoBuild() }
		})
	],
	test: {
		include: ['tests/**/*.test.ts', 'src/**/*.test.ts', '*.test.ts']
	}
});
