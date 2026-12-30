import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

import { estado, sairDoLoad } from '../../../../lib/territorio/apoio-teste';
vi.mock('$app/state', async () => ({
	page: (await import('../../../../lib/territorio/apoio-teste')).paginaFalsa
}));
estado.params = { empresa: '10' } as Record<string, string>;
estado.url = 'https://local.invalido/empresa/10/editar';

describe('renomear empresa: tela', () => {
	it('antes do token e do nome, mostra carregando e o botão de salvar desligado', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Renomear empresa');
		expect(body).toContain('Carregando empresa');
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Salvar nome/);
	});

	it('não tem HTML cru nem estilo inline', () => {
		const { body } = render(Pagina);
		expect(body).not.toContain('style="');
	});
});

describe('renomear empresa: load dos ids da URL', () => {
	it('id positivo carrega sem erro', () => {
		expect(sairDoLoad(rota.load, { empresa: '10' })).toBeNull();
	});

	it('id fora da forma sai 404 (caminho infeliz)', () => {
		for (const empresa of ['0', 'abc', '-3', '1/../x', '']) {
			expect(sairDoLoad(rota.load, { empresa })?.status).toBe(404);
		}
	});
});
