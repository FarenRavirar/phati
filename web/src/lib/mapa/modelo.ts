// Modelo do mapa da fazenda (T5.9.7): forma dos dados do servidor, ordem das camadas, definições de desenho e ficha.
// Sem DOM e sem MapLibre aqui: o que é regra vive em funções puras, testadas em modelo.test.ts.

export type Estilo = { cor: string; preenchimento: string; contorno: string; transparencia: number };
export type TipoCamada = 'ponto' | 'linha' | 'poligono' | 'desconhecido';
// Feições da camada na versão vigente, já filtradas pelo alcance da pessoa (contagem real; ausente = null, nunca zero).
// Versão vigente mais recente da camada: número, data de envio (AAAA-MM-DD) e nome de quem enviou; ausente = null (nunca zero).
export type CamadaCatalogo = {
	id: number;
	nome: string;
	ordem: number;
	tipo: TipoCamada;
	estilo: Estilo;
	feicoes?: number | null;
	versao?: number | null;
	enviada_em?: string | null;
	enviada_por?: string | null;
	// Grupo do painel (Django camadas_sinteticas): nome do tema do estudo, "Sem informação" sem estudo.
	grupo: string;
};
export type FundoGoogle = { ativo: boolean; chave: string; origem: string };
export type Catalogo = {
	fazenda: {
		id: number;
		empresa_id: number;
		nome: string;
		area: string | null;
		area_fonte: string | null;
		area_data: string | null;
		atualizado: string | null;
		municipio: string | null;
		arquivada: boolean;
	};
	camadas: CamadaCatalogo[];
	fundo_google?: FundoGoogle;
};

export type Geometria = { type: string; coordinates?: unknown; geometries?: Geometria[] };
export type PropriedadesFeicao = {
	camada: string;
	camada_id: number;
	feicao_id: number;
	atributo: string;
	valor: string | null;
	unidade: string | null;
	fonte: string | null;
	data: string | null;
	situacao: string | null;
	ressalva: string | null;
	origem: string | null;
	metodo: string | null;
	grupo?: string;
};
export type Feicao = { type: 'Feature'; id?: number | string; geometry: Geometria; properties: PropriedadesFeicao };
export type Alerta = { id: number; tipo: string; estado: string; motivo: string; visibilidade: string; geometria: Geometria };
export type DadosCamadas = { type: 'FeatureCollection'; features: Feicao[]; alertas: Alerta[] };

export type DefinicaoCamada = {
	id: string;
	type: 'fill' | 'line' | 'circle';
	source: string;
	layout: { visibility: 'none' };
	paint: Record<string, unknown>;
	filter?: unknown[];
};

const TIPOS_CAMADA: readonly TipoCamada[] = ['ponto', 'linha', 'poligono', 'desconhecido'];
// Texto que o servidor usa para área ausente (crates/web/src/catalogo.rs, SEM_DADOS).
export const SEM_DADOS_DO_SERVIDOR = 'Sem dados';

function objeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === 'object' && valor !== null && !Array.isArray(valor);
}

// Dado externo é unknown até passar aqui: forma errada vira exceção, e a tela mostra o erro em vez de desenhar lixo.
// Cor de camada: #rrggbb (o servidor manda assim; ver `paleta_camadas_v1.json`). Fora disso o estilo não é confiável.
const COR_HEX = /^#[0-9a-fA-F]{6}$/;

