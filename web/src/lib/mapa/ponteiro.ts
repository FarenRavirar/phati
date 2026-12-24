// Coordenada do ponteiro "lat, long" com 5 casas (specs/012-front-agrion/telas.md, linha 134, [P]; Django
// `servidor/projeto/static/projeto/mapa.js`, `formatarCoordenada` e `ligarControlesDoMapa`, pt-BR com vírgula decimal).
// Valor ausente ou não numérico devolve null: a tela não mostra zero no lugar de dado que não veio.

const CASAS = 5;

const formatar = (valor: number): string =>
	valor.toLocaleString('pt-BR', { minimumFractionDigits: CASAS, maximumFractionDigits: CASAS });

export function textoDaCoordenadaDoPonteiro(lat: number, lon: number): string | null {
	if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
	return `${formatar(lat)}, ${formatar(lon)}`;
}
