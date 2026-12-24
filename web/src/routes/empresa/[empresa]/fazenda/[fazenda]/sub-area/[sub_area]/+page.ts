// Página da sub-área: só no navegador. O servidor confere sessão, fazenda e a sub-área (fazenda::pagina do mesmo molde);
// os dados vêm de /dados, que também confere o acesso. Id que não é número positivo não tem sub-área: 404 do kit.
import { error } from '@sveltejs/kit';
import { lerParametrosDaSubarea } from '../../../../../../../lib/mapa/subarea';

export const ssr = false;
export const prerender = false;
export const trailingSlash = 'never';

export function load({ params }: { params: Partial<Record<'empresa' | 'fazenda' | 'sub_area', string>> }) {
	if (!lerParametrosDaSubarea(params)) error(404, 'Não encontrado');
	return {};
}
