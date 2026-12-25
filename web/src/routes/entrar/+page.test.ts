import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';

// SSR só mostra a estrutura: a chamada ao axum e o redirecionamento rodam no navegador (Playwright, navegador/rust-acesso-svelte.spec.js).
describe('tela de entrar do SvelteKit (T5.9.6, paridade P1)', () => {
	const { body } = render(Pagina);

	it('mostra título, subtítulo e link "Esqueci a senha" iguais ao Django', () => {
		expect(body).toContain('<h1>Entrar</h1>');
		expect(body).toContain('Use seu CPF e a senha da sua conta AgriOn.');
		expect(body).toContain('href="/esqueci-senha"');
		expect(body).not.toContain('rel="external"');
		expect(body).toContain('Esqueci a senha');
	});

	it('associa os rótulos aos campos de CPF e senha (equivalente ao teste de marcação do SSR removido, T5.9.1)', () => {
		expect(body).toContain('<label class="ag-rotulo" for="cpf">CPF</label>');
		expect(body).toContain('<label class="ag-rotulo" for="senha">Senha</label>');
	});

	it('o formulário é POST: antes da hidratação, CPF e senha nunca vão na URL', () => {
		expect(body).toMatch(/<form method="post" action="\/entrar"/);
		expect(body).not.toMatch(/<form[^>]*method="get"/i);
	});

	it('tem CPF e senha com os autocompletes do formulário Django', () => {
		expect(body).toContain('id="cpf"');
		expect(body).toContain('autocomplete="username"');
		expect(body).toContain('id="senha"');
		expect(body).toContain('type="password"');
		expect(body).toContain('autocomplete="current-password"');
	});

	it('não tem campo de token nem de regra: o token vem por JSON e a checagem é do servidor', () => {
		expect(body).not.toContain('csrf');
		expect(body).not.toContain('name="destino"');
	});

	it('não renderiza erro antes do primeiro envio (caso feliz do estado inicial)', () => {
		expect(body).not.toContain('role="alert"');
	});

	it('botão começa desligado até o token CSRF chegar (caso infeliz: envio antes do token)', () => {
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Entrar<\/button>/);
	});
});
