// Tornar vigente uma versão da matrícula: o id de URL é conferido aqui; o acesso é do servidor (POST /matricula/{id}/vigencia).
import { error } from '@sveltejs/kit';
import { lerId } from '../../../../lib/territorio/escrita';

export const ssr = false;
export const prerender = false;
export const trailingSlash = 'never';

export function load({ params }: { params: Partial<Record<'matricula', string>> }) {
	if (lerId(params.matricula) === null) error(404, 'Não encontrado');
	return {};
}
