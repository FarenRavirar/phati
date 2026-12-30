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

	// O botão de entrada só existe com `pode_convidar` do servidor (nunca por papel fixo no front); negativo: sem o flag, sem botão.
	it('botão Convidar pessoa aponta para a tela de convite e só aparece com lista.pode_convidar', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('{#if lista?.pode_convidar}');
		expect(fonte).toContain('href="/pessoas/convidar?empresa={empresa}"');
		expect(fonte).toContain('{TEXTOS.convidar}');
		expect(body).not.toContain('Convidar pessoa');
	});

	it('a rota segue o SSR padrão e relê a empresa da URL quando ?empresa= muda, limpando o estado antigo', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toContain('ssr');
		expect(fonte).toContain("page.url.searchParams.get('empresa')");
		expect(fonte).toContain('$effect(() =>');
		expect(fonte).toContain('resultado = null;');
		expect(fonte).toContain('pagina = 1;');
	});

	it('paginação fica bloqueada durante qualquer carga', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('disabled={carregando || pagina <= 1}');
		expect(fonte).toContain('disabled={carregando || pagina >= paginas}');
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

	// Defeito medido em 1280x720: sem nowrap, o botão da coluna de 56 px quebrava letra por letra. A célula leva a classe que segura o botão numa linha.
	it('a célula de ações segura o botão Redefinir senha numa linha (classe ag-celula-acoes)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('<td class="ag-celula-acoes">\n\t\t\t\t\t\t\t\t\t\t{#if pessoa.redefinir}');
	});

	it('a ação Redefinir senha só existe quando o item traz redefinir, e pede confirmação antes do POST', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('{#if pessoa.redefinir}');
		expect(fonte).toContain('confirmando = pessoa');
		expect(fonte).toContain('pedirRedefinicao(empresa, alvo.id)');
	});

	// Sem tela de convite na web, a página não tem link para /convidar (nem no cabeçalho, nem no vazio), com ou sem pode_convidar.
	// Antes da tela de convite não havia link; agora o link existe, mas só com `pode_convidar` do servidor (ver o teste do botão).
	it('o subtítulo traz a empresa e não há link de convidar fora da condição do servidor', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toContain('urlConvidar');
		expect(fonte).toContain('TEXTOS.descricao(lista.empresa_nome)');
		expect(body).not.toContain('Convidar pessoa');
	});
});
