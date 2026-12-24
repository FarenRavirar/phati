import { describe, expect, it } from 'vitest';
import { buscarEscopo, filtrarEscopo, lerEscopo, normalizarBusca, type EmpresaEscopo } from './escopo';

const lista: EmpresaEscopo[] = [
	{
		id: 10,
		nome: 'Empresa Sintetica',
		fazendas: [
			{ id: 20, nome: 'Fazenda Açucena', municipio: 'Municipio A' },
			{ id: 21, nome: 'Fazenda Boa Vista', municipio: null }
		]
	},
	{ id: 11, nome: 'Outra Empresa', fazendas: [{ id: 22, nome: 'Fazenda Cerrado', municipio: null }] }
];

describe('lerEscopo (validação do dado do servidor)', () => {
	it('caminho feliz: aceita a forma do /escopo e mantém município ausente como null', () => {
		expect(lerEscopo({ empresas: lista })).toEqual(lista);
	});

	it('caminho infeliz: corpo sem a chave empresas não vira lista', () => {
		expect(lerEscopo({})).toBeNull();
		expect(lerEscopo(null)).toBeNull();
		expect(lerEscopo('texto')).toBeNull();
	});

	it('caminho infeliz: id inválido ou fazenda sem nome derruba o corpo inteiro, sem lista parcial', () => {
		expect(lerEscopo({ empresas: [{ id: 0, nome: 'X', fazendas: [] }] })).toBeNull();
		expect(lerEscopo({ empresas: [{ id: 1, nome: 'X', fazendas: [{ id: 2 }] }] })).toBeNull();
		expect(lerEscopo({ empresas: [{ id: 1.5, nome: 'X', fazendas: [] }] })).toBeNull();
	});

	it('caminho infeliz: id acima de 2^53 (arredondado no JSON) derruba o corpo, sem navegar para o id errado', () => {
		expect(lerEscopo({ empresas: [{ id: 2 ** 53, nome: 'X', fazendas: [] }] })).toBeNull();
		expect(lerEscopo({ empresas: [{ id: 1, nome: 'X', fazendas: [{ id: 2 ** 53 + 2, nome: 'F', municipio: null }] }] })).toBeNull();
		expect(lerEscopo({ empresas: [{ id: 2 ** 53 - 1, nome: 'X', fazendas: [] }] })).toEqual([{ id: 2 ** 53 - 1, nome: 'X', fazendas: [] }]);
	});
});

describe('filtrarEscopo (busca do seletor)', () => {
	it('sem busca devolve a lista inteira', () => {
		expect(filtrarEscopo(lista, '   ')).toEqual(lista);
	});

	it('busca sem acento e sem caixa acha a fazenda', () => {
		const achadas = filtrarEscopo(lista, 'ACUCENA');
		expect(achadas).toHaveLength(1);
		expect(achadas[0].fazendas.map((f) => f.id)).toEqual([20]);
	});

	it('empresa que casa mostra todas as fazendas dela', () => {
		const achadas = filtrarEscopo(lista, 'sintetica');
		expect(achadas).toHaveLength(1);
		expect(achadas[0].fazendas).toHaveLength(2);
	});

	it('caminho infeliz: busca sem resultado devolve vazio, não a lista', () => {
		expect(filtrarEscopo(lista, 'nao existe')).toEqual([]);
	});

	// Decisão do mantenedor (2026-12-23): empresa com acesso e sem fazenda visível aparece no seletor.
	const semFazenda: EmpresaEscopo[] = [{ id: 12, nome: 'Empresa Vazia', fazendas: [] }];

	it('empresa sem fazenda visível aparece sem busca, com a lista vazia', () => {
		expect(filtrarEscopo(semFazenda, '')).toEqual(semFazenda);
	});

	it('empresa sem fazenda visível aparece quando a busca casa o nome dela', () => {
		expect(filtrarEscopo(semFazenda, 'vazia')).toEqual(semFazenda);
	});

	it('caminho infeliz: empresa sem fazenda visível some quando a busca não casa nada nela', () => {
		expect(filtrarEscopo(semFazenda, 'cerrado')).toEqual([]);
	});
});

describe('normalizarBusca', () => {
	it('tira NUL e apara; não corta nome (o teto é só do termo digitado)', () => {
		expect(normalizarBusca('ab\0c')).toBe('abc');
		expect(normalizarBusca('a'.repeat(150))).toHaveLength(150);
	});

	it('termo digitado acima de 100 caracteres é cortado em 100 na busca', () => {
		const empresa: EmpresaEscopo = { id: 13, nome: 'Empresa Longa', fazendas: [{ id: 23, nome: 'x'.repeat(100) + 'fim', municipio: null }] };
		expect(filtrarEscopo([empresa], 'x'.repeat(100) + 'zzz')).toEqual([empresa]);
	});

	it('nome com mais de 100 caracteres casa o trecho depois do centésimo caractere', () => {
		const empresa: EmpresaEscopo = { id: 14, nome: 'Empresa Longa', fazendas: [{ id: 24, nome: 'a'.repeat(100) + 'zz', municipio: null }] };
		expect(filtrarEscopo([empresa], 'zz')[0].fazendas.map((f) => f.id)).toEqual([24]);
	});
});

describe('buscarEscopo (caminho do navegador)', () => {
	it('caminho feliz: 200 com JSON válido devolve as empresas', async () => {
		const fetcher = (async () =>
			new Response(JSON.stringify({ empresas: lista }), {
				headers: { 'content-type': 'application/json' }
			})) as typeof fetch;
		expect(await buscarEscopo(fetcher)).toEqual({ ok: true, empresas: lista });
	});

	it('caminho infeliz: rede caiu devolve falha', async () => {
		const fetcher = (async () => {
			throw new TypeError('rede');
		}) as typeof fetch;
		expect(await buscarEscopo(fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('caminho infeliz: 500 devolve falha', async () => {
		const fetcher = (async () => new Response('erro', { status: 500 })) as typeof fetch;
		expect(await buscarEscopo(fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('caminho infeliz: sessão vencida (redirect para /entrar) não mostra lista', async () => {
		const resposta = new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
		Object.defineProperty(resposta, 'redirected', { value: true });
		Object.defineProperty(resposta, 'url', { value: 'https://exemplo.test/entrar?aviso=sessao_expirada' });
		const fetcher = (async () => resposta) as typeof fetch;
		expect(await buscarEscopo(fetcher)).toEqual({ ok: false, motivo: 'sessao' });
	});
});
