import { describe, expect, it, vi } from 'vitest';
import {
	buscarCargos,
	buscarCategorias,
	arquivarCategoria,
	desarquivarCategoria,
	criarCategoria,
	empresaValida,
	lerCargo,
	lerCategoria,
	mensagemDeEscritaCategoria,
	nomeDoNivel,
	renomearCategoria,
	TEXTOS
} from './cargos';

const json = (corpo: unknown, status = 200) =>
	new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });

// Resposta que o fetch entrega depois de seguir um redirect para o login (sessão vencida).
const redirecionada = () =>
	({ ok: true, status: 200, redirected: true, url: 'https://geo.local/entrar?aviso=sessao_expirada', json: async () => ({}) }) as unknown as Response;

function fetchDe(resposta: Response | Error) {
	const pedidos: string[] = [];
	const fetcher = vi.fn(async (url: string | URL | Request) => {
		pedidos.push(String(url));
		if (resposta instanceof Error) throw resposta;
		return resposta;
	});
	return { fetcher: fetcher as unknown as typeof fetch, pedidos };
}

const cargo = { id: 5, nome: 'Técnico', nivel: 2, de_base: true, versao: 1 };
const categoria = { id: 8, nome: 'Laudos', arquivada: false };

describe('nível do cargo (nome da base, como o Django)', () => {
	it('caminho feliz: 4, 3, 2 e 1 viram Administrador, Curador, Técnico e Usuário', () => {
		expect(nomeDoNivel(4)).toBe('Administrador');
		expect(nomeDoNivel(3)).toBe('Curador');
		expect(nomeDoNivel(2)).toBe('Técnico');
		expect(nomeDoNivel(1)).toBe('Usuário');
	});

	it('caminho infeliz: nível fora da tabela (0, 9) vira "Sem informação", nunca zero nem chute', () => {
		expect(nomeDoNivel(0)).toBe(TEXTOS.semInformacao);
		expect(nomeDoNivel(9)).toBe(TEXTOS.semInformacao);
	});
});

describe('leitura da forma (dado externo é unknown até validar)', () => {
	it('caminho feliz: cargo e categoria válidos saem tipados', () => {
		expect(lerCargo(cargo)).toEqual(cargo);
		expect(lerCategoria(categoria)).toEqual(categoria);
		expect(lerCategoria({ ...categoria, arquivada: true })).toEqual({ ...categoria, arquivada: true });
	});

	it('caminho infeliz: id zero, nome que não é texto, de_base que não é booleano e versão ausente recusam o item', () => {
		expect(lerCargo({ ...cargo, id: 0 })).toBeNull();
		expect(lerCargo({ ...cargo, nome: 7 })).toBeNull();
		expect(lerCargo({ ...cargo, de_base: 'sim' })).toBeNull();
		expect(lerCargo({ ...cargo, versao: undefined })).toBeNull();
		expect(lerCategoria({ id: 8, nome: 'Laudos' })).toBeNull();
		expect(lerCategoria({ ...categoria, arquivada: 'nao' })).toBeNull();
		expect(lerCategoria(null)).toBeNull();
	});

	it('valor hostil em nome fica como texto (quem exibe escapa)', () => {
		expect(lerCargo({ ...cargo, nome: '<script>x</script>' })?.nome).toBe('<script>x</script>');
	});
});

describe('empresa na URL', () => {
	it('caminho feliz: número positivo passa', () => {
		expect(empresaValida('3')).toBe(3);
	});

	it('caminho infeliz: zero, negativo, texto, vazio e ausente não têm lista', () => {
		expect(empresaValida('0')).toBeNull();
		expect(empresaValida('-1')).toBeNull();
		expect(empresaValida('abc')).toBeNull();
		expect(empresaValida('999999999999999999999999999999')).toBeNull();
		expect(empresaValida('')).toBeNull();
		expect(empresaValida(undefined)).toBeNull();
	});
});

