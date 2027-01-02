import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import PaginaArquivamento from './PaginaArquivamento.svelte';

vi.mock('$app/state', () => ({
	page: { params: { empresa: '10', fazenda: '20', sub_area: '30' } }
}));

describe('página única de confirmação de arquivamento', () => {
	const fonte = readFileSync(new URL('./PaginaArquivamento.svelte', import.meta.url), 'utf8');

	it('renderiza a casca com o molde de confirmação carregando, sem HTML cru', () => {
		const corpo = render(PaginaArquivamento, { props: { tipo: 'fazenda', acao: 'arquivar' } }).body;
		expect(corpo).toContain('Carregando dados do arquivamento');
		expect(fonte).not.toContain('{@html');
	});

	it('monta os endereços pela função pura e entrega as props ao componente único', () => {
		expect(fonte).toContain('urlsDoArquivamento(tipo, acao, ids)');
		expect(fonte).toContain('urlDados={urls.urlDados}');
		expect(fonte).toContain('cancelarRecarrega={urls.cancelarRecarrega}');
	});
});
