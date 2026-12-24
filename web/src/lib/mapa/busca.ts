// Busca territorial da fazenda (spec 020 T6.1 fatia C, R23 e R27): forma da resposta paginada, texto de entrada e URL.
// Sem DOM. O servidor decide o que a pessoa vê; aqui só se confere a forma e se lê o texto literalmente (R16).

export type AlvoBusca = 'feicao' | 'atributo' | 'imovel';
export type ItemBusca = {
	tipo: string;
	// Inteiro do servidor (i64, crates/banco/src/busca.rs): número, não texto.
	identificador: number;
	nome: string;
	feicaoId: number | null;
	valor: string | null;
	origem: string;
	unidade: string | null;
	fonte: string | null;
	dataReferencia: string | null;
	metodo: string | null;
};
export type PaginaBusca = { alvo: string; pagina: number; tamanho: number; total: number; itens: ItemBusca[] };

// Limites do contrato (R23): texto sem NUL e até 100 caracteres; página e tamanho vêm do servidor.
export const TAMANHO_MAXIMO_TEXTO = 100;
export const TAMANHO_PADRAO_PAGINA = 25;

function objeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === 'object' && valor !== null && !Array.isArray(valor);
}

function textoOuNulo(valor: unknown): string | null {
	return typeof valor === 'string' && valor !== '' ? valor : null;
}

// Dado externo é unknown até passar aqui: forma errada vira exceção, e a tela mostra o erro em vez de listar lixo.
export function lerPaginaBusca(valor: unknown): PaginaBusca {
	if (!objeto(valor) || typeof valor.alvo !== 'string' || typeof valor.pagina !== 'number' || typeof valor.tamanho !== 'number' || typeof valor.total !== 'number' || !Array.isArray(valor.itens)) {
		throw new Error('busca fora da forma');
	}
	const itens = valor.itens.map((item): ItemBusca => {
		if (!objeto(item) || typeof item.tipo !== 'string' || typeof item.identificador !== 'number' || !Number.isInteger(item.identificador) || typeof item.nome !== 'string') {
			throw new Error('item da busca fora da forma');
		}
		const rastreio = objeto(item.rastreabilidade) ? item.rastreabilidade : {};
		return {
			tipo: item.tipo,
			identificador: item.identificador,
			nome: item.nome,
			feicaoId: typeof item.feicao_id === 'number' ? item.feicao_id : null,
			valor: textoOuNulo(item.valor),
			// "Sem informação" vem do servidor quando falta; a tela mostra o rótulo como veio.
			origem: textoOuNulo(rastreio.origem) ?? 'Sem informação',
			unidade: textoOuNulo(rastreio.unidade),
			fonte: textoOuNulo(rastreio.fonte),
			dataReferencia: textoOuNulo(rastreio.data_referencia),
			metodo: textoOuNulo(rastreio.metodo)
		};
	});
	return { alvo: valor.alvo, pagina: valor.pagina, tamanho: valor.tamanho, total: valor.total, itens };
}

// Texto da busca: vazio e acima do limite não viram consulta. NUL nunca sai do navegador.
export function validarTextoBusca(texto: string): string | null {
	const aparado = texto.trim();
	if (aparado === '') return 'Digite o que procurar.';
	if (texto.includes('\0')) return 'Texto inválido.';
	if ([...aparado].length > TAMANHO_MAXIMO_TEXTO) return `Use até ${TAMANHO_MAXIMO_TEXTO} caracteres.`;
	return null;
}

export function rotuloDoAlvo(alvo: AlvoBusca): string {
	if (alvo === 'feicao') return 'Feição';
	if (alvo === 'atributo') return 'Atributo';
	return 'Imóvel';
}

// Imóvel busca na empresa; feição e atributo, dentro da fazenda. Parâmetros codificados, nunca concatenados cruos.
// Ids vêm da URL já validada como texto: seguem como texto, sem Number (ids acima de 2^53 perderiam precisão).
export function urlDaBusca(empresa: string, fazenda: string | null, alvo: AlvoBusca, texto: string, pagina: number): string {
	const parametros = new URLSearchParams({ texto: texto.trim(), pagina: String(pagina), tamanho: String(TAMANHO_PADRAO_PAGINA) });
	if (alvo === 'imovel' || fazenda === null) return `/empresa/${empresa}/busca?${parametros}`;
	parametros.set('alvo', alvo);
	return `/empresa/${empresa}/fazenda/${fazenda}/busca?${parametros}`;
}

// Página seguinte e anterior, sem sair do intervalo: a página 1 não volta, e a última não avança.
export function paginasDaBusca(pagina: PaginaBusca): { anterior: number | null; proxima: number | null; total_paginas: number } {
	const totalPaginas = Math.max(1, Math.ceil(pagina.total / pagina.tamanho));
	return {
		anterior: pagina.pagina > 1 ? pagina.pagina - 1 : null,
		proxima: pagina.pagina < totalPaginas ? pagina.pagina + 1 : null,
		total_paginas: totalPaginas
	};
}
