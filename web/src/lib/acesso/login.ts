import type { RespostaLogin, TokenCsrf } from '../tipos-gerados/contrato';

// Textos iguais à web Django (paridade P1 em specs/020-rust-consultar-mapa/spec.md; templates/entrar.html e entrar.js).
export const TEXTOS = {
	titulo: 'Entrar',
	subtitulo: 'Use seu CPF e a senha da sua conta AgriOn.',
	esqueci: 'Esqueci a senha',
	falha: 'CPF ou senha incorretos.',
	sessaoExpirada: 'Sua sessão expirou.',
	// Aviso de `/entrar?trocada=1`, depois da troca de senha (entrar.html do Django).
	trocada: 'Senha alterada. Entre de novo com a senha nova.',
	vazio: 'Informe CPF e senha para entrar.',
	indisponivel: 'Serviço indisponível. Tente novamente.',
	conexao: 'Falha de conexão. Tente novamente.',
	generico: 'Não foi possível entrar. Tente novamente.'
} as const;

export type ResultadoEntrada = { ok: true; destino: string } | { ok: false; mensagem: string };

// Mensagem por status. 401 cobre CPF inexistente, senha errada e conta bloqueada: o texto é o mesmo (erro neutro).
export function mensagemDeStatus(status: number): string {
	if (status === 401) return TEXTOS.falha;
	if (status === 503) return TEXTOS.indisponivel;
	return TEXTOS.generico;
}

// Aviso e destino vêm da consulta da URL (`/entrar?aviso=sessao_expirada&proximo=...`, como no SSR). O destino
// é conferido no servidor (`destino_interna`); aqui só se lê.
export function lerConsulta(consulta: string): { aviso: string; proximo: string } {
	const parametros = new URLSearchParams(consulta);
	return {
		aviso:
			parametros.get('aviso') === 'sessao_expirada'
				? TEXTOS.sessaoExpirada
				: parametros.get('trocada') === '1'
					? TEXTOS.trocada
					: '',
		proximo: parametros.get('proximo') ?? '/painel'
	};
}

// Campo de um corpo JSON ainda não validado (`unknown`): só lê se o corpo for objeto e tiver o campo.
function campo(corpo: unknown, nome: string): unknown {
	if (typeof corpo !== 'object' || corpo === null || !(nome in corpo)) return undefined;
	return corpo[nome as keyof typeof corpo];
}

// Token CSRF da sessão, pego do próprio axum por JSON (`GET /entrar` ou `GET /esqueci-senha` com Accept: application/json).
export async function buscarTokenCsrf(fetcher: typeof fetch = fetch, caminho = '/entrar'): Promise<string> {
	const resposta = await fetcher(caminho, {
		headers: { Accept: 'application/json' },
		credentials: 'same-origin'
	});
	if (!resposta.ok) throw new Error(`token CSRF indisponível: HTTP ${resposta.status}`);
	const corpo: unknown = await resposta.json();
	const token: unknown = campo(corpo, 'csrf_token' satisfies keyof TokenCsrf);
	if (typeof token !== 'string' || token === '') throw new Error('token CSRF ausente na resposta');
	return token;
}

// Uma tentativa de pegar o token: falha vira mensagem (a página mostra o botão de nova tentativa), nunca token vazio.
export async function obterToken(
	buscar: () => Promise<string>
): Promise<{ ok: true; token: string } | { ok: false; mensagem: string }> {
	try {
		return { ok: true, token: await buscar() };
	} catch {
		return { ok: false, mensagem: TEXTOS.indisponivel };
	}
}

// A checagem de senha e de acesso é do servidor; aqui só envia e mostra o resultado.
export async function entrar(
	cpf: string,
	senha: string,
	destino: string,
	token: string,
	fetcher: typeof fetch = fetch
): Promise<ResultadoEntrada> {
	if (cpf.trim() === '' || senha === '') return { ok: false, mensagem: TEXTOS.vazio };
	let resposta: Response;
	try {
		resposta = await fetcher('/entrar', {
			method: 'POST',
			headers: {
				'x-csrf-token': token,
				Accept: 'application/json',
				'content-type': 'application/x-www-form-urlencoded'
			},
			body: new URLSearchParams({ cpf, senha, destino }),
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, mensagem: TEXTOS.conexao };
	}
	if (!resposta.ok) return { ok: false, mensagem: mensagemDeStatus(resposta.status) };
	const corpo: unknown = await resposta.json().catch(() => null);
	const autenticado = campo(corpo, 'autenticado' satisfies keyof RespostaLogin);
	const destinoDaResposta = campo(corpo, 'destino' satisfies keyof RespostaLogin);
	if (autenticado === true && typeof destinoDaResposta === 'string') {
		return { ok: true, destino: destinoDaResposta };
	}
	return { ok: false, mensagem: TEXTOS.generico };
}
