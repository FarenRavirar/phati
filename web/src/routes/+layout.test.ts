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
