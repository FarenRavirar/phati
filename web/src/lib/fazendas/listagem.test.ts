import { describe, expect, it } from 'vitest';
import {
	buscarListagem,
	caminhoDaListagem,
	lerListagem,
	textoDaContagem,
	totalDePaginas,
	type Listagem
} from './listagem';

const corpoValido = {
	pagina: 1,
	itens_por_pagina: 25,
	total: 30,
	total_filtrado: 26,
	itens: [{ id: 7, empresa_id: 3, nome: 'Fazenda Sintética', municipio: null, area: 'Sem dados' }]
};

function resposta(corpo: unknown, status = 200): Response {
	return new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });
}

describe('lerListagem', () => {
	it('feliz: lê a página, os totais e as fazendas, com município ausente como null', () => {
		expect(lerListagem(corpoValido)).toEqual({
			pagina: 1,
			itensPorPagina: 25,
			total: 30,
			totalFiltrado: 26,
			itens: [{ id: 7, empresa_id: 3, nome: 'Fazenda Sintética', municipio: null, area: 'Sem dados' }]
		});
	});

	it('infeliz: corpo que não é objeto, sem itens ou com item de forma errada vira null', () => {
		expect(lerListagem(null)).toBeNull();
		expect(lerListagem('texto')).toBeNull();
		expect(lerListagem({ ...corpoValido, itens: 'nao' })).toBeNull();
		expect(lerListagem({ ...corpoValido, itens: [{ ...corpoValido.itens[0], id: 0 }] })).toBeNull();
		expect(lerListagem({ ...corpoValido, itens: [{ ...corpoValido.itens[0], municipio: 5 }] })).toBeNull();
		expect(lerListagem({ ...corpoValido, itens: [{ ...corpoValido.itens[0], area: 0 }] })).toBeNull();
	});

	it('infeliz: total negativo ou página zero não passam', () => {
		expect(lerListagem({ ...corpoValido, total: -1 })).toBeNull();
		expect(lerListagem({ ...corpoValido, pagina: 0 })).toBeNull();
	});
});

describe('caminhoDaListagem', () => {
	it('feliz: página e busca codificada na consulta', () => {
		expect(caminhoDaListagem(2, 'São Paulo')).toBe('/fazendas?pagina=2&busca=S%C3%A3o%20Paulo');
	});

	it('feliz: busca em branco não entra na consulta', () => {
		expect(caminhoDaListagem(1, '   ')).toBe('/fazendas?pagina=1');
	});

	it('infeliz: página inválida vira 1 e busca longa é cortada no teto', () => {
		expect(caminhoDaListagem(0, '')).toBe('/fazendas?pagina=1');
		expect(caminhoDaListagem(Number.NaN, '')).toBe('/fazendas?pagina=1');
		expect(caminhoDaListagem(1, 'a'.repeat(150))).toBe(`/fazendas?pagina=1&busca=${'a'.repeat(100)}`);
	});

	it('infeliz: texto hostil vai codificado, sem separar a consulta', () => {
		expect(caminhoDaListagem(1, 'a&pagina=9')).toBe('/fazendas?pagina=1&busca=a%26pagina%3D9');
	});
});

describe('contagem e paginação', () => {
	const base: Listagem = { pagina: 1, itensPorPagina: 25, total: 30, totalFiltrado: 26, itens: [] };

	it('feliz: contagem "N de M fazendas" e duas páginas para 26 de 25 por página', () => {
		expect(textoDaContagem(base)).toBe('26 de 30 fazendas');
		expect(totalDePaginas(base)).toBe(2);
	});

	it('infeliz: busca sem resultado ainda tem uma página', () => {
		expect(totalDePaginas({ ...base, totalFiltrado: 0 })).toBe(1);
	});
});

describe('buscarListagem', () => {
	it('feliz: devolve a listagem validada', async () => {
		const fetcher = (async () => resposta(corpoValido)) as typeof fetch;
		const resultado = await buscarListagem(1, '', fetcher);
		expect(resultado).toEqual({ ok: true, listagem: lerListagem(corpoValido) });
	});

	it('infeliz: sessão vencida (redirecionamento para /entrar) vira motivo sessao', async () => {
		const redirecionada = resposta(corpoValido);
		Object.defineProperty(redirecionada, 'redirected', { value: true });
		Object.defineProperty(redirecionada, 'url', { value: 'https://local.invalido/entrar' });
		const fetcher = (async () => redirecionada) as typeof fetch;
		expect(await buscarListagem(1, '', fetcher)).toEqual({ ok: false, motivo: 'sessao' });
	});

	it('infeliz: falha de rede, erro do servidor e corpo fora da forma viram falha', async () => {
		const rede = (async () => {
			throw new TypeError('offline');
		}) as typeof fetch;
		const servidor = (async () => resposta({}, 500)) as typeof fetch;
		const forma = (async () => resposta({ pagina: 'x' })) as typeof fetch;
		expect(await buscarListagem(1, '', rede)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarListagem(1, '', servidor)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarListagem(1, '', forma)).toEqual({ ok: false, motivo: 'falha' });
	});
});
