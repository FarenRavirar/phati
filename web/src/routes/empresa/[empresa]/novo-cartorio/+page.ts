// Novo cartório da empresa: o id da empresa é conferido aqui; o acesso é do servidor (POST /empresa/{id}/cartorios, R15).
import { error } from '@sveltejs/kit';
import { lerId } from '../../../../lib/territorio/escrita';

export const ssr = false;
export const prerender = false;
export const trailingSlash = 'never';

export function load({ params }: { params: Partial<Record<'empresa', string>> }) {
	if (lerId(params.empresa) === null) error(404, 'Não encontrado');
	return {};
}
