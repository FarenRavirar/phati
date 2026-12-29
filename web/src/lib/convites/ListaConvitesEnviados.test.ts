import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import ListaConvitesEnviados from './ListaConvitesEnviados.svelte';

const enviado = (cargo_nome: string, vencido: boolean) => ({
	id: 9,
	cargo_nome,
	empresa_nome: 'Empresa Sintetica',
	criado_em: '2026-12-01T12:00:00Z',
	expira_em: '2026-12-08T12:00:00Z',
	vencido
});
const noop = () => {};

describe('ListaConvitesEnviados (Convites pendentes de Pessoas)', () => {
	it('caminho feliz: item com cargo · empresa, datas e botões com aria-label por cargo', () => {
		const { body } = render(ListaConvitesEnviados, { props: { itens: [enviado('Técnico', false)], ocupado: null, onacao: noop } });
		expect(body).toContain('Técnico · Empresa Sintetica');
		expect(body).toContain('Enviado em 01/12/2026 · vale até 08/12/2026');
		expect(body).toContain('aria-label="Reenviar o convite de Técnico"');
		expect(body).toContain('aria-label="Cancelar o convite de Técnico"');
	});

	it('com onde do contrato, a linha mostra cargo · onde (como o Django), não a empresa', () => {
		const item = { ...enviado('Técnico', false), onde: 'Fazenda A › Sub-área Norte' };
		const { body } = render(ListaConvitesEnviados, { props: { itens: [item], ocupado: null, onacao: noop } });
		expect(body).toContain('Técnico · Fazenda A › Sub-área Norte');
		expect(body).not.toContain('Empresa Sintetica');
	});

	it('convite vencido diz "venceu em"', () => {
		const { body } = render(ListaConvitesEnviados, { props: { itens: [enviado('Técnico', true)], ocupado: null, onacao: noop } });
		expect(body).toContain('venceu em 08/12/2026');
	});

	it('caminho infeliz: cargo com <script> sai escapado, nos textos e nos aria-label', () => {
		const { body } = render(ListaConvitesEnviados, { props: { itens: [enviado('<script>x</script>', false)], ocupado: null, onacao: noop } });
		expect(body).not.toContain('<script>');
		expect(body).toContain('&lt;script>x');
	});

	it('botões param enquanto um convite está em envio', () => {
		const { body } = render(ListaConvitesEnviados, { props: { itens: [enviado('Técnico', false)], ocupado: 9, onacao: noop } });
		expect(body).toMatch(/<button[^>]*disabled[^>]*>Reenviar<\/button>/);
	});
});
