import { describe, expect, it, vi } from 'vitest';
import {
	acaoConviteEnviado,
	buscarEnviados,
	buscarRecebidos,
	dataCurta,
	iniciais,
	lerEnviado,
	lerListaEnviados,
	lerRecebido,
	mensagemDeFalha,
	responderConvite,
	textoDataDoEnviado,
	textoDoRecebido,
	TEXTOS
} from './convites';
import { lerLista } from '../validacao';

const json = (corpo: unknown, status = 200) =>
	new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });

// Resposta que o fetch entrega depois de seguir um redirect para o login (sessão vencida).
const redirecionada = () =>
	({ ok: true, status: 200, redirected: true, url: 'https://geo.local/entrar?aviso=sessao_expirada', json: async () => ({}) }) as unknown as Response;

// Fetch falso com rotas: a função recebe a URL e o pedido e devolve a resposta (ou erro de rede). Grava cada pedido.
function fetchComRota(rota: (url: string, init?: RequestInit) => Response | Error) {
	const pedidos: { url: string; init?: RequestInit }[] = [];
	const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
		pedidos.push({ url: String(url), init });
		const resposta = rota(String(url), init);
		if (resposta instanceof Error) throw resposta;
		return resposta;
	});
	return { fetcher: fetcher as unknown as typeof fetch, pedidos };
}

// Token CSRF sempre disponível; as demais rotas usam a resposta dada.
const comToken = (resposta: Response | Error) => (url: string) => (url === '/entrar' ? json({ csrf_token: 'tok-1' }) : resposta);

const recebido = { id: 7, empresa_nome: 'Empresa Sintetica', cargo_nome: 'Gerente', convidado_por_nome: 'Ana', inicio: null, fim: null, expira_em: '2027-01-15T02:30:00Z' };
const enviado = { id: 9, cargo_nome: 'Técnico', empresa_nome: 'Empresa Sintetica', criado_em: '2026-12-01T12:00:00Z', expira_em: '2026-12-08T12:00:00Z', vencido: false };

describe('leitura da forma (dado externo é unknown até validar)', () => {
	it('caminho feliz: lista de recebidos válida vira lista tipada; lista vazia é lista vazia', () => {
		expect(lerLista([recebido], lerRecebido)).toEqual([{ id: 7, empresa_nome: 'Empresa Sintetica', cargo_nome: 'Gerente', expira_em: '2027-01-15T02:30:00Z' }]);
		expect(lerLista([], lerRecebido)).toEqual([]);
	});

	it('caminho infeliz: corpo que não é lista, ou que traz item quebrado, vira null (falha, não lista parcial)', () => {
		expect(lerLista({ convites: [] }, lerRecebido)).toBeNull();
		expect(lerLista(null, lerRecebido)).toBeNull();
		expect(lerLista([recebido, { id: 'x' }], lerRecebido)).toBeNull();
	});

	it('recebido: id precisa ser inteiro positivo seguro; nome da empresa precisa ser texto', () => {
		expect(lerRecebido({ ...recebido, id: 0 })).toBeNull();
		expect(lerRecebido({ ...recebido, id: 1.5 })).toBeNull();
		expect(lerRecebido({ ...recebido, id: 2 ** 60 })).toBeNull();
		expect(lerRecebido({ ...recebido, empresa_nome: 3 })).toBeNull();
		expect(lerRecebido(null)).toBeNull();
	});

	it('recebido: cargo e validade ausentes (null) são aceitos e viram "Sem informação" na tela, nunca zero', () => {
		const lido = lerRecebido({ ...recebido, cargo_nome: null, expira_em: null });
		expect(lido).not.toBeNull();
		expect(textoDoRecebido(lido!)).toBe('Cargo Sem informação · vale até Sem informação');
	});

	it('enviado: vencido precisa ser booleano e os textos precisam ser texto', () => {
		expect(lerEnviado({ ...enviado, vencido: 'sim' })).toBeNull();
		expect(lerEnviado({ ...enviado, cargo_nome: null })).toBeNull();
		expect(lerEnviado(enviado)).toEqual(enviado);
	});

	it('enviado: onde, quando vier, é texto; número ou null viram recusa (valor hostil)', () => {
		expect(lerEnviado({ ...enviado, onde: 'Fazenda A › Sub-área Norte' })?.onde).toBe('Fazenda A › Sub-área Norte');
		expect(lerEnviado({ ...enviado, onde: 7 })).toBeNull();
		expect(lerEnviado({ ...enviado, onde: null })).toBeNull();
	});
});