export function lerCatalogo(valor: unknown): Catalogo {
	const fazenda = objeto(valor) ? valor.fazenda : undefined;
	if (
		!objeto(valor) ||
		!objeto(fazenda) ||
		typeof fazenda.id !== 'number' ||
		typeof fazenda.empresa_id !== 'number' ||
		typeof fazenda.nome !== 'string' ||
			typeof fazenda.arquivada !== 'boolean' ||
		!Array.isArray(valor.camadas)
	) {
		throw new Error('catálogo fora da forma');
	}
	const camadas = valor.camadas.map((camada): CamadaCatalogo => {
		if (!objeto(camada) || typeof camada.id !== 'number' || typeof camada.nome !== 'string' || typeof camada.ordem !== 'number') {
			throw new Error('camada do catálogo fora da forma');
		}
		const tipo = TIPOS_CAMADA.find((candidato) => candidato === camada.tipo) ?? 'desconhecido';
		// Cor em #rrggbb, o formato que a paleta do servidor (crates/web/src/catalogo.rs) manda; o valor vai a `border-left-color` da legenda.
		if (!objeto(camada.estilo) || typeof camada.estilo.cor !== 'string' || !COR_HEX.test(camada.estilo.cor) || typeof camada.estilo.transparencia !== 'number') {
			throw new Error('estilo da camada fora da forma');
		}
		// Transparência é fração de 0 a 1 (o servidor manda assim); fora disso o estilo não é confiável.
			if (!(camada.estilo.transparencia >= 0 && camada.estilo.transparencia <= 1)) throw new Error('estilo da camada fora da forma');
			const feicoes = typeof camada.feicoes === 'number' ? camada.feicoes : null;
			const versao = typeof camada.versao === 'number' ? camada.versao : null;
			const enviadaEm = typeof camada.enviada_em === 'string' && dataDaAreaBr(camada.enviada_em) !== null ? camada.enviada_em : null;
			const enviadaPor = typeof camada.enviada_por === 'string' && camada.enviada_por.trim() !== '' ? camada.enviada_por : null;
			return { id: camada.id, nome: camada.nome, ordem: camada.ordem, tipo, estilo: camada.estilo as unknown as Estilo, feicoes, versao, enviada_em: enviadaEm, enviada_por: enviadaPor, grupo: typeof camada.grupo === 'string' && camada.grupo !== '' ? camada.grupo : SEM_INFORMACAO };
	});
	const fundo = objeto(valor.fundo_google) ? valor.fundo_google : null;
	const fundoGoogle: FundoGoogle | undefined = fundo
		? {
				ativo: fundo.ativo === true,
				chave: typeof fundo.chave === 'string' ? fundo.chave : '',
				origem: typeof fundo.origem === 'string' ? fundo.origem : ''
			}
		: undefined;
	return {
		fazenda: {
			id: fazenda.id,
			empresa_id: fazenda.empresa_id,
			nome: fazenda.nome,
			// O servidor manda "Sem dados" quando não há área; aqui vira null (ausente), e a tela escreve "Sem informação".
			area: typeof fazenda.area === 'string' && fazenda.area !== SEM_DADOS_DO_SERVIDOR ? fazenda.area : null,
			// Fonte e data da área (migração 0009, fase 6): ausentes chegam como null e a tela escreve "Sem informação".
			area_fonte: typeof fazenda.area_fonte === 'string' && fazenda.area_fonte !== '' ? fazenda.area_fonte : null,
			area_data: typeof fazenda.area_data === 'string' && fazenda.area_data !== '' ? fazenda.area_data : null,
			atualizado: typeof fazenda.atualizado === 'string' && fazenda.atualizado !== '' ? fazenda.atualizado : null,
			municipio: typeof fazenda.municipio === 'string' ? fazenda.municipio : null,
			arquivada: fazenda.arquivada
		},
		camadas,
		fundo_google: fundoGoogle,
	};
}

// Cada feição e cada alerta são checados item a item: um item fora da forma derruba a leitura inteira, sem desenho parcial.
export function lerDados(valor: unknown): DadosCamadas {
	if (!objeto(valor) || valor.type !== 'FeatureCollection' || !Array.isArray(valor.features)) {
		throw new Error('camadas fora da forma');
	}
	const features = valor.features.map((feicao): Feicao => {
		if (!objeto(feicao) || feicao.type !== 'Feature' || !objeto(feicao.properties) || !geometriaValida(feicao.geometry)) {
			throw new Error('feição fora da forma');
		}
		return feicao as unknown as Feicao;
	});
	const brutos = Array.isArray(valor.alertas) ? valor.alertas : [];
	const alertas = brutos.map((alerta): Alerta => {
		if (
			!objeto(alerta) ||
			typeof alerta.id !== 'number' ||
			typeof alerta.tipo !== 'string' ||
			typeof alerta.estado !== 'string' ||
			typeof alerta.motivo !== 'string' ||
			typeof alerta.visibilidade !== 'string' ||
			!geometriaValida(alerta.geometria)
		) {
			throw new Error('alerta fora da forma');
		}
		return alerta as unknown as Alerta;
	});
	return { type: 'FeatureCollection', features, alertas };
}

// GeometryCollection (RFC 7946) traz `geometries`, não `coordinates`; as filhas passam pela mesma regra.
function geometriaValida(valor: unknown): valor is Geometria {
	if (!objeto(valor) || typeof valor.type !== 'string') return false;
	if (valor.type === 'GeometryCollection') return Array.isArray(valor.geometries) && valor.geometries.every(geometriaValida);
	return 'coordinates' in valor;
}

