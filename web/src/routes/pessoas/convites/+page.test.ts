import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';

// SSR só mostra a casca e o estado de carregamento: a lista vem de /convites-enviados no navegador.
describe('tela /pessoas/convites (convites pendentes)', () => {
	const { body } = render(Pagina);

	it('caminho feliz: tem a casca, o título Pessoas e o estado de carregamento (nada de "sem convites" antes da lista)', () => {
		expect(body).toContain('aria-label="Navegação"');
		expect(body).toContain('<h1>Pessoas</h1>');
		expect(body).toContain('Carregando convites.');
		expect(body).not.toContain('Nenhum convite sem resposta.');
	});

	it('a rota é estática e segue o SSR padrão (sem ssr = false), para sair pelo build', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toContain('ssr');
		expect(fonte).toContain("definirTrilhaDoTopo(['Gestão', 'Pessoas'])");
	});

	it('acesso negado por URL direta sem sessão leva ao login com o caminho de volta', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`)');
	});

	// Paginação no servidor: a tela pede `?pagina=` e usa o total e o limite da resposta (nada de fatiar no cliente).
	it('paginação do servidor (pede a página e usa total e limite) e mensagem de falha separada do vazio', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('buscarEnviados(pagina)');
		expect(fonte).toContain('Math.ceil(lista.total / lista.limite)');
		expect(fonte).toContain('trocarPagina(pagina + 1)');
		expect(fonte).not.toContain('paginar(');
		expect(fonte).toContain('{:else if falha}');
	});

	// Teste de fonte (sem DOM no vitest): o bloqueio dos botões sai só depois da releitura, em sucesso e falha.
	it('mantém o bloqueio até a releitura terminar (sucesso e falha)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toMatch(/await carregar\(\);\s*\}\s*finally\s*\{\s*ocupado = null;\s*\}/);
		expect(fonte).not.toMatch(/ocupado = null;\s*\n\s*if \(resultado\.ok\)/);
	});

	// O foco vai para o cabeçalho fixo (fora da lista que some na releitura), não se perde no botão desabilitado.
	it('não perde o foco após recarregar: foca o cabeçalho depois da releitura', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('bind:this={cabecalho}');
		expect(fonte).toMatch(/finally\s*\{\s*ocupado = null;\s*\}\s*\n\s*\/\/[^\n]*\n\s*await tick\(\);\s*\n\s*cabecalho\?\.focus\(\);/);
	});
});
