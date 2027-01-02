import { describe, expect, it, vi } from 'vitest';
import {
	buscarArquivadas,
	buscarConfirmacao,
	enviarArquivamento,
	idsDaPaginaDaUrl,
	lerConfirmacao,
	lerPaginaArquivadas,
	paginaDaUrl,
	TEXTOS_ARQUIVAMENTO,
	textosDosEfeitos,
	totalDePaginasArquivadas,
	urlsDoArquivamento
} from './arquivamento';

const confirmacaoValida = {
	id: 20,
	nome: 'Fazenda Sintetica',
	tipo: 'Fazenda',
	arquivada: false,
	efeitos: { fazendas: 0, sub_areas: 3, convites: 1 }
};

function respostaJson(status: number, corpo: unknown): Response {
	return new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });
}

describe('lerConfirmacao (contrato de /arquivar/dados e /desarquivar/dados)', () => {
	it('caminho feliz: lê id, nome, tipo, situação e efeitos numéricos', () => {
		expect(lerConfirmacao(confirmacaoValida)).toEqual({
			id: 20,
			nome: 'Fazenda Sintetica',
			tipo: 'Fazenda',
			arquivada: false,
			efeitos: { fazendas: 0, subAreas: 3, convites: 1 }
		});
	});

	it('infeliz: campo faltando, tipo inválido ou contagem negativa/não inteira lança erro', () => {
		expect(() => lerConfirmacao(null)).toThrow('confirmação fora da forma');
		expect(() => lerConfirmacao({ ...confirmacaoValida, id: 0 })).toThrow('confirmação fora da forma');
		expect(() => lerConfirmacao({ ...confirmacaoValida, tipo: 'Outro' })).toThrow('confirmação fora da forma');
		expect(() => lerConfirmacao({ ...confirmacaoValida, arquivada: 'não' })).toThrow('confirmação fora da forma');
		expect(() =>
			lerConfirmacao({ ...confirmacaoValida, efeitos: { fazendas: -1, sub_areas: 0, convites: 0 } })
		).toThrow('confirmação fora da forma');
		expect(() =>
			lerConfirmacao({ ...confirmacaoValida, efeitos: { fazendas: 0.5, sub_areas: 0, convites: 0 } })
		).toThrow('confirmação fora da forma');
	});
});

describe('textos dos efeitos (paridade com Django territorio_paginas.py:334-345)', () => {
	it('caminho feliz: singular, plural e convites; zero fica fora e Nada é apagado sempre entra', () => {
		expect(textosDosEfeitos({ fazendas: 0, subAreas: 0, convites: 0 })).toEqual([
			'Nada é apagado. Acessos e dados ficam como estão, só em leitura.'
		]);
		expect(textosDosEfeitos({ fazendas: 1, subAreas: 3, convites: 1 })).toEqual([
			'1 fazenda arquivada junto.',
			'3 sub-áreas arquivadas junto.',
			'1 convite pendente cancelado; ele não volta ao desarquivar.',
			'Nada é apagado. Acessos e dados ficam como estão, só em leitura.'
		]);
		expect(textosDosEfeitos({ fazendas: 2, subAreas: 1, convites: 2 })).toEqual([
			'2 fazendas arquivadas junto.',
			'1 sub-área arquivada junto.',
			'2 convites pendentes cancelados; eles não voltam ao desarquivar.',
			'Nada é apagado. Acessos e dados ficam como estão, só em leitura.'
		]);
	});
});

