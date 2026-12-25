import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Publica from './Publica.svelte';

// Molde das telas públicas (spec 012, R18): o formulário fica no quadro do Django e o painel de marca fica ao lado.
describe('molde das telas públicas (spec 012, R18)', () => {
	const conteudo = createRawSnippet(() => ({ render: () => '<p>CONTEUDO-PUBLICO</p>' }));
	const { body } = render(Publica, { props: { children: conteudo } });

	it('caminho feliz: monta o molde ag-publica e põe o conteúdo dentro da caixa', () => {
		expect(body).toContain('class="ag-publica"');
		expect(body).toMatch(/<main class="ag-publica-caixa">\s*<p>CONTEUDO-PUBLICO<\/p>/);
		expect(body).toContain('© AgriOn');
		expect(body).toContain('Gestão e inteligência territorial para o agro.');
	});

	it('caminho infeliz: o painel de marca fica escondido de leitor de tela (aria-hidden) e a logo não tem texto alternativo', () => {
		expect(body).toMatch(/<aside class="ag-publica-marca" aria-hidden="true">/);
		expect(body).toMatch(/<img class="ag-publica-marca-topo"[^>]*alt=""/);
	});

	// Os caminhos saem do próprio Publica.svelte (imports `?url`), não de uma lista copiada: cada um tem de existir no repositório.
	it('as logos importadas por Publica.svelte existem no repositório (mutação: caminho errado falha aqui)', () => {
		const fonte = readFileSync(new URL('./Publica.svelte', import.meta.url), 'utf8');
		const caminhos = [...fonte.matchAll(/from '([^']+\?url)'/g)].map((casado) => casado[1]);
		expect(caminhos.length).toBeGreaterThanOrEqual(2);
		for (const relativo of caminhos) {
			const absoluto = fileURLToPath(new URL(relativo.replace(/\?url$/, ''), new URL('./Publica.svelte', import.meta.url)));
			expect(existsSync(absoluto), `caminho inexistente: ${relativo}`).toBe(true);
		}
	});

});