describe('buscarCargos e buscarCategorias (GET ?empresa=)', () => {
	it('caminho feliz: pede /cargos?empresa=N e devolve a lista tipada; lista vazia é "sem cargos"', async () => {
		const { fetcher, pedidos } = fetchDe(json([cargo]));
		expect(await buscarCargos(3, fetcher)).toEqual({ ok: true, itens: [cargo] });
		expect(pedidos[0]).toBe('/cargos?empresa=3');
		expect(await buscarCargos(3, fetchDe(json([])).fetcher)).toEqual({ ok: true, itens: [] });
	});

	it('caminho feliz: categorias seguem o mesmo molde em /categorias-dado', async () => {
		const { fetcher, pedidos } = fetchDe(json([categoria]));
		expect(await buscarCategorias(3, fetcher)).toEqual({ ok: true, itens: [categoria] });
		expect(pedidos[0]).toBe('/categorias-dado?empresa=3');
	});

	it('acesso negado (403) e fora do escopo (404) viram motivos próprios', async () => {
		expect(await buscarCargos(3, fetchDe(new Response(null, { status: 403 })).fetcher)).toEqual({ ok: false, motivo: 'negado' });
		expect(await buscarCategorias(3, fetchDe(new Response(null, { status: 404 })).fetcher)).toEqual({ ok: false, motivo: 'nao_encontrado' });
	});

	it('sessão vencida vira sessao; rede, 500 e corpo fora da forma viram falha (nunca "sem cargos")', async () => {
		expect(await buscarCargos(3, fetchDe(redirecionada()).fetcher)).toEqual({ ok: false, motivo: 'sessao' });
		expect(await buscarCargos(3, fetchDe(new TypeError('offline')).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarCargos(3, fetchDe(new Response(null, { status: 500 })).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarCategorias(3, fetchDe(json({ itens: [] })).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarCargos(3, fetchDe(json([{ ...cargo, id: 0 }])).fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});
});

// Fetch falso para escrita: GET /entrar entrega o token; o POST responde o que o roteiro manda.
function fetchEscrita(resposta: () => Response | Error) {
	const pedidos: { url: string; init?: RequestInit }[] = [];
	const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
		const caminho = String(url);
		if (init?.method === undefined) return json({ csrf_token: 'token-sintetico' });
		pedidos.push({ url: caminho, init });
		const r = resposta();
		if (r instanceof Error) throw r;
		return r;
	});
	return { fetcher: fetcher as unknown as typeof fetch, pedidos };
}

describe('criar categoria (POST /categorias-dado)', () => {
	it('caminho feliz: envia nome e empresa com CSRF no cabeçalho e devolve ok', async () => {
		const { fetcher, pedidos } = fetchEscrita(() => json({ id: 9 }, 201));
		expect(await criarCategoria(3, 'Laudos', fetcher)).toEqual({ ok: true });
		expect(pedidos[0].url).toBe('/categorias-dado');
		expect(pedidos[0].init?.method).toBe('POST');
		expect(new Headers(pedidos[0].init?.headers).get('x-csrf-token')).toBe('token-sintetico');
		expect(JSON.parse(String(pedidos[0].init?.body))).toEqual({ empresa: 3, nome: 'Laudos' });
	});

	it('caminho infeliz: 400 nome_invalido e 409 nome_repetido viram motivo com texto próprio', async () => {
		expect(await criarCategoria(3, '', fetchEscrita(() => json({ erro: 'nome_invalido' }, 400)).fetcher)).toEqual({ ok: false, motivo: 'nome_invalido' });
		expect(await criarCategoria(3, 'Laudos', fetchEscrita(() => json({ erro: 'nome_repetido' }, 409)).fetcher)).toEqual({ ok: false, motivo: 'nome_repetido' });
	});

	it('caminho infeliz: 403 é negado, 404 é não encontrado, sessão vencida é sessao', async () => {
		expect(await criarCategoria(3, 'x', fetchEscrita(() => new Response(null, { status: 403 })).fetcher)).toEqual({ ok: false, motivo: 'negado' });
		expect(await criarCategoria(3, 'x', fetchEscrita(() => new Response(null, { status: 404 })).fetcher)).toEqual({ ok: false, motivo: 'nao_encontrado' });
		expect(await criarCategoria(3, 'x', fetchEscrita(() => redirecionada()).fetcher)).toEqual({ ok: false, motivo: 'sessao' });
	});

	it('caminho infeliz: rede, 500, 400 com código desconhecido e falha do token viram falha; nada de código cru', async () => {
		expect(await criarCategoria(3, 'x', fetchEscrita(() => new TypeError('offline')).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await criarCategoria(3, 'x', fetchEscrita(() => new Response(null, { status: 500 })).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await criarCategoria(3, 'x', fetchEscrita(() => json({ erro: 'codigo_novo' }, 400)).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		const semToken = vi.fn(async () => {
			throw new TypeError('rede');
		}) as unknown as typeof fetch;
		expect(await criarCategoria(3, 'x', semToken)).toEqual({ ok: false, motivo: 'falha' });
	});
});

describe('renomear categoria (POST /categorias-dado/{id}/renomear)', () => {
	it('caminho feliz: pede a rota com o id e envia empresa e nome', async () => {
		const { fetcher, pedidos } = fetchEscrita(() => json({ id: 8 }));
		expect(await renomearCategoria(3, 8, 'Laudos novos', 'Laudos', fetcher)).toEqual({ ok: true });
		expect(pedidos[0].url).toBe('/categorias-dado/8/renomear');
		expect(JSON.parse(String(pedidos[0].init?.body))).toEqual({ empresa: 3, nome: 'Laudos novos', nome_visto: 'Laudos' });
	});

	it('caminho infeliz: id que não é positivo não chega à rede', async () => {
		const { fetcher, pedidos } = fetchEscrita(() => json({ id: 8 }));
		expect(await renomearCategoria(3, 0, 'x', 'Laudos', fetcher)).toEqual({ ok: false, motivo: 'nao_encontrado' });
		expect(pedidos).toHaveLength(0);
	});

	it('caminho infeliz: 409 nome_repetido e 404 valem para o renomear também', async () => {
		expect(await renomearCategoria(3, 8, 'Laudos', 'Laudos', fetchEscrita(() => json({ erro: 'nome_repetido' }, 409)).fetcher)).toEqual({ ok: false, motivo: 'nome_repetido' });
		expect(await renomearCategoria(3, 8, 'Laudos', 'Laudos', fetchEscrita(() => new Response(null, { status: 404 })).fetcher)).toEqual({ ok: false, motivo: 'nao_encontrado' });
		expect(await renomearCategoria(3, 8, 'Novo', 'Laudos', fetchEscrita(() => json({ erro: 'categoria_desatualizada' }, 409)).fetcher)).toEqual({ ok: false, motivo: 'categoria_desatualizada' });
	});
});

describe('texto de cada motivo de escrita', () => {
	it('caminho feliz: cada motivo tem texto do Django ou do servidor, nunca vazio', () => {
		expect(mensagemDeEscritaCategoria('nome_repetido')).toBe(TEXTOS.nomeRepetidoCategoria);
		expect(mensagemDeEscritaCategoria('nome_invalido')).toBe(TEXTOS.nomeInvalidoCategoria);
		expect(mensagemDeEscritaCategoria('falha')).toBe(TEXTOS.falhaSalvarCategoria);
		expect(mensagemDeEscritaCategoria('categoria_desatualizada')).toContain('Recarregue a página');
		expect(mensagemDeEscritaCategoria('categoria_ja_arquivada')).toBe('Esta categoria de dado já está arquivada.');
		expect(mensagemDeEscritaCategoria('categoria_ja_ativa')).toBe('Esta categoria de dado já está ativa.');
		expect(mensagemDeEscritaCategoria('categoria_ultima_ativa')).toBe('Mantenha ao menos uma categoria de dado ativa na empresa.');
	});

	it('caminho infeliz: sessão e acesso negado têm texto próprio, não o da falha', () => {
		expect(mensagemDeEscritaCategoria('sessao')).toBe(TEXTOS.sessaoExpirada);
		expect(mensagemDeEscritaCategoria('negado')).toBe(TEXTOS.negadoCategoria);
		expect(mensagemDeEscritaCategoria('negado')).not.toBe(mensagemDeEscritaCategoria('falha'));
	});
});

describe('arquivar e desarquivar categoria', () => {
	it('caminho feliz: posts distintos atualizam a categoria', async () => {
		const a = fetchEscrita(() => json({}, 200));
		const d = fetchEscrita(() => json({}, 200));
		expect(await arquivarCategoria(3, 8, a.fetcher)).toEqual({ ok: true });
		expect(await desarquivarCategoria(3, 8, d.fetcher)).toEqual({ ok: true });
		expect(a.pedidos[0].url).toBe('/categorias-dado/8/arquivar');
		expect(d.pedidos[0].url).toBe('/categorias-dado/8/desarquivar');
	});

	it('caminho infeliz: id inválido não chega à rede', async () => {
		const { fetcher, pedidos } = fetchEscrita(() => json({}));
		expect(await arquivarCategoria(3, 0, fetcher)).toEqual({ ok: false, motivo: 'nao_encontrado' });
		expect(await desarquivarCategoria(3, -1, fetcher)).toEqual({ ok: false, motivo: 'nao_encontrado' });
		expect(pedidos).toHaveLength(0);
	});

	it('409 das quatro regras de categoria mapeia para motivo e mensagem próprios', async () => {
		const casos = [
			[() => arquivarCategoria(3, 8, fetchEscrita(() => json({ erro: 'categoria_ja_arquivada' }, 409)).fetcher), 'categoria_ja_arquivada'],
			[() => desarquivarCategoria(3, 8, fetchEscrita(() => json({ erro: 'categoria_ja_ativa' }, 409)).fetcher), 'categoria_ja_ativa'],
			[() => arquivarCategoria(3, 8, fetchEscrita(() => json({ erro: 'categoria_ultima_ativa' }, 409)).fetcher), 'categoria_ultima_ativa']
		] as const;
		for (const [acao, esperado] of casos) {
			const resultado = await acao();
			expect(resultado).toEqual({ ok: false, motivo: esperado });
			if (!resultado.ok) expect(mensagemDeEscritaCategoria(resultado.motivo)).not.toBe(TEXTOS.falhaSalvarCategoria);
		}
	});
});
