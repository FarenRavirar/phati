// Sair (P2): POST /sair com o token CSRF no cabeçalho x-csrf-token. Sem o cabeçalho o axum recusa (403).
export const TEXTOS_SAIR = {
	falha: 'Não foi possível sair agora. Tente de novo.',
	conexao: 'Falha de conexão. Tente novamente.'
} as const;

export type ResultadoSair = { ok: true } | { ok: false; mensagem: string };

export async function sair(token: string, fetcher: typeof fetch = fetch): Promise<ResultadoSair> {
	// Sem token não há envio: o servidor recusaria, e a mensagem sairia enganosa.
	if (token === '') return { ok: false, mensagem: TEXTOS_SAIR.falha };
	let resposta: Response;
	try {
		resposta = await fetcher('/sair', {
			method: 'POST',
			headers: { 'x-csrf-token': token },
			credentials: 'same-origin',
			redirect: 'follow'
		});
	} catch {
		return { ok: false, mensagem: TEXTOS_SAIR.conexao };
	}
	// O axum responde com redirect para /entrar; o fetch segue e entrega a tela de login (200).
	if (!resposta.ok && !resposta.redirected) return { ok: false, mensagem: TEXTOS_SAIR.falha };
	return { ok: true };
}
