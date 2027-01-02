import { buscarTokenCsrf, obterToken } from '../acesso/login';
import { sessaoVencida } from '../acesso/sessao';
import { ehId, ehObjeto, lerLista } from '../validacao';

// Textos iguais aos do Django (inicio_convites.html, convites_enviados.html, inicio.py e pessoas_paginas.py).
export const TEXTOS = {
	semInformacao: 'Sem informação',
	subtituloInicio: (n: number) => `${n} aguardando resposta`,
	tituloInicio: 'Convites para você',
	falhaCarregar: 'Não foi possível carregar os convites.',
	aceito: (empresa: string) => `Convite aceito. A ${empresa} já aparece no seletor.`,
	recusado: 'Convite recusado.',
	cancelado: 'Convite cancelado.',
	reenviado: 'Convite reenviado.',
	vazioPendentes: 'Nenhum convite sem resposta.',
	carregandoPendentes: 'Carregando convites.',
	genericoResponder: 'Não foi possível responder ao convite.',
	genericoAcaoEnviado: 'Não foi possível concluir a ação no convite.'
} as const;

// Códigos de erro da API viram texto; código fora desta lista cai no genérico.
const ERROS_RECEBIDO = new Map<string, string>([
	['convite_encerrado', 'Convite já respondido.'],
	['convite_vencido', 'Convite vencido.']
]);
const ERROS_ENVIADO = new Map<string, string>([
	['convite_encerrado', 'Convite já respondido.'],
	['reenvio_esgotado', 'Limite de reenvios do convite.'],
	['reenvio_cedo', 'Aguarde antes de reenviar.'],
	['convite_vencido', 'O período do convite já terminou.']
]);

// Forma de cada item, como a API entrega (`convites.rs` e `convites_enviados.rs`). Dado externo entra como unknown.
export type ConviteRecebido = { id: number; empresa_nome: string; cargo_nome: string | null; expira_em: string | null };
export type ConviteEnviado = {
	id: number;
	cargo_nome: string;
	empresa_nome: string;
	criado_em: string;
	expira_em: string;
	vencido: boolean;
	// Onde o convite vale (cargo · onde, como o Django). Vem do contrato novo de `convites_enviados.rs`; ausente, a lista cai na empresa.
	onde?: string;
};

export type ResultadoLista<T> = { ok: true; itens: T[] } | { ok: false; motivo: 'sessao' | 'falha' };
// `GET /convites-enviados` é paginado no servidor (`crates/web/src/convites_enviados.rs`): {itens, pagina, limite, total}.
export type ListaEnviados = { itens: ConviteEnviado[]; pagina: number; limite: number; total: number };
export type ResultadoListaEnviados = { ok: true; lista: ListaEnviados } | { ok: false; motivo: 'sessao' | 'falha' };
export type ResultadoAcao =
	| { ok: true }
	| { ok: false; motivo: 'sessao' | 'falha' | 'nao_encontrado' | 'codigo'; codigo?: string };

// Campo de um corpo JSON ainda não validado (`unknown`): só lê se o corpo for objeto e tiver o campo.
function campo(corpo: unknown, nome: string): unknown {
	if (typeof corpo !== 'object' || corpo === null || !(nome in corpo)) return undefined;
	return corpo[nome as keyof typeof corpo];
}

export function lerRecebido(valor: unknown): ConviteRecebido | null {
	if (!ehObjeto(valor)) return null;
	const { id, empresa_nome, cargo_nome, expira_em } = valor;
	if (!ehId(id) || typeof empresa_nome !== 'string') return null;
	if (cargo_nome !== null && typeof cargo_nome !== 'string') return null;
	if (expira_em !== null && typeof expira_em !== 'string') return null;
	return { id, empresa_nome, cargo_nome, expira_em };
}

export function lerEnviado(valor: unknown): ConviteEnviado | null {
	if (!ehObjeto(valor)) return null;
	const { id, cargo_nome, empresa_nome, criado_em, expira_em, vencido, onde } = valor;
	if (!ehId(id) || typeof cargo_nome !== 'string' || typeof empresa_nome !== 'string') return null;
	if (typeof criado_em !== 'string' || typeof expira_em !== 'string' || typeof vencido !== 'boolean') return null;
	if (onde !== undefined && typeof onde !== 'string') return null;
	const lido: ConviteEnviado = { id, cargo_nome, empresa_nome, criado_em, expira_em, vencido };
	if (onde !== undefined) lido.onde = onde;
	return lido;
}

// Data no fuso de TIME_ZONE do Django (America/Sao_Paulo), em dd/mm/aaaa. Data inválida vira null (sem informação).
const FORMATO_DATA = new Intl.DateTimeFormat('pt-BR', {
	timeZone: 'America/Sao_Paulo',
	day: '2-digit',
	month: '2-digit',
	year: 'numeric'
});

export function dataCurta(iso: string | null): string | null {
	if (iso === null) return null;
	const data = new Date(iso);
	return Number.isNaN(data.getTime()) ? null : FORMATO_DATA.format(data);
}

