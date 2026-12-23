// Saída estática: o axum serve os arquivos do build, sem Node em produção.
export const prerender = true;
// 'always' gera cada rota como pasta com index.html: o axum (estatico.rs) serve /rota/ pelo index.html.
export const trailingSlash = 'always';
