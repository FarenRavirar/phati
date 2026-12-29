import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';
import { load } from './+page';

// SSR mostra a casca e o estado de carregamento; a lista vem de /categorias-dado no navegador (onMount).
describe('tela /empresa/[empresa]/categorias-de-dado (leitura)', () => {
	const { body } = render(Pagina);

	it('caminho feliz: tem a casca, o título Categorias de dado e o estado de carregamento antes da montagem', () => {
		expect(body).toContain('aria-label="Navegação"');
		expect(body).toContain('<h1>Categorias de dado</h1>');
		expect(body).toContain('Carregando categorias de dado.');
	});

	it('antes da montagem não mostra tabela nem "não encontrado"', () => {
		expect(body).not.toContain('<table');
		expect(body).not.toContain('Página não encontrada');
	});

	it('usa texto de apoio, coluna Nome, formulário e renomeação; não fixa literal Arquivar', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('TEXTOS.subtituloCategorias');
		expect(fonte).toContain('<th scope="col">Nome</th>');
		expect(fonte).toContain('onsubmit={criar}');
		expect(fonte).toContain('TEXTOS.renomear');
		expect(fonte).not.toContain('Arquivar');
	});

	it('o nome digitado não some numa recusa: só limpa depois de ok', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain("if (feito) nomeNovo = '';");
		expect(fonte).toContain("if (feito) editandoId = null;");
		expect(fonte).toContain('nomeVisto = categoria.nome;');
		expect(fonte).toContain('nomeEditado, nomeVisto');
	});

	it('limita o nome da categoria a 100 caracteres, como o banco', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toContain('maxlength="200"');
		expect(fonte.match(/maxlength="100"/g)).toHaveLength(2);
	});

	it('acesso negado (403), não encontrado (404) e sessão vencida tratados como na tela de cargos', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain("resultado.motivo === 'sessao'");
		expect(fonte).toContain("motivo === 'negado'");
		expect(fonte).toContain("motivo === 'nao_encontrado'");
	});
});

describe('load da rota de categorias (id da empresa na URL)', () => {
	it('caminho feliz: id positivo carrega a página', () => {
		expect(load({ params: { empresa: '3' } })).toEqual({});
	});

	it('caminho infeliz: id zero ou texto dá erro 404 do kit', () => {
		expect(() => load({ params: { empresa: '0' } })).toThrow();
		expect(() => load({ params: { empresa: 'x' } })).toThrow();
	});
	it('separa categorias ativas e arquivadas e oferece arquivar/desarquivar', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('!categoria.arquivada');
		expect(fonte).toContain('categoria.arquivada');
		expect(fonte).toContain('alterarArquivo(categoria, true)');
		expect(fonte).toContain('alterarArquivo(categoria, false)');
	});

});
