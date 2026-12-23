// Fundo online do mapa (004 R17 a R19), portado do módulo Django para o SvelteKit (T5.9.7). Map Tiles API do Google, sessão
// criada no navegador. O produto não guarda tile: o cache é só o do navegador. A origem da API vem do servidor (catálogo,
// `fundo_google.origem`, configurada no ambiente): o código não fixa host. Doc oficial do Google lida em 2026-11-04: sessões
// (createSession), tiles 2D (viewport e 2dtiles) e políticas (atribuição e cache).

export const ID_FONTE = 'fundo-online';
export const ID_CAMADA = 'fundo-online-tiles';
export const CHAVE_ARMAZEM = 'phati.fundo-google.sessao';
const MARGEM_RENOVACAO_S = 3600; // renova uma hora antes de `expiry`
const MAXIMO_TEMPORIZADOR_MS = 2 ** 31 - 1; // setTimeout estoura acima disto e dispararia na hora
export const PRAZO_SESSAO_MS = 10000; // sem prazo, um Google lento seguraria o mapa inteiro
export const ESPERA_INICIAL_MS = 30000; // renovação que falha: 30 s, 60 s, 120 s... até o teto
export const ESPERA_MAXIMA_MS = 600000;
export const TENTATIVAS_MAXIMAS = 5; // depois disto para de pedir sessão; os tiles seguem até o Google recusar

export type Sessao = { token: string; expira: number; largura: number };
type Buscar = (url: string, opcoes?: RequestInit) => Promise<Response>;
export type Armazem = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type Relogio = {
	setTimeout: (funcao: () => void, ms: number) => unknown;
	clearTimeout: (id: unknown) => void;
};

const url = (origem: string, caminho: string, parametros: Record<string, string>) => `${origem}${caminho}?${new URLSearchParams(parametros)}`;

// Dado externo: a resposta do Google é desconfiada até conferir a forma (`session` e `expiry` em segundos de época).
export async function criarSessao(buscar: Buscar, chave: string, origem: string, prazoMs = PRAZO_SESSAO_MS): Promise<Sessao> {
	const resposta = await buscar(url(origem, '/v1/createSession', { key: chave }), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ mapType: 'satellite', language: 'pt-BR', region: 'BR', imageFormat: 'jpeg', scale: 'scaleFactor2x', highDpi: true }),
		signal: AbortSignal.timeout(prazoMs)
	});
	if (!resposta.ok) throw new Error(`sessão recusada (${resposta.status})`);
	const dados = (await resposta.json()) as { session?: unknown; expiry?: unknown; tileWidth?: unknown } | null;
	const expira = Number(dados?.expiry);
	if (typeof dados?.session !== 'string' || dados.session === '' || !Number.isFinite(expira)) {
		throw new Error('sessão fora da forma {session, expiry}');
	}
	const largura = dados.tileWidth === undefined ? 256 : Number(dados.tileWidth);
	if (!Number.isFinite(largura) || largura <= 0) throw new Error('sessão com tileWidth inválido');
	return { token: dados.session, expira, largura };
}

export const urlDosTiles = (sessao: Sessao, chave: string, origem: string) =>
	`${origem}/v1/2dtiles/{z}/{x}/{y}?${new URLSearchParams({ session: sessao.token, key: chave })}`;

// Milissegundos até renovar; nunca negativo nem acima do teto do temporizador.
export function msAteRenovar(sessao: Pick<Sessao, 'expira'>, agoraMs: number): number {
	const falta = (sessao.expira - MARGEM_RENOVACAO_S) * 1000 - agoraMs;
	return Math.min(MAXIMO_TEMPORIZADOR_MS, Math.max(0, falta));
}

// Espera antes da próxima tentativa, dobrando a cada falha (`falhas` >= 1) até o teto.
export const esperaAposFalha = (falhas: number): number => Math.min(ESPERA_MAXIMA_MS, ESPERA_INICIAL_MS * 2 ** (falhas - 1));

// O viewport do Google exige latitude em (-90, 90) e longitude em (-180, 180).
const LIMITE_LAT = 89.999;
const LIMITE_LON = 179.999;
const noIntervalo = (lon: number) => Math.min(LIMITE_LON, Math.max(-LIMITE_LON, ((((lon + 180) % 360) + 360) % 360) - 180));
export function limitesParaViewport({ norte, sul, leste, oeste }: { norte: number; sul: number; leste: number; oeste: number }) {
	const lat = (v: number) => Math.min(LIMITE_LAT, Math.max(-LIMITE_LAT, v));
	const inteiro = leste - oeste >= 360;
	return {
		norte: lat(norte),
		sul: lat(sul),
		leste: inteiro ? LIMITE_LON : noIntervalo(leste),
		oeste: inteiro ? -LIMITE_LON : noIntervalo(oeste)
	};
}

