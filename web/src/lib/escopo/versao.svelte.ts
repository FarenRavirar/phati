// Versão do seletor de escopo: quem muda os convites (aceitar no Início) pede nova leitura do /escopo, e a casca reage.
// Mesmo molde de casca/trilha.svelte.ts: estado reativo do módulo, lido só por meio do getter.
let versao = $state(0);

export const versaoDoEscopo = {
	get valor(): number {
		return versao;
	}
};

export function pedirRecarregarEscopo(): void {
	versao += 1;
}
