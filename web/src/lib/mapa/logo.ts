// Logo do Google do crédito do satélite (mapa.html:35): o mesmo SVG do Django, lido da pasta estática dele como os ícones
// (icones.ts). Sem cópia: a fonte é a de servidor/projeto/static/projeto/google-maps-logo.svg.
const ARQUIVOS = import.meta.glob('../../../../servidor/projeto/static/projeto/google-maps-logo.svg', {
	query: '?url',
	import: 'default',
	eager: true
}) as Record<string, string>;

export const LOGO_GOOGLE: string = Object.values(ARQUIVOS)[0] ?? '';
