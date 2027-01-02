import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// Colisão entre páginas do SvelteKit e rotas do axum (spec 022, Fase 7). Uma página que casa com uma rota do servidor
// nunca aparece no acesso direto ou na recarga: o axum responde antes do build estático (fallback).

type RotaDoServidor = { caminho: string; metodos: string };
type Colisao = { pagina: string; servidor: string; metodos: string };

// `{x}` do axum e `[x]` do SvelteKit são parâmetros; o resto do segmento é literal.
function ehParametro(segmento: string): boolean {
	return /^\{.+\}$/.test(segmento) || /^\[.+\]$/.test(segmento);
}

function segmentos(caminho: string): string[] {
	return caminho.split('/').filter((segmento) => segmento !== '');
}

// Mesma forma: mesmo número de segmentos e, em cada posição, literal igual ou parâmetro de um dos lados.
function casa(pagina: string[], rota: string[]): boolean {
	if (pagina.length !== rota.length) return false;
	return pagina.every(
		(segmento, i) => ehParametro(segmento) || ehParametro(rota[i]) || segmento === rota[i]
	);
}

// Caminhos das páginas (`+page.svelte`) sob a raiz, na forma do SvelteKit. Grupos `(nome)` não entram no caminho.
function caminhosDasPaginas(raiz: string, relativo: string[] = []): string[] {
	const achados: string[] = [];
	for (const nome of readdirSync(join(raiz, ...relativo))) {
		const dentro = [...relativo, nome];
		if (statSync(join(raiz, ...dentro)).isDirectory()) {
			achados.push(...caminhosDasPaginas(raiz, dentro));
		} else if (nome === '+page.svelte') {
			const visiveis = relativo.filter((s) => !(s.startsWith('(') && s.endsWith(')')));
			achados.push('/' + visiveis.join('/'));
		}
	}
	return achados;
}

// Páginas que casam com rota do servidor. Exceções são caminhos exatos já servidos de propósito pelo Rust.
function colisoes(
	paginas: string[],
	rotas: RotaDoServidor[],
	excecoes: readonly string[]
): Colisao[] {
	const achados: Colisao[] = [];
	for (const pagina of paginas) {
		if (excecoes.includes(pagina)) continue;
		for (const rota of rotas) {
			if (casa(segmentos(pagina), segmentos(rota.caminho))) {
				achados.push({ pagina, servidor: rota.caminho, metodos: rota.metodos });
			}
		}
	}
	return achados;
}

// Exceção que não corresponde a nenhuma página real: lista velha, que precisa sair.
function excecoesSemPagina(paginas: string[], excecoes: readonly string[]): string[] {
	return excecoes.filter((excecao) => !paginas.includes(excecao));
}


