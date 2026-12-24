import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estadoPagina = vi.hoisted(() => ({ params: { empresa: '10', fazenda: '20', sub_area: '101' } as Record<string, string> }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL('https://local.invalido/empresa/10/fazenda/20/sub-area/101');
		},
		get params() {
			return estadoPagina.params;
		}
	}
}));

// Só consulta (spec 012 "Sub-área"): nada de edição nesta página; "Mais ações" fica nas specs 021 e 022.
describe('página da sub-área (T6.1 sub-área, só consulta)', () => {
	it('antes dos dados, mostra o estado de carregamento e nenhum botão de ação', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Carregando sub-área');
		expect(body).not.toContain('Cadastrar dentro');
		expect(body).not.toContain('Renomear');
		expect(body).not.toContain('Arquivar');
		expect(body).not.toContain('Mais ações');
	});

	it('o código não tem escrita para a sub-área (sem fetch de POST/PUT/PATCH/DELETE)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toMatch(/method:\s*['"](POST|PUT|PATCH|DELETE)['"]/);
		expect(fonte).not.toContain('{@html');
	});
});

// Id fora da forma não tem sub-área: o load devolve 404 do kit, a mesma tela das rotas inexistentes (caminho infeliz).
describe('load da sub-área: ids da URL', () => {
	const sairDoLoad = (params: Partial<Record<string, string>>): { status?: number } | null => {
		try {
			rota.load({ params } as never);
		} catch (erro) {
			return erro as { status?: number };
		}
		return null;
	};

	it('ids inteiros positivos carregam sem erro', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: '20', sub_area: '101' })).toBeNull();
	});

	it('sub-área fora da forma (letra, zero, negativo, caminho, vazio) lança 404', () => {
		for (const params of [
			{ empresa: '10', fazenda: '20', sub_area: 'abc' },
			{ empresa: '10', fazenda: '20', sub_area: '0' },
			{ empresa: '10', fazenda: '20', sub_area: '-1' },
			{ empresa: '10', fazenda: '20', sub_area: '1/../x' },
			{ empresa: '10', fazenda: '20', sub_area: '' },
			{ empresa: '10', fazenda: '20' }
		]) {
			const erro = sairDoLoad(params);
			expect(erro, JSON.stringify(params)).not.toBeNull();
			expect(erro?.status, JSON.stringify(params)).toBe(404);
		}
	});
});