// Zoom do tile que o MapLibre pede: round(zoom + log2(512 / tileSize)), preso a 0..22 (doc do Google).
export const zoomDosTiles = (zoom: number, largura: number): number =>
	Math.min(22, Math.max(0, Math.round(zoom + Math.log2(512 / largura))));

// Zoom em que se consulta o crédito dos dados: sempre o de 256 px, nunca subestima a origem da imagem à vista.
export const zoomDoCredito = (zoom: number): number => zoomDosTiles(zoom, 256);

type Vista = { norte: number; sul: number; leste: number; oeste: number; zoom: number };
export async function buscarAtribuicao(buscar: Buscar, chave: string, origem: string, sessao: Sessao, vista: Vista, prazoMs = PRAZO_SESSAO_MS): Promise<string> {
	const caixa = limitesParaViewport(vista);
	const resposta = await buscar(
		url(origem, '/tile/v1/viewport', {
			session: sessao.token,
			key: chave,
			zoom: String(Math.round(vista.zoom)),
			north: String(caixa.norte),
			south: String(caixa.sul),
			east: String(caixa.leste),
			west: String(caixa.oeste)
		}),
		{ signal: AbortSignal.timeout(prazoMs) }
	);
	if (!resposta.ok) throw new Error(`viewport recusado (${resposta.status})`);
	const dados = (await resposta.json()) as { copyright?: unknown } | null;
	return typeof dados?.copyright === 'string' ? dados.copyright : '';
}

// Sessão guardada no navegador (token, validade, largura e uma marca da chave; a chave nunca).
// shortcut: a marca é um hash de 32 bits só para notar troca de chave (colisão ~2^-32, não é segurança). Trocar se a chave rodar
// com frequência.
function marcaDaChave(chave: string): number {
	let h = 0;
	for (const c of chave) h = (Math.imul(h, 31) + (c.codePointAt(0) ?? 0)) | 0;
	return h;
}

// Armazenamento bloqueado (modo privado) lança já ao ser lido: vira "sem armazenamento", e a sessão é criada do mesmo jeito.
export function armazemDoNavegador(): Armazem | undefined {
	try {
		return globalThis.localStorage;
	} catch {
		return undefined;
	}
}

export function lerSessaoGuardada(armazem: Armazem, chave: string, agoraMs: number): Sessao | null {
	try {
		const dado = JSON.parse(armazem.getItem(CHAVE_ARMAZEM) ?? 'null') as Partial<Sessao> & { marca?: number } | null;
		const forma =
			typeof dado?.token === 'string' && dado.token !== '' && Number.isFinite(dado.expira) && Number.isFinite(dado.largura) && (dado.largura ?? 0) > 0;
		if (!forma || !dado || dado.marca !== marcaDaChave(chave)) return null;
		const sessao = { token: dado.token as string, expira: dado.expira as number, largura: dado.largura as number };
		return msAteRenovar(sessao, agoraMs) > 0 ? sessao : null;
	} catch {
		return null;
	}
}

export function guardarSessao(armazem: Armazem, chave: string, sessao: Sessao): void {
	try {
		armazem.setItem(CHAVE_ARMAZEM, JSON.stringify({ ...sessao, marca: marcaDaChave(chave) }));
	} catch {
		// Sem armazenamento (modo privado, cheio): o mapa segue, só perde o reaproveitamento entre visitas.
	}
}

// Sessão que o Google recusou (401): esquece a guardada, mas só se for a mesma (outra aba pode ter guardado uma nova).
export function esquecerSessao(armazem: Armazem, token: string): void {
	try {
		const dado = JSON.parse(armazem.getItem(CHAVE_ARMAZEM) ?? 'null') as { token?: unknown } | null;
		if (dado?.token === token) armazem.removeItem(CHAVE_ARMAZEM);
	} catch {
		// Sem armazenamento não há o que esquecer.
	}
}

