import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { diretivasCsp, estiloDoAnunciador, hashDeAtributo } from '../csp.config';

const ESTILO =
	'position: absolute; left: 0; top: 0; clip: rect(0 0 0 0); clip-path: inset(50%); overflow: hidden; white-space: nowrap; width: 1px; height: 1px';
const TRECHO_ROOT = `<div\n\t\tid="svelte-announcer"\n\t\taria-live="assertive"\n\t\tstyle="${ESTILO}"\n\t>`;

describe('CSP do build (T5.9.4 e T5.9.5)', () => {
	it('extrai o style do anunciador e gera o hash sha256 do atributo', () => {
		expect(estiloDoAnunciador(TRECHO_ROOT)).toBe(ESTILO);
		const esperado = createHash('sha256').update(ESTILO, 'utf8').digest('base64');
		expect(hashDeAtributo(ESTILO)).toBe(`sha256-${esperado}`);
	});

	it('style-src-attr leva o hash do anunciador com unsafe-hashes e nenhuma diretiva inline', () => {
		const d = diretivasCsp(TRECHO_ROOT);
		expect(d['style-src-attr']).toEqual(['unsafe-hashes', hashDeAtributo(ESTILO)]);
		// Mesma regra de csp.config.test.ts: o literal da diretiva proibida fica montado em partes.
		expect(JSON.stringify(d)).not.toContain('unsafe' + '-inline');
	});

	it('root.svelte sem o anunciador reprova (caso infeliz)', () => {
		expect(() => estiloDoAnunciador('<div id="outro" style="color: red"></div>')).toThrow(
			/style do anunciador/
		);
	});

	it('mudança de uma letra no estilo muda o hash (caso de mutação)', () => {
		const alterado = ESTILO.replace('width: 1px', 'width: 2px');
		expect(hashDeAtributo(alterado)).not.toBe(hashDeAtributo(ESTILO));
	});

	it('mapa libera img-src, connect-src e worker-src por esquema, sem origem fixa', () => {
		const d = diretivasCsp(TRECHO_ROOT);
		expect(d['img-src']).toEqual(['self', 'data:', 'blob:', 'https:']);
		expect(d['connect-src']).toEqual(['self', 'https:']);
		expect(d['worker-src']).toEqual(['self', 'blob:']);
		// Nenhuma origem fixa (Google ou outra): só o esquema https:, que o cabeçalho do axum restringe.
		expect(JSON.stringify(d)).not.toMatch(/tile\.googleapis|http:\/\//);
	});
});

// Casca do build (web/src/app.html): o kit injeta a meta de CSP e o conteúdo nos marcadores; a casca não traz script nem style inline.
const APP_HTML = readFileSync(new URL('../src/app.html', import.meta.url), 'utf8');
const semInlineNaCasca = (html: string) =>
	!/<script(?![^>]*\ssrc=)/i.test(html) && !/<style[\s>]/i.test(html) && !/\sstyle=/i.test(html);

describe('casca app.html (T5.9.4)', () => {
	it('tem os marcadores do kit e nenhum script ou style inline', () => {
		expect(APP_HTML).toContain('%sveltekit.head%');
		expect(APP_HTML).toContain('%sveltekit.body%');
		expect(semInlineNaCasca(APP_HTML)).toBe(true);
	});

	it('caso infeliz: script inline ou style na casca reprova', () => {
		expect(semInlineNaCasca(APP_HTML.replace('</head>', '<script>alert(1)</script></head>'))).toBe(false);
		expect(semInlineNaCasca(APP_HTML.replace('<body', '<body style="color: red"'))).toBe(false);
		expect(semInlineNaCasca(APP_HTML.replace('</head>', '<style>body{color:red}</style></head>'))).toBe(false);
	});
});
