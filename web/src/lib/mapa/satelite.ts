// Liga o satélite sem duplicar: enquanto uma ligação está em curso, clique novo não dispara outra (criarFundo criaria
// sessão, fonte e temporizadores em dobro). `cancelar` marca que o usuário pediu o fundo neutro: a ligação em curso não
// liga o satélite, e um clique em Satélite depois desse neutro fica pendente e liga ao fim da atual.
export function criarLigacaoDoSatelite(ligar: (aindaValido: () => boolean) => Promise<boolean>) {
	let emCurso = false;
	let neutroPedido = false;
	let pendente = false;
	let pedido = 0;
	return {
		clicar: async (): Promise<void> => {
			if (emCurso) {
				if (neutroPedido) pendente = true;
				return;
			}
			emCurso = true;
			try {
				do {
					pendente = false;
					neutroPedido = false;
					const meu = ++pedido;
					await ligar(() => meu === pedido);
				} while (pendente);
			} finally {
				emCurso = false;
			}
		},
		cancelar: (): void => {
			neutroPedido = true;
			pendente = false;
			pedido++;
		}
	};
}

// Âncora do satélite e dos rasters: o satélite entra abaixo do primeiro raster ou camada de dados; sem eles, abaixo dos
// alertas. `idsEmOrdem` vem do mapa na ordem de desenho (de baixo para cima). Sem âncora, a camada vai por cima de tudo.
export function ancoraDosDados(idsEmOrdem: string[]): string | undefined {
	return idsEmOrdem.find((id) => id.startsWith('raster-') || id.startsWith('camada-') || id === 'alertas-destaque-area');
}
