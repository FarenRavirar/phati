import { describe, expect, it } from 'vitest';
import {
	armazemDoNavegador,
	CHAVE_ARMAZEM,
	criarFundo,
	criarSessao,
	esperaAposFalha,
	esquecerSessao,
	ESPERA_MAXIMA_MS,
	guardarSessao,
	ID_FONTE,
	limitesParaViewport,
	lerSessaoGuardada,
	msAteRenovar,
	TENTATIVAS_MAXIMAS,
	urlDosTiles,
	zoomDoCredito,
	zoomDosTiles,
	type Armazem,
	type MapaFundo
} from './fundo-google';

// Origem de teste (não é host real): o código do satélite não fixa origem, ela chega do servidor.
const ORIGEM_TESTE = 'https' + '://origem-fixture.teste';

const resposta = (corpo: unknown, status = 200) =>
	new Response(JSON.stringify(corpo), { status, headers: { 'Content-Type': 'application/json' } });

function armazemMemoria(): Armazem & { dados: Map<string, string> } {
	const dados = new Map<string, string>();
	return {
		dados,
		getItem: (chave) => dados.get(chave) ?? null,
		setItem: (chave, valor) => void dados.set(chave, valor),
		removeItem: (chave) => void dados.delete(chave)
	};
}

const armazemQueLanca: Armazem = {
	getItem: () => {
		throw new Error('SecurityError');
	},
	setItem: () => {
		throw new Error('QuotaExceeded');
	},
	removeItem: () => {
		throw new Error('SecurityError');
	}
};

const AGORA = 1_000_000_000_000;
const EXPIRA_EM_S = AGORA / 1000 + 14 * 24 * 3600;

describe('criarSessao (dado externo do Google)', () => {
	it('caso feliz: devolve token, validade e largura padrão de 256', async () => {
		const buscar = async () => resposta({ session: 'tok', expiry: EXPIRA_EM_S });
		await expect(criarSessao(buscar, 'chave', ORIGEM_TESTE)).resolves.toEqual({ token: 'tok', expira: EXPIRA_EM_S, largura: 256 });
	});

	it('caso infeliz: recusa do Google (401) vira erro com o status', async () => {
		const buscar = async () => resposta({ erro: 'negado' }, 401);
		await expect(criarSessao(buscar, 'chave', ORIGEM_TESTE)).rejects.toThrow('sessão recusada (401)');
	});

	it('caso infeliz: resposta fora da forma, token vazio ou largura inválida são recusados', async () => {
		await expect(criarSessao(async () => resposta({ expiry: EXPIRA_EM_S }), 'k', ORIGEM_TESTE)).rejects.toThrow('sessão fora da forma');
		await expect(criarSessao(async () => resposta({ session: '', expiry: EXPIRA_EM_S }), 'k', ORIGEM_TESTE)).rejects.toThrow('sessão fora da forma');
		await expect(criarSessao(async () => resposta({ session: 't', expiry: EXPIRA_EM_S, tileWidth: 0 }), 'k', ORIGEM_TESTE)).rejects.toThrow('tileWidth inválido');
	});

	it('a chave vai na URL do createSession e nunca no corpo', async () => {
		let url = '';
		let corpo = '';
		await criarSessao(async (u, o) => {
			url = u;
			corpo = String(o?.body);
			return resposta({ session: 't', expiry: EXPIRA_EM_S });
		}, 'CHAVE-FIXTURE', ORIGEM_TESTE);
		expect(url).toContain('key=CHAVE-FIXTURE');
		expect(corpo).not.toContain('CHAVE-FIXTURE');
	});
});