describe('buscarConfirmacao e enviarArquivamento', () => {
	const fetcherDe = (resposta: Response) => vi.fn<typeof fetch>(async () => resposta);

	it('caminho feliz: busca a confirmação no servidor com credentials same-origin', async () => {
		const fetcher = fetcherDe(respostaJson(200, confirmacaoValida));
		const resultado = await buscarConfirmacao('/fazenda/20/arquivar/dados', fetcher as unknown as typeof fetch);
		expect(resultado.ok).toBe(true);
		expect(fetcher.mock.calls[0]?.[0]).toBe('/fazenda/20/arquivar/dados');
	});

	it('infeliz: 404 vira não encontrado, sessão vencida vira sessão, rede cai e forma errada viram falha', async () => {
		expect(await buscarConfirmacao('/x', fetcherDe(respostaJson(404, null)) as unknown as typeof fetch)).toEqual({
			ok: false,
			motivo: 'nao_encontrado',
			mensagem: 'Não encontrado.'
		});
		const vencida = {
			ok: true,
			status: 200,
			redirected: true,
			url: 'https://local.invalido/entrar?aviso=sessao_expirada&proximo=%2F',
			json: async () => {
				throw new SyntaxError('html');
			}
		} as unknown as Response;
		expect(await buscarConfirmacao('/x', fetcherDe(vencida) as unknown as typeof fetch)).toMatchObject({
			ok: false,
			motivo: 'sessao'
		});
		const caida = vi.fn<typeof fetch>(async () => {
			throw new TypeError('rede');
		});
		expect(await buscarConfirmacao('/x', caida as unknown as typeof fetch)).toMatchObject({ ok: false, motivo: 'falha' });
		expect(
			await buscarConfirmacao('/x', fetcherDe(respostaJson(200, { nada: true })) as unknown as typeof fetch)
		).toMatchObject({ ok: false, motivo: 'falha' });
	});

	it('arquivar manda o token de efeitos [fazendas, sub_areas, convites] com CSRF; 409 vira conflito', async () => {
		const ok = fetcherDe(respostaJson(200, { id: 20, arquivada: true }));
		expect(
			await enviarArquivamento(
				'/fazenda/20/arquivar',
				'arquivar',
				{ fazendas: 0, subAreas: 3, convites: 1 },
				'tok',
				ok as unknown as typeof fetch
			)
		).toEqual({ ok: true });
		const init = ok.mock.calls[0]?.[1] as RequestInit;
		expect(init.body).toBe(JSON.stringify({ efeitos: [0, 3, 1] }));
		expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('tok');

		const conflito = fetcherDe(
			respostaJson(409, { erro: 'efeitos_mudaram', mensagem: 'O que o arquivamento atinge mudou desde a confirmação.' })
		);
		expect(
			await enviarArquivamento(
				'/fazenda/20/arquivar',
				'arquivar',
				{ fazendas: 0, subAreas: 0, convites: 0 },
				'tok',
				conflito as unknown as typeof fetch
			)
		).toEqual({
			ok: false,
			motivo: 'conflito',
			mensagem: 'O que o arquivamento atinge mudou desde a confirmação.'
		});
	});

	it('desarquivar manda corpo vazio; erro de domínio mostra a mensagem do servidor', async () => {
		const negado = fetcherDe(
			respostaJson(400, { erro: 'ancestral_arquivado', mensagem: 'Desarquive o item de cima antes.' })
		);
		expect(
			await enviarArquivamento(
				'/fazenda/20/desarquivar',
				'desarquivar',
				{ fazendas: 0, subAreas: 0, convites: 0 },
				'tok',
				negado as unknown as typeof fetch
			)
		).toEqual({ ok: false, motivo: 'falha', mensagem: 'Desarquive o item de cima antes.' });
		const init = negado.mock.calls[0]?.[1] as RequestInit;
		expect(init.body).toBe('{}');
	});
});

