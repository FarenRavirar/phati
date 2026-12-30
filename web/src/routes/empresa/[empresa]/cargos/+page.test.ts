import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';
import { load } from './+page';

// SSR mostra a casca e o estado de carregamento; a lista vem de /cargos no navegador (onMount).
describe('tela /empresa/[empresa]/cargos (Cargos, leitura)', () => {
	const { body } = render(Pagina);

	it('caminho feliz: tem a casca, o título Cargos e o estado de carregamento antes da montagem', () => {
		expect(body).toContain('aria-label="Navegação"');
		expect(body).toContain('<h1>Cargos</h1>');
		expect(body).toContain('Carregando cargos.');
	});

	it('antes da montagem não mostra lista nem "não encontrado"', () => {
		expect(body).not.toContain('<table');
		expect(body).not.toContain('Página não encontrada');
	});

	it('colunas Cargo, Empresa e Nível do Django; o cargo de base diz somente leitura, como o Django', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('<th scope="col">Cargo</th>');
		expect(fonte).toContain('<th scope="col">Empresa</th>');
		expect(fonte).toContain('<th scope="col">Nível</th>');
		expect(fonte).toContain('{#if cargo.de_base}');
		expect(fonte).toContain('TEXTOS.somenteLeitura');
	});

	it('acesso negado (403) e não encontrado (404) viram texto de erro; sessão vencida vai ao login', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain("resultado.motivo === 'sessao'");
		expect(fonte).toContain("motivo === 'negado'");
		expect(fonte).toContain("motivo === 'nao_encontrado'");
		expect(fonte).toContain('urlDeLoginPorSessao(');
	});

	it('o nome da empresa vem do /escopo; sem ele, aparece "Sem informação", nunca vazio', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('buscarEscopo()');
		expect(fonte).toContain('nomeEmpresa ?? TEXTOS.semInformacao');
	});
});

describe('load da rota de cargos (id da empresa na URL)', () => {
	it('caminho feliz: id positivo carrega a página', () => {
		expect(load({ params: { empresa: '3' } })).toEqual({});
	});

	it('caminho infeliz: id zero ou texto dá erro 404 do kit, não página vazia', () => {
		expect(() => load({ params: { empresa: '0' } })).toThrow();
		expect(() => load({ params: { empresa: 'abc' } })).toThrow();
		expect(() => load({ params: {} })).toThrow();
	});
});
