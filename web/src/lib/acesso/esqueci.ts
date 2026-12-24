import { buscarTokenCsrf, obterToken, TEXTOS as TEXTOS_LOGIN } from './login';

// Textos iguais à web Django (paridade P1 em specs/020-rust-consultar-mapa/spec.md; templates/esqueci_senha.html).
export const TEXTOS = {
	titulo: 'Esqueci a senha',
	aviso: 'Se o CPF estiver cadastrado, enviamos um link de redefinição para o e-mail da conta.',
	botao: 'Enviar link',
	voltar: 'Voltar ao login',
	vazio: 'Informe o CPF.',
	indisponivel: TEXTOS_LOGIN.indisponivel,
	conexao: TEXTOS_LOGIN.conexao,
	generico: 'Não foi possível enviar o pedido. Tente novamente.',
	// 403 é a recusa de CSRF (token ou Origin): não é falha do CPF nem do envio, e o token recusado não pode ser reenviado.
	recusaCsrf: 'Sua sessão de envio expirou. Tente de novo.'
} as const;

export type ResultadoPedido = { ok: true } | { ok: false; mensagem: string; tokenRecusado: boolean };

// Mensagem por status. 200 é o aviso neutro (o CPF pode ou não existir); 503 é o envio indisponível do servidor.
export function mensagemDePedido(status: number): string {
	if (status === 503) return TEXTOS.indisponivel;
	if (status === 403) return TEXTOS.recusaCsrf;
	return TEXTOS.generico;
}

// O CPF vai no corpo do POST, nunca na URL. A resposta não diz se o CPF existe: o front só mostra o aviso neutro.
export async function pedirLink(
	cpf: string,
	token: string,
	fetcher: typeof fetch = fetch
): Promise<ResultadoPedido> {
	if (cpf.trim() === '') return { ok: false, mensagem: TEXTOS.vazio, tokenRecusado: false };
	let resposta: Response;
	try {
		resposta = await fetcher('/esqueci-senha', {
			method: 'POST',
			headers: {
				'x-csrf-token': token,
				Accept: 'application/json',
				'content-type': 'application/x-www-form-urlencoded'
			},
			body: new URLSearchParams({ cpf }),
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, mensagem: TEXTOS.conexao, tokenRecusado: false };
	}
	if (resposta.ok) return { ok: true };
	return { ok: false, mensagem: mensagemDePedido(resposta.status), tokenRecusado: resposta.status === 403 };
}

// Token CSRF da sessão desta tela (`GET /esqueci-senha` com Accept: application/json), com a mesma falha neutra do login.
export function obterTokenEsqueci() {
	return obterToken(() => buscarTokenCsrf(fetch, '/esqueci-senha'));
}
