import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import Pagina from './+page.svelte';
import * as rota from './+page';

import { estado, sairDoLoad } from '../../../../../../lib/territorio/apoio-teste';
vi.mock('$app/state', async () => ({
	page: (await import('../../../../../../lib/territorio/apoio-teste')).paginaFalsa
}));
estado.params = { empresa: '10', fazenda: '20' } as Record<string, string>;
estado.url = 'https://local.invalido/empresa/10/fazenda/20/lancar-matricula';

describe('lançar matrícula: tela', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	it('o cartório é uma lista do servidor, com nome e CNS visíveis e id como valor', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Lançar matrícula');
		expect(body).toMatch(/<select[^>]*id="cartorio"[^>]*>/);
		expect(body).not.toContain('Número do cartório');
		expect(fonte).toContain('{#each cartorios as item (item.id)}');
		expect(fonte).toContain('value={String(item.id)}');
		expect(fonte).toContain('{item.nome} — CNS {item.cns}');
	});

	it('lista vazia avisa que falta cadastrar cartório só depois da resposta, nunca carregando', () => {
		const { body } = render(Pagina);
		expect(body).not.toContain('Nenhum cartório cadastrado nesta empresa');
		expect(fonte).toContain('Nenhum cartório cadastrado nesta empresa');
		expect(fonte).toContain('Cadastre um cartório antes de lançar a matrícula.');
		expect(fonte).toContain('{#if cartoriosCarregados && cartorios.length === 0 && !erro}');
		expect(fonte).toContain('cartoriosCarregados = true;');
	});

	it('não tem estilo inline', () => {
		expect(render(Pagina).body).not.toContain('style="');
	});

	it('mostra erro de envio e só oferece ações após resposta válida', () => {
		expect(fonte).toContain('if (!resultado.ok)');
		expect(fonte).toContain('erro = resultado.mensagem');
		expect(fonte).toContain('Matrícula lançada');
		expect(fonte).toContain('Tornar vigente');
		expect(fonte).toContain('Ajustar matrícula');
	});

	it('Tornar vigente só aparece com a permissão de aprovação vinda do servidor', () => {
		expect(fonte).toContain('buscarEscopo()');
		expect(fonte).toContain('podeTornarVigenteNoEscopo(escopo, Number(empresa), Number(fazenda))');
		expect(fonte).toMatch(/\{#if podeTornarVigente\}\s*<p>Para tornar esta versão vigente/);
		expect(fonte).toMatch(/\{#if podeTornarVigente\}\s*<a[^>]*tornar-vigente/);
	});
});

describe('lançar matrícula: load dos ids de URL', () => {
	it('empresa e fazenda válidas carregam', () => {
		expect(sairDoLoad(rota.load, { empresa: '10', fazenda: '20' })).toBeNull();
	});

	it('empresa ou fazenda fora da forma sai 404', () => {
		expect(sairDoLoad(rota.load, { empresa: '10', fazenda: 'x' })?.status).toBe(404);
		expect(sairDoLoad(rota.load, { empresa: 'x', fazenda: '20' })?.status).toBe(404);
	});
});
