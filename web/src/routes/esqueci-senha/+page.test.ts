import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';

// SSR só mostra a estrutura: o token e o envio rodam no navegador (Playwright, navegador/rust-front.spec.js).
describe('tela de esqueci a senha do SvelteKit (T6.1, paridade P1)', () => {
	const { body } = render(Pagina);

	it('mostra título e botão iguais ao Django, e um link de volta ao login', () => {
		expect(body).toContain('<h1>Esqueci a senha</h1>');
		expect(body).toContain('Enviar link');
		expect(body).toContain('href="/entrar"');
		expect(body).toContain('Voltar ao login');
	});

	it('o CPF tem rótulo associado e autocomplete de usuário, como no login', () => {
		expect(body).toContain('<label class="ag-rotulo" for="cpf">CPF</label>');
		expect(body).toContain('id="cpf"');
		expect(body).toContain('autocomplete="username"');
	});

	it('o formulário é POST para /esqueci-senha: o CPF nunca vai na URL', () => {
		expect(body).toMatch(/<form method="post" action="\/esqueci-senha"/);
		expect(body).not.toMatch(/<form[^>]*method="get"/i);
	});

	it('o botão começa desligado até o token CSRF chegar (caso infeliz: envio antes do token)', () => {
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Enviar link<\/button>/);
	});

	it('não mostra o aviso neutro nem erro antes de enviar', () => {
		expect(body).not.toContain('enviamos um link');
		expect(body).not.toContain('role="alert"');
	});
});

// Achado da PR 211: um envio com erro depois de "enviado" não pode deixar o aviso de sucesso (o envio zera o aviso antes).
describe('esqueci a senha: aviso de sucesso não sobrevive a um envio novo', () => {
	it('enviar zera "enviado" antes de pedir o link (mutação: sem enviado = false falha aqui)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		const trecho = fonte.slice(fonte.indexOf('async function enviar'), fonte.indexOf('await pedirLink'));
		expect(trecho).toContain('enviado = false;');
	});
});

// Paridade com o Django (esqueci_senha.html:3 e :9): o aviso neutro é tipo info, e o link de volta usa ag-publica-links.
describe('esqueci a senha: classes e tipo do aviso iguais ao Django', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

	it('caso feliz: o link "Voltar ao login" fica em ag-publica-links, como no Django', () => {
		expect(fonte).toContain('<p class="ag-publica-links"><a href="/entrar">{TEXTOS.voltar}</a></p>');
		expect(fonte).not.toContain('ag-publica-esqueci"><a href="/entrar"');
	});

	it('caso feliz: o aviso de envio é tipo info (não sucesso), como o Django', () => {
		expect(fonte).toMatch(/data-tipo="info" role="status"[^>]*>[\s\S]*\{TEXTOS\.aviso\}/);
		expect(fonte).not.toMatch(/data-tipo="sucesso"[^>]*>[\s\S]*\{TEXTOS\.aviso\}/);
	});
});