describe('prazos e tiles', () => {
	it('msAteRenovar nunca fica negativo e respeita o teto do temporizador', () => {
		expect(msAteRenovar({ expira: 0 }, AGORA)).toBe(0);
		expect(msAteRenovar({ expira: EXPIRA_EM_S }, AGORA)).toBeLessThanOrEqual(2 ** 31 - 1);
		expect(msAteRenovar({ expira: EXPIRA_EM_S }, AGORA)).toBeGreaterThan(0);
	});

	it('espera dobra a cada falha e para no teto', () => {
		expect(esperaAposFalha(1)).toBe(30000);
		expect(esperaAposFalha(2)).toBe(60000);
		expect(esperaAposFalha(50)).toBe(ESPERA_MAXIMA_MS);
	});

	it('viewport de 360 graus vira o mundo todo e latitude é presa ao intervalo', () => {
		expect(limitesParaViewport({ norte: 95, sul: -95, leste: 10, oeste: -350 })).toEqual({
			norte: 89.999,
			sul: -89.999,
			leste: 179.999,
			oeste: -179.999
		});
	});

	it('zoom de tile de 512 px é um nível a menos que o de 256 px (caso feliz e de borda)', () => {
		expect(zoomDosTiles(12, 256)).toBe(13);
		expect(zoomDosTiles(12, 512)).toBe(12);
		expect(zoomDoCredito(12)).toBe(13);
		expect(zoomDosTiles(-5, 256)).toBe(0);
		expect(zoomDosTiles(30, 256)).toBe(22);
	});

	it('URL dos tiles leva a sessão e a chave como parâmetros', () => {
		expect(urlDosTiles({ token: 'tok', expira: 0, largura: 256 }, 'k', ORIGEM_TESTE)).toBe(
			`${ORIGEM_TESTE}/v1/2dtiles/{z}/{x}/{y}?session=tok&key=k`
		);
	});
});

describe('sessão guardada no navegador', () => {
	const sessao = { token: 'tok', expira: EXPIRA_EM_S, largura: 256 };

	it('caso feliz: a sessão guardada da mesma chave é reaproveitada', () => {
		const armazem = armazemMemoria();
		guardarSessao(armazem, 'chave', sessao);
		expect(lerSessaoGuardada(armazem, 'chave', AGORA)).toEqual(sessao);
	});

	it('caso infeliz: outra chave, JSON quebrado, vencida ou armazém que lança não reaproveitam', () => {
		const armazem = armazemMemoria();
		guardarSessao(armazem, 'chave', sessao);
		expect(lerSessaoGuardada(armazem, 'outra', AGORA)).toBeNull();
		expect(lerSessaoGuardada(armazem, 'chave', EXPIRA_EM_S * 1000)).toBeNull();
		armazem.dados.set(CHAVE_ARMAZEM, '{quebrado');
		expect(lerSessaoGuardada(armazem, 'chave', AGORA)).toBeNull();
		expect(lerSessaoGuardada(armazemQueLanca, 'chave', AGORA)).toBeNull();
	});

	it('gravar em armazém que lança não derruba o mapa; esquecer só remove a sessão igual', () => {
		expect(() => guardarSessao(armazemQueLanca, 'chave', sessao)).not.toThrow();
		const armazem = armazemMemoria();
		guardarSessao(armazem, 'chave', sessao);
		esquecerSessao(armazem, 'outro-token');
		expect(armazem.dados.has(CHAVE_ARMAZEM)).toBe(true);
		esquecerSessao(armazem, 'tok');
		expect(armazem.dados.has(CHAVE_ARMAZEM)).toBe(false);
		expect(() => esquecerSessao(armazemQueLanca, 'tok')).not.toThrow();
	});

	it('localStorage que lança ao ser lido vira "sem armazenamento"', () => {
		const descritor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			get() {
				throw new Error('SecurityError');
			}
		});
		try {
			expect(armazemDoNavegador()).toBeUndefined();
		} finally {
			if (descritor) Object.defineProperty(globalThis, 'localStorage', descritor);
			else delete (globalThis as { localStorage?: unknown }).localStorage;
		}
	});
});

