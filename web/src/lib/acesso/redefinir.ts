import { buscarTokenCsrf, obterToken, TEXTOS as TEXTOS_LOGIN } from './login';

// Texto neutro: a mesma tela cria a senha de quem recebeu o acesso (convite, titular) e redefine a de quem esqueceu.
// Desvio do Django (que só redefine): decisão do mantenedor de 2026-12-27, "Link já na PR 222".
export const TEXTOS = {
	titulo: 'Escolher sua senha',
	senha: 'Senha nova',
	repeticao: 'Repita a senha',
	botao: 'Salvar senha',
	sucesso: 'Senha salva. Entre com seu CPF e a senha nova.',
	invalido: 'Este link não vale mais. Use "Esqueci minha senha" para receber um novo.',
	diferentes: 'As senhas não são iguais.',
	falhaGenerica: 'Não foi possível salvar a senha. Tente de novo.',
	// 403 é a recusa de CSRF: o token local sai de uso e "Tentar de novo" pega outro. Não encerra a tela.
	recusaCsrf: 'Sua sessão de envio expirou. Tente de novo.',
	conexao: 'Sem conexão com o servidor. A senha pode não ter sido alterada; tente de novo.',
	indisponivel: TEXTOS_LOGIN.indisponivel
} as const;

// Mensagem por código de recusa do servidor (`{"erro": codigo}`), como o `TEXTOS` do script Django.
export const MENSAGEM_POR_CODIGO: Record<string, string> = {
	link_invalido: TEXTOS.invalido,
	senha_curta: 'A senha é curta demais.',
	senha_longa: 'A senha é longa demais.',
	senha_comum: 'Essa senha é comum demais. Escolha outra.',
	senha_contexto: 'A senha não pode conter seu nome, e-mail ou CPF, nem o nome do produto.'
};

export type Falha = { ok: false; mensagem: string; definitivo: boolean; tokenRecusado: boolean };
export type ResultadoRedefinicao = { ok: true } | Falha;

// O segredo vem no fragmento `#segredo=`: nunca na URL do servidor nem no log. Vazio quando o link não tem segredo.
export function segredoDoFragmento(fragmento: string): string {
	return new URLSearchParams(fragmento.replace(/^#/, '')).get('segredo') ?? '';
}

export function validarSenhas(senha: string, repeticao: string): string {
	return senha === repeticao ? '' : TEXTOS.diferentes;
}

// Link inválido encerra a tela (o segredo não vale mais); recusa de senha e de CSRF (403) deixam tentar de novo.
export function mensagemDeRecusa(status: number, corpo: unknown): Falha {
	const codigo = corpo && typeof corpo === 'object' && 'erro' in corpo ? String((corpo as { erro: unknown }).erro) : '';
	if (status === 403) return { ok: false, mensagem: TEXTOS.recusaCsrf, definitivo: false, tokenRecusado: true };
	const mensagem = MENSAGEM_POR_CODIGO[codigo] ?? TEXTOS.falhaGenerica;
	return { ok: false, mensagem, definitivo: codigo === 'link_invalido', tokenRecusado: false };
}

// O segredo vai no corpo do POST com o token CSRF; a senha nunca vai na URL.
export async function confirmarRedefinicao(
	segredo: string,
	senha: string,
	token: string,
	fetcher: typeof fetch = fetch
): Promise<ResultadoRedefinicao> {
	let resposta: Response;
	try {
		resposta = await fetcher('/redefinir-senha/confirmar', {
			method: 'POST',
			headers: {
				'x-csrf-token': token,
				Accept: 'application/json',
				'content-type': 'application/x-www-form-urlencoded'
			},
			body: new URLSearchParams({ segredo, senha_nova: senha }),
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, mensagem: TEXTOS.conexao, definitivo: false, tokenRecusado: false };
	}
	if (resposta.status === 204) return { ok: true };
	const corpo = await resposta.json().catch(() => ({}));
	return mensagemDeRecusa(resposta.status, corpo);
}

// Token CSRF desta tela (`GET /redefinir-senha` com Accept: application/json), com a mesma falha neutra do login.
export function obterTokenRedefinir() {
	return obterToken(() => buscarTokenCsrf(fetch, '/redefinir-senha'));
}
