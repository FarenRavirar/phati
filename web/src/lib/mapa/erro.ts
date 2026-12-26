// Erro do motor do mapa (mapa.js:223, `erroDoMapaEhFatal`): erro de tile é da imagem e não derruba o mapa.
// Qualquer outro erro, ou evento ausente, é fatal e mostra o aviso "Não foi possível abrir o mapa neste navegador.".
export function erroDoMapaEhFatal(evento: unknown): boolean {
	const tile = typeof evento === 'object' && evento !== null ? (evento as { tile?: unknown }).tile : undefined;
	return !tile;
}