// Mapa mínimo que o fundo usa: `on`/`off`, `getBounds`, `getZoom`, `getSource(...).setTiles` e `getStyle`.
export type MapaFundo = {
	on: (evento: 'moveend', funcao: () => void) => unknown;
	off: (evento: 'moveend', funcao: () => void) => unknown;
	getBounds: () => { getNorth(): number; getSouth(): number; getEast(): number; getWest(): number };
	getZoom: () => number;
	getSource: (id: string) => { setTiles: (tiles: string[]) => void } | undefined;
};

export type FundoOnline = {
	descartarSessao: () => void;
	parar?: () => void;
	fontes: Record<string, { type: 'raster'; tiles: string[]; tileSize: number }>;
	camadas: { id: string; type: 'raster'; source: string }[];
	aoCriarMapa: (mapa: MapaFundo, opcoes: { dados: { textContent: string | null } }) => void;
};

// Monta o fundo: cria (ou reaproveita) a sessão, expõe fonte e camada e, ao criar o mapa, renova a sessão e atualiza o crédito.
// `relogio` e `buscar` entram de fora para o teste não depender de rede nem de tempo real.
export async function criarFundo({
	chave,
	origem,
	buscar = (url, opcoes) => globalThis.fetch(url, opcoes),
	relogio = globalThis as unknown as Relogio,
	armazem = armazemDoNavegador() ?? semArmazem
}: {
	chave: string;
	origem: string;
	buscar?: Buscar;
	relogio?: Relogio;
	armazem?: Armazem;
}): Promise<FundoOnline> {
	let sessao = lerSessaoGuardada(armazem, chave, Date.now());
	if (!sessao) {
		sessao = await criarSessao(buscar, chave, origem);
		guardarSessao(armazem, chave, sessao);
	}
	const fundo: FundoOnline = {
		descartarSessao: () => esquecerSessao(armazem, (sessao as Sessao).token),
		fontes: { [ID_FONTE]: { type: 'raster', tiles: [urlDosTiles(sessao, chave, origem)], tileSize: sessao.largura } },
		camadas: [{ id: ID_CAMADA, type: 'raster', source: ID_FONTE }],
		aoCriarMapa(mapa, { dados }) {
			let falhas = 0;
			let parado = false;
			let renovacao: unknown;
			let repeticao: unknown;
			let atualizar: (() => Promise<void>) | undefined;
			fundo.parar = () => {
				if (parado) return;
				parado = true;
				relogio.clearTimeout(renovacao);
				relogio.clearTimeout(repeticao);
				if (atualizar) mapa.off('moveend', atualizar);
			};
			const renovar = async (): Promise<void> => {
				if (parado) return;
				try {
					const nova = await criarSessao(buscar, chave, origem);
					if (parado) return;
					sessao = nova;
					guardarSessao(armazem, chave, sessao);
					mapa.getSource(ID_FONTE)?.setTiles([urlDosTiles(sessao, chave, origem)]);
					falhas = 0;
					agendar();
				} catch {
					if (parado) return;
					falhas += 1;
					if (falhas < TENTATIVAS_MAXIMAS) renovacao = relogio.setTimeout(renovar, esperaAposFalha(falhas));
				}
			};
			const agendar = () => {
				renovacao = relogio.setTimeout(renovar, msAteRenovar(sessao as Sessao, Date.now()));
			};
			agendar();
			let ultima = 0;
			let falhasDeCredito = 0;
			atualizar = async () => {
				if (parado) return;
				relogio.clearTimeout(repeticao);
				repeticao = undefined;
				const minha = ++ultima;
				const limites = mapa.getBounds();
				try {
					const texto = await buscarAtribuicao(buscar, chave, origem, sessao as Sessao, {
						norte: limites.getNorth(),
						sul: limites.getSouth(),
						leste: limites.getEast(),
						oeste: limites.getWest(),
						zoom: zoomDoCredito(mapa.getZoom())
					});
					if (parado) return;
					if (minha === ultima) dados.textContent = texto;
					falhasDeCredito = 0;
				} catch {
					if (parado) return;
					falhasDeCredito += 1;
					if (minha === ultima && falhasDeCredito < TENTATIVAS_MAXIMAS) {
						repeticao = relogio.setTimeout(() => void atualizar?.(), esperaAposFalha(falhasDeCredito));
					}
				}
			};
			mapa.on('moveend', atualizar);
			void atualizar();
		}
	};
	return fundo;
}

const semArmazem: Armazem = {
	getItem: () => null,
	setItem: () => undefined,
	removeItem: () => undefined
};
