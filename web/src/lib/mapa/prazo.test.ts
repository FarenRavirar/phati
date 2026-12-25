import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { comPrazo, FALHA_CAMADAS, TEMPO_LIMITE_CAMADAS_MS } from './prazo';

// Carregamento das camadas com prazo de 15 s (mapa.js:694-704). O prazo cobre o pedido e a leitura do corpo, como no Django.
describe('comPrazo (prazo das camadas)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('o prazo é de 15 s, como no Django (data-camadas-tempo-limite="15000")', () => {
		expect(TEMPO_LIMITE_CAMADAS_MS).toBe(15000);
	});

	it('caso feliz: resposta dentro do prazo volta como veio e o sinal de cancelamento não é abortado', async () => {
		let sinal: AbortSignal | undefined;
		const resultado = await comPrazo(
			async (recebido) => {
				sinal = recebido;
				return 'ok';
			},
			TEMPO_LIMITE_CAMADAS_MS,
			FALHA_CAMADAS
		);
		expect(resultado).toBe('ok');
		expect(sinal).toBeInstanceOf(AbortSignal);
		expect(sinal?.aborted).toBe(false);
	});

	it('caso infeliz: servidor que não responde falha com a mensagem de camadas ao chegar aos 15 s', async () => {
		const espera = comPrazo(() => new Promise<never>(() => {}), TEMPO_LIMITE_CAMADAS_MS, FALHA_CAMADAS);
		const recusada = expect(espera).rejects.toThrow('Não foi possível carregar as camadas.');
		await vi.advanceTimersByTimeAsync(14999);
		let fechada = false;
		void espera.catch(() => {
			fechada = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(fechada).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await recusada;
	});

	it('caso infeliz: o prazo aborta o sinal, para não deixar pedido pendurado', async () => {
		let sinal: AbortSignal | undefined;
		const espera = comPrazo(
			(recebido) => {
				sinal = recebido;
				return new Promise<never>(() => {});
			},
			TEMPO_LIMITE_CAMADAS_MS,
			FALHA_CAMADAS
		);
		const recusada = expect(espera).rejects.toThrow(FALHA_CAMADAS);
		await vi.advanceTimersByTimeAsync(TEMPO_LIMITE_CAMADAS_MS);
		await recusada;
		expect(sinal?.aborted).toBe(true);
	});

	it('caso infeliz: corpo que trava depois do cabeçalho também cai no prazo (mutação: ler o corpo fora do comPrazo faz este teste pendurar)', async () => {
		let sinal: AbortSignal | undefined;
		const buscar = async (_url: string, init: RequestInit) => {
			sinal = init.signal ?? undefined;
			return new Response(new ReadableStream({ start() {} }), { status: 200 });
		};
		const espera = comPrazo((recebido) => buscar('/camadas', { signal: recebido }).then((resposta) => resposta.json()), TEMPO_LIMITE_CAMADAS_MS, FALHA_CAMADAS);
		const recusada = expect(espera).rejects.toThrow(FALHA_CAMADAS);
		await vi.advanceTimersByTimeAsync(TEMPO_LIMITE_CAMADAS_MS);
		await recusada;
		expect(sinal?.aborted).toBe(true);
	});

	it('caso infeliz: falha de rede antes do prazo sai como erro de rede, não como a mensagem de prazo', async () => {
		const espera = comPrazo(
			async () => {
				throw new TypeError('Failed to fetch');
			},
			TEMPO_LIMITE_CAMADAS_MS,
			FALHA_CAMADAS
		);
		await expect(espera).rejects.toThrow('Failed to fetch');
	});
});