describe('criarFundo', () => {
	function mapaFalso() {
		const ouvintes: (() => void)[] = [];
		const fontes: Record<string, { setTiles: (t: string[]) => void }> = {};
		const mapa: MapaFundo = {
			on: (_evento, funcao) => void ouvintes.push(funcao),
			off: (_evento, funcao) => void ouvintes.splice(ouvintes.indexOf(funcao), 1),
			getBounds: () => ({ getNorth: () => 1, getSouth: () => -1, getEast: () => 1, getWest: () => -1 }),
			getZoom: () => 12,
			getSource: (id) => fontes[id]
		};
		return { mapa, ouvintes };
	}

	it('caso feliz: cria a sessão, expõe fonte e camada, e o crédito vai para o elemento', async () => {
		const buscar = async (url: string) =>
			url.includes('/tile/v1/viewport') ? resposta({ copyright: 'Imagens fixture' }) : resposta({ session: 'tok', expiry: EXPIRA_EM_S });
		const fundo = await criarFundo({ chave: 'k', origem: ORIGEM_TESTE, buscar, armazem: armazemMemoria() });
		expect(fundo.camadas).toEqual([{ id: 'fundo-online-tiles', type: 'raster', source: 'fundo-online' }]);
		expect(fundo.fontes['fundo-online'].tiles[0]).toContain('session=tok');
		const { mapa } = mapaFalso();
		const dados = { textContent: null as string | null };
		fundo.aoCriarMapa(mapa, { dados });
		await new Promise((r) => setTimeout(r, 0));
		expect(dados.textContent).toBe('Imagens fixture');
		fundo.parar?.();
	});

	it('caso infeliz: Google recusa a sessão e criarFundo falha sem fundo parcial', async () => {
		const buscar = async () => resposta({}, 401);
		await expect(criarFundo({ chave: 'k', origem: ORIGEM_TESTE, buscar, armazem: armazemMemoria() })).rejects.toThrow('sessão recusada (401)');
	});

	it('parar remove o ouvinte de movimento e não consulta crédito depois', async () => {
		let consultas = 0;
		const buscar = async (url: string) => {
			if (url.includes('/tile/v1/viewport')) consultas += 1;
			return url.includes('/tile/v1/viewport') ? resposta({ copyright: 'x' }) : resposta({ session: 't', expiry: EXPIRA_EM_S });
		};
		const fundo = await criarFundo({ chave: 'k', origem: ORIGEM_TESTE, buscar, armazem: armazemMemoria() });
		const { mapa, ouvintes } = mapaFalso();
		fundo.aoCriarMapa(mapa, { dados: { textContent: null } });
		await new Promise((r) => setTimeout(r, 0));
		expect(ouvintes).toHaveLength(1);
		fundo.parar?.();
		expect(ouvintes).toHaveLength(0);
		const antes = consultas;
		await new Promise((r) => setTimeout(r, 0));
		expect(consultas).toBe(antes);
	});
});

// Timers e respostas tardias: o relógio entra de fora, então o teste dispara a renovação e a repetição sem esperar o tempo real.
type TimerFalso = { funcao: () => unknown; ms: number };

