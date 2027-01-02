import { describe, expect, it, vi } from 'vitest';
import {
	buscarPessoas,
	lerLista,
	lerPessoa,
	mensagemDeRedefinicao,
	pedirRedefinicao,
	TEXTOS,
	separarConcessoes,
	textoMaisConcessoes,
	textoPrazo,
	textoRelativo,
	ultimoAcessoVisivel
} from './pessoas';

// Subtítulo do cabeçalho: texto do Django (pessoas_paginas.py). O botão Convidar pessoa só existe com pode_convidar do servidor (tela de convite em routes/pessoas/convidar).
describe('cabeçalho de Pessoas (subtítulo, como o Django)', () => {
	it('caminho feliz: subtítulo com o nome da empresa', () => {
		expect(TEXTOS.descricao('Empresa Sintetica')).toBe('Quem acessa a Empresa Sintetica, com qual cargo e onde.');
	});

	it('caminho infeliz: nome vazio mantém o texto sem inventar empresa', () => {
		expect(TEXTOS.descricao('')).toBe('Quem acessa a , com qual cargo e onde.');
	});
});

const json = (status: number, corpo: unknown) =>
	new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });

// Fetch falso: a primeira resposta é a do token CSRF (quando o teste pede) e a segunda a da ação.
function fetchFalso(...respostas: (Response | Error)[]) {
	const pedidos: { url: string; init?: RequestInit }[] = [];
	const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
		pedidos.push({ url: String(url), init });
		const r = respostas.shift();
		if (r === undefined) throw new Error('sem resposta preparada');
		if (r instanceof Error) throw r;
		return r;
	});
	return { fetcher: fetcher as unknown as typeof fetch, pedidos };
}

const pessoaBase = {
	id: 7,
	nome: 'Ana Souza',
	email: 'ana@exemplo.test',
	deve_trocar_senha: false,
	concessoes: [{ cargo: 'Técnico', tom: 'neutro', onde: 'Empresa inteira', comeca: null, fim: null }],
	situacao: 'Ativo',
	redefinir: true,
	conceder: true,
	tem_menu: true
};

describe('lerPessoa e lerLista (forma da API, valor externo como unknown)', () => {
	it('caminho feliz: lista com pessoa completa e a página de 25', () => {
		const lista = lerLista({ itens: [{ ...pessoaBase, ultimo_acesso: null }], pagina: 1, limite: 25, total: 1, pode_convidar: true, empresa_nome: 'Empresa Sintetica' });
		expect(lista?.total).toBe(1);
		expect(lista?.itens[0].ultimo_acesso).toBeNull();
	});

	it('ultimo_acesso ausente (sem permissão) não vira nulo: a chave fica fora da pessoa', () => {
		const pessoa = lerPessoa(pessoaBase);
		expect(pessoa).not.toBeNull();
		expect('ultimo_acesso' in pessoa!).toBe(false);
	});

	it('infeliz: item quebrado derruba a lista inteira (nunca lista parcial)', () => {
		expect(lerLista({ itens: [{ ...pessoaBase, id: 0 }], pagina: 1, limite: 25, total: 1, pode_convidar: true, empresa_nome: 'Empresa Sintetica' })).toBeNull();
		expect(lerLista({ itens: [{ ...pessoaBase, ultimo_acesso: 42 }], pagina: 1, limite: 25, total: 1, pode_convidar: true, empresa_nome: 'Empresa Sintetica' })).toBeNull();
		expect(lerLista({ itens: [], pagina: 1, limite: 25, total: -1, pode_convidar: true, empresa_nome: 'Empresa Sintetica' })).toBeNull();
		expect(lerLista('texto')).toBeNull();
	});

	it('pode_convidar e empresa_nome: sem um dos dois, ou com tipo errado, a lista falha (não presume "não pode")', () => {
		const base = { itens: [], pagina: 1, limite: 25, total: 0 };
		expect(lerLista({ ...base, empresa_nome: 'Empresa Sintetica' })).toBeNull();
		expect(lerLista({ ...base, pode_convidar: true })).toBeNull();
		expect(lerLista({ ...base, pode_convidar: 'sim', empresa_nome: 'Empresa Sintetica' })).toBeNull();
		expect(lerLista({ ...base, pode_convidar: true, empresa_nome: null })).toBeNull();
	});

	it('pode_convidar false e empresa_nome vêm na lista tipada, como a API entrega', () => {
		const lista = lerLista({ itens: [], pagina: 1, limite: 25, total: 0, pode_convidar: false, empresa_nome: 'Empresa Sintetica' });
		expect(lista).toEqual({ itens: [], pagina: 1, limite: 25, total: 0, pode_convidar: false, empresa_nome: 'Empresa Sintetica' });
	});

	it('valor hostil em nome não quebra a leitura (é texto, quem exibe escapa)', () => {
		const pessoa = lerPessoa({ ...pessoaBase, nome: '<img src=x onerror=alert(1)>' });
		expect(pessoa?.nome).toBe('<img src=x onerror=alert(1)>');
	});
});

