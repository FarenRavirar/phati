import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estado = vi.hoisted(() => ({ params: { empresa: '10', fazenda: '20' } as Record<string, string> }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL('https://local.invalido/empresa/10/fazenda/20/camadas-pendentes');
		},
		get params() {
			return estado.params;
		}
	}
}));

describe('camadas pendentes: tela', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	it('antes da resposta, mostra o carregando (não a lista vazia)', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Carregando camadas');
		expect(body).not.toContain('Nenhuma camada aguardando publicação');
	});

	it('o texto de apoio é o do Django', () => {
		expect(render(Pagina).body).toContain('Nada é publicado antes da confirmação da pessoa que publica.');
	});

	it('liga estado vazio, falha de carga com tentativa e negações 403/404 a estados distintos', () => {
		expect(fonte).toContain('Nenhuma camada aguardando publicação');
		expect(fonte).toContain('Não foi possível carregar as camadas. Tente novamente.');
		expect(fonte).toContain('onclick={() => carregar(1)}');
		expect(fonte).toContain("motivo === 'acesso_negado'");
		expect(fonte).toContain("motivo === 'nao_encontrado'");
	});
});

describe('camadas pendentes: load dos ids de URL', () => {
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
		expect(sairDoLoad({ empresa: '10', fazenda: '0' })?.status).toBe(404);
		expect(sairDoLoad({ empresa: '1/x', fazenda: '20' })?.status).toBe(404);
	});
});
