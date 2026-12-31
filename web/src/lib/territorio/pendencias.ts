import { sessaoVencida } from '../acesso/sessao';
import { formatarUtc } from './matricula';

// Camadas pendentes da fazenda (spec 023, paridade com servidor/projeto/templates/camadas_pendencias.html).
// Contrato: GET /empresa/{e}/fazenda/{f}/pendencias-camadas?pagina=N (crates/web/src/catalogo.rs, `pendencias_de_camadas`).
// Lista só pendente, não vencida, sem publicação. O item não traz a fazenda nem o caminho do arquivo.

export const TEXTO_AUSENTE = 'não informado';

export type ItemPendencia = {
	publico_id: string;
	nome_original: string | null;
	nome_camada: string | null;
	tipo: string | null;
	criado_em: string;
	expira_em: string;
	criado_por: string | null;
};

export type Pendencias = {
	total: number;
	pagina: number;
	totalPaginas: number;
	itens: ItemPendencia[];
};

export type ResultadoPendencias =
	| { ok: true; dados: Pendencias }
	| { ok: false; motivo: 'sessao' | 'nao_encontrado' | 'acesso_negado' | 'falha' };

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

// Texto que pode faltar: null é "não informado", nunca texto vazio. Outro tipo = forma errada.
function textoOuNulo(valor: unknown): valor is string | null {
	return valor === null || typeof valor === 'string';
}

function lerItem(valor: unknown): ItemPendencia | null {
	const publicoId = campo(valor, 'publico_id');
	const nomeOriginal = campo(valor, 'nome_original');
	const nomeCamada = campo(valor, 'nome_camada');
	const tipo = campo(valor, 'tipo');
	const criadoEm = campo(valor, 'criado_em');
	const expiraEm = campo(valor, 'expira_em');
	const criadoPor = campo(valor, 'criado_por');
	if (typeof publicoId !== 'string' || publicoId === '') return null;
	if (!textoOuNulo(nomeOriginal) || !textoOuNulo(nomeCamada) || !textoOuNulo(tipo) || !textoOuNulo(criadoPor)) return null;
	if (typeof criadoEm !== 'string' || formatarUtc(criadoEm) === null) return null;
	if (typeof expiraEm !== 'string' || formatarUtc(expiraEm) === null) return null;
	return {
		publico_id: publicoId,
		nome_original: nomeOriginal,
		nome_camada: nomeCamada,
		tipo,
		criado_em: criadoEm,
		expira_em: expiraEm,
		criado_por: criadoPor
	};
}

// Corpo de /pendencias-camadas ou null quando a forma não bate. Sem forma válida, a tela mostra erro.
export function lerPendencias(corpo: unknown): Pendencias | null {
	const total = campo(corpo, 'total');
	const pagina = campo(corpo, 'pagina');
	const totalPaginas = campo(corpo, 'total_paginas');
	const itens = campo(corpo, 'itens');
	if (!inteiroNaoNegativo(total) || !inteiroPositivo(pagina) || !inteiroNaoNegativo(totalPaginas)) return null;
	if (!Array.isArray(itens)) return null;
	const lidos: ItemPendencia[] = [];
	for (const item of itens) {
		const lido = lerItem(item);
		if (lido === null) return null;
		lidos.push(lido);
	}
	return { total, pagina, totalPaginas, itens: lidos };
}

// Nome da camada: o nome da camada, depois o nome original, depois "não informado". Nunca vazio.
export function nomeDaCamada(item: ItemPendencia): string {
	return item.nome_camada ?? item.nome_original ?? TEXTO_AUSENTE;
}

export async function buscarPendencias(
	empresa: string,
	fazenda: string,
	pagina: number,
	fetcher: typeof fetch = fetch
): Promise<ResultadoPendencias> {
	const pedida = inteiroPositivo(pagina) ? pagina : 1;
	let resposta: Response;
	try {
		resposta = await fetcher(`/empresa/${empresa}/fazenda/${fazenda}/pendencias-camadas?pagina=${pedida}`, {
			headers: { Accept: 'application/json' },
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (resposta.status === 404) return { ok: false, motivo: 'nao_encontrado' };
	if (resposta.status === 403) return { ok: false, motivo: 'acesso_negado' };
	if (!resposta.ok) return { ok: false, motivo: 'falha' };
	const dados = lerPendencias(await resposta.json().catch(() => null));
	return dados === null ? { ok: false, motivo: 'falha' } : { ok: true, dados };
}
