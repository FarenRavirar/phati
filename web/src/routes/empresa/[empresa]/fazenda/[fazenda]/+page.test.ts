import { readFileSync } from 'node:fs';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

// Estrutura do mapa (T5.9.7, paridade com a página Django). O desenho do mapa, a ficha e o satélite rodam no navegador:
// navegador/rust-mapa-ui.spec.js cobre esses caminhos com Playwright na rota real.
describe('página do mapa da fazenda (T5.9.7)', () => {
	const { body } = render(Pagina);

	it('mantém os ids e os textos da página atual (Enquadrar, Minha localização, Camadas, Legenda, Ficha)', () => {
		for (const trecho of [
			'id="mapa"',
			'id="lista-camadas"',
			'id="legenda"',
			'id="alertas"',
			'id="ficha"',
			'id="ficha-itens"',
			'id="credito-fundo"',
			'Enquadrar extensão',
			'Minha localização',
			'Camadas',
			'Legenda',
			'Ficha'
		]) {
			expect(body).toContain(trecho);
		}
	});

	it('satélite começa escondido: só aparece com o fundo Google ativo no catálogo', () => {
		expect(body).toMatch(/id="fundo-google"[^>]*hidden/);
	});

	it('ficha começa escondida e o status começa em carregando', () => {
		expect(body).toMatch(/id="ficha"[^>]*hidden/);
		expect(body).toContain('Mapa carregando.');
	});

	it('não renderiza no servidor e não tem prerender por id (caso de rota dinâmica)', () => {
		expect(rota.ssr).toBe(false);
		expect(rota.prerender).toBe(false);
		expect(rota.trailingSlash).toBe('never');
	});

	it('lista de camadas sem marcador de lista (list-style: none, como na página Django)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		const { css } = compile(fonte, { filename: '+page.svelte' });
		expect(css?.code).toMatch(/#lista-camadas[^{]*\{[^}]*list-style:\s*none/);
	});
});