describe('datas no fuso de TIME_ZONE (America/Sao_Paulo)', () => {
	it('caminho feliz: data UTC do início de 10/03 cai em 09/03 em São Paulo (UTC-3)', () => {
		expect(dataCurta('2026-03-10T02:30:00Z')).toBe('09/03/2026');
	});

	it('caminho infeliz: data inválida ou ausente vira null, nunca data inventada', () => {
		expect(dataCurta('não é data')).toBeNull();
		expect(dataCurta('')).toBeNull();
		expect(dataCurta(null)).toBeNull();
	});

	it('enviado vencido usa "venceu em"; ativo usa "vale até"', () => {
		expect(textoDataDoEnviado({ ...enviado, vencido: true })).toBe('Enviado em 01/12/2026 · venceu em 08/12/2026');
		expect(textoDataDoEnviado({ ...enviado, vencido: false })).toBe('Enviado em 01/12/2026 · vale até 08/12/2026');
	});
});

describe('iniciais', () => {
	it('caminho feliz: iniciais das duas primeiras palavras; vazio não quebra', () => {
		expect(iniciais('Fazenda Santa Maria Ltda')).toBe('FS');
		expect(iniciais('')).toBe('');
	});
});

// Página do servidor: {itens, pagina, limite, total} (convites_enviados.rs). Qualquer campo fora da forma recusa a página.
describe('lerListaEnviados (paginação do servidor, 25 por página)', () => {
	it('caminho feliz: página com itens, número da página, limite e total', () => {
		expect(lerListaEnviados({ itens: [enviado], pagina: 2, limite: 25, total: 26 })).toEqual({ itens: [enviado], pagina: 2, limite: 25, total: 26 });
	});

	it('caminho infeliz: corpo que é lista (sem paginação), item quebrado ou campo ausente recusa a página', () => {
		expect(lerListaEnviados([enviado])).toBeNull();
		expect(lerListaEnviados({ itens: [enviado], limite: 25, total: 1 })).toBeNull();
		expect(lerListaEnviados({ itens: [enviado], pagina: 1, limite: 25 })).toBeNull();
		expect(lerListaEnviados({ itens: [{ ...enviado, vencido: 'não' }], pagina: 1, limite: 25, total: 1 })).toBeNull();
		expect(lerListaEnviados({ itens: [], pagina: 1, limite: 25, total: -1 })).toBeNull();
	});
});