// Coordenadas de uma geometria, inclusive as das partes de uma GeometryCollection.
function coordenadasDaGeometria(geometria: Geometria | undefined): unknown[] {
	if (!geometria) return [];
	if (geometria.type === 'GeometryCollection') return (geometria.geometries ?? []).flatMap((parte) => coordenadasDaGeometria(parte));
	return [geometria.coordinates];
}

export const SEM_INFORMACAO = 'Sem informação';

// Ausente ("não informado") não vira zero nem vazio: vira o texto de ausência.
export function semInformacao(valor: unknown): string {
	return valor === null || valor === undefined || valor === '' ? SEM_INFORMACAO : String(valor);
}

// Área do cabeçalho é estimativa calculada (Django fazenda.html: "ha (calculada)"): ausente segue "Sem informação".
export function areaComRotulo(area: string | null | undefined): string {
	return area === null || area === undefined || area === '' ? SEM_INFORMACAO : `${area} (calculada)`;
}

// Data da área (AAAA-MM-DD do banco) na forma dd/mm/aaaa, decisão do mantenedor (2026-12-23) para as telas novas.
// Qualquer outra forma, ou data que não existe (30/02), vira null: a tela escreve "Sem informação", nunca a data crua.
export function dataDaAreaBr(iso: string | null | undefined): string | null {
	const partes = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? '');
	if (!partes) return null;
	const [ano, mes, dia] = [Number(partes[1]), Number(partes[2]), Number(partes[3])];
	// Date.UTC trata ano de 0 a 99 como 19xx; setUTCFullYear mantém o ano como veio.
	const data = new Date(0);
	data.setUTCFullYear(ano, mes - 1, dia);
	const existe = data.getUTCFullYear() === ano && data.getUTCMonth() === mes - 1 && data.getUTCDate() === dia;
	return existe ? `${partes[3]}/${partes[2]}/${partes[1]}` : null;
}

export function camadasOrdenadas(camadas: CamadaCatalogo[]): CamadaCatalogo[] {
	return [...camadas].sort((a, b) => a.ordem - b.ordem || a.id - b.id);
}

// Renumera de 1 em diante, na ordem dada: a ordem canônica do mapa, da ficha e da legenda sai daqui.
export function renumerar(camadas: CamadaCatalogo[]): CamadaCatalogo[] {
	return camadas.map((camada, indice) => ({ ...camada, ordem: indice + 1 }));
}

// Sobe (-1) ou desce (+1) uma camada. Fora da borda, a ordem não muda.
export function moverCamada(camadas: CamadaCatalogo[], id: number, deslocamento: -1 | 1): CamadaCatalogo[] {
	const ordenadas = camadasOrdenadas(camadas);
	const indice = ordenadas.findIndex((camada) => camada.id === id);
	const destino = indice + deslocamento;
	if (indice < 0 || destino < 0 || destino >= ordenadas.length) return renumerar(ordenadas);
	const [atual] = ordenadas.splice(indice, 1);
	ordenadas.splice(destino, 0, atual);
	return renumerar(ordenadas);
}

export function filtroGeometria(tipos: string[]): unknown[] {
	return ['in', ['geometry-type'], ['literal', tipos]];
}

// Única conversão de transparência para opacidade (telas.md §4, linha 126): opacidade = 100 − transparência, em fração de 0 a 1.
export function fracaoDeOpacidade(transparencia: number): number {
	return 1 - transparencia;
}

// Percentual do controle de opacidade: 0 a 100, inteiro, derivado da transparência do servidor.
export function percentualDeOpacidade(transparencia: number): number {
	return Math.round(fracaoDeOpacidade(transparencia) * 100);
}

export function definicoesDeCamada(camada: CamadaCatalogo): DefinicaoCamada[] {
	const id = `camada-${camada.id}`;
	const source = `origem-${camada.id}`;
	const e = camada.estilo;
	const base = { source, layout: { visibility: 'none' as const } };
	const opacidade = fracaoDeOpacidade(e.transparencia);
	const preenchimento = { 'fill-color': e.preenchimento, 'fill-outline-color': e.contorno, 'fill-opacity': opacidade };
	const linha = { 'line-color': e.contorno, 'line-opacity': opacidade, 'line-width': 2 };
	const ponto = { 'circle-color': e.preenchimento, 'circle-opacity': opacidade, 'circle-radius': 5 };
	if (camada.tipo === 'linha') return [{ ...base, id, type: 'line', paint: linha }];
	if (camada.tipo === 'ponto') return [{ ...base, id, type: 'circle', paint: ponto }];
	if (camada.tipo === 'poligono') return [{ ...base, id, type: 'fill', paint: preenchimento }];
	// Tipo desconhecido ou misto: três definições, cada uma com o filtro da geometria que desenha.
	return [
		{ ...base, id: `${id}-poligono`, type: 'fill', filter: filtroGeometria(['Polygon', 'MultiPolygon']), paint: preenchimento },
		{ ...base, id: `${id}-linha`, type: 'line', filter: filtroGeometria(['LineString', 'MultiLineString']), paint: linha },
		{ ...base, id: `${id}-ponto`, type: 'circle', filter: filtroGeometria(['Point', 'MultiPoint']), paint: ponto },
	];
}

