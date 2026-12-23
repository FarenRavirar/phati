// Sonar lê o título da casca (app.html); a página com título próprio o substitui, sem dois <title>.
const PADRAO = '<title>GeoPortal</title>';

/** Tira o título padrão da casca quando a página já trouxe o seu. */
export function unicoTitulo(html: string): string {
	const titulos = html.match(/<title>[^<]*<\/title>/g) ?? [];
	if (titulos.length < 2 || !html.includes(PADRAO)) return html;
	return html.replace(PADRAO, '');
}
