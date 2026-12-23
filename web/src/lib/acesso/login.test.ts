import { describe, expect, it, vi } from 'vitest';
import { buscarTokenCsrf, entrar, lerConsulta, mensagemDeStatus, TEXTOS } from './login';

// Fetch falso: devolve a resposta pronta e grava os pedidos para conferir cabeçalhos e corpo.
function fetchFalso(resposta: Response | Error) {
	const pedidos: { url: string; init?: RequestInit }[] = [];
	const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
		pedidos.push({ url: String(url), init });
		if (resposta instanceof Error) throw resposta;
		return resposta;
	});
	return { fetcher: fetcher as unknown as typeof fetch, pedidos };
}

const json = (corpo: unknown, status = 200) =>
	new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });

describe('textos da paridade com a web Django (P1)', () => {
	it('usa os textos exatos do Django', () => {
		expect(TEXTOS.titulo).toBe('Entrar');
		expect(TEXTOS.subtitulo).toBe('Use seu CPF e a senha da sua conta AgriOn.');
		expect(TEXTOS.falha).toBe('CPF ou senha incorretos.');
		expect(TEXTOS.sessaoExpirada).toBe('Sua sessão expirou.');
		expect(TEXTOS.vazio).toBe('Informe CPF e senha para entrar.');
	});
});

describe('mensagemDeStatus', () => {
	it('401 vira o erro neutro, igual para CPF inexistente, senha errada e conta bloqueada', () => {
		expect(mensagemDeStatus(401)).toBe('CPF ou senha incorretos.');
	});

	it('503 vira indisponível e status inesperado vira mensagem genérica (caso infeliz)', () => {
		expect(mensagemDeStatus(503)).toBe(TEXTOS.indisponivel);
		expect(mensagemDeStatus(403)).toBe(TEXTOS.generico);
		expect(mensagemDeStatus(500)).toBe(TEXTOS.generico);
	});
});

describe('buscarTokenCsrf', () => {
	it('pede JSON ao axum e devolve o token da sessão', async () => {
		const { fetcher, pedidos } = fetchFalso(json({ csrf_token: 'abc123' }));
		await expect(buscarTokenCsrf(fetcher)).resolves.toBe('abc123');
		expect(pedidos[0].url).toBe('/entrar');
		expect(pedidos[0].init?.headers).toEqual({ Accept: 'application/json' });
	});

	it('resposta sem token reprova (caso infeliz)', async () => {
		const { fetcher } = fetchFalso(json({ outra: 'coisa' }));
		await expect(buscarTokenCsrf(fetcher)).rejects.toThrow('token CSRF ausente');
	});

	it('token vazio ou status de erro reprovam (caso infeliz)', async () => {
		await expect(buscarTokenCsrf(fetchFalso(json({ csrf_token: '' })).fetcher)).rejects.toThrow(
			'token CSRF ausente'
		);
		await expect(buscarTokenCsrf(fetchFalso(json({}, 500)).fetcher)).rejects.toThrow('HTTP 500');
	});
});

describe('entrar', () => {
	it('login feliz envia o token no cabeçalho e devolve o destino do servidor', async () => {
		const { fetcher, pedidos } = fetchFalso(json({ autenticado: true, destino: '/painel' }));
		const resultado = await entrar('52998224725', 'senha-correta', '/painel', 'tok', fetcher);
		expect(resultado).toEqual({ ok: true, destino: '/painel' });
		const { init } = pedidos[0];
		expect(init?.method).toBe('POST');
		expect((init?.headers as Record<string, string>)['x-csrf-token']).toBe('tok');
		const corpo = init?.body as URLSearchParams;
		expect(corpo.get('cpf')).toBe('52998224725');
		expect(corpo.get('senha')).toBe('senha-correta');
		expect(corpo.get('destino')).toBe('/painel');
	});

	it('senha errada e CPF inexistente mostram a mesma mensagem (erro neutro)', async () => {
		const senhaErrada = await entrar('52998224725', 'x', '/', 'tok', fetchFalso(json({}, 401)).fetcher);
		const cpfInexistente = await entrar('00000000000', 'x', '/', 'tok', fetchFalso(json({}, 401)).fetcher);
		expect(senhaErrada).toEqual({ ok: false, mensagem: 'CPF ou senha incorretos.' });
		expect(cpfInexistente).toEqual(senhaErrada);
	});

	it('campo vazio não chama o servidor (caso infeliz)', async () => {
		const { fetcher, pedidos } = fetchFalso(json({}));
		expect(await entrar('  ', 'senha', '/', 'tok', fetcher)).toEqual({
			ok: false,
			mensagem: 'Informe CPF e senha para entrar.'
		});
		expect(await entrar('52998224725', '', '/', 'tok', fetcher)).toEqual({
			ok: false,
			mensagem: 'Informe CPF e senha para entrar.'
		});
		expect(pedidos).toHaveLength(0);
	});

	it('falha de rede mostra a mensagem de conexão', async () => {
		const { fetcher } = fetchFalso(new TypeError('network down'));
		expect(await entrar('52998224725', 'x', '/', 'tok', fetcher)).toEqual({
			ok: false,
			mensagem: 'Falha de conexão. Tente novamente.'
		});
	});

	it('resposta 200 sem autenticado ou com destino não textual reprova (valor hostil)', async () => {
		const semAutenticado = fetchFalso(json({ destino: '/painel' }));
		const destinoNumero = fetchFalso(json({ autenticado: true, destino: 7 }));
		const corpoInvalido = fetchFalso(new Response('<html>', { status: 200 }));
		for (const { fetcher } of [semAutenticado, destinoNumero, corpoInvalido]) {
			expect(await entrar('52998224725', 'x', '/', 'tok', fetcher)).toEqual({
				ok: false,
				mensagem: 'Não foi possível entrar. Tente novamente.'
			});
		}
	});

	it('403 (token errado) e 503 mostram a mensagem do status', async () => {
		expect(await entrar('52998224725', 'x', '/', 'errado', fetchFalso(json({}, 403)).fetcher)).toEqual({
			ok: false,
			mensagem: TEXTOS.generico
		});
		expect(await entrar('52998224725', 'x', '/', 'tok', fetchFalso(json({}, 503)).fetcher)).toEqual({
			ok: false,
			mensagem: TEXTOS.indisponivel
		});
	});
});

describe('lerConsulta (aviso e destino da URL)', () => {
	it('sessão vencida mostra o aviso da paridade', () => {
		expect(lerConsulta('?aviso=sessao_expirada').aviso).toBe('Sua sessão expirou.');
	});

	it('aviso desconhecido não mostra nada (caso infeliz)', () => {
		expect(lerConsulta('?aviso=outra_coisa').aviso).toBe('');
		expect(lerConsulta('').aviso).toBe('');
	});

	it('destino vem da consulta; sem ele, cai em /painel', () => {
		expect(lerConsulta('?proximo=%2Fpainel%3Faba%3Dmapa').proximo).toBe('/painel?aba=mapa');
		expect(lerConsulta('').proximo).toBe('/painel');
	});
});
