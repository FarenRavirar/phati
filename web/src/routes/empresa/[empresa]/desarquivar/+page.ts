// Confirmação de desarquivar (empresa): ids da URL conferidos no load; o acesso é do servidor (D063).
import { carregarEmpresa } from '../../../../lib/territorio/rota-arquivamento';

export const ssr = false;
export const prerender = false;
export const trailingSlash = 'never';
export const load = carregarEmpresa;
