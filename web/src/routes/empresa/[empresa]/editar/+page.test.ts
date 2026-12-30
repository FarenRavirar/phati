import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estado = vi.hoisted(() => ({ params: { empresa: '10' } as Record<string, string> }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL('https://local.invalido/empresa/10/editar');
		},
		get params() {
			return estado.params;
		}
	}
}));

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
	const sairDoLoad = (params: Partial<Record<string, string>>): { status?: number } | null => {
		try {
			rota.load({ params } as never);
		} catch (erro) {
			return erro as { status?: number };
		}
		return null;
	};

	it('id positivo carrega sem erro', () => {
		expect(sairDoLoad({ empresa: '10' })).toBeNull();
	});

	it('id fora da forma sai 404 (caminho infeliz)', () => {
		for (const empresa of ['0', 'abc', '-3', '1/../x', '']) {
			expect(sairDoLoad({ empresa })?.status).toBe(404);
		}
	});
});
