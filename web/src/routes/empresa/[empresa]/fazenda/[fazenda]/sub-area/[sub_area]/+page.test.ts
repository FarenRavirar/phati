import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estadoPagina = vi.hoisted(() => ({ params: { empresa: '10', fazenda: '20', sub_area: '101' } as Record<string, string> }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL('https://local.invalido/empresa/10/fazenda/20/sub-area/101');
		},
		get params() {
			return estadoPagina.params;
		}
	}
}));

// Só consulta (spec 012 "Sub-área"): nada de edição nesta página; "Mais ações" fica nas specs 021 e 022.
describe('página da sub-área (T6.1 sub-área, só consulta)', () => {
	it('antes dos dados, mostra o estado de carregamento e nenhum botão de ação', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Carregando sub-área');
		expect(body).not.toContain('Cadastrar dentro');
		expect(body).not.toContain('Renomear');
		expect(body).not.toContain('Arquivar');
		expect(body).not.toContain('Mais ações');
	});

	it('o código não tem escrita para a sub-área (sem fetch de POST/PUT/PATCH/DELETE)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toMatch(/method:\s*['"](POST|PUT|PATCH|DELETE)['"]/);
		expect(fonte).not.toContain('{@html');
	});
});

// Id fora da forma não tem sub-área: o load devolve 404 do kit, a mesma tela das rotas inexistentes (caminho infeliz).
describe('load da sub-área: ids da URL', () => {
	const sairDoLoad = (params: Partial<Record<string, string>>): { status?: number } | null => {
		try {
			rota.load({ params } as never);
		} catch (erro) {
			return erro as { status?: number };
		}
		return null;
	};

	it('ids inteiros positivos carregam sem erro', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: '20', sub_area: '101' })).toBeNull();
	});

	it('sub-área fora da forma (letra, zero, negativo, caminho, vazio) lança 404', () => {
		for (const params of [
			{ empresa: '10', fazenda: '20', sub_area: 'abc' },
			{ empresa: '10', fazenda: '20', sub_area: '0' },
			{ empresa: '10', fazenda: '20', sub_area: '-1' },
			{ empresa: '10', fazenda: '20', sub_area: '1/../x' },
			{ empresa: '10', fazenda: '20', sub_area: '' },
			{ empresa: '10', fazenda: '20' }
		]) {
			const erro = sairDoLoad(params);
			expect(erro, JSON.stringify(params)).not.toBeNull();
			expect(erro?.status, JSON.stringify(params)).toBe(404);
		}
	});
});

// Painel "Dentro desta" e "Voltar à fazenda" (spec 012, telas.md "Sub-área"; Django sub_area.html:14-15), pelo fonte:
// a consulta roda no navegador (navegador/rust-*.spec.js), então aqui se confere a estrutura sem executar o fetch.
describe('painel "Dentro desta" da sub-área (Django sub_area.html:14)', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	const markup = fonte.slice(fonte.indexOf('<main id="pagina-subarea">'));

	it('caso feliz: a seção é painel (ag-painel) com título h2 "Dentro desta" e corpo ag-painel-corpo', () => {
		expect(markup).toMatch(/<section aria-label="Dentro desta sub-área" class="ag-painel">/);
		expect(markup).toContain('<header class="ag-painel-topo"><div><h2>Dentro desta</h2></div></header>');
		expect(markup).toContain('<div class="ag-painel-corpo">');
	});

	it('caso feliz: mantém os ids que o navegador usa (pagina-subarea, sem-subareas-dentro, subarea-nao-encontrada, subarea-erro, aviso-arquivada)', () => {
		for (const id of ['pagina-subarea', 'sem-subareas-dentro', 'subarea-nao-encontrada', 'subarea-erro', 'aviso-arquivada']) {
			expect(markup).toContain(`id="${id}"`);
		}
		expect(markup).toContain('Nada cadastrado dentro desta sub-área.');
	});

	it('caso feliz: "Voltar à fazenda" aponta à fazenda sem ?aba= (como o Django, que cai na aba Mapa)', () => {
		expect(markup).toMatch(/href=\{urlFazendaBase\}>Voltar à fazenda<\/a>/);
		expect(fonte).toContain("const urlFazendaBase = $derived(ids ? `/empresa/${ids.empresa}/fazenda/${ids.fazenda}` : '/');");
	});

	it('caso infeliz: o botão de volta não usa o endereço da divisão (urlFazenda), que levaria à aba errada', () => {
		expect(markup).not.toMatch(/href=\{urlFazenda\}>Voltar/);
	});
});

