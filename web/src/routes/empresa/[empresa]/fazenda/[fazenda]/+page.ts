// Mapa da fazenda: só no navegador. O servidor confere sessão e acesso antes de entregar a casca (crates/web, fazenda::pagina);
// os dados vêm das rotas JSON, que também conferem o acesso. Por isso não há renderização no servidor nem prerender por id.
export const ssr = false;
export const prerender = false;
// Rota sem barra final: o axum serve /empresa/…/fazenda/N, e o kit não deve redirecionar para a forma com barra.
export const trailingSlash = 'never';
