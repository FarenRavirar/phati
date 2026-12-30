import { readFileSync } from 'node:fs';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Casca from './Casca.svelte';
import { definirTrilhaDoTopo } from './trilha.svelte';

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
		expect(body).toMatch(/<button[^>]*>[\s\S]*?Sair<\/button>/);
	});

	it('caminho infeliz: antes do /escopo chegar, mostra carregando e não lista nada', () => {
		expect(body).toContain('Carregando fazendas.');
		expect(body).not.toMatch(/<h2[\s>]/);
	});

	it('a gaveta traz o estado e o texto visível do botão de menu (até 600 px o botão é o único acesso)', () => {
		expect(body).toContain('aria-expanded="false"');
		expect(body).toMatch(/<button[^>]*class="botao-gaveta[^"]*"[^>]*>[\s\S]*?Menu\s*<\/button>/);
		expect(body).not.toContain('so-leitor');
	});

	// Trilha do topo (casca.html:58-75): a página define o texto; sem definição, nada aparece. Texto, sem link.
	describe('trilha do topo', () => {
		it('caminho feliz: com a trilha definida pela página, mostra as partes em texto, a última com aria-current', () => {
			definirTrilhaDoTopo(['Empresa Sintetica', 'Fazenda Fixture']);
			const { body: comTrilha } = render(Casca, { props: { children: conteudo } });
			definirTrilhaDoTopo([]);
			expect(comTrilha).toMatch(/<nav aria-label="Você está em"><ol class="ag-trilha">/);
			expect(comTrilha).toContain('<li>Empresa Sintetica</li>');
			expect(comTrilha).toMatch(/<li aria-current="page">Fazenda Fixture<\/li>/);
			expect(comTrilha).not.toMatch(/<nav[^>]*aria-label="Você está em"[\s\S]*<a /);
		});

		it('caminho infeliz: sem trilha definida, não há nav da trilha no topo', () => {
			definirTrilhaDoTopo([]);
			expect(body).not.toContain('aria-label="Você está em"');
		});
	});

	// Sessão vencida leva ao login com o caminho atual (proximo); o load só roda no navegador, então confere-se a fonte.
	it('sessão vencida manda ao login com proximo (mutação: voltar ao /entrar sem proximo falha aqui)', () => {
		const fonte = readFileSync(new URL('./Casca.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`)');
		expect(fonte).not.toContain("'/entrar?aviso=sessao_expirada'");
	});

	// Convite aceito no Início pede nova leitura do /escopo: a casca observa a versão e relê sem remontar a tela.
	it('a casca relê o /escopo quando a versão do escopo muda (convite aceito)', () => {
		const fonte = readFileSync(new URL('./Casca.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('versaoDoEscopo.valor');
		expect(fonte).toContain('untrack(() => void carregar())');
	});

	// Link da fazenda com recarga: a CSP do satélite vem do documento, então a troca de tela não pode ser client-side.
	it('o link da fazenda força recarga completa (data-sveltekit-reload), para a CSP do satélite valer', () => {
		const fonte = readFileSync(new URL('./Casca.svelte', import.meta.url), 'utf8');
		expect(fonte).toMatch(/<a class="ag-nav-item" href="\/empresa\/\{empresa\.id\}\/fazenda\/\{fazenda\.id\}" data-sveltekit-reload>/);
	});

	// Gestão da empresa vem do `menu` do /escopo (linksDoMenu), e não de uma lista fixa no componente (mutação: chumbar o link falha aqui).
	it('os links de gestão saem de linksDoMenu, dado do servidor', () => {
		const fonte = readFileSync(new URL('./Casca.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('{#each linksDoMenu(empresa) as link (link.href)}');
		const linkGestao = /<a class="ag-nav-item" href=\{link\.href\} data-sveltekit-reload>/;
		expect(fonte).toMatch(linkGestao);
		expect(fonte).not.toContain('href="/pessoas?empresa=');
	});

	// Molde visual da 012 (R15): a casca usa as classes do Django. A gaveta nasce fechada (sem data-gaveta); o estado vem do botão Menu.
	it('caminho feliz: a casca usa as classes do molde da 012 e a logo AgriOn', () => {
		expect(body).toMatch(/class="ag-casca" data-js/);
		expect(body).toContain('class="ag-sidebar"');
		expect(body).toContain('class="ag-topo"');
		expect(body).toContain('class="ag-conteudo"');
		expect(body).toContain('alt="AgriOn"');
	});

	it('caminho infeliz: com a gaveta fechada, o ag-casca não traz data-gaveta (sem ele a barra lateral fica fora da tela abaixo de 64rem)', () => {
		expect(body).not.toMatch(/data-gaveta/);
	});

	it('nenhuma marcação de HTML cru: sem {@html} e sem estilo inline', () => {
		expect(body).not.toContain(' style="');
	});
	// Escape fecha a gaveta e devolve o foco ao Menu (casca.js: fecharGaveta(true)). O teclado roda no navegador: confere-se a fonte.
	it('Escape com a gaveta aberta fecha e foca o botão Menu; sem gaveta aberta, não faz nada (mutação: sem o foco ou sem o ouvinte falha aqui)', () => {
		const fonte = readFileSync(new URL('./Casca.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('<svelte:window onkeydown={aoPressionarTecla} />');
		expect(fonte).toMatch(/if \(evento\.key !== 'Escape' \|\| !gavetaAberta\) return;\s*gavetaAberta = false;\s*botaoMenu\?\.focus\(\);/);
		expect(fonte).toContain('bind:this={botaoMenu}');
	});

	// O link "Cadastrar empresa" só aparece se o servidor disser que pode (`podeCriarEmpresa`); no SSR ele não existe ainda.
	it('o link Cadastrar empresa depende da permissão do servidor, não de papel fixo', () => {
		const fonte = readFileSync(new URL('./Casca.svelte', import.meta.url), 'utf8');
		expect(body).not.toContain('Cadastrar empresa');
		expect(fonte).toContain('void podeCriarEmpresa().then((pode) => (podeCriar = pode));');
		expect(fonte).toContain('{#if podeCriar}');
		expect(fonte).toContain('href="/empresas/nova"');
	});
});
