import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

vi.mock('$app/state', () => ({
	page: { get url() { return new URL('https://local.invalido/arquivadas'); } }
}));

describe('seção Arquivadas (spec 022 T3.3)', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

	it('antes dos dados mostra carregamento, sem tabela nem item inventado', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Carregando arquivadas');
		expect(body).not.toContain('<table');
		expect(body).not.toContain('Desarquivar</a>');
	});

	it('usa o molde da tabela de arquivadas, vazio do Django e paginação no servidor', () => {
		expect(fonte).toContain('ag-tabela ag-tabela-arquivadas');
		expect(fonte).toContain('<th scope="col">Nome</th>');
		expect(fonte).toContain('<th scope="col">Tipo</th>');
		expect(fonte).toContain('TEXTOS_ARQUIVAMENTO.nadaArquivado');
		expect(fonte).toContain('paginaDaUrl');
		expect(fonte).toContain('buscarArquivadas');
	});

	it('o Desarquivar só sai quando o servidor manda podeDesarquivar', () => {
		expect(fonte).toMatch(/\{#if item\.podeDesarquivar\}[\s\S]*?Desarquivar<\/a>/);
	});

	it('o link para a fazenda é página do mapa e força recarga; o de desarquivar é tela nova e não força', () => {
		expect(fonte).toMatch(/href=\{`\/empresa\/\$\{item\.empresaId\}\/fazenda\/\$\{item\.fazendaId\}`\} data-sveltekit-reload/);
		const desarquivar = fonte.match(/<a[^>]*href=\{`[^`]*desarquivar[^>]*>/g) ?? [];
		expect(desarquivar.length).toBeGreaterThan(0);
		for (const abertura of desarquivar) expect(abertura).not.toContain('data-sveltekit-reload');
	});

	it('não tem HTML cru e é só do navegador', () => {
		expect(fonte).not.toContain('{@html');
		expect(rota.ssr).toBe(false);
		expect(rota.prerender).toBe(false);
		expect(rota.trailingSlash).toBe('never');
	});
});
