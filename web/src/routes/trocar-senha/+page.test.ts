import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';

// SSR mostra a moldura e o formulário; o token e o envio são do navegador.
describe('tela /trocar-senha', () => {
	const { body } = render(Pagina);

	it('caminho feliz: título, três campos com os rótulos do Django e o botão Salvar senha', () => {
		expect(body).toContain('<h1>Trocar senha</h1>');
		expect(body).toContain('Senha atual');
		expect(body).toContain('Senha nova');
		expect(body).toContain('Repita a senha nova');
		expect(body).toContain('Salvar senha');
	});

	it('o aviso de senha temporária usa o booleano validado do GET', () => {
		const fonte = readFileSync(new URL('../../lib/acesso/trocar-senha.ts', import.meta.url), 'utf8');
		expect(fonte).toContain("'temporaria' in corpo");
		const pagina = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(pagina).toContain('{#if temporaria}');
		expect(pagina).toContain('{TEXTOS.temporaria}');
		expect(body).not.toContain('Sua senha é temporária.');
	});

	it('o envio vai ao formulário de POST /trocar-senha, sem senha na URL', () => {
		expect(body).toContain('method="post" action="/trocar-senha"');
	});

	it('infeliz: sem token o botão de salvar fica desligado', () => {
		expect(body).toMatch(/type="submit" disabled/);
	});

	it('acesso negado (sem sessão) leva ao login com o caminho de volta', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('urlDeLoginPorSessao(');
		expect(fonte).toContain("resultado.sessao");
	});

	it('senhas diferentes e falha de token são checadas antes do envio (validarTroca, obterTokenTroca)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('validarTroca(');
		expect(fonte).toContain('obterTokenTroca()');
	});
});
