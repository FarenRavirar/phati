// Liga o satélite sem duplicar: enquanto uma ligação está em curso, clique novo não dispara outra (criarFundo criaria
// sessão, fonte e temporizadores em dobro). Depois que termina, o próximo clique volta a ligar (o próprio ligar ignora o
// que já está ligado). `cancelar` marca que o usuário pediu o fundo neutro: a ligação em curso não liga o satélite.
export function criarLigacaoDoSatelite(ligar: (aindaValido: () => boolean) => Promise<boolean>) {
	let emCurso = false;
	let pedido = 0;
	return {
		clicar: async (): Promise<void> => {
			if (emCurso) return;
			emCurso = true;
			const meu = ++pedido;
			try {
				await ligar(() => meu === pedido);
			} finally {
				emCurso = false;
			}
		},
		cancelar: (): void => {
			pedido++;
		}
	};
}

// Âncora do satélite e dos rasters: o satélite entra abaixo do primeiro raster ou camada de dados; sem eles, abaixo dos
// alertas. `idsEmOrdem` vem do mapa na ordem de desenho (de baixo para cima). Sem âncora, a camada vai por cima de tudo.
export function ancoraDosDados(idsEmOrdem: string[]): string | undefined {
	return idsEmOrdem.find((id) => id.startsWith('raster-') || id.startsWith('camada-') || id === 'alertas-destaque-area');
}
