import { sessaoVencida } from '../acesso/sessao';

// Lista de fazendas (spec 022, R6 e P3): GET /fazendas do axum (crates/web/src/catalogo.rs, `listar_fazendas`).
// A busca e a paginação (25 por página) são do servidor, no banco. Aqui só valida a forma e mostra o que veio:
// sem filtro, sem ordenação e sem carregar a lista inteira no navegador.
// Contrato sem Todas/Ativas/Arquivadas, sem nome da empresa e sem talhões: esses itens ficam para quando o servidor os entregar.

export type FazendaListada = {
	id: number;
	empresa_id: number;
	nome: string;
	municipio: string | null;
	area: string;
};

export type Listagem = {
	pagina: number;
	itensPorPagina: number;
	total: number;
	totalFiltrado: number;
	itens: FazendaListada[];
};

export type ResultadoListagem = { ok: true; listagem: Listagem } | { ok: false; motivo: 'sessao' | 'falha' };

// Mesmo teto da busca do seletor de escopo (escopo.ts): o que passa disso nem sai do navegador.
export const TAMANHO_MAXIMO_BUSCA_FAZENDAS = 100;

function campo(corpo: unknown, nome: string): unknown {
	if (typeof corpo !== 'object' || corpo === null || !(nome in corpo)) return undefined;
	return corpo[nome as keyof typeof corpo];
}

function inteiroPositivo(valor: unknown): valor is number {
	return typeof valor === 'number' && Number.isSafeInteger(valor) && valor > 0;
}

function inteiroNaoNegativo(valor: unknown): valor is number {
	return typeof valor === 'number' && Number.isSafeInteger(valor) && valor >= 0;
}

function lerFazenda(valor: unknown): FazendaListada | null {
	const id = campo(valor, 'id');
	const empresaId = campo(valor, 'empresa_id');
	const nome = campo(valor, 'nome');
	const municipio = campo(valor, 'municipio');
	const area = campo(valor, 'area');
	if (!inteiroPositivo(id) || !inteiroPositivo(empresaId) || typeof nome !== 'string') return null;
	// Município ausente é null, nunca vira texto vazio nem zero.
	if (municipio !== null && typeof municipio !== 'string') return null;
	if (typeof area !== 'string') return null;
	return { id, empresa_id: empresaId, nome, municipio, area };
}

// Corpo da resposta de /fazendas ou null quando a forma não bate. Sem forma válida, a tela mostra erro.
export function lerListagem(corpo: unknown): Listagem | null {
	const pagina = campo(corpo, 'pagina');
	const itensPorPagina = campo(corpo, 'itens_por_pagina');
	const total = campo(corpo, 'total');
	const totalFiltrado = campo(corpo, 'total_filtrado');
	const itens = campo(corpo, 'itens');
	if (!inteiroPositivo(pagina) || !inteiroPositivo(itensPorPagina)) return null;
	if (!inteiroNaoNegativo(total) || !inteiroNaoNegativo(totalFiltrado)) return null;
	if (!Array.isArray(itens)) return null;
	const lidos: FazendaListada[] = [];
	for (const item of itens) {
		const fazenda = lerFazenda(item);
		if (fazenda === null) return null;
		lidos.push(fazenda);
	}
	return { pagina, itensPorPagina, total, totalFiltrado, itens: lidos };
}

// Caminho da consulta. Busca em branco não entra; busca acima do teto é cortada (não é recusada).
export function caminhoDaListagem(pagina: number, busca: string): string {
	const pedida = inteiroPositivo(pagina) ? pagina : 1;
	const limpa = Array.from(busca.trim()).slice(0, TAMANHO_MAXIMO_BUSCA_FAZENDAS).join('');
	const partes = [`pagina=${pedida}`];
	if (limpa !== '') partes.push(`busca=${encodeURIComponent(limpa)}`);
	return `/fazendas?${partes.join('&')}`;
}

// Páginas no total: a busca sem resultado ainda tem uma página (vazia).
export function totalDePaginas(listagem: Listagem): number {
	return Math.max(1, Math.ceil(listagem.totalFiltrado / listagem.itensPorPagina));
}

export function textoDaContagem(listagem: Listagem): string {
	return `${listagem.totalFiltrado} de ${listagem.total} fazendas`;
}

// Sessão vencida (redirecionamento para /entrar) é "sessao"; qualquer outra falha é "falha".
export async function buscarListagem(
	pagina: number,
	busca: string,
	fetcher: typeof fetch = fetch
): Promise<ResultadoListagem> {
	let resposta: Response;
	try {
		resposta = await fetcher(caminhoDaListagem(pagina, busca), {
			headers: { Accept: 'application/json' },
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (!resposta.ok) return { ok: false, motivo: 'falha' };
	const corpo: unknown = await resposta.json().catch(() => null);
	const listagem = lerListagem(corpo);
	return listagem === null ? { ok: false, motivo: 'falha' } : { ok: true, listagem };
}
