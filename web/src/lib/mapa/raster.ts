// Raster da fazenda (spec 020 T6.1 fatia C, R21, R22, R24, R25): lista do catálogo, tiles do servidor e consulta por ponto.
// Sem DOM. Estado ausente, nodata e fora da extensão são estados distintos; nunca viram zero (R21, R24).

export type RasterCatalogo = {
	id: number;
	nome: string;
	subAreaId: number | null;
	fonte: string;
	dataReferencia: string;
	unidade: string;
	metodo: string;
};

export type CrsEntrada = 'EPSG:4326' | 'EPSG:4674';
export type EstadoCoordenada = 'valor' | 'nodata' | 'fora_da_extensao' | 'ausente';
export type ValorRaster = {
	rasterId: number;
	camada: string;
	atributo: string;
	valor: number;
	unidade: string;
	fonte: string;
	dataReferencia: string;
	metodo: string;
	origem: string;
};
export type RespostaCoordenada = { estado: EstadoCoordenada; crs: CrsEntrada; lon: number; lat: number; valor: ValorRaster | null };

// Limites do contrato R24: até 12 caracteres e 7 casas por coordenada, faixa de graus. O servidor valida de novo.
const TAMANHO_MAXIMO_COORDENADA = 12;
const CASAS_MAXIMAS = 7;
const PADRAO_GRAU = /^-?\d+(\.\d+)?$/;

function objeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === 'object' && valor !== null && !Array.isArray(valor);
}

function texto(valor: unknown): string {
	return typeof valor === 'string' ? valor : '';
}

// Lista de rasters vem do catálogo; forma errada derruba a leitura, sem desenhar raster pela metade.
export function lerRasters(valor: unknown): RasterCatalogo[] {
	if (valor === undefined) return [];
	if (!Array.isArray(valor)) throw new Error('rasters fora da forma');
	return valor.map((raster): RasterCatalogo => {
		if (!objeto(raster) || typeof raster.id !== 'number' || typeof raster.nome !== 'string') {
			throw new Error('raster fora da forma');
		}
		return {
			id: raster.id,
			nome: raster.nome,
			subAreaId: typeof raster.sub_area_id === 'number' ? raster.sub_area_id : null,
			fonte: texto(raster.fonte),
			dataReferencia: texto(raster.data_referencia),
			unidade: texto(raster.unidade),
			metodo: texto(raster.metodo)
		};
	});
}

// Tile sempre pelo servidor (R22): a URL é a rota da fazenda, nunca um arquivo do disco.
export function urlDoTileRaster(empresa: number, fazenda: number, rasterId: number): string {
	return `/empresa/${empresa}/fazenda/${fazenda}/raster/${rasterId}/tile/{z}/{x}/{y}`;
}

// Coordenada digitada: a mesma regra do servidor, para avisar antes de enviar. O servidor continua valendo.
export function validarCoordenadaDigitada(lon: string, lat: string): string | null {
	for (const [rotulo, bruto, minimo, maximo] of [
		['Longitude', lon, -180, 180],
		['Latitude', lat, -90, 90]
	] as const) {
		const limpo = bruto.trim();
		if (limpo === '') return `${rotulo} é obrigatória.`;
		if (limpo.length > TAMANHO_MAXIMO_COORDENADA) return `${rotulo} tem mais de ${TAMANHO_MAXIMO_COORDENADA} caracteres.`;
		if (!PADRAO_GRAU.test(limpo)) return `${rotulo} deve ser um número decimal.`;
		const partes = limpo.split('.');
		if (partes[1] && partes[1].length > CASAS_MAXIMAS) return `${rotulo} tem mais de ${CASAS_MAXIMAS} casas decimais.`;
		const numero = Number(limpo);
		if (!Number.isFinite(numero) || numero < minimo || numero > maximo) return `${rotulo} fora da faixa.`;
	}
	return null;
}

// Forma da resposta de /coordenada. Estado fora da lista e valor fora da forma derrubam a leitura.
export function lerRespostaCoordenada(valor: unknown): RespostaCoordenada {
	if (!objeto(valor) || typeof valor.estado !== 'string' || typeof valor.lon !== 'number' || typeof valor.lat !== 'number') {
		throw new Error('coordenada fora da forma');
	}
	const estados: EstadoCoordenada[] = ['valor', 'nodata', 'fora_da_extensao', 'ausente'];
	const estado = estados.find((candidato) => candidato === valor.estado);
	if (!estado) throw new Error('coordenada fora da forma');
	const crs: CrsEntrada = valor.crs === 'EPSG:4674' ? 'EPSG:4674' : 'EPSG:4326';
	let valorLido: ValorRaster | null = null;
	if (estado === 'valor') {
		const bruto = objeto(valor.valor) ? valor.valor : null;
		if (!bruto || typeof bruto.valor !== 'number' || typeof bruto.raster_id !== 'number') {
			throw new Error('coordenada fora da forma');
		}
		valorLido = {
			rasterId: bruto.raster_id,
			camada: texto(bruto.camada),
			atributo: texto(bruto.atributo),
			valor: bruto.valor,
			unidade: texto(bruto.unidade),
			fonte: texto(bruto.fonte),
			dataReferencia: texto(bruto.data_referencia),
			metodo: texto(bruto.metodo),
			origem: texto(bruto.origem) || 'Sem informação'
		};
	}
	return { estado, crs, lon: valor.lon, lat: valor.lat, valor: valorLido };
}

// Texto do resultado: ausente, nodata e fora da extensão têm frases próprias; nenhum vira "0".
export function textoDoEstadoCoordenada(estado: EstadoCoordenada): string {
	if (estado === 'valor') return 'Valor no raster.';
	if (estado === 'nodata') return 'Sem dado neste ponto.';
	if (estado === 'fora_da_extensao') return 'Ponto fora da extensão do raster.';
	return 'Sem informação neste ponto.';
}

// Consulta por clique: o mapa manda longitude e latitude em graus WGS84, com o mesmo limite de casas da entrada.
export function urlCoordenada(empresa: number, fazenda: number, crs: CrsEntrada, lon: number, lat: number): string {
	const p = new URLSearchParams({ crs, lon: lon.toFixed(CASAS_MAXIMAS), lat: lat.toFixed(CASAS_MAXIMAS) });
	return `/empresa/${empresa}/fazenda/${fazenda}/coordenada?${p}`;
}