export function idsDaCamada(camada: CamadaCatalogo): string[] {
	return definicoesDeCamada(camada).map((definicao) => definicao.id);
}

// Ordem de desenho: a primeira camada da lista fica por cima, então o desenho vai da última para a primeira.
export function definicoesDeDesenho(camadas: CamadaCatalogo[]): DefinicaoCamada[] {
	return camadasOrdenadas(camadas).reverse().flatMap((camada) => definicoesDeCamada(camada));
}

export function chaveDaFeicao(feicao: Feicao): string {
	const propriedades = feicao.properties ?? ({} as Partial<PropriedadesFeicao>);
	return [feicao.id ?? '', propriedades.camada_id ?? '', propriedades.feicao_id ?? '', propriedades.atributo ?? ''].join('\u001f');
}

export function paresDeCoordenadas(valor: unknown, saida: [number, number][] = []): [number, number][] {
	if (!Array.isArray(valor)) return saida;
	if (valor.length >= 2 && valor.every((item) => typeof item === 'number')) {
		saida.push([valor[0] as number, valor[1] as number]);
		return saida;
	}
	for (const item of valor) paresDeCoordenadas(item, saida);
	return saida;
}

// Caixa envolvente das feições, em [oeste, sul], [leste, norte]. Sem coordenada finita, não há caixa.
export function envelope(feicoes: Feicao[]): [[number, number], [number, number]] | null {
	let oeste = Infinity;
	let sul = Infinity;
	let leste = -Infinity;
	let norte = -Infinity;
	for (const feicao of feicoes) {
		for (const [longitude, latitude] of coordenadasDaGeometria(feicao.geometry).flatMap((coordenadas) => paresDeCoordenadas(coordenadas))) {
			if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) continue;
			oeste = Math.min(oeste, longitude);
			leste = Math.max(leste, longitude);
			sul = Math.min(sul, latitude);
			norte = Math.max(norte, latitude);
		}
	}
	return Number.isFinite(oeste) ? [[oeste, sul], [leste, norte]] : null;
}

// Remove duplicatas (mesma feição vinda de mais de uma definição) e ordena pela ordem das camadas.
export function feicoesDoClique(achadas: Feicao[], camadas: CamadaCatalogo[]): Feicao[] {
	const vistas = new Set<string>();
	const unicas = achadas.filter((feicao) => {
		const chave = chaveDaFeicao(feicao);
		if (vistas.has(chave)) return false;
		vistas.add(chave);
		return true;
	});
	const ordem = new Map(camadasOrdenadas(camadas).map((camada, indice) => [camada.id, indice]));
	return unicas.sort((a, b) => (ordem.get(a.properties?.camada_id) ?? 0) - (ordem.get(b.properties?.camada_id) ?? 0));
}

// Ficha: uma linha por feição+atributo, agrupada pela ordem atual das camadas. Feição repetida não entra duas vezes.
export function fichaDasFeicoes(feicoes: Feicao[], camadas: CamadaCatalogo[]): Feicao[] {
	const porCamada = new Map<number | undefined, Map<string, Feicao>>();
	for (const feicao of feicoes) {
		const id = feicao.properties?.camada_id;
		if (!porCamada.has(id)) porCamada.set(id, new Map());
		const grupo = porCamada.get(id) as Map<string, Feicao>;
		const chave = chaveDaFeicao(feicao);
		if (!grupo.has(chave)) grupo.set(chave, feicao);
	}
	const ordem = (id: number | undefined) => camadas.find((camada) => camada.id === id)?.ordem ?? Number.MAX_SAFE_INTEGER;
	return [...porCamada.entries()]
		.sort(([a], [b]) => ordem(a) - ordem(b) || (a ?? 0) - (b ?? 0))
		.flatMap(([, grupo]) => [...grupo.values()]);
}