// Rótulo do nível no cabeçalho: uma só fonte (`rotuloDoNivel`), como o Django `sub_area.html` (`{{ nivel }}`). Antes saía
// "Nível 1 · Nível 1" quando o nível não tem nome cadastrado (Django `nome_do_nivel` já devolve "Nível N").
describe('cabeçalho da sub-área: rótulo do nível (Django sub_area.html:8)', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

	it('caso feliz: o cabeçalho mostra só rotuloDoNivel(nomeNivel), sem repetir o número do nível', () => {
		expect(fonte).toContain('<p class="ag-fazenda-meta">{rotuloDoNivel(dados.nomeNivel)}</p>');
		expect(fonte).not.toContain('Nível {dados.nivel}');
	});

	it('caso infeliz: nível sem nome (null) cai em "Sem informação", nunca em "Nível N · Nível N" (subarea.test.ts)', () => {
		expect(fonte).not.toMatch(/Nível \{dados\.nivel\} ·/);
	});
});

// "Não encontrado." saiu: a sub-área fora do alcance mostra o 404 do Django (404.html), com o mesmo texto de +error.svelte.
describe('sub-área fora do alcance: texto do 404 do Django (404.html)', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	const bloco = fonte.slice(fonte.indexOf('id="subarea-nao-encontrada"'), fonte.indexOf('id="subarea-erro"'));

	it('caso feliz: o bloco id="subarea-nao-encontrada" traz o título e o aviso do 404 do Django', () => {
		expect(bloco).toContain('<h1>Página não encontrada</h1>');
		expect(bloco).toContain('Esta página não existe ou você não tem acesso a ela.');
	});

	it('caso infeliz: o texto antigo "Não encontrado." não volta (mutação: restaurar o texto antigo falha aqui)', () => {
		expect(fonte).not.toContain('Não encontrado.');
	});

	// Django sub_area.html:13: o aviso de arquivada é a frase do Django, e a frase antiga da Rust não volta.
	it('caso feliz: o aviso de sub-área arquivada usa a frase do Django (sub_area.html:13)', () => {
		expect(fonte).toContain('Esta sub-área está arquivada: só leitura.');
	});

	it('caso infeliz: a frase antiga "Sub-área arquivada. Só leitura." não volta (mutação: restaurar a frase antiga falha aqui)', () => {
		expect(fonte).not.toContain('Sub-área arquivada. Só leitura.');
	});
});

// "Cadastrar dentro desta" (Django sub_area.html / territorio_paginas.py:70): só com a permissão efetiva na própria
// sub-área que o servidor manda no /dados, com o pai preenchido no endereço.
describe('ação "Cadastrar dentro desta" na sub-área', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	const markup = fonte.slice(fonte.indexOf('<main id="pagina-subarea">'));

	it('caso feliz: oferece o link com ?pai=<sub-área> quando o menu do servidor libera', () => {
		expect(fonte).toContain(
			"const urlNovaSubarea = $derived(ids ? `/empresa/${ids.empresa}/fazenda/${ids.fazenda}/nova-sub-area?pai=${ids.subArea}` : '/');"
		);
		expect(markup).toContain('{#if dados.menu.cadastrarDentro}<a class="ag-botao" data-variante="primario" data-tamanho="md" href={urlNovaSubarea}>Cadastrar dentro desta</a> {/if}');
	});

	it('caso negado: sem a flag do servidor, o link não aparece (o {#if} cerca o texto)', () => {
		expect(markup).toMatch(/\{#if dados\.menu\.cadastrarDentro\}<a[^>]*href=\{urlNovaSubarea\}>Cadastrar dentro desta<\/a>/);
	});
});
