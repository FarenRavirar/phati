import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { sveltekit } from '@sveltejs/kit/vite';

// O kit põe as aspas em 'self', 'unsafe-hashes' e sha256-…; aqui entram sem aspas, como na doc do kit.
type DiretivasKit = NonNullable<
	NonNullable<NonNullable<Parameters<typeof sveltekit>[0]>['csp']>['directives']
>;

// CSP do build (T5.9.4 e T5.9.5). Sem diretiva de inline liberada: scripts e estilos do kit entram por hash.
// O anunciador de rotas do kit (root.svelte) tem um style="" estático; o kit não gera hash para
// atributo de estilo, então o hash do atributo entra em style-src-attr com 'unsafe-hashes'.
const ROOT_SVELTE = 'node_modules/@sveltejs/kit/src/runtime/components/root.svelte';

export function estiloDoAnunciador(codigo: string): string {
	const achado = codigo.match(/id="svelte-announcer"[\s\S]*?style="([^"]*)"/);
	if (!achado) throw new Error('style do anunciador do kit não encontrado em root.svelte');
	return achado[1];
}

export function hashDeAtributo(valor: string): `sha256-${string}` {
	return `sha256-${createHash('sha256').update(valor, 'utf8').digest('base64')}`;
}

export function diretivasCsp(codigoRootSvelte: string): DiretivasKit {
	return {
		'default-src': ['self'],
		'script-src': ['self'],
		'style-src': ['self'],
		'style-src-attr': ['unsafe-hashes', hashDeAtributo(estiloDoAnunciador(codigoRootSvelte))],
		// Mapa (T5.9.7): tiles e imagens do MapLibre são blob:, e o worker do MapLibre sobe de blob: ou do próprio site.
		// A meta do build não conhece a origem do satélite (vem do ambiente). Browsers aplicam a meta e o cabeçalho do axum
		// juntos (interseção): o cabeçalho fecha em 'self' e só abre a origem configurada; aqui https: só alarga o que o cabeçalho restringe.
		'img-src': ['self', 'data:', 'blob:', 'https:'],
		'connect-src': ['self', 'https:'],
		'worker-src': ['self', 'blob:'],
		'object-src': ['none'],
		'base-uri': ['self']
	};
}

export function diretivasDoBuild() {
	return diretivasCsp(readFileSync(ROOT_SVELTE, 'utf8'));
}
