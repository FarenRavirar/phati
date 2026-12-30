import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estado = vi.hoisted(() => ({
	params: { empresa: '10', fazenda: '20' } as Record<string, string>,
}));
vi.mock('$app/state', () => ({
	page: {
		get params() {
			return estado.params;
		}
	}
}));

describe('lançar matrícula: tela', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	it('o campo do cartório começa vazio, sem ler parâmetros de URL', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Lançar matrícula');
		expect(body).toMatch(/<input[^>]*id="cartorio"[^>]*>/);
		expect(body).not.toMatch(/id="cartorio"[^>]*value="\d/);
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
});

describe('lançar matrícula: load dos ids de URL', () => {
	const sairDoLoad = (params: Partial<Record<string, string>>): { status?: number } | null => {
		try {
			rota.load({ params } as never);
		} catch (erro) {
			return erro as { status?: number };
		}
		return null;
	};

	it('empresa e fazenda válidas carregam', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: '20' })).toBeNull();
	});

	it('empresa ou fazenda fora da forma sai 404', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: 'x' })?.status).toBe(404);
		expect(sairDoLoad({ empresa: 'x', fazenda: '20' })?.status).toBe(404);
	});
});
