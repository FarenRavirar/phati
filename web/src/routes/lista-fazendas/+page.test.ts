import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

// SSR mostra só a casca e o estado "carregando": a lista vem de /fazendas no navegador, depois da sessão.
describe('lista de fazendas: tela', () => {
	const { body } = render(Pagina);
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

	it('mostra o título, a busca e o estado de carregamento', () => {
		expect(body).toContain('<h1>Fazendas</h1>');
		expect(body).toContain('id="busca-fazendas"');
		expect(body).toContain('Carregando fazendas');
	});

	it('monta as ações de empresa a partir das empresas do /escopo, não das fazendas da página', () => {
		expect(fonte).toContain('buscarEscopo()');
		expect(fonte).toContain('empresas = resultado.empresas');
		expect(fonte).toContain('{#each empresas as empresa (empresa.id)}');
		expect(fonte).toContain('acoesDaEmpresa(empresa)');
		expect(fonte).not.toContain('empresasDaPagina');
		expect(fonte).toContain('empresa.nome');
	});

	it('monta as ações de fazenda com o menu do /escopo, inclusive quando a busca está vazia', () => {
		expect(fonte).toContain('acoesDaFazenda(empresas, fazenda.empresa_id, fazenda.id)');
	});

	it('não repete a chamada das ações nem o {#if} redundante de empresas.length', () => {
		expect(fonte.match(/acoesDaEmpresa\(empresa\)/g)?.length).toBe(1);
		expect(fonte.match(/acoesDaFazenda\(empresas, fazenda\.empresa_id, fazenda\.id\)/g)?.length).toBe(1);
		expect(fonte).not.toContain('{#if empresas.length > 0}');
	});

	it('se /escopo falhar, mostra aviso com tentar de novo que relê o escopo', () => {
		expect(fonte).toContain('escopoFalhou = true');
		expect(fonte).toContain('Não foi possível carregar as ações das fazendas.');
		expect(fonte).toContain('onclick={() => carregarEscopo()}');
		expect(fonte).toContain('Tentar de novo');
	});

	it('não traz fazenda nem empresa no HTML estático', () => {
		expect(body).not.toContain('/empresa/');
		expect(body).not.toContain('Nenhuma fazenda encontrada');
	});
});

describe('lista de fazendas: rota no navegador', () => {
	it('é só do navegador e sem prerender, como as telas de escrita', () => {
		expect(rota.ssr).toBe(false);
		expect(rota.prerender).toBe(false);
	});
});
