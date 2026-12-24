import { describe, expect, it, vi } from 'vitest';
import { mensagemDePedido, pedirLink, TEXTOS } from './esqueci';
import { buscarTokenCsrf } from './login';

// Fetch falso: devolve a resposta pronta e grava os pedidos para conferir método, cabeçalhos e corpo.
function fetchFalso(resposta: Response | Error) {
	const pedidos: { url: string; init?: RequestInit }[] = [];
	const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
		pedidos.push({ url: String(url), init });
		if (resposta instanceof Error) throw resposta;
		return resposta;
	});
	return { fetcher: fetcher as unknown as typeof fetch, pedidos };
}

const vazia = (status: number) => new Response(null, { status });

describe('textos da paridade com a web Django (P1, esqueci_senha.html)', () => {
	it('usa os textos exatos do Django', () => {
		expect(TEXTOS.titulo).toBe('Esqueci a senha');
		expect(TEXTOS.aviso).toBe(
			'Se o CPF estiver cadastrado, enviamos um link de redefinição para o e-mail da conta.'
		);
		expect(TEXTOS.botao).toBe('Enviar link');
		expect(TEXTOS.voltar).toBe('Voltar ao login');
	});
});

describe('pedirLink (caminho feliz e infeliz)', () => {
	it('envia POST com o token no cabeçalho e o CPF no corpo, nunca na URL', async () => {
		const { fetcher, pedidos } = fetchFalso(vazia(200));
		const resultado = await pedirLink('529.982.247-25', 'token-da-sessao', fetcher);
		expect(resultado).toEqual({ ok: true });
		const [pedido] = pedidos;
		expect(pedido.url).toBe('/esqueci-senha');
		expect(pedido.init?.method).toBe('POST');
		expect(pedido.url).not.toContain('cpf');
		const cabecalhos = pedido.init?.headers as Record<string, string>;
		expect(cabecalhos['x-csrf-token']).toBe('token-da-sessao');
		expect(String(pedido.init?.body)).toBe('cpf=529.982.247-25');
	});

	it('CPF vazio não chega a enviar nada (caso infeliz)', async () => {
		const { fetcher, pedidos } = fetchFalso(vazia(200));
		const resultado = await pedirLink('   ', 'token', fetcher);
		expect(resultado).toEqual({ ok: false, mensagem: TEXTOS.vazio, tokenRecusado: false });
		expect(pedidos).toHaveLength(0);
	});

	it('503 do servidor vira "indisponível", sem dizer se o CPF existe', async () => {
		const { fetcher } = fetchFalso(vazia(503));
		expect(await pedirLink('52998224725', 'token', fetcher)).toEqual({
			ok: false,
			mensagem: TEXTOS.indisponivel,
			tokenRecusado: false
		});
	});

	it('403 (CSRF recusado) tem mensagem própria e marca o token como recusado, para não reenviá-lo', async () => {
		const { fetcher } = fetchFalso(vazia(403));
		expect(await pedirLink('52998224725', 'token', fetcher)).toEqual({
			ok: false,
			mensagem: TEXTOS.recusaCsrf,
			tokenRecusado: true
		});
		expect(mensagemDePedido(500)).toBe(TEXTOS.generico);
	});

	it('status inesperado vira a mensagem genérica, sem marcar o token', async () => {
		const { fetcher } = fetchFalso(vazia(500));
		expect(await pedirLink('52998224725', 'token', fetcher)).toEqual({
			ok: false,
			mensagem: TEXTOS.generico,
			tokenRecusado: false
		});
	});

	it('falha de rede vira mensagem de conexão, nunca exceção', async () => {
		const { fetcher } = fetchFalso(new TypeError('offline'));
		expect(await pedirLink('52998224725', 'token', fetcher)).toEqual({
			ok: false,
			mensagem: TEXTOS.conexao,
			tokenRecusado: false
		});
	});
});

describe('token CSRF da tela de esqueci a senha', () => {
	it('pega o token em GET /esqueci-senha com Accept JSON, não em /entrar', async () => {
		const { fetcher, pedidos } = fetchFalso(
			new Response(JSON.stringify({ csrf_token: 'abc' }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		expect(await buscarTokenCsrf(fetcher, '/esqueci-senha')).toBe('abc');
		expect(pedidos[0].url).toBe('/esqueci-senha');
		expect((pedidos[0].init?.headers as Record<string, string>).Accept).toBe('application/json');
	});

	it('resposta sem token é erro, não token vazio', async () => {
		const { fetcher } = fetchFalso(vazia(200));
		await expect(buscarTokenCsrf(fetcher, '/esqueci-senha')).rejects.toThrow();
	});
});
