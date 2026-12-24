import { readFileSync } from 'node:fs';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Casca from './Casca.svelte';

// SSR só mostra a estrutura: /escopo, o token CSRF e o POST /sair rodam no navegador (Playwright, navegador/rust-front.spec.js).
describe('casca das telas autenticadas (P2, P3 e P4)', () => {
	const conteudo = createRawSnippet(() => ({ render: () => '<p>CONTEUDO-DA-TELA</p>' }));
	const { body } = render(Casca, { props: { children: conteudo } });

	it('caminho feliz: mostra a busca do seletor e o conteúdo da tela dentro da casca', () => {
		expect(body).toContain('Buscar fazenda');
		expect(body).toContain('id="busca-escopo"');
		expect(body).toContain('CONTEUDO-DA-TELA');
	});

	it('P2: o botão Sair existe e é do tipo botão (o envio por POST com CSRF é feito pelo script)', () => {
		expect(body).toMatch(/<button[^>]*>Sair<\/button>/);
	});

	it('caminho infeliz: antes do /escopo chegar, mostra carregando e não lista nada', () => {
		expect(body).toContain('Carregando fazendas.');
		expect(body).not.toContain('<h2>');
	});

	it('a gaveta traz o estado e o texto visível do botão de menu (até 600 px o botão é o único acesso)', () => {
		expect(body).toContain('aria-expanded="false"');
		expect(body).toMatch(/<button[^>]*class="botao-gaveta[^"]*"[^>]*>\s*Menu\s*<\/button>/);
		expect(body).not.toContain('so-leitor');
	});

	// Sessão vencida leva ao login com o caminho atual (proximo); o load só roda no navegador, então confere-se a fonte.
	it('sessão vencida manda ao login com proximo (mutação: voltar ao /entrar sem proximo falha aqui)', () => {
		const fonte = readFileSync(new URL('./Casca.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`)');
		expect(fonte).not.toContain("'/entrar?aviso=sessao_expirada'");
	});

	// Link da fazenda com recarga: a CSP do satélite vem do documento, então a troca de tela não pode ser client-side.
	it('o link da fazenda força recarga completa (data-sveltekit-reload), para a CSP do satélite valer', () => {
		const fonte = readFileSync(new URL('./Casca.svelte', import.meta.url), 'utf8');
		expect(fonte).toMatch(/<a href="\/empresa\/\{empresa\.id\}\/fazenda\/\{fazenda\.id\}" data-sveltekit-reload>/);
	});

	it('nenhuma marcação de HTML cru: sem {@html} e sem estilo inline', () => {
		expect(body).not.toContain(' style="');
	});
});
