// Renomear empresa: o id da URL é conferido aqui; o acesso é do servidor (POST /empresa/{id}/renomear, D063).
import { error } from '@sveltejs/kit';
import { lerId } from '../../../../lib/territorio/escrita';

export const ssr = false;
export const prerender = false;
export const trailingSlash = 'never';

// Id que não é número positivo não tem empresa: 404 do kit, a mesma tela das rotas inexistentes.
export function load({ params }: { params: Partial<Record<'empresa', string>> }) {
	if (lerId(params.empresa) === null) error(404, 'Não encontrado');
	return {};
}