describe('buscarRecebidos e buscarEnviados', () => {
	it('caminho feliz: lista de recebidos sai tipada; lista vazia é "sem convites" de verdade', async () => {
		const { fetcher, pedidos } = fetchComRota(() => json([recebido]));
		const r = await buscarRecebidos(fetcher);
		expect(r.ok && r.itens[0].id).toBe(7);
		expect(pedidos[0].url).toBe('/convites');
		const vazio = await buscarRecebidos(fetchComRota(() => json([])).fetcher);
		expect(vazio).toEqual({ ok: true, itens: [] });
	});

	it('falha de rede, 500 e JSON de formato errado viram falha (não "sem convites")', async () => {
		expect(await buscarRecebidos(fetchComRota(() => new TypeError('rede')).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarRecebidos(fetchComRota(() => json({ erro: 'interno' }, 500)).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		// Lista pura (formato antigo, sem paginação) é falha: a tela não mostra convites sem o total da página.
		expect(await buscarEnviados(1, fetchComRota(() => json([enviado])).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarEnviados(1, fetchComRota(() => json({ itens: [] })).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarEnviados(1, fetchComRota(() => new Response('não é json', { status: 200 })).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarEnviados(1, fetchComRota(() => json({ erro: 'interno' }, 500)).fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('sessão vencida (redirect para o login) vira motivo sessao, não lista', async () => {
		expect(await buscarRecebidos(fetchComRota(() => redirecionada()).fetcher)).toEqual({ ok: false, motivo: 'sessao' });
		expect(await buscarEnviados(1, fetchComRota(() => redirecionada()).fetcher)).toEqual({ ok: false, motivo: 'sessao' });
	});

	it('enviados: pede a página na URL e devolve a página tipada (itens, pagina, limite, total)', async () => {
		const { fetcher, pedidos } = fetchComRota(() => json({ itens: [enviado], pagina: 2, limite: 25, total: 26 }));
		const r = await buscarEnviados(2, fetcher);
		expect(pedidos[0].url).toBe('/convites-enviados?pagina=2');
		expect(r).toEqual({ ok: true, lista: { itens: [enviado], pagina: 2, limite: 25, total: 26 } });
	});
});

describe('responderConvite (aceitar e recusar, com CSRF)', () => {
	it('caminho feliz: pega o token, manda POST com x-csrf-token e recebe 204', async () => {
		const { fetcher, pedidos } = fetchComRota(comToken(new Response(null, { status: 204 })));
		expect(await responderConvite(7, 'aceitar', fetcher)).toEqual({ ok: true });
		const post = pedidos.find((p) => p.url === '/convites/7/aceitar');
		expect(post?.init?.method).toBe('POST');
		expect((post?.init?.headers as Record<string, string>)['x-csrf-token']).toBe('tok-1');
	});

	it('400 com código vira motivo codigo e texto do Django', async () => {
		const { fetcher } = fetchComRota(comToken(json({ erro: 'convite_encerrado' }, 400)));
		const r = await responderConvite(7, 'recusar', fetcher);
		expect(r).toEqual({ ok: false, motivo: 'codigo', codigo: 'convite_encerrado' });
		if (!r.ok) expect(mensagemDeFalha(r, 'recebido')).toBe('Convite já respondido.');
	});

	it('convite vencido mostra o texto próprio; código desconhecido cai no genérico', async () => {
		const vencido = await responderConvite(7, 'aceitar', fetchComRota(comToken(json({ erro: 'convite_vencido' }, 400))).fetcher);
		if (!vencido.ok) expect(mensagemDeFalha(vencido, 'recebido')).toBe('Convite vencido.');
		const outro = await responderConvite(7, 'aceitar', fetchComRota(comToken(json({ erro: 'coisa_nova' }, 400))).fetcher);
		if (!outro.ok) expect(mensagemDeFalha(outro, 'recebido')).toBe(TEXTOS.genericoResponder);
	});

	it('404 (convite de outra pessoa ou inexistente) vira nao_encontrado e texto genérico', async () => {
		const r = await responderConvite(7, 'aceitar', fetchComRota(comToken(new Response(null, { status: 404 }))).fetcher);
		expect(r).toEqual({ ok: false, motivo: 'nao_encontrado' });
		if (!r.ok) expect(mensagemDeFalha(r, 'recebido')).toBe(TEXTOS.genericoResponder);
	});

	it('403 (CSRF recusado) vira falha genérica', async () => {
		const r = await responderConvite(7, 'aceitar', fetchComRota(comToken(new Response(null, { status: 403 }))).fetcher);
		expect(r).toEqual({ ok: false, motivo: 'falha' });
	});

	it('sem token não há POST; rede caindo no POST vira falha; sessão vencida no POST vira sessao', async () => {
		const semToken = fetchComRota((url) => (url === '/entrar' ? new Response(null, { status: 500 }) : json({})));
		expect(await responderConvite(7, 'aceitar', semToken.fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(semToken.pedidos.some((p) => p.url.startsWith('/convites/'))).toBe(false);
		const rede = fetchComRota(comToken(new TypeError('rede')));
		expect(await responderConvite(7, 'aceitar', rede.fetcher)).toEqual({ ok: false, motivo: 'falha' });
		const vencida = fetchComRota(comToken(redirecionada()));
		expect(await responderConvite(7, 'recusar', vencida.fetcher)).toEqual({ ok: false, motivo: 'sessao' });
	});
});

describe('acaoConviteEnviado (cancelar e reenviar)', () => {
	it('caminho feliz: cancelar é DELETE; reenviar é POST em /reenviar; ambos 204', async () => {
		const cancelar = fetchComRota(comToken(new Response(null, { status: 204 })));
		expect(await acaoConviteEnviado(9, 'cancelar', cancelar.fetcher)).toEqual({ ok: true });
		expect(cancelar.pedidos.find((p) => p.url === '/convites-enviados/9')?.init?.method).toBe('DELETE');
		const reenviar = fetchComRota(comToken(new Response(null, { status: 204 })));
		expect(await acaoConviteEnviado(9, 'reenviar', reenviar.fetcher)).toEqual({ ok: true });
		expect(reenviar.pedidos.find((p) => p.url === '/convites-enviados/9/reenviar')?.init?.method).toBe('POST');
	});

	it('cada código de erro tem o texto do Django', async () => {
		const casos: [string, string][] = [
			['reenvio_cedo', 'Aguarde antes de reenviar.'],
			['reenvio_esgotado', 'Limite de reenvios do convite.'],
			['convite_vencido', 'O período do convite já terminou.'],
			['convite_encerrado', 'Convite já respondido.']
		];
		for (const [codigo, texto] of casos) {
			const r = await acaoConviteEnviado(9, 'reenviar', fetchComRota(comToken(json({ erro: codigo }, 400))).fetcher);
			if (r.ok) throw new Error('esperado erro');
			expect(mensagemDeFalha(r, 'enviado')).toBe(texto);
		}
	});

	it('404, 500 e código hostil (ex.: __proto__) caem no genérico da ação', async () => {
		const n404 = await acaoConviteEnviado(9, 'cancelar', fetchComRota(comToken(new Response(null, { status: 404 }))).fetcher);
		expect(n404).toEqual({ ok: false, motivo: 'nao_encontrado' });
		if (!n404.ok) expect(mensagemDeFalha(n404, 'enviado')).toBe(TEXTOS.genericoAcaoEnviado);
		const n500 = await acaoConviteEnviado(9, 'cancelar', fetchComRota(comToken(json({ erro: 'interno' }, 500))).fetcher);
		if (!n500.ok) expect(mensagemDeFalha(n500, 'enviado')).toBe(TEXTOS.genericoAcaoEnviado);
		const hostil = await acaoConviteEnviado(9, 'reenviar', fetchComRota(comToken(json({ erro: '__proto__' }, 400))).fetcher);
		if (!hostil.ok) expect(mensagemDeFalha(hostil, 'enviado')).toBe(TEXTOS.genericoAcaoEnviado);
	});
});
