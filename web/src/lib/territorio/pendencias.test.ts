import { describe, expect, it, vi } from 'vitest';
import { buscarPendencias, lerPendencias, nomeDaCamada, TEXTO_AUSENTE, type ItemPendencia } from './pendencias';

const item = {
	publico_id: 'a1b2',
	nome_original: 'arquivo.geojson',
	nome_camada: 'Curvas',
	tipo: 'vetor',
	criado_em: '2026-12-28T14:30:05Z',
	expira_em: '2027-01-04T14:30:05Z',
	criado_por: 'Ana'
};

const corpo = { total: 1, pagina: 1, total_paginas: 1, itens: [item] };

function respostaJson(status: number, dados: unknown): Response {
	return new Response(JSON.stringify(dados), { status, headers: { 'content-type': 'application/json' } });
}

describe('lerPendencias (forma do servidor)', () => {
	it('feliz: aceita a forma completa, com nulos nos campos que podem faltar', () => {
		const lido = lerPendencias({
			...corpo,
			itens: [{ ...item, nome_original: null, nome_camada: null, tipo: null, criado_por: null }]
		});
		expect(lido?.itens[0]?.criado_por).toBeNull();
		expect(lido?.totalPaginas).toBe(1);
	});

	it('infeliz: lista vazia com total zero é válida (sem pendência)', () => {
		expect(lerPendencias({ total: 0, pagina: 1, total_paginas: 0, itens: [] })?.itens).toEqual([]);
	});

	it('infeliz: forma errada, data fora de UTC, id vazio ou página zero viram null', () => {
		expect(lerPendencias(null)).toBeNull();
		expect(lerPendencias({ ...corpo, itens: 'x' })).toBeNull();
		expect(lerPendencias({ ...corpo, pagina: 0 })).toBeNull();
		expect(lerPendencias({ ...corpo, total: -1 })).toBeNull();
		expect(lerPendencias({ ...corpo, itens: [{ ...item, criado_em: '28/12/2026' }] })).toBeNull();
		expect(lerPendencias({ ...corpo, itens: [{ ...item, publico_id: '' }] })).toBeNull();
		expect(lerPendencias({ ...corpo, itens: [{ ...item, nome_camada: 3 }] })).toBeNull();
	});
});

describe('nome da camada sem inventar', () => {
	const base = item as ItemPendencia;
	it('usa o nome da camada, depois o original, depois "não informado"', () => {
		expect(nomeDaCamada(base)).toBe('Curvas');
		expect(nomeDaCamada({ ...base, nome_camada: null })).toBe('arquivo.geojson');
		expect(nomeDaCamada({ ...base, nome_camada: null, nome_original: null })).toBe(TEXTO_AUSENTE);
	});
});

describe('buscarPendencias', () => {
	it('feliz: GET na rota com a página e devolve os dados', async () => {
		const fetcher = vi.fn<typeof fetch>(async () => respostaJson(200, corpo));
		const resultado = await buscarPendencias('10', '20', 2, fetcher as unknown as typeof fetch);
		expect(resultado.ok).toBe(true);
		expect(fetcher.mock.calls[0]?.[0]).toBe('/empresa/10/fazenda/20/pendencias-camadas?pagina=2');
	});

	it('página inválida vira a primeira', async () => {
		const fetcher = vi.fn<typeof fetch>(async () => respostaJson(200, corpo));
		await buscarPendencias('10', '20', 0, fetcher as unknown as typeof fetch);
		expect(fetcher.mock.calls[0]?.[0]).toBe('/empresa/10/fazenda/20/pendencias-camadas?pagina=1');
	});

	it('infeliz: 404 é não encontrado; 403 é acesso negado; falha de rede e 500 são falha', async () => {
		const nao = vi.fn<typeof fetch>(async () => new Response('nao encontrado', { status: 404 }));
		expect(await buscarPendencias('10', '20', 1, nao as unknown as typeof fetch)).toEqual({ ok: false, motivo: 'nao_encontrado' });
		const negado = vi.fn<typeof fetch>(async () => new Response('negado', { status: 403 }));
		expect(await buscarPendencias('10', '20', 1, negado as unknown as typeof fetch)).toEqual({ ok: false, motivo: 'acesso_negado' });
		const caida = vi.fn<typeof fetch>(async () => {
			throw new TypeError('rede');
		});
		expect(await buscarPendencias('10', '20', 1, caida as unknown as typeof fetch)).toEqual({ ok: false, motivo: 'falha' });
		const erro = vi.fn<typeof fetch>(async () => new Response('x', { status: 500 }));
		expect(await buscarPendencias('10', '20', 1, erro as unknown as typeof fetch)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('infeliz: sessão vencida (redirect para /entrar) é sessao, não falha nem lista vazia', async () => {
		const expirada = vi.fn<typeof fetch>(
			async () => ({ ok: true, status: 200, redirected: true, url: 'https://local.invalido/entrar?aviso=sessao_expirada', json: async () => corpo }) as unknown as Response
		);
		expect(await buscarPendencias('10', '20', 1, expirada as unknown as typeof fetch)).toEqual({ ok: false, motivo: 'sessao' });
	});

	it('infeliz: resposta fora da forma vira falha, não lista vazia', async () => {
		const ruim = vi.fn<typeof fetch>(async () => respostaJson(200, { nada: true }));
		expect(await buscarPendencias('10', '20', 1, ruim as unknown as typeof fetch)).toEqual({ ok: false, motivo: 'falha' });
	});
});
