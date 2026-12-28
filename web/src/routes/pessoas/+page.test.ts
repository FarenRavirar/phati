import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';

// SSR mostra a casca e o estado de carregamento; a lista vem de /pessoas no navegador.
describe('tela /pessoas (aba Todas)', () => {
	const { body } = render(Pagina);

	it('caminho feliz: tem a casca, o título Pessoas, a aba Todas e o estado de carregamento', () => {
		expect(body).toContain('aria-label="Navegação"');
		expect(body).toContain('<h1>Pessoas</h1>');
		expect(body).toContain('Carregando pessoas.');
	});

	it('antes da montagem (empresa ainda não lida) não mostra "não encontrado" nem a aba', () => {
		expect(body).not.toContain('Página não encontrada');
	});

	// A aba só existe depois da montagem (a lista é da tela de navegador): confere no código-fonte da tela.
	it('a aba Convites pendentes aponta para a tela de convites', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('href="/pessoas/convites"');
	});

	it('a rota segue o SSR padrão e lê a empresa da URL, sem papel fixo', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toContain('ssr');
		expect(fonte).toContain("new URLSearchParams(window.location.search).get('empresa')");
	});

	it('acesso negado (403) e não encontrado (404) viram texto de erro, e sessão vencida vai ao login', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain("motivo === 'negado'");
		expect(fonte).toContain("motivo === 'nao_encontrado'");
		expect(fonte).toContain('urlDeLoginPorSessao(');
	});

	it('último acesso usa <time> com datetime e title, e as concessões extras vão no details "mais N"', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('<time datetime={ultimo.datetime} title={ultimo.titulo}>');
		expect(fonte).toContain('<details class="ag-mais-concessoes">');
		expect(fonte).toContain('textoMaisConcessoes(partes.restantes.length)');
	});

	it('coluna de último acesso só aparece quando a API a manda', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('ultimo_acesso !== undefined');
		expect(fonte).toContain('{#if mostrarUltimo}<th');
		expect(fonte).toContain('{#if mostrarUltimo}\n										<td>');
	});

	it('a ação Redefinir senha só existe quando o item traz redefinir, e pede confirmação antes do POST', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('{#if pessoa.redefinir}');
		expect(fonte).toContain('confirmando = pessoa');
		expect(fonte).toContain('pedirRedefinicao(empresa, alvo.id)');
	});
});
