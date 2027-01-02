import { sessaoVencida } from '../acesso/sessao';
import { lerId, mensagemDeErro, TEXTOS_ESCRITA } from './escrita';

// Confirmação de arquivar/desarquivar e seção Arquivadas (spec 022, Fase 3, T3.3; Django territorio_paginas.py:304-396).
// Contrato: GET/POST em crates/web/src/territorio_escrita.rs; lista em crates/web/src/catalogo.rs (arquivadas_dados).
// A tela não decide permissão nem efeito: lê o que o servidor mandou e só valida a forma.

export type EfeitosArquivamento = { fazendas: number; subAreas: number; convites: number };
export type TipoAlvo = 'Empresa' | 'Fazenda' | 'SubArea';
export type ConfirmacaoArquivamento = {
	id: number;
	nome: string;
	tipo: TipoAlvo;
	arquivada: boolean;
	efeitos: EfeitosArquivamento;
};
export type AcaoArquivamento = 'arquivar' | 'desarquivar';
export type ItemArquivada = {
	id: number;
	tipo: 'Empresa' | 'Fazenda';
	nome: string;
	empresaId: number;
	fazendaId: number | null;
	podeDesarquivar: boolean;
};
export type PaginaArquivadas = {
	pagina: number;
	itensPorPagina: number;
	total: number;
	itens: ItemArquivada[];
};

export const TEXTOS_ARQUIVAMENTO = {
	carregando: 'Carregando dados do arquivamento…',
	carregandoLista: 'Carregando arquivadas…',
	nadaArquivado: 'Nada arquivado.',
	falhaLista: 'Não foi possível carregar as arquivadas. Tente novamente.',
	falhaAcao: 'Não foi possível concluir a operação. Tente novamente.',
	nadaApagado: 'Nada é apagado. Acessos e dados ficam como estão, só em leitura.',
	textoArquivar: 'Arquivado, o item sai das listas de trabalho e não aceita mais alteração, mas segue consultável.',
	textoDesarquivar: 'Volta às listas de trabalho junto com o que foi arquivado no mesmo ato.',
	efeitoDesarquivar: 'Convites cancelados no arquivamento não voltam; o Administrador reenvia.',
	conflito: 'O que o arquivamento atinge mudou desde a confirmação.',
	subtitulo: 'Seguem consultáveis, mas não aceitam alteração.'
} as const;

function objeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === 'object' && valor !== null && !Array.isArray(valor);
}

function natural(valor: unknown): valor is number {
	return typeof valor === 'number' && Number.isSafeInteger(valor) && valor >= 0;
}

function posId(valor: unknown): valor is number {
	return natural(valor) && valor > 0;
}

function tipoAlvo(valor: unknown): valor is TipoAlvo {
	return valor === 'Empresa' || valor === 'Fazenda' || valor === 'SubArea';
}

// Resposta de /…/arquivar/dados ou /…/desarquivar/dados. Fora da forma lança erro: a tela mostra falha, sem confirmar.
export function lerConfirmacao(valor: unknown): ConfirmacaoArquivamento {
	if (!objeto(valor) || !posId(valor.id) || typeof valor.nome !== 'string' || !tipoAlvo(valor.tipo)) {
		throw new Error('confirmação fora da forma');
	}
	if (typeof valor.arquivada !== 'boolean' || !objeto(valor.efeitos)) {
		throw new Error('confirmação fora da forma');
	}
	const { fazendas, sub_areas, convites } = valor.efeitos;
	if (!natural(fazendas) || !natural(sub_areas) || !natural(convites)) {
		throw new Error('confirmação fora da forma');
	}
	return {
		id: valor.id,
		nome: valor.nome,
		tipo: valor.tipo,
		arquivada: valor.arquivada,
		efeitos: { fazendas, subAreas: sub_areas, convites }
	};
}

function plural(quantidade: number, singular: string, pluralTexto: string): string {
	return `${quantidade} ${quantidade === 1 ? singular : pluralTexto}`;
}

// Linhas de efeito da confirmação de arquivar (Django territorio_paginas.py:334-345): contagem zero fica fora; a
// frase "Nada é apagado..." sempre entra. Texto igual ao do Django.
export function textosDosEfeitos(efeitos: EfeitosArquivamento): string[] {
	const linhas: string[] = [];
	if (efeitos.fazendas > 0) {
		linhas.push(`${plural(efeitos.fazendas, 'fazenda arquivada junto', 'fazendas arquivadas junto')}.`);
	}
	if (efeitos.subAreas > 0) {
		linhas.push(`${plural(efeitos.subAreas, 'sub-área arquivada junto', 'sub-áreas arquivadas junto')}.`);
	}
	if (efeitos.convites === 1) {
		linhas.push('1 convite pendente cancelado; ele não volta ao desarquivar.');
	} else if (efeitos.convites > 1) {
		linhas.push(`${efeitos.convites} convites pendentes cancelados; eles não voltam ao desarquivar.`);
	}
	linhas.push(TEXTOS_ARQUIVAMENTO.nadaApagado);
	return linhas;
}

