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
		expect(body).toContain('<label for="cpf">CPF</label>');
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
