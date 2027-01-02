// Renomear sub-área: os ids da URL são conferidos aqui; o acesso é do servidor (POST /sub-area/{id}/renomear, D063).
import { error } from '@sveltejs/kit';
import { lerId } from '../../../../../../../../lib/territorio/escrita';

export const ssr = false;
export const prerender = false;
export const trailingSlash = 'never';

export function load({ params }: { params: Partial<Record<'empresa' | 'fazenda' | 'sub_area', string>> }) {
	if (lerId(params.empresa) === null || lerId(params.fazenda) === null || lerId(params.sub_area) === null) {
		error(404, 'Não encontrado');
	}
	return {};
}