// Origem: `.route(...)` do roteador principal em crates/web/src/lib.rs (repo phati-dev-j, linhas 623 a 718, lido em 2026-12-28).
// As rotas de cartório, matrícula, versão e vigência (POST) vêm de phati-dev-j (linhas 659 a 672).
// A rota de pendências de camadas (API), a tela SPA e o link entram na junção com o backend de phati-dev-m (spec 023).
// As páginas SPA de território (GET) foram acrescentadas na junção (spec 022, Fase 7).
// Lista literal de propósito: se o servidor ganhar rota, entra aqui no mesmo commit.
const ROTAS_DO_SERVIDOR: RotaDoServidor[] = [
	{ caminho: '/', metodos: 'GET' },
	{ caminho: '/saude', metodos: 'GET' },
	{ caminho: '/entrar', metodos: 'GET,POST' },
	{ caminho: '/esqueci-senha', metodos: 'GET,POST' },
	{ caminho: '/redefinir-senha', metodos: 'GET' },
	{ caminho: '/redefinir-senha/confirmar', metodos: 'POST' },
	{ caminho: '/painel', metodos: 'GET' },
	{ caminho: '/sair', metodos: 'POST' },
	{ caminho: '/empresas', metodos: 'POST' },
	{ caminho: '/empresa/{empresa_id}/renomear', metodos: 'POST' },
	{ caminho: '/empresa/{empresa_id}/fazendas', metodos: 'POST' },
	{ caminho: '/fazenda/{fazenda_id}/renomear', metodos: 'POST' },
	{ caminho: '/fazenda/{fazenda_id}/sub-areas', metodos: 'POST' },
	{ caminho: '/sub-area/{sub_area_id}/renomear', metodos: 'POST' },
	{ caminho: '/empresa/{empresa_id}/arquivar', metodos: 'GET,POST' },
	{ caminho: '/empresa/{empresa_id}/desarquivar', metodos: 'GET,POST' },
	{ caminho: '/empresa/{empresa_id}/arquivar/dados', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/desarquivar/dados', metodos: 'GET' },
	{ caminho: '/fazenda/{fazenda_id}/arquivar', metodos: 'POST' },
	{ caminho: '/fazenda/{fazenda_id}/desarquivar', metodos: 'POST' },
	{ caminho: '/fazenda/{fazenda_id}/arquivar/dados', metodos: 'GET' },
	{ caminho: '/fazenda/{fazenda_id}/desarquivar/dados', metodos: 'GET' },
	{ caminho: '/sub-area/{sub_area_id}/arquivar', metodos: 'POST' },
	{ caminho: '/sub-area/{sub_area_id}/desarquivar', metodos: 'POST' },
	{ caminho: '/sub-area/{sub_area_id}/arquivar/dados', metodos: 'GET' },
	{ caminho: '/sub-area/{sub_area_id}/desarquivar/dados', metodos: 'GET' },
	{ caminho: '/arquivadas', metodos: 'GET' },
	{ caminho: '/arquivadas/dados', metodos: 'GET' },
	{ caminho: '/convites', metodos: 'GET,POST' },
	{ caminho: '/convites/{convite_id}/aceitar', metodos: 'POST' },
	{ caminho: '/convites/{convite_id}/recusar', metodos: 'POST' },
	{ caminho: '/convites-enviados', metodos: 'GET' },
	{ caminho: '/convites-enviados/{convite_id}', metodos: 'DELETE' },
	{ caminho: '/convites-enviados/{convite_id}/reenviar', metodos: 'POST' },
	{ caminho: '/fazendas', metodos: 'GET' },
	{ caminho: '/escopo', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}/dados', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/area/{area_id}', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/catalogo', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/arvore', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/camadas.geojson', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/raster/{raster_id}/tile/{z}/{x}/{y}', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/busca', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/busca', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/coordenada', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/cartorios', metodos: 'GET,POST' },
	{ caminho: '/fazenda/{fazenda_id}/matriculas', metodos: 'POST' },
	{ caminho: '/matricula/{matricula_id}/pode-aprovar', metodos: 'GET' },
	{ caminho: '/matricula/{matricula_id}/versoes', metodos: 'POST' },
	{ caminho: '/matricula/{matricula_id}/vigencia', metodos: 'POST' },
	{ caminho: '/lista-fazendas', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/editar', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/nova-fazenda', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/novo-cartorio', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/renomear', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/nova-sub-area', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/lancar-matricula', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}/renomear', metodos: 'GET' },
	{ caminho: '/matricula/{matricula_id}/ajustar', metodos: 'GET' },
	{ caminho: '/matricula/{matricula_id}/tornar-vigente', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/pendencias-camadas', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/camadas-pendentes', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/arquivar', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/desarquivar', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}/arquivar', metodos: 'GET' },
	{ caminho: '/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}/desarquivar', metodos: 'GET' }
];

// Páginas que o Rust serve de propósito (a casca do build, com acesso conferido no servidor), iguais em origin/dev.
const EXCECOES_DE_PROPOSITO = [
	'/entrar',
	'/esqueci-senha',
	'/redefinir-senha',
	'/empresa/[empresa]/fazenda/[fazenda]',
	'/empresa/[empresa]/fazenda/[fazenda]/sub-area/[sub_area]',
	'/lista-fazendas',
	'/empresa/[empresa]/editar',
	'/empresa/[empresa]/nova-fazenda',
	'/empresa/[empresa]/novo-cartorio',
	'/empresa/[empresa]/fazenda/[fazenda]/renomear',
	'/empresa/[empresa]/fazenda/[fazenda]/nova-sub-area',
	'/empresa/[empresa]/fazenda/[fazenda]/lancar-matricula',
	'/empresa/[empresa]/fazenda/[fazenda]/sub-area/[sub_area]/renomear',
	'/matricula/[matricula]/ajustar',
	'/matricula/[matricula]/tornar-vigente',
	'/empresa/[empresa]/fazenda/[fazenda]/camadas-pendentes',
	'/arquivadas',
	'/empresa/[empresa]/arquivar',
	'/empresa/[empresa]/desarquivar',
	'/empresa/[empresa]/fazenda/[fazenda]/arquivar',
	'/empresa/[empresa]/fazenda/[fazenda]/desarquivar',
	'/empresa/[empresa]/fazenda/[fazenda]/sub-area/[sub_area]/arquivar',
	'/empresa/[empresa]/fazenda/[fazenda]/sub-area/[sub_area]/desarquivar'
];

