// Sessão vencida: o servidor responde 302 para `/entrar?aviso=sessao_expirada&proximo=...` (resposta_login, crates/web).
// O fetch segue o redirect e entrega 200 com HTML, então a checagem é pela URL final, nunca pelo status.
export function sessaoVencida(resposta: Pick<Response, 'redirected' | 'url'>): boolean {
	if (!resposta.redirected) return false;
	try {
		return new URL(resposta.url, 'https://local.invalido').pathname === '/entrar';
	} catch {
		return false;
	}
}

// Mesma forma do SSR antigo: o aviso e o caminho para voltar depois do login.
export const urlDeLoginPorSessao = (caminho: string): string => `/entrar?aviso=sessao_expirada&proximo=${encodeURIComponent(caminho)}`;