// Relógio fixo: 28/12/2026 12:00 em São Paulo (15:00 UTC).
const AGORA = new Date('2026-12-28T15:00:00Z');

describe('hora relativa (componentes.py:_relativa, relógio fixo)', () => {
	const rel = (iso: string) => textoRelativo(new Date(iso), AGORA);

	it('caminho feliz: cada faixa do Django', () => {
		expect(rel('2026-12-28T14:59:30Z')).toBe('agora');
		expect(rel('2026-12-28T14:55:00Z')).toBe('há 5 min');
		expect(rel('2026-12-28T13:00:00Z')).toBe('há 2 h');
		expect(rel('2026-12-28T09:00:00Z')).toBe('Hoje, 06:00');
		expect(rel('2026-12-27T20:00:00Z')).toBe('ontem');
		expect(rel('2026-03-05T12:00:00Z')).toBe('05/03');
		expect(rel('2025-03-05T12:00:00Z')).toBe('05/03/2025');
	});

	it('infeliz: data inválida vira "Sem informação"; ausente esconde; nunca entrou é o texto do Django', () => {
		expect(ultimoAcessoVisivel('nao-e-data', AGORA)?.rotulo).toBe(TEXTOS.semInformacao);
		expect(ultimoAcessoVisivel(undefined, AGORA)).toBeNull();
		expect(ultimoAcessoVisivel(null, AGORA)).toEqual({ rotulo: TEXTOS.nuncaEntrou, datetime: null, titulo: null });
	});

	it('o <time> leva o ISO em datetime e dd/mm/aaaa hh:mm no title', () => {
		expect(ultimoAcessoVisivel('2026-12-28T13:00:00Z', AGORA)).toEqual({
			rotulo: 'há 2 h',
			datetime: '2026-12-28T13:00:00.000Z',
			titulo: '28/12/2026 10:00'
		});
	});
});

describe('concessões além de três (mais N)', () => {
	const c = (n: number) => ({ cargo: `Cargo ${n}`, tom: 'neutro' as const, onde: 'Empresa inteira', comeca: null, fim: null });

	it('com 3 concessões não sobra nada para o details', () => {
		const r = separarConcessoes([c(1), c(2), c(3)]);
		expect(r.primeiras).toHaveLength(3);
		expect(r.restantes).toHaveLength(0);
	});

	it('com 5, mostra 3 e deixa 2 para "mais 2"', () => {
		const r = separarConcessoes([c(1), c(2), c(3), c(4), c(5)]);
		expect(r.primeiras).toHaveLength(3);
		expect(r.restantes.map((x) => x.cargo)).toEqual(['Cargo 4', 'Cargo 5']);
		expect(textoMaisConcessoes(r.restantes.length)).toBe('mais 2');
	});
});