// Tipos que a lista de arquivadas aceita; o resto vira null (forma inválida).
export function lerPaginaArquivadas(valor: unknown): PaginaArquivadas | null {
	if (!objeto(valor) || !posId(valor.pagina) || !natural(valor.itens_por_pagina) || !natural(valor.total)) {
		return null;
	}
	if (!Array.isArray(valor.itens)) return null;
	const itens: ItemArquivada[] = [];
	for (const item of valor.itens) {
		if (!objeto(item) || !posId(item.id) || !posId(item.empresa_id) || typeof item.nome !== 'string') return null;
		if (item.tipo !== 'Empresa' && item.tipo !== 'Fazenda') return null;
		if (typeof item.pode_desarquivar !== 'boolean') return null;
		const fazendaId = item.fazenda_id;
		if (fazendaId !== null && !posId(fazendaId)) return null;
		if (item.tipo === 'Fazenda' && fazendaId === null) return null;
		itens.push({
			id: item.id,
			tipo: item.tipo,
			nome: item.nome,
			empresaId: item.empresa_id,
			fazendaId: fazendaId ?? null,
			podeDesarquivar: item.pode_desarquivar
		});
	}
	return { pagina: valor.pagina, itensPorPagina: valor.itens_por_pagina, total: valor.total, itens };
}

export type ResultadoConfirmacao =
	| { ok: true; confirmacao: ConfirmacaoArquivamento }
	| { ok: false; motivo: 'sessao' | 'nao_encontrado' | 'falha'; mensagem: string };