export function textoDoRecebido(convite: ConviteRecebido): string {
	const cargo = convite.cargo_nome ? convite.cargo_nome : TEXTOS.semInformacao;
	const validade = dataCurta(convite.expira_em) ?? TEXTOS.semInformacao;
	return `Cargo ${cargo} · vale até ${validade}`;
}

export function textoDataDoEnviado(convite: ConviteEnviado): string {
	const enviado = dataCurta(convite.criado_em) ?? TEXTOS.semInformacao;
	const validade = dataCurta(convite.expira_em) ?? TEXTOS.semInformacao;
	const rotulo = convite.vencido ? 'venceu em' : 'vale até';
	return `Enviado em ${enviado} · ${rotulo} ${validade}`;
}

// Iniciais das duas primeiras palavras, como o avatar do Django (componentes/avatar.html).
export function iniciais(nome: string): string {
	return nome
		.trim()
		.split(/\s+/)
		.slice(0, 2)
		.map((palavra) => palavra.charAt(0).toUpperCase())
		.join('');
}

// Página {itens, pagina, limite, total}: qualquer campo fora da forma recusa a página inteira (nunca lista parcial).
export function lerListaEnviados(corpo: unknown): ListaEnviados | null {
	if (!ehObjeto(corpo) || !Array.isArray(corpo.itens)) return null;
	const { pagina, limite, total } = corpo;
	if (!ehId(pagina) || !ehId(limite) || typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return null;
	const itens = lerLista(corpo.itens, lerEnviado);
	return itens === null ? null : { itens, pagina, limite, total };
}

// Lê o corpo da resposta com a forma dada; sessão vencida e falha de rede, de status ou de forma viram motivo próprio.
async function listar<T>(
	caminho: string,
	lerCorpo: (corpo: unknown) => T | null,
	fetcher: typeof fetch
): Promise<{ ok: true; dado: T } | { ok: false; motivo: 'sessao' | 'falha' }> {
	let resposta: Response;
	try {
		resposta = await fetcher(caminho, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (!resposta.ok) return { ok: false, motivo: 'falha' };
	const corpo: unknown = await resposta.json().catch(() => null);
	const dado = lerCorpo(corpo);
	return dado === null ? { ok: false, motivo: 'falha' } : { ok: true, dado };
}

export async function buscarRecebidos(fetcher: typeof fetch = fetch): Promise<ResultadoLista<ConviteRecebido>> {
	const r = await listar('/convites', (corpo) => lerLista(corpo, lerRecebido), fetcher);
	return r.ok ? { ok: true, itens: r.dado } : r;
}

// Pedido da página `pagina` (a API recusa o que não é número e vira a primeira página; a tela só manda número positivo).
export async function buscarEnviados(pagina = 1, fetcher: typeof fetch = fetch): Promise<ResultadoListaEnviados> {
	const r = await listar(`/convites-enviados?pagina=${pagina}`, lerListaEnviados, fetcher);
	return r.ok ? { ok: true, lista: r.dado } : r;
}

// Mutação com CSRF: um token novo por ação (nada guardado, então um 403 não deixa token velho para trás).
async function mutar(
	metodo: 'POST' | 'DELETE',
	caminho: string,
	fetcher: typeof fetch
): Promise<ResultadoAcao> {
	const token = await obterToken(() => buscarTokenCsrf(fetcher));
	if (!token.ok) return { ok: false, motivo: 'falha' };
	let resposta: Response;
	try {
		resposta = await fetcher(caminho, {
			method: metodo,
			headers: { 'x-csrf-token': token.token, Accept: 'application/json' },
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (resposta.ok) return { ok: true };
	if (resposta.status === 404) return { ok: false, motivo: 'nao_encontrado' };
	if (resposta.status === 400) {
		const corpo: unknown = await resposta.json().catch(() => null);
		const codigo = campo(corpo, 'erro');
		if (typeof codigo === 'string') return { ok: false, motivo: 'codigo', codigo };
	}
	// 403 (CSRF recusado) e demais status: falha genérica.
	return { ok: false, motivo: 'falha' };
}

export function responderConvite(id: number, acao: 'aceitar' | 'recusar', fetcher: typeof fetch = fetch) {
	return mutar('POST', `/convites/${id}/${acao}`, fetcher);
}

export function acaoConviteEnviado(id: number, acao: 'cancelar' | 'reenviar', fetcher: typeof fetch = fetch) {
	const caminho = acao === 'cancelar' ? `/convites-enviados/${id}` : `/convites-enviados/${id}/reenviar`;
	return mutar(acao === 'cancelar' ? 'DELETE' : 'POST', caminho, fetcher);
}

// Mensagem de falha: código conhecido vira o texto do Django; o resto cai no genérico da ação.
export function mensagemDeFalha(resultado: Extract<ResultadoAcao, { ok: false }>, tipo: 'recebido' | 'enviado'): string {
	const mapa = tipo === 'recebido' ? ERROS_RECEBIDO : ERROS_ENVIADO;
	const generico = tipo === 'recebido' ? TEXTOS.genericoResponder : TEXTOS.genericoAcaoEnviado;
	if (resultado.motivo === 'codigo' && resultado.codigo !== undefined) {
		return mapa.get(resultado.codigo) ?? generico;
	}
	return generico;
}
