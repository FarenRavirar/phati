import { describe, expect, it, vi } from 'vitest';
import {
	confirmarRedefinicao,
	mensagemDeRecusa,
	segredoDoFragmento,
	TEXTOS,
	validarSenhas
} from './redefinir';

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

const json = (status: number, corpo: unknown) =>
	new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });

describe('textos da paridade com a web Django (redefinir-senha.js)', () => {
	it('usa os textos exatos do Django', () => {
		expect(TEXTOS.titulo).toBe('Escolher uma senha nova');
		expect(TEXTOS.botao).toBe('Salvar senha');
		expect(TEXTOS.sucesso).toBe('Senha alterada. Entre no aplicativo com a senha nova.');
		expect(TEXTOS.invalido).toBe('Este link não vale mais. Peça um novo link de redefinição.');
		expect(TEXTOS.diferentes).toBe('As senhas não são iguais.');
	});
});

describe('segredoDoFragmento', () => {
	it('lê o segredo do fragmento, com ou sem a cerquilha', () => {
		expect(segredoDoFragmento('#segredo=abc123')).toBe('abc123');
		expect(segredoDoFragmento('segredo=abc123')).toBe('abc123');
	});

	it('sem fragmento ou sem segredo devolve vazio (caso infeliz)', () => {
		expect(segredoDoFragmento('')).toBe('');
		expect(segredoDoFragmento('#outro=1')).toBe('');
	});
});

describe('validarSenhas', () => {
	it('aceita senhas iguais e recusa diferentes com o texto do Django', () => {
		expect(validarSenhas('senha-forte-2026-x', 'senha-forte-2026-x')).toBe('');
		expect(validarSenhas('senha-forte-2026-x', 'senha-forte-2026-y')).toBe(TEXTOS.diferentes);
	});
});

describe('mensagemDeRecusa', () => {
	it('link inválido encerra a tela', () => {
		expect(mensagemDeRecusa(400, { erro: 'link_invalido' })).toEqual({
			ok: false,
			mensagem: TEXTOS.invalido,
			definitivo: true,
			tokenRecusado: false
		});
	});

	it('recusa de senha mostra o motivo e deixa tentar de novo', () => {
		expect(mensagemDeRecusa(400, { erro: 'senha_curta' })).toEqual({
			ok: false,
			mensagem: 'A senha é curta demais.',
			definitivo: false,
			tokenRecusado: false
		});
		expect(mensagemDeRecusa(400, { erro: 'senha_contexto' }).mensagem).toContain('nome do produto');
	});

	it('403 (CSRF) não encerra a tela, tem mensagem própria e marca o token como recusado', () => {
		expect(mensagemDeRecusa(403, {})).toEqual({
			ok: false,
			mensagem: TEXTOS.recusaCsrf,
			definitivo: false,
			tokenRecusado: true
		});
	});

	it('código desconhecido ou corpo sem código caem na mensagem genérica', () => {
		expect(mensagemDeRecusa(500, { erro: 'qualquer' }).mensagem).toBe(TEXTOS.falhaGenerica);
		expect(mensagemDeRecusa(500, null).mensagem).toBe(TEXTOS.falhaGenerica);
	});
});

describe('confirmarRedefinicao (caminho feliz e infeliz)', () => {
	it('envia POST com o token no cabeçalho e o segredo e a senha no corpo, nunca na URL', async () => {
		const { fetcher, pedidos } = fetchFalso(new Response(null, { status: 204 }));
		const resultado = await confirmarRedefinicao('segredo-do-link', 'senha-forte-2026-x', 'token-da-sessao', fetcher);
		expect(resultado).toEqual({ ok: true });
		const [pedido] = pedidos;
		expect(pedido.url).toBe('/redefinir-senha/confirmar');
		expect(pedido.url).not.toContain('segredo');
		expect(pedido.init?.method).toBe('POST');
		const cabecalhos = pedido.init?.headers as Record<string, string>;
		expect(cabecalhos['x-csrf-token']).toBe('token-da-sessao');
		expect(String(pedido.init?.body)).toBe('segredo=segredo-do-link&senha_nova=senha-forte-2026-x');
	});

	it('recusa do servidor vira mensagem e segue o código', async () => {
		const { fetcher } = fetchFalso(json(400, { erro: 'senha_comum' }));
		const resultado = await confirmarRedefinicao('s', 'senha', 't', fetcher);
		expect(resultado).toEqual({ ok: false, mensagem: 'Essa senha é comum demais. Escolha outra.', definitivo: false, tokenRecusado: false });
	});

	it('queda de conexão mostra a mensagem de conexão, sem encerrar a tela', async () => {
		const { fetcher } = fetchFalso(new TypeError('rede caiu'));
		const resultado = await confirmarRedefinicao('s', 'senha', 't', fetcher);
		expect(resultado).toEqual({ ok: false, mensagem: TEXTOS.conexao, definitivo: false, tokenRecusado: false });
	});
});
