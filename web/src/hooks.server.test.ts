import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { handle } from './hooks.server';

// Casca real (app.html) com o <head> da página injetado no lugar de %sveltekit.head%, como o kit faz no prerender.
const APP_HTML = readFileSync(new URL('./app.html', import.meta.url), 'utf8');
const titulos = (html: string) => html.match(/<title>[^<]*<\/title>/g) ?? [];

type TransformPageChunk = (input: { html: string; done: boolean }) => string | undefined;

// resolve falso: monta a página com o head dada e aplica o transformPageChunk que o hook registrou.
const resolveFalso =
	(headDaPagina: string) =>
	async (_event: unknown, opcoes?: { transformPageChunk?: TransformPageChunk }) => {
		const html = APP_HTML.replace('%sveltekit.head%', headDaPagina).replace('%sveltekit.body%', '');
		return opcoes?.transformPageChunk
			? (opcoes.transformPageChunk({ html, done: true }) ?? html)
			: html;
	};

const chamar = async (headDaPagina: string) =>
	(await handle({ event: {}, resolve: resolveFalso(headDaPagina) } as never)) as unknown as string;

describe('hook de título (handle em hooks.server.ts)', () => {
	it('com título de página, sai um só <title>: o da página', async () => {
		const html = await chamar('<title>Entrar · GeoPortal</title>');
		expect(titulos(html)).toEqual(['<title>Entrar · GeoPortal</title>']);
	});

	it('sem título de página, o padrão da casca fica', async () => {
		const html = await chamar('');
		expect(titulos(html)).toEqual(['<title>GeoPortal</title>']);
	});

	it('controle: sem o hook ligado, a página com título próprio sai com dois', async () => {
		const html = APP_HTML.replace('%sveltekit.head%', '<title>Entrar · GeoPortal</title>');
		expect(titulos(html)).toHaveLength(2);
	});
});
