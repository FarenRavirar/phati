import type { Handle } from '@sveltejs/kit/hooks';
import { unicoTitulo } from './lib/titulo';

// transformPageChunk roda no build (prerender) e no servidor; ver src/lib/titulo.ts.
export const handle: Handle = ({ event, resolve }) =>
	resolve(event, { transformPageChunk: ({ html }) => unicoTitulo(html) });
