// Ícones Lucide do build do Django, sem CDN (spec 012, R4): mesma pasta que o tag `{% icone %}` lê (servidor/projeto/templatetags/icones.py).
// O SVG entra no bundle em tempo de build; a leitura por nome passa pela mesma validação do Django (minúsculas, dígitos e hífen).

const ARQUIVOS = import.meta.glob('../../../../servidor/projeto/static/projeto/agrion/icones/*.svg', {
	query: '?raw',
	import: 'default',
	eager: true
}) as Record<string, string>;

const NOME_VALIDO = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SVG = /<svg\b[^>]*\bviewBox="([^"]+)"[^>]*>(.*?)<\/svg>/s;

export type Icone = { viewBox: string; miolo: string };

const CACHE = new Map<string, Icone>();

// Nome fora do padrão ou ícone inexistente falha alto, como o Django (TemplateSyntaxError): ícone errado não some em silêncio.
export function lerIcone(nome: string): Icone {
	if (!NOME_VALIDO.test(nome)) throw new Error(`nome de ícone inválido: ${nome}`);
	const enCache = CACHE.get(nome);
	if (enCache) return enCache;
	const caminho = Object.keys(ARQUIVOS).find((chave) => chave.endsWith(`/${nome}.svg`));
	if (caminho === undefined) throw new Error(`ícone inexistente: ${nome}`);
	const casado = SVG.exec(ARQUIVOS[caminho]);
	if (casado === null) throw new Error(`ícone sem SVG válido: ${nome}`);
	const icone = { viewBox: casado[1], miolo: casado[2] };
	CACHE.set(nome, icone);
	return icone;
}
