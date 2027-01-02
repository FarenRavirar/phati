import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Links das telas de cadastro a partir da lista (spec 022). Sem data-sveltekit-reload: as páginas SPA são servidas pelo
// axum (GET) e a navegação do cliente as alcança sem recarga. A conferência é pela fonte, como na casca (Casca.test.ts).
const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
const acoes = readFileSync(new URL('../../lib/fazendas/acoes.ts', import.meta.url), 'utf8');

describe('lista de fazendas: links para as telas de cadastro', () => {
	it('caminho feliz: cada tela de cadastro tem link na lista (empresa e fazenda)', () => {
		expect(acoes).toContain('`/empresa/${empresa.id}/nova-fazenda`');
		expect(acoes).toContain('`/empresa/${empresa.id}/editar`');
		expect(acoes).toContain('`/empresa/${empresa.id}/novo-cartorio`');
		expect(acoes).toContain('`/empresa/${empresaId}/fazenda/${fazendaId}/renomear`');
		expect(acoes).toContain('`/empresa/${empresaId}/fazenda/${fazendaId}/nova-sub-area`');
		expect(acoes).toContain('`/empresa/${empresaId}/fazenda/${fazendaId}/lancar-matricula`');
		expect(acoes).toContain('`/empresa/${empresaId}/fazenda/${fazendaId}/camadas-pendentes`');
		expect(acoes).toContain('`/empresa/${empresa.id}/arquivar`');
		expect(acoes).toContain('`/empresa/${empresaId}/fazenda/${fazendaId}/arquivar`');
	});

	it('infeliz: nenhum link de cadastro força recarga', () => {
		const trechos = fonte.split('<a ').filter((trecho) => trecho.includes('href={acao.href}'));
		expect(fonte).toContain('<a href={acao.href}>{acao.rotulo}</a>');
		expect(acoes).not.toContain('data-sveltekit-reload');
		for (const trecho of trechos) {
			expect(trecho.split('>')[0]).not.toContain('data-sveltekit-reload');
		}
	});

	it('infeliz: empresas e ações saem do /escopo, sem repetir a mesma empresa', () => {
		expect(fonte).toContain('{#each empresas as empresa (empresa.id)}');
		expect(fonte).toContain('acoesDaEmpresa(empresa)');
		expect(fonte).not.toContain('empresasDaPagina');
	});
});