describe('timers e respostas tardias do fundo (relógio injetado)', () => {
	const flush = () => new Promise((r) => setTimeout(r, 0));
	const expiraEm = () => Math.floor(Date.now() / 1000) + 14 * 24 * 3600;

	function relogioFalso() {
		const pendentes = new Map<unknown, TimerFalso>();
		let proximo = 1;
		const relogio = {
			setTimeout: (funcao: () => void, ms: number) => {
				const id = proximo;
				proximo += 1;
				pendentes.set(id, { funcao, ms });
				return id;
			},
			clearTimeout: (id: unknown) => void pendentes.delete(id)
		};
		return { relogio, pendentes };
	}

	const primeiroId = (pendentes: Map<unknown, TimerFalso>) => [...pendentes.keys()][0];

	// Tira o timer da fila e roda; com `esperar` falso, deixa a execução em voo (o teste decide quando ela responde).
	async function disparar(pendentes: Map<unknown, TimerFalso>, id: unknown, esperar = true) {
		const timer = pendentes.get(id);
		if (!timer) throw new Error(`timer ${String(id)} não está pendente`);
		pendentes.delete(id);
		const execucao = timer.funcao();
		if (esperar) await execucao;
		await flush();
	}

	function mapaComFonte() {
		const tiles: string[][] = [];
		const mapa: MapaFundo = {
			on: () => undefined,
			off: () => undefined,
			getBounds: () => ({ getNorth: () => 1, getSouth: () => -1, getEast: () => 1, getWest: () => -1 }),
			getZoom: () => 12,
			getSource: (id) => (id === ID_FONTE ? { setTiles: (t) => void tiles.push(t) } : undefined)
		};
		return { mapa, tiles };
	}

	it('renovação bem-sucedida troca os tiles pela sessão nova e agenda a seguinte', async () => {
		const { relogio, pendentes } = relogioFalso();
		let sessoes = 0;
		const buscar = async (url: string) => {
			if (url.includes('/tile/v1/viewport')) return resposta({ copyright: 'x' });
			sessoes += 1;
			return resposta({ session: `tok${sessoes}`, expiry: expiraEm() });
		};
		const armazem = armazemMemoria();
		const fundo = await criarFundo({ chave: 'k', origem: ORIGEM_TESTE, buscar, armazem, relogio });
		const { mapa, tiles } = mapaComFonte();
		fundo.aoCriarMapa(mapa, { dados: { textContent: null } });
		await flush();
		await disparar(pendentes, primeiroId(pendentes));
		expect(tiles).toEqual([[`${ORIGEM_TESTE}/v1/2dtiles/{z}/{x}/{y}?session=tok2&key=k`]]);
		expect(lerSessaoGuardada(armazem, 'k', Date.now())?.token).toBe('tok2');
		expect(pendentes.size).toBe(1);
		fundo.parar?.();
	});

	it('falhas seguidas da renovação param depois de TENTATIVAS_MAXIMAS, com a espera dobrando', async () => {
		const { relogio, pendentes } = relogioFalso();
		let sessoes = 0;
		let falhas = 0;
		const buscar = async (url: string) => {
			if (url.includes('/tile/v1/viewport')) return resposta({ copyright: 'x' });
			sessoes += 1;
			if (sessoes === 1) return resposta({ session: 'tok', expiry: expiraEm() });
			falhas += 1;
			return resposta({ erro: 'indisponível' }, 500);
		};
		const fundo = await criarFundo({ chave: 'k', origem: ORIGEM_TESTE, buscar, armazem: armazemMemoria(), relogio });
		const { mapa } = mapaComFonte();
		fundo.aoCriarMapa(mapa, { dados: { textContent: null } });
		await flush();
		const esperas: number[] = [];
		for (let i = 0; i < 20 && pendentes.size > 0; i += 1) {
			const id = primeiroId(pendentes);
			esperas.push(pendentes.get(id)?.ms ?? -1);
			await disparar(pendentes, id);
		}
		expect(falhas).toBe(TENTATIVAS_MAXIMAS);
		// A primeira espera é a da renovação normal; depois, 30 s, 60 s, 120 s e 240 s (uma por falha que ainda agenda).
		expect(esperas.slice(1)).toEqual([1, 2, 3, 4].map((n) => esperaAposFalha(n)));
		expect(pendentes.size).toBe(0);
		fundo.parar?.();
	});

	it('falha do crédito repete a consulta depois da espera e preenche o texto', async () => {
		const { relogio, pendentes } = relogioFalso();
		let viewport = 0;
		const buscar = async (url: string) => {
			if (!url.includes('/tile/v1/viewport')) return resposta({ session: 'tok', expiry: expiraEm() });
			viewport += 1;
			return viewport === 1 ? resposta({}, 500) : resposta({ copyright: 'Imagens fixture' });
		};
		const fundo = await criarFundo({ chave: 'k', origem: ORIGEM_TESTE, buscar, armazem: armazemMemoria(), relogio });
		const { mapa } = mapaComFonte();
		const dados = { textContent: null as string | null };
		fundo.aoCriarMapa(mapa, { dados });
		await flush();
		expect(dados.textContent).toBeNull();
		const repeticao = [...pendentes.entries()].find(([, t]) => t.ms === esperaAposFalha(1));
		expect(repeticao, 'a repetição do crédito deveria estar agendada').toBeDefined();
		await disparar(pendentes, repeticao?.[0]);
		expect(viewport).toBe(2);
		expect(dados.textContent).toBe('Imagens fixture');
		fundo.parar?.();
	});

	it('resposta que chega depois de parar() não muda crédito, armazém nem tiles e não agenda nada', async () => {
		const { relogio, pendentes } = relogioFalso();
		const armazem = armazemMemoria();
		let primeira = true;
		let responderSessao: (r: Response) => void = () => undefined;
		let responderCredito: (r: Response) => void = () => undefined;
		const buscar = (url: string) => {
			if (url.includes('/tile/v1/viewport')) return new Promise<Response>((r) => (responderCredito = r));
			if (primeira) {
				primeira = false;
				return Promise.resolve(resposta({ session: 'tok', expiry: expiraEm() }));
			}
			return new Promise<Response>((r) => (responderSessao = r));
		};
		const fundo = await criarFundo({ chave: 'k', origem: ORIGEM_TESTE, buscar, armazem, relogio });
		const guardadoAntes = armazem.dados.get(CHAVE_ARMAZEM);
		const { mapa, tiles } = mapaComFonte();
		const dados = { textContent: null as string | null };
		fundo.aoCriarMapa(mapa, { dados });
		// Deixa em voo a renovação (sessão ainda não respondeu) e a consulta de crédito; só então para o fundo.
		void disparar(pendentes, primeiroId(pendentes), false);
		await flush();
		fundo.parar?.();
		responderCredito(resposta({ copyright: 'tardio' }));
		responderSessao(resposta({ session: 'tok2', expiry: expiraEm() }));
		await flush();
		expect(dados.textContent).toBeNull();
		expect(tiles).toEqual([]);
		expect(armazem.dados.get(CHAVE_ARMAZEM)).toBe(guardadoAntes);
		expect(pendentes.size).toBe(0);
	});
});
