// Camadas pendentes da fazenda: os ids de URL são conferidos aqui; o acesso é do servidor (GET pendencias-camadas).
import { error } from '@sveltejs/kit';
import { lerId } from '../../../../../../lib/territorio/escrita';

export const ssr = false;
export const prerender = false;
export const trailingSlash = 'never';

export function load({ params }: { params: Partial<Record<'empresa' | 'fazenda', string>> }) {
	if (lerId(params.empresa) === null || lerId(params.fazenda) === null) error(404, 'Não encontrado');
	return {};
}
