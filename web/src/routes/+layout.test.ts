import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as layout from './+layout';

// Saída estática (T5.9.2 e T5.9.6): prerender liga o build; trailingSlash 'always' faz cada rota virar pasta com index.html,
// que o axum serve por estatico.rs. Mudar um dos dois sem o axum acompanhar quebra o servidor.
describe('layout raiz do build estático', () => {
	it('liga o prerender', () => {
		expect(layout.prerender).toBe(true);
	});

	it('gera cada rota como pasta com index.html', () => {
		expect(layout.trailingSlash).toBe('always');
	});
});

// Visual da 012 em todas as telas (spec 012, R1 a R3): o layout raiz carrega tokens, base, componentes, casca, mapa, kit, fontes e ajustes.
// Cada caminho é conferido no disco: um caminho errado quebra o build, e este teste pega antes.
describe('layout raiz carrega o visual da 012 do build do Django (spec 012, R1 e R2)', () => {
	const fonte = readFileSync(new URL('./+layout.svelte', import.meta.url), 'utf8');
	const caminhos = [...fonte.matchAll(/import '([^']+\.css)';/g)].map((achado) => achado[1]);

	it('caminho feliz: importa os treze arquivos de CSS, cada um existente no repositório', () => {
		expect(caminhos).toHaveLength(13);
		for (const caminho of caminhos) {
			expect(existsSync(fileURLToPath(new URL(caminho, import.meta.url)))).toBe(true);
		}
	});

	it('caminho infeliz: a ordem começa pelos tokens e termina nos ajustes próprios (mutação: trocar a ordem muda a cascata)', () => {
		expect(caminhos[0]).toMatch(/tokens\/colors\.css$/);
		expect(caminhos[caminhos.length - 1]).toMatch(/agrion-proprio\.css$/);
	});
});
