import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estado = vi.hoisted(() => ({ params: { matricula: '30' } as Record<string, string> }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL('https://local.invalido/matricula/30/ajustar');
		},
		get params() {
			return estado.params;
		}
	}
}));

describe('ajustar matrícula: tela', () => {
	it('mostra o formulário de nova versão com o botão desligado até ter token', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Nova versão da matrícula');
		expect(body).toContain('Perímetro');
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Registrar versão/);
	});
});

describe('ajustar matrícula: load do id de URL', () => {
	const sairDoLoad = (params: Partial<Record<string, string>>): { status?: number } | null => {
		try {
			rota.load({ params } as never);
		} catch (erro) {
			return erro as { status?: number };
		}
		return null;
	};

	it('matrícula válida carrega', () => {
		expect(sairDoLoad({ matricula: '30' })).toBeNull();
	});

	it('matrícula fora da forma sai 404', () => {
		expect(sairDoLoad({ matricula: 'x' })?.status).toBe(404);
		expect(sairDoLoad({ matricula: '-1' })?.status).toBe(404);
	});
});