describe('seção Arquivadas: parser, paginação e busca', () => {
	const pagina = {
		pagina: 1,
		itens_por_pagina: 25,
		total: 2,
		itens: [
			{ id: 10, tipo: 'Empresa', nome: 'Empresa A', empresa_id: 10, fazenda_id: null, pode_desarquivar: true },
			{ id: 20, tipo: 'Fazenda', nome: 'Fazenda B', empresa_id: 10, fazenda_id: 20, pode_desarquivar: false }
		]
	};

	it('caminho feliz: lê itens com empresa/fazenda e a flag de desarquivar do servidor', () => {
		expect(lerPaginaArquivadas(pagina)).toEqual({
			pagina: 1,
			itensPorPagina: 25,
			total: 2,
			itens: [
				{ id: 10, tipo: 'Empresa', nome: 'Empresa A', empresaId: 10, fazendaId: null, podeDesarquivar: true },
				{ id: 20, tipo: 'Fazenda', nome: 'Fazenda B', empresaId: 10, fazendaId: 20, podeDesarquivar: false }
			]
		});
	});

	it('infeliz: forma errada, tipo desconhecido e fazenda sem fazenda_id viram null', () => {
		expect(lerPaginaArquivadas(null)).toBeNull();
		expect(lerPaginaArquivadas({ ...pagina, pagina: 0 })).toBeNull();
		expect(lerPaginaArquivadas({ ...pagina, itens: [{ ...pagina.itens[0], tipo: 'Outro' }] })).toBeNull();
		expect(lerPaginaArquivadas({ ...pagina, itens: [{ ...pagina.itens[1], fazenda_id: null }] })).toBeNull();
		expect(lerPaginaArquivadas({ ...pagina, itens: [{ ...pagina.itens[0], pode_desarquivar: 'sim' }] })).toBeNull();
	});

	it('pagina da URL só aceita número positivo; ausente ou hostil cai em 1', () => {
		expect(paginaDaUrl('2')).toBe(2);
		for (const valor of [null, '', '0', '-1', 'abc', '1/2']) expect(paginaDaUrl(valor)).toBe(1);
		expect(totalDePaginasArquivadas(0, 25)).toBe(1);
		expect(totalDePaginasArquivadas(60, 25)).toBe(3);
	});

	it('buscarArquivadas chama /arquivadas/dados?pagina=N e distingue sessão e falha', async () => {
		const ok = vi.fn<typeof fetch>(async () => respostaJson(200, pagina));
		const resultado = await buscarArquivadas(2, ok as unknown as typeof fetch);
		expect(resultado.ok).toBe(true);
		expect(ok.mock.calls[0]?.[0]).toBe('/arquivadas/dados?pagina=2');
		const falha = vi.fn<typeof fetch>(async () => respostaJson(500, null));
		expect(await buscarArquivadas(1, falha as unknown as typeof fetch)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('os textos do Django existem no módulo', () => {
		expect(TEXTOS_ARQUIVAMENTO.nadaArquivado).toBe('Nada arquivado.');
		expect(TEXTOS_ARQUIVAMENTO.subtitulo).toBe('Seguem consultáveis, mas não aceitam alteração.');
	});
});

describe('ids e endereços das seis páginas de confirmação', () => {
	const params = { empresa: '10', fazenda: '20', sub_area: '30' };

	it('lê os ids da URL validados por tipo; id hostil vira null', () => {
		expect(idsDaPaginaDaUrl('empresa', params)).toEqual({ empresa: '10' });
		expect(idsDaPaginaDaUrl('fazenda', params)).toEqual({ empresa: '10', fazenda: '20' });
		expect(idsDaPaginaDaUrl('subarea', params)).toEqual({ empresa: '10', fazenda: '20', sub_area: '30' });
		expect(idsDaPaginaDaUrl('empresa', { empresa: 'x' })).toBeNull();
		expect(idsDaPaginaDaUrl('fazenda', { empresa: '10' })).toBeNull();
		expect(idsDaPaginaDaUrl('subarea', { empresa: '10', fazenda: '20', sub_area: '0' })).toBeNull();
	});

	it('empresa cancela/sai na lista ou nas arquivadas, sem recarga', () => {
		expect(urlsDoArquivamento('empresa', 'arquivar', { empresa: '10' })).toEqual({
			urlDados: '/empresa/10/arquivar/dados',
			urlAcao: '/empresa/10/arquivar',
			cancelarHref: '/lista-fazendas',
			cancelarRecarrega: false,
			destinoSucesso: '/arquivadas'
		});
		expect(urlsDoArquivamento('empresa', 'desarquivar', { empresa: '10' })).toMatchObject({
			urlDados: '/empresa/10/desarquivar/dados',
			urlAcao: '/empresa/10/desarquivar',
			cancelarHref: '/arquivadas',
			destinoSucesso: '/lista-fazendas'
		});
	});

	it('fazenda e sub-área usam os ids rasos no contrato e cancelam/saem na página do mapa com recarga', () => {
		expect(urlsDoArquivamento('fazenda', 'arquivar', { empresa: '10', fazenda: '20' })).toEqual({
			urlDados: '/fazenda/20/arquivar/dados',
			urlAcao: '/fazenda/20/arquivar',
			cancelarHref: '/empresa/10/fazenda/20',
			cancelarRecarrega: true,
			destinoSucesso: '/empresa/10/fazenda/20'
		});
		expect(urlsDoArquivamento('subarea', 'desarquivar', { empresa: '10', fazenda: '20', sub_area: '30' })).toEqual({
			urlDados: '/sub-area/30/desarquivar/dados',
			urlAcao: '/sub-area/30/desarquivar',
			cancelarHref: '/empresa/10/fazenda/20/sub-area/30',
			cancelarRecarrega: true,
			destinoSucesso: '/empresa/10/fazenda/20/sub-area/30'
		});
		expect(urlsDoArquivamento('fazenda', 'arquivar', { empresa: '10' })).toBeNull();
		expect(urlsDoArquivamento('subarea', 'arquivar', { empresa: '10', fazenda: '20' })).toBeNull();
	});
});