describe('textos do prazo', () => {
	it('prazo: começa em e até, como o Django', () => {
		const base = { cargo: 'c', tom: 'neutro' as const, onde: 'o' };
		expect(textoPrazo({ ...base, comeca: null, fim: null })).toBe('');
		expect(textoPrazo({ ...base, comeca: '2026-03-01T00:00:00Z', fim: '2026-03-31T00:00:00Z' })).toMatch(/^começa em .* · até .*/);
	});
});

describe('buscarPessoas (GET /pessoas?empresa=)', () => {
	it('caminho feliz: manda empresa, página e limite; devolve a lista', async () => {
		const { fetcher, pedidos } = fetchFalso(json(200, { itens: [], pagina: 2, limite: 25, total: 0, pode_convidar: false, empresa_nome: 'Empresa Sintetica' }));
		const r = await buscarPessoas(3, 2, fetcher);
		expect(r).toEqual({ ok: true, lista: { itens: [], pagina: 2, limite: 25, total: 0, pode_convidar: false, empresa_nome: 'Empresa Sintetica' } });
		expect(pedidos[0].url).toBe('/pessoas?empresa=3&pagina=2&limite=25');
		expect((pedidos[0].init?.headers as Record<string, string>).Accept).toBe('application/json');
	});

	it('acesso negado (403) e empresa inexistente (404) viram motivos próprios', async () => {
		expect(await buscarPessoas(1, 1, fetchFalso(new Response(null, { status: 403 })).fetcher)).toEqual({ ok: false, motivo: 'negado' });
		expect(await buscarPessoas(1, 1, fetchFalso(new Response(null, { status: 404 })).fetcher)).toEqual({ ok: false, motivo: 'nao_encontrado' });
	});

	it('infeliz: falha de rede, 500 e corpo fora da forma viram falha', async () => {
		expect(await buscarPessoas(1, 1, fetchFalso(new TypeError('offline')).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarPessoas(1, 1, fetchFalso(new Response(null, { status: 500 })).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarPessoas(1, 1, fetchFalso(json(200, { nada: true })).fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});
});

describe('pedirRedefinicao (POST /empresa/{e}/pessoas/{p}/redefinir-senha)', () => {
	it('caminho feliz: pega o token e manda o POST com ele; 204 é sucesso', async () => {
		const { fetcher, pedidos } = fetchFalso(json(200, { csrf_token: 'tok' }), new Response(null, { status: 204 }));
		expect(await pedirRedefinicao(3, 7, fetcher)).toEqual({ ok: true });
		expect(pedidos[1].url).toBe('/empresa/3/pessoas/7/redefinir-senha');
		expect(pedidos[1].init?.method).toBe('POST');
		expect((pedidos[1].init?.headers as Record<string, string>)['x-csrf-token']).toBe('tok');
	});

	it('infeliz: 404 negado, 503 indisponível, 403 CSRF e 500 têm motivo e texto próprios', async () => {
		const token = () => json(200, { csrf_token: 'tok' });
		expect(await pedirRedefinicao(3, 7, fetchFalso(token(), new Response(null, { status: 404 })).fetcher)).toEqual({ ok: false, motivo: 'nao_encontrado' });
		const indisponivel = await pedirRedefinicao(3, 7, fetchFalso(token(), json(503, { erro: 'indisponivel' })).fetcher);
		expect(indisponivel).toEqual({ ok: false, motivo: 'indisponivel' });
		expect(mensagemDeRedefinicao(indisponivel as never)).toBe(TEXTOS.indisponivel);
		const csrf = await pedirRedefinicao(3, 7, fetchFalso(token(), new Response(null, { status: 403 })).fetcher);
		expect(mensagemDeRedefinicao(csrf as never)).toBe(TEXTOS.recusaCsrf);
		expect(await pedirRedefinicao(3, 7, fetchFalso(token(), new Response(null, { status: 500 })).fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('infeliz: sem token o pedido não sai (falha antes do POST)', async () => {
		const { fetcher, pedidos } = fetchFalso(new TypeError('offline'));
		expect(await pedirRedefinicao(3, 7, fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(pedidos.length).toBe(1);
	});
});