export const CAMPOS_FICHA: [keyof PropriedadesFeicao, string][] = [
	['camada', 'Camada'],
	['atributo', 'Atributo'],
	['valor', 'Valor'],
	['unidade', 'Unidade'],
	['origem', 'Origem do valor'],
	['metodo', 'Método'],
	['fonte', 'Fonte'],
	['data', 'Data'],
	['situacao', 'Situação'],
	['ressalva', 'Ressalva'],
];

// Detalhe do item do painel (mapa.js detalheDaCamada, mapa.js:105-115): quantidade e as situações que não são "vigente".
const TIPO_DE_FEICAO: Record<string, [string, string]> = {
	Polygon: ['polígono', 'polígonos'], MultiPolygon: ['polígono', 'polígonos'],
	LineString: ['linha', 'linhas'], MultiLineString: ['linha', 'linhas'],
	Point: ['ponto', 'pontos'], MultiPoint: ['ponto', 'pontos'],
};
export function detalheDaCamada(feicoes: Feicao[]): string {
	// A API manda uma feição por atributo (chaveDaFeicao): a quantidade conta feições distintas por feicao_id, como o Django (uma por feição).
	const porFeicao = new Map<number | string | undefined, Feicao>();
	for (const f of feicoes) if (!porFeicao.has(f.properties.feicao_id)) porFeicao.set(f.properties.feicao_id, f);
	const distintas = [...porFeicao.values()];
	const tipos = [...new Set(distintas.map((f) => TIPO_DE_FEICAO[f.geometry.type]?.[1] ?? 'feições'))];
	const plural = tipos.length === 1 ? tipos[0] : 'feições';
	const quantidade = distintas.length === 1 ? `1 ${TIPO_DE_FEICAO[distintas[0].geometry.type]?.[0] ?? 'feição'}` : `${distintas.length} ${plural}`;
	// Situação ausente (null) não vira texto: o Django juntaria um separador vazio.
	const situacoes = [...new Set(feicoes.map((f) => f.properties.situacao))].filter((s): s is string => typeof s === 'string' && s !== '' && s.toLowerCase() !== 'vigente');
	return [quantidade, ...situacoes].join(' · ');
}

// Meta do cabeçalho da fazenda (fazenda.html:9): município, área, fonte, data e atualização. Sem catálogo ainda, "Sem informação".
export function textoDaMetaDaFazenda(catalogo: Catalogo | null): string {
	if (!catalogo) return `${SEM_INFORMACAO} · ${SEM_INFORMACAO} · atualizado em ${SEM_INFORMACAO}`;
	const f = catalogo.fazenda;
	const municipio = f.municipio ? f.municipio : 'município sem dados';
	const area = f.area === null || f.area === '' ? 'área sem dados' : `${areaComRotulo(f.area)} · ${semInformacao(f.area_fonte)} · ${semInformacao(dataDaAreaBr(f.area_data))}`;
	return `${municipio} · ${area} · atualizado em ${semInformacao(dataDaAreaBr(f.atualizado))}`;
}

// Camadas ligadas por tipo: polígono (consulta por preenchimento) e linha/ponto (consulta por caixa de toque).
export function camadasDeConsulta(camadas: CamadaCatalogo[], visiveis: Set<number>): { poligono: string[]; linhaOuPonto: string[] } {
	const poligono: string[] = [];
	const linhaOuPonto: string[] = [];
	for (const camada of camadasOrdenadas(camadas)) {
		if (!visiveis.has(camada.id)) continue;
		for (const definicao of definicoesDeCamada(camada)) {
			if (definicao.type === 'fill') poligono.push(definicao.id);
			else linhaOuPonto.push(definicao.id);
		}
	}
	return { poligono, linhaOuPonto };
}

// Alertas no mapa: uma feição por alerta, com o tipo para a cor (área, linha ou ponto).
export function alertasNoMapa(alertas: Alerta[]): { type: 'Feature'; geometry: Geometria; properties: { id: number; tipo: string } }[] {
	return alertas.map((alerta) => ({ type: 'Feature', geometry: alerta.geometria, properties: { id: alerta.id, tipo: alerta.tipo } }));
}

// Alerta de leitura (qualquer um com acesso ao estudo) e de detalhe técnico (só de quem enviou). Visibilidade desconhecida fica de fora.
export function alertasPorVisibilidade(alertas: Alerta[]): { leitura: Alerta[]; detalhe: Alerta[] } {
	return {
		leitura: alertas.filter((alerta) => alerta.visibilidade === 'leitura'),
		detalhe: alertas.filter((alerta) => alerta.visibilidade === 'detalhe_tecnico')
	};
}
