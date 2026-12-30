// Cargos da empresa: só no navegador. O servidor confere sessão antes de entregar a casca; os dados vêm de /cargos, que também
// confere o acesso (404 e 403 sem corpo). Id que não é número positivo não tem lista: a página de erro (404) do kit.
import { error } from '@sveltejs/kit';
import { empresaValida } from '../../../../lib/cargos/cargos';

export const ssr = false;
export const prerender = false;
// Rota sem barra final, como a página da fazenda: o axum serve /empresa/…/cargos e o kit não redireciona.
export const trailingSlash = 'never';

export function load({ params }: { params: Partial<Record<'empresa', string>> }) {
	if (empresaValida(params.empresa) === null) error(404, 'Não encontrado');
	return {};
}
