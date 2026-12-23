import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { RespostaLogin, TokenCsrf } from './contrato';

// Quem garante que este arquivo bate com o Rust é `crates/web/tests/contrato_ts.rs` (drift). Aqui fica a
// conferência do formato gerado e do tipo em uso.
const fonte = readFileSync(new URL('./contrato.ts', import.meta.url), 'utf8');

describe('contrato ts-rs do login (T5.9.3)', () => {
	it('gerado com os campos e tipos do Rust', () => {
		expect(fonte).toContain('export type RespostaLogin = { autenticado: boolean, destino: string, };');
		expect(fonte).toContain('export type TokenCsrf = { csrf_token: string, };');
	});

	it('o tipo em uso aceita o formato da resposta', () => {
		const login: RespostaLogin = { autenticado: true, destino: '/painel' };
		const token: TokenCsrf = { csrf_token: 'abc' };
		expect(login.autenticado).toBe(true);
		expect(token.csrf_token).toBe('abc');
	});

	it('campo que o Rust não tem não aparece no TypeScript (caso infeliz)', () => {
		expect(fonte).not.toContain('senha');
	});
});
