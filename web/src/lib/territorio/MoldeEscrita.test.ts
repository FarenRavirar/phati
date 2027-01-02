import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Escrita from './MoldeEscrita.svelte';

const campo = createRawSnippet(() => ({ render: () => '<span>campo</span>' }));

function montar(props: { pronto: boolean; enviando: boolean; erro: string }) {
	return render(Escrita, {
		props: {
			titulo: 'Renomear fazenda',
			rotuloEnvio: 'Salvar',
			cancelarHref: '/',
			aoEnviar: () => {},
			children: campo,
			...props
		}
	}).body;
}

describe('molde de escrita do território', () => {
	it('sem nome carregado ou token, o botão de envio fica desligado', () => {
		expect(montar({ pronto: false, enviando: false, erro: '' })).toMatch(/<button[^>]*disabled[^>]*>Salvar</);
	});

	it('pronto e sem envio em curso, o botão fica ligado', () => {
		expect(montar({ pronto: true, enviando: false, erro: '' })).not.toMatch(/<button[^>]*disabled[^>]*>Salvar</);
	});

	it('enquanto envia, o botão fica desligado (envio duplicado bloqueado)', () => {
		expect(montar({ pronto: true, enviando: true, erro: '' })).toMatch(/<button[^>]*disabled[^>]*>Salvar</);
	});

	it('erro aparece com role alert; texto hostil sai escapado, sem HTML cru', () => {
		const corpo = montar({ pronto: true, enviando: false, erro: '<img src=x onerror=alert(1)>' });
		expect(corpo).toContain('role="alert"');
		expect(corpo).toContain('&lt;img');
		expect(corpo).not.toContain('<img src=x');
	});

	it('sem erro, não há aviso de alerta', () => {
		expect(montar({ pronto: true, enviando: false, erro: '' })).not.toContain('role="alert"');
	});

	it('o campo de conteúdo entra no formulário e o cancelar leva ao href dado', () => {
		const corpo = montar({ pronto: true, enviando: false, erro: '' });
		expect(corpo).toContain('<span>campo</span>');
		expect(corpo).toContain('href="/"');
	});

	it('o cancelar força recarga completa (data-sveltekit-reload): a CSP do satélite vem do documento', () => {
		const corpo = montar({ pronto: true, enviando: false, erro: '' });
		expect(corpo).toMatch(/<a[^>]*href="\/"[^>]*data-sveltekit-reload[^>]*>Cancelar<\/a>/);
	});
});
