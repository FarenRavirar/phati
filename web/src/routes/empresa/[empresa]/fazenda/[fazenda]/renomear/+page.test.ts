import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

import { estado, sairDoLoad } from '../../../../../../lib/territorio/apoio-teste';
vi.mock('$app/state', async () => ({
	page: (await import('../../../../../../lib/territorio/apoio-teste')).paginaFalsa
}));
estado.params = { empresa: '10', fazenda: '20' } as Record<string, string>;
estado.url = 'https://local.invalido/empresa/10/fazenda/20/renomear';

describe('renomear fazenda: tela', () => {
	it('antes da carga, mostra carregando e o botão desligado', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Renomear fazenda');
		expect(body).toContain('Carregando fazenda');
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Salvar</);
	});
});

describe('renomear fazenda: load dos ids da URL', () => {
	it('empresa e fazenda válidas carregam', () => {
		expect(sairDoLoad(rota.load, { empresa: '10', fazenda: '20' })).toBeNull();
	});

	it('qualquer id fora da forma sai 404 (caminho infeliz)', () => {
		expect(sairDoLoad(rota.load, { empresa: '10', fazenda: 'abc' })?.status).toBe(404);
		expect(sairDoLoad(rota.load, { empresa: 'x', fazenda: '20' })?.status).toBe(404);
		expect(sairDoLoad(rota.load, { empresa: '10', fazenda: '-1' })?.status).toBe(404);
	});
});

// Salvar troca de tela por recarga completa: a CSP do satélite vem do documento, então goto() (cliente) não serve.
describe('salvar: recarga completa', () => {
	it('navega com window.location.assign e sem goto', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('window.location.assign(`/empresa/${empresa}/fazenda/${fazenda}`)');
		expect(fonte).not.toContain('goto(');
	});
});
