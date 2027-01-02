import { TEXTOS as TEXTOS_LOGIN } from './login';
import { MENSAGEM_POR_CODIGO } from './redefinir';

// Textos iguais aos do Django (templates/trocar_senha.html e paginas_acesso.py, TEXTOS_DA_SENHA).
export const TEXTOS = {
	titulo: 'Trocar senha',
	temporaria: 'Sua senha é temporária. Escolha uma senha nova para continuar.',
	atual: 'Senha atual',
	nova: 'Senha nova',
	repeticao: 'Repita a senha nova',
	botao: 'Salvar senha',
	diferentes: 'As senhas não são iguais.',
	falhaGenerica: 'Não foi possível trocar a senha. Tente de novo.',
	conexao: 'Sem conexão com o servidor. A senha pode não ter sido alterada; tente de novo.',
	// 403 é a recusa de CSRF: o token sai de uso e "Tentar de novo" pega outro.
	recusaCsrf: 'Sua sessão de envio expirou. Tente de novo.',
	indisponivel: TEXTOS_LOGIN.indisponivel
} as const;

// Códigos de recusa do servidor (`{"erro": codigo}`). Senha comum e de contexto vêm de `redefinir.ts`; tamanho é o
// texto do Django na troca (`TEXTOS_DA_SENHA`, com os limites 15 e 128 de `identidade/senha.py`).
const MENSAGEM_POR_CODIGO_TROCA: Record<string, string> = {
	...MENSAGEM_POR_CODIGO,
	senha_curta: 'A senha precisa ter pelo menos 15 caracteres.',
	senha_longa: 'A senha pode ter no máximo 128 caracteres.',
	senha_atual_incorreta: 'Senha atual incorreta.',
	senhas_diferentes: TEXTOS.diferentes
};

export type DadosTroca = { atual: string; nova: string; repeticao: string; proximo: string };

export type Falha = { ok: false; sessao: boolean; tokenRecusado: boolean; mensagem: string };
export type ResultadoTroca = { ok: true; destino: string } | Falha;

// Só caminho interno vai ao destino (como `destino_interna` no servidor): nada de URL externa nem `//`.
export function destinoSeguro(proximo: string): string {
	return proximo.startsWith('/') && !proximo.startsWith('//') ? proximo : '';
}

// Depois da troca o servidor encerra a sessão; a tela vai ao login com o aviso (`trocada=1`) e o destino, se houver.
export function destinoAposTroca(proximo: string): string {
	const seguro = destinoSeguro(proximo);
	const consulta = new URLSearchParams({ trocada: '1' });
	if (seguro !== '' && seguro !== '/') consulta.set('proximo', seguro);
	return `/entrar?${consulta.toString()}`;
}

// Confere as duas senhas antes do envio: o mesmo texto que o servidor daria (`senhas_diferentes`).
export function validarTroca(dados: DadosTroca): string {
	return dados.nova === dados.repeticao ? '' : TEXTOS.diferentes;
}

export function mensagemDeRecusaTroca(status: number, corpo: unknown): Falha {
	if (status === 401) return { ok: false, sessao: true, tokenRecusado: false, mensagem: '' };
	if (status === 403) return { ok: false, sessao: false, tokenRecusado: true, mensagem: TEXTOS.recusaCsrf };
	const codigo = corpo && typeof corpo === 'object' && 'erro' in corpo ? String((corpo as { erro: unknown }).erro) : '';
	const mensagem = MENSAGEM_POR_CODIGO_TROCA[codigo] ?? TEXTOS.falhaGenerica;
	return { ok: false, sessao: false, tokenRecusado: false, mensagem };
}

// Token CSRF desta tela (`GET /trocar-senha` com Accept: application/json), com a falha neutra do login.
export async function obterTokenTroca(): Promise<{ ok: true; token: string; temporaria: boolean } | { ok: false; mensagem: string }> {
	try {
		const resposta = await fetch('/trocar-senha', {
			headers: { Accept: 'application/json' },
			credentials: 'same-origin'
		});
		if (!resposta.ok) throw new Error(`token CSRF indisponível: HTTP ${resposta.status}`);
		const corpo: unknown = await resposta.json();
		if (typeof corpo !== 'object' || corpo === null) throw new Error('resposta inválida');
		const csrfToken = 'csrf_token' in corpo ? corpo.csrf_token : undefined;
		const temporaria = 'temporaria' in corpo ? corpo.temporaria : undefined;
		if (typeof csrfToken !== 'string' || csrfToken === '' || typeof temporaria !== 'boolean') throw new Error('resposta inválida');
		return { ok: true, token: csrfToken, temporaria };
	} catch {
		return { ok: false, mensagem: TEXTOS_LOGIN.indisponivel };
	}
}

// As senhas vão no corpo do POST com o token; nunca na URL. 204 é sucesso (o JSON não traz destino).
export async function confirmarTroca(dados: DadosTroca, token: string, fetcher: typeof fetch = fetch): Promise<ResultadoTroca> {
	let resposta: Response;
	try {
		resposta = await fetcher('/trocar-senha', {
			method: 'POST',
			headers: {
				'x-csrf-token': token,
				Accept: 'application/json',
				'content-type': 'application/x-www-form-urlencoded'
			},
			body: new URLSearchParams({
				senha_atual: dados.atual,
				senha_nova: dados.nova,
				repeticao: dados.repeticao,
				proximo: dados.proximo
			}),
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, sessao: false, tokenRecusado: false, mensagem: TEXTOS.conexao };
	}
	if (resposta.status === 204) return { ok: true, destino: destinoAposTroca(dados.proximo) };
	const corpo: unknown = await resposta.json().catch(() => ({}));
	return mensagemDeRecusaTroca(resposta.status, corpo);
}
