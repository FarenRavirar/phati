// Prazo do carregamento das camadas (mapa.js:694-705, data-camadas-tempo-limite="15000" em componentes/mapa.html:7).
// Sem prazo, um servidor que não responde deixaria o "Carregando…" para sempre.
export const TEMPO_LIMITE_CAMADAS_MS = 15000;
export const FALHA_CAMADAS = 'Não foi possível carregar as camadas.';

// O prazo cobre o que `executar` faz inteiro (o pedido e a leitura do corpo, como o Django): corpo travado também cai no prazo.
// Estouro rejeita com a mensagem da falha e aborta o sinal entregue a `executar`, para não deixar pedido pendurado.
export async function comPrazo<T>(executar: (sinal: AbortSignal) => Promise<T>, prazoMs: number, falha: string): Promise<T> {
	const controle = new AbortController();
	let relogio: ReturnType<typeof setTimeout> | undefined;
	const estouro = new Promise<never>((_, rejeitar) => {
		relogio = setTimeout(() => {
			rejeitar(new Error(falha));
			controle.abort();
		}, prazoMs);
	});
	try {
		return await Promise.race([executar(controle.signal), estouro]);
	} finally {
		clearTimeout(relogio);
	}
}
