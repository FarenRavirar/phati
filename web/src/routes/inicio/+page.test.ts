import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';

// SSR só mostra a casca: a lista de fazendas vem de /escopo no navegador. A checagem de sessão é do axum (`GET /`).
describe('tela de início do SvelteKit (T6.1, decisão de 2026-12-23)', () => {
	const { body } = render(Pagina);

	it('tem a casca com a navegação e o texto de início', () => {
		expect(body).toContain('aria-label="Navegação"');
		expect(body).toContain('<h1>Início</h1>');
		expect(body).toContain('Escolha uma fazenda na lista ao lado para abrir o mapa.');
	});

	it('não traz fazenda nem empresa no HTML estático (dado só depois da sessão)', () => {
		expect(body).not.toContain('/empresa/');
	});
});

// Convites no Início: a rede e os erros estão em lib/convites/convites.test.ts; aqui, a ligação na tela.
describe('convites no Início (painel e link de pendentes)', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

	it('falha ao carregar mostra erro, não "sem convites" (o painel só existe com a lista)', () => {
		expect(fonte).toContain('{#if falhaConvites}');
		expect(fonte).toContain('TEXTOS.falhaCarregar');
	});

	it('aceitar recarrega o seletor da casca; recusar não', () => {
		expect(fonte).toContain("if (acao === 'aceitar') pedirRecarregarEscopo();");
	});

	// Teste de fonte (sem DOM no vitest): o bloqueio sai só no finally, depois da releitura, em sucesso e falha.
	it('mantém o bloqueio até a releitura terminar (sucesso e falha), sem liberar antes do carregarConvites', () => {
		expect(fonte).toMatch(/await carregarConvites\(\);\s*\}\s*finally\s*\{\s*ocupado = null;\s*\}/);
		expect(fonte).not.toMatch(/ocupado = null;\s*\n\s*const resultado/);
	});

	it('o caminho de sessão expirada também libera o bloqueio (finally), sem reler a lista', () => {
		expect(fonte).toMatch(/irParaLogin\(\);\s*return;\s*\}[\s\S]*finally\s*\{\s*ocupado = null;/);
	});

	it('link de pendentes só com 1 ou mais, para /pessoas/convites/', () => {
		expect(fonte).toContain('{#if pendentes > 0}');
		expect(fonte).toContain('href="/pessoas/convites/"');
	});

	// A contagem vem do total da resposta paginada (GET /convites-enviados), não do tamanho da página 1.
	it('a contagem de pendentes usa o total da resposta paginada, não o tamanho da página', () => {
		expect(fonte).toContain('pendentes = resultado.lista.total;');
		expect(fonte).not.toContain('resultado.itens.length');
	});

	it('título e subtítulo do painel vêm do texto do Django', () => {
		expect(fonte).toContain('TEXTOS.tituloInicio');
		expect(fonte).toContain('TEXTOS.subtituloInicio(convites.length)');
	});
});