const RAIZ_DAS_ROTAS = fileURLToPath(new URL('../../routes', import.meta.url));

describe('colisão entre páginas do SvelteKit e rotas do axum', () => {
	it('página sem rota no servidor não colide', () => {
		expect(colisoes(['/empresas/nova'], ROTAS_DO_SERVIDOR, [])).toEqual([]);
	});

	it('caminho antigo da nova fazenda colide com a rota de fazenda (GET)', () => {
		expect(colisoes(['/empresa/[empresa]/fazenda/nova'], ROTAS_DO_SERVIDOR, [])).toEqual([
			{
				pagina: '/empresa/[empresa]/fazenda/nova',
				servidor: '/empresa/{empresa_id}/fazenda/{fazenda_id}',
				metodos: 'GET'
			}
		]);
	});

	it('caminho antigo da nova sub-área colide com a rota de sub-área (GET)', () => {
		expect(
			colisoes(['/empresa/[empresa]/fazenda/[fazenda]/sub-area/nova'], ROTAS_DO_SERVIDOR, [])
		).toEqual([
			{
				pagina: '/empresa/[empresa]/fazenda/[fazenda]/sub-area/nova',
				servidor: '/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}',
				metodos: 'GET'
			}
		]);
	});

	it('renomear da empresa colide com rota só de POST (o GET devolve 405)', () => {
		expect(colisoes(['/empresa/[empresa]/renomear'], ROTAS_DO_SERVIDOR, [])).toEqual([
			{ pagina: '/empresa/[empresa]/renomear', servidor: '/empresa/{empresa_id}/renomear', metodos: 'POST' }
		]);
	});

	it('exceção explícita não aparece como colisão', () => {
		expect(colisoes(['/entrar'], ROTAS_DO_SERVIDOR, ['/entrar'])).toEqual([]);
	});

	it('número de segmentos diferente não casa', () => {
		expect(casa(segmentos('/a/[b]'), segmentos('/a/{b}/c'))).toBe(false);
	});

	it('parâmetro de um lado casa com literal do outro', () => {
		expect(casa(segmentos('/empresa/[e]/x'), segmentos('/empresa/{e}/x'))).toBe(true);
		expect(casa(segmentos('/empresa/[e]/x'), segmentos('/empresa/{e}/y'))).toBe(false);
	});

	it('exceção que já não tem página é reportada como velha', () => {
		expect(excecoesSemPagina(['/entrar'], ['/entrar', '/sumiu'])).toEqual(['/sumiu']);
	});
});

describe('páginas reais de web/src/routes', () => {
	const paginas = caminhosDasPaginas(RAIZ_DAS_ROTAS);

	it('lê as páginas do disco (guarda contra varredura vazia)', () => {
		expect(paginas).toContain('/empresa/[empresa]/editar');
		expect(paginas).toContain('/empresa/[empresa]/nova-fazenda');
		expect(paginas).toContain('/empresa/[empresa]/fazenda/[fazenda]/nova-sub-area');
	});

	it('nenhuma página colide com rota do servidor fora das exceções de propósito', () => {
		expect(colisoes(paginas, ROTAS_DO_SERVIDOR, EXCECOES_DE_PROPOSITO)).toEqual([]);
	});

	it('nenhuma exceção ficou sem página correspondente', () => {
		expect(excecoesSemPagina(paginas, EXCECOES_DE_PROPOSITO)).toEqual([]);
	});
});
