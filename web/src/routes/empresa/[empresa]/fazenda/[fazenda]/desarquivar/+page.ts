// Confirmação de desarquivar (fazenda): ids da URL conferidos no load; o acesso é do servidor (D063).
import { carregarFazenda } from '../../../../../../lib/territorio/rota-arquivamento';

export const ssr = false;
export const prerender = false;
export const trailingSlash = 'never';
export const load = carregarFazenda;
