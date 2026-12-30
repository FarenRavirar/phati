// Apoio dos testes de tela: estado único do mock de `$app/state` e leitura do `load` das rotas sem repetir o mesmo
// bloco em cada arquivo. Só existe para teste; não é importado pela aplicação.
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
