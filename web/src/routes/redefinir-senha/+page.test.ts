import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';

// SSR só mostra a estrutura: o segredo do fragmento, o token e o envio rodam no navegador (Playwright).
describe('tela de redefinição da senha no SvelteKit (T6.1, paridade com redefinir_senha.html)', () => {
	const { body } = render(Pagina);

	it('mostra título, campos e botão iguais ao Django', () => {
		expect(body).toContain('<h1>Escolher uma senha nova</h1>');
		expect(body).toContain('Senha nova');
		expect(body).toContain('Repita a senha');
		expect(body).toContain('Salvar senha');
	});

	it('os campos de senha são do tipo senha com autocomplete de senha nova', () => {
		expect(body).toMatch(/<input[^>]*id="senha_nova"[^>]*type="password"/);
		expect(body).toMatch(/<input[^>]*id="repeticao"[^>]*type="password"/);
		expect(body).toContain('autocomplete="new-password"');
	});

	it('o formulário é POST para /redefinir-senha/confirmar: o segredo e a senha nunca vão na URL', () => {
		expect(body).toMatch(/<form method="post" action="\/redefinir-senha\/confirmar"/);
		expect(body).not.toMatch(/<form[^>]*method="get"/i);
	});

	it('o botão começa desligado até o token CSRF chegar (caso infeliz: envio antes do token)', () => {
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Salvar senha<\/button>/);
	});

	it('não mostra aviso nem o segredo antes de a página montar', () => {
		expect(body).not.toContain('role="alert"');
		expect(body).not.toContain('segredo');
	});
});
