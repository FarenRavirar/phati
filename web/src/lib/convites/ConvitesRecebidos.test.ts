import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import ConvitesRecebidos from './ConvitesRecebidos.svelte';

const convite = (empresa_nome: string) => ({ id: 7, empresa_nome, cargo_nome: 'Gerente', expira_em: '2027-01-15T02:30:00Z' });
const noop = () => {};

describe('ConvitesRecebidos (painel Convites para você)', () => {
	it('caminho feliz: mostra empresa, cargo, validade e os botões Recusar e Aceitar', () => {
		const { body } = render(ConvitesRecebidos, { props: { itens: [convite('Empresa Sintetica')], ocupado: null, onresponder: noop } });
		expect(body).toContain('Empresa Sintetica');
		expect(body).toContain('Cargo Gerente · vale até 14/01/2027');
		expect(body).toMatch(/<button[^>]*>Recusar<\/button>/);
		expect(body).toMatch(/<button[^>]*>Aceitar<\/button>/);
	});

	it('botões desabilitados enquanto um convite está em envio', () => {
		const { body } = render(ConvitesRecebidos, { props: { itens: [convite('Empresa Sintetica')], ocupado: 7, onresponder: noop } });
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Aceitar<\/button>/);
	});

	it('caminho infeliz: texto com <script> sai escapado, nunca como marcação', () => {
		const { body } = render(ConvitesRecebidos, { props: { itens: [convite('<script>alert(1)</script>')], ocupado: null, onresponder: noop } });
		expect(body).toContain('&lt;script>alert(1)');
		expect(body).not.toContain('<script>');
	});

	it('lista vazia não sai como item', () => {
		const { body } = render(ConvitesRecebidos, { props: { itens: [], ocupado: null, onresponder: noop } });
		expect(body).not.toContain('<li');
	});
});
