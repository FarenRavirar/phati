import { describe, expect, it } from 'vitest';
import { sair, TEXTOS_SAIR } from './sair';

describe('sair (POST com CSRF)', () => {
	it('caminho feliz: envia POST /sair com o token no cabeçalho e aceita o redirect para o login', async () => {
		let pedido: { url: string; init?: RequestInit } | undefined;
		const fetcher = (async (url: string, init?: RequestInit) => {
			pedido = { url, init };
			const resposta = new Response('<html></html>', { status: 200 });
			Object.defineProperty(resposta, 'redirected', { value: true });
			return resposta;
		}) as typeof fetch;
		expect(await sair('token-abc', fetcher)).toEqual({ ok: true });
		expect(pedido?.url).toBe('/sair');
		expect(pedido?.init?.method).toBe('POST');
		expect(new Headers(pedido?.init?.headers).get('x-csrf-token')).toBe('token-abc');
	});

	it('caminho infeliz: sem token nem chama o servidor', async () => {
		let chamou = false;
		const fetcher = (async () => {
			chamou = true;
			return new Response('', { status: 200 });
		}) as typeof fetch;
		expect(await sair('', fetcher)).toEqual({ ok: false, mensagem: TEXTOS_SAIR.falha });
		expect(chamou).toBe(false);
	});

	it('caminho infeliz: 403 do servidor (token recusado) mostra a falha', async () => {
		const fetcher = (async () => new Response('', { status: 403 })) as typeof fetch;
		expect(await sair('token', fetcher)).toEqual({ ok: false, mensagem: TEXTOS_SAIR.falha });
	});

	it('caminho infeliz: queda de rede mostra a mensagem de conexão', async () => {
		const fetcher = (async () => {
			throw new TypeError('rede');
		}) as typeof fetch;
		expect(await sair('token', fetcher)).toEqual({ ok: false, mensagem: TEXTOS_SAIR.conexao });
	});
});
