// Mapa da fazenda: só no navegador. O servidor confere sessão e acesso antes de entregar a casca (crates/web, fazenda::pagina);
// os dados vêm das rotas JSON, que também conferem o acesso. Por isso não há renderização no servidor nem prerender por id.
import { error } from '@sveltejs/kit';
import { lerParametrosDaFazenda } from '../../../../../lib/mapa/rota';

export const ssr = false;
export const prerender = false;
// Rota sem barra final: o axum serve /empresa/…/fazenda/N, e o kit não deve redirecionar para a forma com barra.
export const trailingSlash = 'never';

// Id que não é número positivo não tem fazenda: o kit mostra a própria página de erro (+error.svelte, 404), a mesma
// tela das rotas inexistentes. Antes, a página abria vazia com um texto, sem a tela de erro.
export function load({ params }: { params: Partial<Record<'empresa' | 'fazenda', string>> }) {
	if (!lerParametrosDaFazenda(params)) error(404, 'Não encontrado');
	return {};
}
