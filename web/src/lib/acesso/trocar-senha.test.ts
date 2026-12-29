import { describe, expect, it, vi } from 'vitest';
import { confirmarTroca, destinoAposTroca, destinoSeguro, ehTemporaria, mensagemDeRecusaTroca, TEXTOS, validarTroca } from './trocar-senha';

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

const dados = { atual: 'senha-antiga-123', nova: 'senha-nova-muito-forte-1', repeticao: 'senha-nova-muito-forte-1', proximo: '/painel' };

describe('confirmarTroca (POST /trocar-senha)', () => {
	it('caminho feliz: 204 leva ao login com trocada=1 e o destino interno', async () => {
		const { fetcher, pedidos } = fetchFalso(new Response(null, { status: 204 }));
		const r = await confirmarTroca(dados, 'tok', fetcher);
		expect(r).toEqual({ ok: true, destino: '/entrar?trocada=1&proximo=%2Fpainel' });
		const init = pedidos[0].init!;
		expect(pedidos[0].url).toBe('/trocar-senha');
		expect(init.method).toBe('POST');
		expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('tok');
		expect(String(init.body)).toContain('senha_atual=senha-antiga-123');
	});

	it('infeliz: senha atual errada mostra o texto do Django', async () => {
		const { fetcher } = fetchFalso(json(400, { erro: 'senha_atual_incorreta' }));
		expect(await confirmarTroca(dados, 'tok', fetcher)).toEqual({
			ok: false,
			sessao: false,
			tokenRecusado: false,
			mensagem: 'Senha atual incorreta.'
		});
	});

	it('infeliz: sem sessão (401) sinaliza sessão, e 403 marca o token como recusado', () => {
		expect(mensagemDeRecusaTroca(401, {})).toMatchObject({ sessao: true });
		expect(mensagemDeRecusaTroca(403, {})).toMatchObject({ tokenRecusado: true, mensagem: TEXTOS.recusaCsrf });
	});

	it('infeliz: falha de rede e código fora da lista caem em texto neutro, sem código cru', async () => {
		const rede = await confirmarTroca(dados, 'tok', fetchFalso(new TypeError('offline')).fetcher);
		expect(rede).toMatchObject({ ok: false, mensagem: TEXTOS.conexao });
		expect(mensagemDeRecusaTroca(500, { erro: 'interno' })).toMatchObject({ mensagem: TEXTOS.falhaGenerica });
		expect(mensagemDeRecusaTroca(400, { erro: 'codigo_novo' })).toMatchObject({ mensagem: TEXTOS.falhaGenerica });
	});

	it('senha nova recusada pela regra usa o texto de tamanho do Django', () => {
		expect(mensagemDeRecusaTroca(400, { erro: 'senha_curta' })).toMatchObject({
			mensagem: 'A senha precisa ter pelo menos 15 caracteres.'
		});
		expect(mensagemDeRecusaTroca(400, { erro: 'senha_longa' })).toMatchObject({
			mensagem: 'A senha pode ter no máximo 128 caracteres.'
		});
	});
});

describe('ehTemporaria (aviso da senha temporária)', () => {
	it('caminho feliz: temporaria true no GET em JSON mostra o aviso', async () => {
		const { fetcher, pedidos } = fetchFalso(json(200, { csrf_token: 't', temporaria: true }));
		expect(await ehTemporaria(fetcher)).toBe(true);
		expect(pedidos[0].url).toBe('/trocar-senha');
	});

	it('caminho da troca voluntária: temporaria false não mostra o aviso', async () => {
		expect(await ehTemporaria(fetchFalso(json(200, { csrf_token: 't', temporaria: false })).fetcher)).toBe(false);
	});

	it('infeliz: sem sessão, falha de rede, corpo fora da forma ou temporaria não booleano não mostram o aviso', async () => {
		expect(await ehTemporaria(fetchFalso(json(401, {})).fetcher)).toBe(false);
		expect(await ehTemporaria(fetchFalso(new TypeError('offline')).fetcher)).toBe(false);
		expect(await ehTemporaria(fetchFalso(json(200, { temporaria: 'sim' })).fetcher)).toBe(false);
		expect(await ehTemporaria(fetchFalso(json(200, null)).fetcher)).toBe(false);
	});
});

describe('validarTroca e destino', () => {
	it('senhas diferentes param antes do envio', () => {
		expect(validarTroca({ ...dados, repeticao: 'outra' })).toBe(TEXTOS.diferentes);
		expect(validarTroca(dados)).toBe('');
	});

	it('destino externo, protocolo relativo e vazio não viram destino (valor hostil)', () => {
		expect(destinoSeguro('https://mau.exemplo/x')).toBe('');
		expect(destinoSeguro('//mau.exemplo')).toBe('');
		expect(destinoAposTroca('https://mau.exemplo/x')).toBe('/entrar?trocada=1');
		expect(destinoAposTroca('')).toBe('/entrar?trocada=1');
		expect(destinoAposTroca('/')).toBe('/entrar?trocada=1');
	});
});