export async function buscarConfirmacao(
	caminho: string,
	fetcher: typeof fetch = fetch
): Promise<ResultadoConfirmacao> {
	let resposta: Response;
	try {
		resposta = await fetcher(caminho, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
	} catch {
		return { ok: false, motivo: 'falha', mensagem: TEXTOS_ESCRITA.conexao };
	}
	if (sessaoVencida(resposta)) {
		return { ok: false, motivo: 'sessao', mensagem: TEXTOS_ESCRITA.sessaoVencida };
	}
	const dados: unknown = await resposta.json().catch(() => null);
	if (resposta.status === 404) {
		return { ok: false, motivo: 'nao_encontrado', mensagem: TEXTOS_ESCRITA.naoEncontrado };
	}
	if (!resposta.ok) {
		return { ok: false, motivo: 'falha', mensagem: mensagemDeErro(resposta.status, dados) };
	}
	try {
		return { ok: true, confirmacao: lerConfirmacao(dados) };
	} catch {
		return { ok: false, motivo: 'falha', mensagem: TEXTOS_ESCRITA.generico };
	}
}

export type ResultadoAcao =
	| { ok: true }
	| { ok: false; motivo: 'sessao' | 'conflito' | 'falha'; mensagem: string };

// POST de arquivar (com o token de efeitos visto na tela) ou de desarquivar (corpo vazio). O token CSRF vai no cabeçalho.
export async function enviarArquivamento(
	caminho: string,
	acao: AcaoArquivamento,
	efeitos: EfeitosArquivamento,
	token: string,
	fetcher: typeof fetch = fetch
): Promise<ResultadoAcao> {
	let resposta: Response;
	try {
		resposta = await fetcher(caminho, {
			method: 'POST',
			headers: { 'x-csrf-token': token, Accept: 'application/json', 'content-type': 'application/json' },
			body:
				acao === 'arquivar'
					? JSON.stringify({ efeitos: [efeitos.fazendas, efeitos.subAreas, efeitos.convites] })
					: '{}',
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, motivo: 'falha', mensagem: TEXTOS_ESCRITA.conexao };
	}
	if (sessaoVencida(resposta)) {
		return { ok: false, motivo: 'sessao', mensagem: TEXTOS_ESCRITA.sessaoVencida };
	}
	const dados: unknown = await resposta.json().catch(() => null);
	if (resposta.ok) return { ok: true };
	if (resposta.status === 409) {
		const mensagem = mensagemDeErro(resposta.status, dados);
		return { ok: false, motivo: 'conflito', mensagem };
	}
	if (resposta.status === 404) {
		return { ok: false, motivo: 'falha', mensagem: TEXTOS_ESCRITA.naoEncontrado };
	}
	return { ok: false, motivo: 'falha', mensagem: mensagemDeErro(resposta.status, dados) };
}

export type ResultadoListaArquivadas =
	| { ok: true; pagina: PaginaArquivadas }
	| { ok: false; motivo: 'sessao' | 'falha' };

export async function buscarArquivadas(
	pagina: number,
	fetcher: typeof fetch = fetch
): Promise<ResultadoListaArquivadas> {
	let resposta: Response;
	try {
		resposta = await fetcher(`/arquivadas/dados?pagina=${encodeURIComponent(String(pagina))}`, {
			headers: { Accept: 'application/json' },
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (!resposta.ok) return { ok: false, motivo: 'falha' };
	const lida = lerPaginaArquivadas(await resposta.json().catch(() => null));
	return lida === null ? { ok: false, motivo: 'falha' } : { ok: true, pagina: lida };
}

// Página a partir do parâmetro ?pagina= (número positivo; ausente ou inválido cai em 1, como o servidor normaliza).
export function paginaDaUrl(valor: string | null): number {
	if (valor === null || !/^[1-9][0-9]{0,9}$/.test(valor)) return 1;
	return Number(valor);
}

// Limite de páginas para os controles Anterior/Próxima (D093 item 3).
export function totalDePaginasArquivadas(total: number, porPagina: number): number {
	if (porPagina <= 0) return 1;
	return Math.max(1, Math.ceil(total / porPagina));
}

export type TipoPaginaArquivamento = 'empresa' | 'fazenda' | 'subarea';
export type IdsDaPagina = { empresa: string; fazenda?: string; sub_area?: string };
export type UrlsDaPagina = {
	urlDados: string;
	urlAcao: string;
	cancelarHref: string;
	cancelarRecarrega: boolean;
	destinoSucesso: string;
};

// Ids da URL já validados por tipo de alvo; fora da forma devolve null (o load já barra com 404).
export function idsDaPaginaDaUrl(
	tipo: TipoPaginaArquivamento,
	params: Partial<Record<'empresa' | 'fazenda' | 'sub_area', string>>
): IdsDaPagina | null {
	const empresa = lerId(params.empresa);
	if (empresa === null) return null;
	if (tipo === 'empresa') return { empresa };
	const fazenda = lerId(params.fazenda);
	if (fazenda === null) return null;
	if (tipo === 'fazenda') return { empresa, fazenda };
	const subArea = lerId(params.sub_area);
	if (subArea === null) return null;
	return { empresa, fazenda, sub_area: subArea };
}

// Endereços da confirmação por alvo e ação: empresa volta à lista ou às arquivadas (sem página própria de empresa);
// fazenda e sub-área cancelam/saem na própria página do mapa (com recarga completa, para a CSP do satélite).
export function urlsDoArquivamento(
	tipo: TipoPaginaArquivamento,
	acao: AcaoArquivamento,
	ids: IdsDaPagina
): UrlsDaPagina | null {
	if (tipo === 'empresa') {
		return {
			urlDados: `/empresa/${ids.empresa}/${acao}/dados`,
			urlAcao: `/empresa/${ids.empresa}/${acao}`,
			cancelarHref: acao === 'arquivar' ? '/lista-fazendas' : '/arquivadas',
			cancelarRecarrega: false,
			destinoSucesso: acao === 'arquivar' ? '/arquivadas' : '/lista-fazendas'
		};
	}
	if (ids.fazenda === undefined) return null;
	if (tipo === 'fazenda') {
		const alvo = `/empresa/${ids.empresa}/fazenda/${ids.fazenda}`;
		return {
			urlDados: `/fazenda/${ids.fazenda}/${acao}/dados`,
			urlAcao: `/fazenda/${ids.fazenda}/${acao}`,
			cancelarHref: alvo,
			cancelarRecarrega: true,
			destinoSucesso: alvo
		};
	}
	if (ids.sub_area === undefined) return null;
	const alvo = `/empresa/${ids.empresa}/fazenda/${ids.fazenda}/sub-area/${ids.sub_area}`;
	return {
		urlDados: `/sub-area/${ids.sub_area}/${acao}/dados`,
		urlAcao: `/sub-area/${ids.sub_area}/${acao}`,
		cancelarHref: alvo,
		cancelarRecarrega: true,
		destinoSucesso: alvo
	};
}
