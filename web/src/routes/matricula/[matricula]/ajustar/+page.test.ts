import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

import { estado, sairDoLoad } from '../../../../lib/territorio/apoio-teste';
vi.mock('$app/state', async () => ({
	page: (await import('../../../../lib/territorio/apoio-teste')).paginaFalsa
}));
estado.params = { matricula: '30' } as Record<string, string>;
estado.url = 'https://local.invalido/matricula/30/ajustar';

describe('ajustar matrícula: tela', () => {
	it('mostra o formulário de nova versão com o botão desligado até ter token', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Nova versão da matrícula');
		expect(body).toContain('Perímetro');
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Registrar versão/);
	});
});

describe('ajustar matrícula: Tornar vigente depende do servidor por matrícula', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

	it('a tela busca pode_aprovar da matrícula e só mostra o botão quando é true', () => {
		expect(fonte).toContain('buscarPodeAprovar(matricula)');
		expect(fonte).toMatch(/\{#if podeAprovar\}\s*<a[^>]*tornar-vigente/);
		expect(fonte).toMatch(/\{#if podeAprovar\}\s*<p>Para tornar esta versão vigente/);
	});

	it('negativo: o link Tornar vigente não fica fora do bloco condicional', () => {
		const acao = fonte.slice(fonte.indexOf('Versão registrada'));
		const bloco = acao.slice(acao.indexOf('<div class="ag-painel-acoes">'));
		expect(bloco).toMatch(/^<div class="ag-painel-acoes">\s*\{#if podeAprovar\}\s*<a/);
	});
});

describe('ajustar matrícula: load do id de URL', () => {
	it('matrícula válida carrega', () => {
		expect(sairDoLoad(rota.load, { matricula: '30' })).toBeNull();
	});

	it('matrícula fora da forma sai 404', () => {
		expect(sairDoLoad(rota.load, { matricula: 'x' })?.status).toBe(404);
		expect(sairDoLoad(rota.load, { matricula: '-1' })?.status).toBe(404);
	});
});
