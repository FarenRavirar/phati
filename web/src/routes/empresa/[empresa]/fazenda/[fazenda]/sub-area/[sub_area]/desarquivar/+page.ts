// Confirmação de desarquivar (subarea): ids da URL conferidos no load; o acesso é do servidor (D063).
import { carregarSubarea } from '../../../../../../../../lib/territorio/rota-arquivamento';

export const ssr = false;
export const prerender = false;
export const trailingSlash = 'never';
export const load = carregarSubarea;
