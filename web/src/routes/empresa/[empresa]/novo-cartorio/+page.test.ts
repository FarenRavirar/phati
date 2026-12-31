import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

import { estado, sairDoLoad } from '../../../../lib/territorio/apoio-teste';
vi.mock('$app/state', async () => ({
	page: (await import('../../../../lib/territorio/apoio-teste')).paginaFalsa
}));
estado.params = { empresa: '10' } as Record<string, string>;
estado.url = 'https://local.invalido/empresa/10/novo-cartorio';

describe('novo cartório: tela', () => {
	it('mostra o formulário com o botão desligado até ter token', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Novo cartório');
		expect(body).toContain('Comarca');
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Cadastrar cartório/);
	});

	it('não tem estilo inline', () => {
		expect(render(Pagina).body).not.toContain('style="');
	});
});

describe('novo cartório: load do id da empresa', () => {
	it('empresa válida carrega', () => {
		expect(sairDoLoad(rota.load, { empresa: '10' })).toBeNull();
	});

	it('empresa fora da forma sai 404', () => {
		expect(sairDoLoad(rota.load, { empresa: 'x' })?.status).toBe(404);
		expect(sairDoLoad(rota.load, { empresa: '0' })?.status).toBe(404);
	});
});
