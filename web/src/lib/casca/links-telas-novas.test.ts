import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Links para as telas novas da spec 022. As páginas SPA são servidas pelo axum (GET) e a navegação é do cliente, então o
// link nunca pode forçar recarga (data-sveltekit-reload). Conferência pela fonte, como em Casca.test.ts.
const ROTAS = '../../routes';
const arquivo = (caminho: string) => readFileSync(new URL(`${ROTAS}/${caminho}`, import.meta.url), 'utf8');

const TORNAR_VIGENTE = 'matricula/[matricula]/tornar-vigente/+page.svelte';
const AJUSTAR = 'matricula/[matricula]/ajustar/+page.svelte';
const LANCAR_MATRICULA = 'empresa/[empresa]/fazenda/[fazenda]/lancar-matricula/+page.svelte';
const SUB_AREA = 'empresa/[empresa]/fazenda/[fazenda]/sub-area/[sub_area]/+page.svelte';
const LISTA = 'lista-fazendas/+page.svelte';
const TODAS = [TORNAR_VIGENTE, AJUSTAR, LANCAR_MATRICULA, SUB_AREA, LISTA];

// Segmentos de rota das telas novas: nenhum link para elas pode ter data-sveltekit-reload.
const SEGMENTOS_TELAS_NOVAS = [
	'/tornar-vigente',
	'/ajustar',
	'/renomear',
	'/lancar-matricula',
	'/nova-sub-area',
	'/nova-fazenda',
	'/novo-cartorio',
	'/editar',
	'/camadas-pendentes',
	'/arquivar',
	'/desarquivar'
];

// Abertura de cada <a ...> do arquivo. Sem isso, o teste passaria em branco.
function aberturasDeLink(fonte: string): string[] {
	return fonte.match(/<a\b[^>]*>/g) ?? [];
}

describe('links das telas novas: sem recarga forçada (data-sveltekit-reload)', () => {
	it('caminho feliz: a varredura acha links nas telas (não passa em branco)', () => {
		// A tela tornar-vigente é só formulário (sem <a>); a conta é do conjunto.
		const total = TODAS.reduce((soma, caminho) => soma + aberturasDeLink(arquivo(caminho)).length, 0);
		expect(total).toBeGreaterThan(0);
		expect(aberturasDeLink(arquivo(LANCAR_MATRICULA)).length).toBeGreaterThan(0);
		expect(aberturasDeLink(arquivo(SUB_AREA)).length).toBeGreaterThan(0);
	});

	it('infeliz: nenhum link para tela nova leva data-sveltekit-reload, em nenhuma tela', () => {
		for (const caminho of TODAS) {
			for (const abertura of aberturasDeLink(arquivo(caminho))) {
				const alvo = SEGMENTOS_TELAS_NOVAS.some((segmento) => abertura.includes(segmento));
				if (alvo) expect(abertura, caminho).not.toContain('data-sveltekit-reload');
			}
		}
	});

	it('caminho feliz: o "Tornar vigente" do ajuste e do lançamento existe e não recarrega', () => {
		expect(arquivo(AJUSTAR)).toMatch(/<a [^>]*href=\{`\/matricula\/\$\{matricula\}\/tornar-vigente\?versao=\$\{versaoId\}`\}>Tornar vigente<\/a>/);
		expect(arquivo(LANCAR_MATRICULA)).toMatch(/<a [^>]*href=\{`\/matricula\/\$\{lancada\.id\}\/tornar-vigente\?versao=\$\{lancada\.versaoId\}`\}>Tornar vigente<\/a>/);
	});

	it('caminho feliz: o sucesso do lançamento leva ao ajuste pelo id da matrícula lançada', () => {
		const fonte = arquivo(LANCAR_MATRICULA);
		expect(fonte).toMatch(/<a [^>]*href=\{`\/matricula\/\$\{lancada\.id\}\/ajustar`\}>Ajustar matrícula<\/a>/);
	});

	it('caminho feliz: a sub-área tem "Renomear" para a rota de renomear, só depois de carregar (sem recarga)', () => {
		const fonte = arquivo(SUB_AREA);
		expect(fonte).toMatch(/<a [^>]*href=\{urlRenomear\}>Renomear<\/a>/);
		expect(fonte).toMatch(/const urlRenomear = \$derived\(ids \? `\/empresa\/\$\{ids\.empresa\}\/fazenda\/\$\{ids\.fazenda\}\/sub-area\/\$\{ids\.subArea\}\/renomear` : '\/'\)/);
		// Dentro do ramo de dados (depois da trilha da tela pronta): antes do carregamento não aparece o botão.
		expect(fonte.indexOf('Renomear</a>')).toBeGreaterThan(fonte.indexOf('<nav aria-label="Você está em"'));
	});

	it('infeliz: a lista de fazendas não força recarga em nenhum link de tela nova', () => {
		for (const abertura of aberturasDeLink(arquivo(LISTA))) {
			if (SEGMENTOS_TELAS_NOVAS.some((segmento) => abertura.includes(segmento))) {
				expect(abertura).not.toContain('data-sveltekit-reload');
			}
		}
	});
});
