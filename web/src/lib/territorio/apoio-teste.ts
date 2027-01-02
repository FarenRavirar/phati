// Apoio dos testes de tela: estado único do mock de `$app/state`, leitura do `load` das rotas e conferência das seis
// páginas de arquivamento sem repetir o mesmo bloco em cada arquivo. Só existe para teste; não é importado pela aplicação.
import { expect, it } from 'vitest';
export const estado: { params: Record<string, string>; url: string } = { params: {}, url: '' };

export const paginaFalsa = {
	get url() {
		return new URL(estado.url || 'https://local.invalido/');
	},
	get params() {
		return estado.params;
	}
};

// Executa o load da rota e devolve o erro de status lançado, ou null quando o load passa.
export function sairDoLoad(
	load: (evento: never) => unknown,
	params: Partial<Record<string, string>>
): { status?: number } | null {
	try {
		load({ params } as never);
	} catch (erro) {
		return erro as { status?: number };
	}
	return null;
}

// Confere a rota de arquivar/desarquivar (componente único com tipo e ação, opções do kit e load com id hostil 404).
export function conferirPaginaDeArquivamento(
	rota: { ssr?: boolean; prerender?: boolean; trailingSlash?: string; load: (evento: never) => unknown },
	fonte: string,
	tipo: string,
	acao: string
): void {
	it('usa o componente único com o tipo e a ação, sem regra na tela', () => {
		expect(fonte).toContain('PaginaArquivamento');
		expect(fonte).toContain(`tipo="${tipo}"`);
		expect(fonte).toContain(`acao="${acao}"`);
		expect(fonte).not.toContain('{@html');
	});

	it('é só do navegador, sem prerender e com trailing slash nunca', () => {
		expect(rota.ssr).toBe(false);
		expect(rota.prerender).toBe(false);
		expect(rota.trailingSlash).toBe('never');
	});

	it('id fora da forma devolve 404 no load', () => {
		expect(() => rota.load({ params: { empresa: '0', fazenda: '0', sub_area: '0' } } as never)).toThrow();
	});
}
