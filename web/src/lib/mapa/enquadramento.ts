// Margem do enquadramento inicial e do botão Enquadrar, espelho de margemDoEnquadramento do Django (servidor/projeto/static/projeto/mapa.js:158-161).
// Acima de 768 px o painel de camadas ocupa a esquerda (336 px); abaixo, ele é a faixa de baixo com 45% da altura.
export const LARGURA_DO_PAINEL = 336;

export function margemDoEnquadramento(largura: number, altura: number) {
	return largura > 768
		? { top: 24, right: 24, bottom: 24, left: LARGURA_DO_PAINEL }
		: { top: 24, right: 24, left: 24, bottom: Math.round(altura * 0.45) + 24 };
}

// Margem que a câmera guarda agora (espelho de margemDaCamera do Django, mapa.js:164): com a ficha aberta em tela estreita,
// a folha cobre a metade de baixo (75% embaixo, decisão de 2026-11-29); fora disso, a do layout.
export function margemDaCamera(largura: number, altura: number, fichaAberta: boolean) {
	if (largura > 768 || !fichaAberta) return margemDoEnquadramento(largura, altura);
	return { top: 24, right: 24, left: 24, bottom: Math.round(altura * 0.75) };
}

// Compara as quatro margens: a câmera só anima quando alguma muda (espelho de ajustarMargem do Django, mapa.js:415-420).
// `atual` vem de getPadding() do MapLibre, que é parcial: lado ausente conta como diferente.
export function margemMudou(atual: Partial<Record<'top' | 'right' | 'bottom' | 'left', number>>, alvo: Record<'top' | 'right' | 'bottom' | 'left', number>) {
	return (['top', 'right', 'bottom', 'left'] as const).some((lado) => atual[lado] !== alvo[lado]);
}
