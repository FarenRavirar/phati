// Textos das páginas de erro, iguais aos do Django (servidor/projeto/templates/403.html, 404.html, 400.html, 500.html).
// A casca de erro é uma só: o status real vem do axum; aqui só se escolhe o texto pelo status.
export type TextosDeErro = { titulo: string; aviso: string };

export function textosDeErro(status: number): TextosDeErro {
	if (status === 404) {
		return {
			titulo: 'Página não encontrada',
			aviso: 'Esta página não existe ou você não tem acesso a ela.'
		};
	}
	if (status === 403) {
		return { titulo: 'Acesso negado', aviso: 'Você não tem permissão para fazer isto.' };
	}
	if (status === 400) {
		return {
			titulo: 'Pedido inválido',
			aviso: 'Não foi possível entender o pedido. Volte e tente de novo.'
		};
	}
	if (status >= 500) {
		return {
			titulo: 'Erro no servidor',
			aviso: 'Algo deu errado do nosso lado. Tente de novo em instantes.'
		};
	}
	// Status fora da lista (ex.: 401, 413): texto genérico, sem inventar causa.
	return { titulo: 'Algo deu errado', aviso: 'Tente de novo em instantes.' };
}
