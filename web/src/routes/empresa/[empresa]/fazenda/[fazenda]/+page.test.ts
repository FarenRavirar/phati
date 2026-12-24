import { readFileSync } from 'node:fs';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

// O endereço e os parâmetros da página vêm de $app/state: troca-se por um valor trocável nos testes de abas.
const estadoPagina = vi.hoisted(() => ({ endereco: 'https://local.invalido/empresa/10/fazenda/20' }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL(estadoPagina.endereco);
		},
		get params() {
			return { empresa: '10', fazenda: '20' };
		}
	}
}));

// Estrutura do mapa (T5.9.7, paridade com a página Django). O desenho do mapa, a ficha e o satélite rodam no navegador:
// navegador/rust-mapa-ui.spec.js cobre esses caminhos com Playwright na rota real.
describe('página do mapa da fazenda (T5.9.7)', () => {
	const { body } = render(Pagina);

	it('mantém os ids e os textos da página atual (Enquadrar, Minha localização, Camadas, Legenda, Ficha)', () => {
		for (const trecho of [
			'id="mapa"',
			'id="lista-camadas"',
			'id="legenda"',
			'id="alertas"',
			'id="ficha"',
			'id="ficha-itens"',
			'id="credito-fundo"',
			'Enquadrar a fazenda',
			'Centralizar na minha posição',
			'Camadas',
			'Legenda',
			'Ficha'
		]) {
			expect(body).toContain(trecho);
		}
	});

	// T6.2: a trilha é texto (sem link, como casca.html:60) e a ficha tem o botão de fechar da folha.
	it('trilha da fazenda é texto sem link e a ficha tem "Fechar ficha" (T6.2)', () => {
		expect(body).toContain('aria-label="Você está em"');
		expect(body).toContain('aria-current="page"');
		expect(body).toContain('id="fechar-ficha"');
		expect(body).toContain('Fechar ficha');
		const trilha = body.slice(body.indexOf('aria-label="Você está em"'), body.indexOf('</nav>', body.indexOf('aria-label="Você está em"')));
		expect(trilha).not.toContain('<a ');
		expect(trilha).not.toContain('href=');
	});

	it('tem os textos exatos do Django (P5 a P7): Compartilhar, Aproximar, Afastar, Fundo do mapa e consulta vazia', () => {
		for (const trecho of ['Compartilhar', 'Aproximar', 'Afastar', 'aria-label="Fundo do mapa"', 'Escolha um ponto no mapa para consultar.', 'Divisão da fazenda']) {
			expect(body).toContain(trecho);
		}
	});

	it('começa sem aviso de permissão e com a divisão em carregando até a resposta da árvore', () => {
		expect(body).toContain('Carregando divisão…');
		expect(body).not.toContain('Você não tem permissão para ver esta região.');
	});

	it('satélite começa escondido: só aparece com o fundo Google ativo no catálogo', () => {
		expect(body).toMatch(/aria-label="Fundo do mapa" hidden/);
	});

	it('fundo neutro existe como opção do seletor e o satélite começa sem ser pressionado', () => {
		expect(body).toContain('id="fundo-neutro"');
		expect(body).toMatch(/id="fundo-neutro"[^>]*aria-pressed="true"/);
		expect(body).toMatch(/id="fundo-google"[^>]*aria-pressed="false"/);
	});

	it('sem catálogo a meta mostra "Sem informação" no lugar de área e município, e sem selo Arquivada', () => {
		expect(body).toContain('Sem informação · Sem informação · fonte: Sem informação · atualizado em Sem informação');
		expect(body).not.toContain('área sem dados');
		expect(body).not.toContain('selo-arquivada');
		expect(body).not.toContain('>Arquivada<');
	});

	it('ficha começa escondida e o status começa em carregando', () => {
		expect(body).toMatch(/id="ficha"[^>]*hidden/);
		expect(body).toContain('Mapa carregando.');
	});

	it('não renderiza no servidor e não tem prerender por id (caso de rota dinâmica)', () => {
		expect(rota.ssr).toBe(false);
		expect(rota.prerender).toBe(false);
		expect(rota.trailingSlash).toBe('never');
	});

	it('aba Camadas é tabela com as colunas Camada, Versão, Feições, Enviada em e Por do Django (sem Situação, sem lista solta)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('<th scope="col">Camada</th>');
		expect(fonte).toContain('<th scope="col" class="alinhar-direita">Feições</th>');
			expect(fonte).toContain('<th scope="col">Versão</th>');
			expect(fonte).toContain('<th scope="col">Enviada em</th>');
			expect(fonte).toContain('<th scope="col">Por</th>');
			expect(fonte).not.toContain('>Situação<');
		expect(fonte).not.toContain('lista-camadas-fazenda');
		const { css } = compile(fonte, { filename: '+page.svelte' });
		// Estilo com escopo do Svelte: o seletor leva o hash da classe, então o teste casa a regra por partes.
		expect(css?.code).toMatch(/\.tabela-camadas[^{]*\.alinhar-direita[^{]*\{[^}]*text-align:\s*right/);
	});
});

// Id fora da forma (letra, zero, sinal, vazio) não chega ao mapa: a página de erro do kit sai com 404.
describe('load da fazenda: id da URL (T6.1, id não inteiro)', () => {
	const sairDoLoad = (params: Record<string, string>): unknown => {
		try {
			rota.load({ params });
		} catch (erro) {
			return erro;
		}
		return null;
	};

	it('ids inteiros positivos carregam sem erro', () => {
		expect(sairDoLoad({ empresa: '10', fazenda: '20' })).toBeNull();
	});

	it('id não inteiro ou não positivo lança erro 404 do kit', () => {
		for (const params of [
			{ empresa: 'abc', fazenda: '20' },
			{ empresa: '10', fazenda: '2.5' },
			{ empresa: '10', fazenda: '-1' },
			{ empresa: '0', fazenda: '20' },
			{ empresa: '10', fazenda: '' },
			{ empresa: '10', fazenda: '%20' }
		]) {
			const erro = sairDoLoad(params);
			expect(erro, JSON.stringify(params)).not.toBeNull();
			// O erro chega como unknown: o status só se lê depois de conferir a forma.
			const status = typeof erro === 'object' && erro !== null && 'status' in erro ? erro.status : undefined;
			expect(status, JSON.stringify(params)).toBe(404);
		}
	});
});

// Abas (spec 012 R21; Django fazenda.py:102): links ?aba=, aba atual com aria-current, aba desconhecida cai no Mapa,
// e o contador só aparece quando o número é conhecido (ausente não vira zero).
describe('abas da fazenda (R21, T6.1)', () => {
	const abertura = (corpo: string, trecho: string): string => {
		const inicio = corpo.indexOf(trecho);
		if (inicio < 0) throw new Error(`trecho ausente no HTML: ${trecho}`);
		return corpo.slice(inicio, corpo.indexOf('>', inicio));
	};
	const renderizarEm = (endereco: string): string => {
		estadoPagina.endereco = endereco;
		return render(Pagina).body;
	};
	const base = 'https://local.invalido/empresa/10/fazenda/20';

	it('sem ?aba= ou com aba desconhecida: Mapa é a atual e o mapa segue visível', () => {
		for (const endereco of [base, `${base}?aba=estudos`, `${base}?aba=`]) {
			const corpo = renderizarEm(endereco);
			expect(abertura(corpo, 'id="link-aba-mapa"')).toContain('aria-current="page"');
			expect(abertura(corpo, 'id="link-aba-divisao"')).not.toContain('aria-current');
			expect(abertura(corpo, 'class="estrutura-mapa')).not.toContain('hidden');
			expect(abertura(corpo, 'class="barra-mapa')).not.toContain('hidden');
			expect(abertura(corpo, 'id="aba-divisao" aria-label')).toContain('hidden');
			expect(abertura(corpo, 'id="aba-camadas" aria-label')).toContain('hidden');
		}
	});

	it('?aba=divisao mostra a Divisão e esconde o mapa; a aba atual é a única com aria-current', () => {
		const corpo = renderizarEm(`${base}?aba=divisao`);
		expect(abertura(corpo, 'id="aba-divisao" aria-label')).not.toContain('hidden');
		expect(abertura(corpo, 'class="estrutura-mapa')).toContain('hidden');
		expect(abertura(corpo, 'class="barra-mapa')).toContain('hidden');
		expect(abertura(corpo, 'id="link-aba-divisao"')).toContain('aria-current="page"');
		expect(abertura(corpo, 'id="link-aba-mapa"')).not.toContain('aria-current');
		expect(abertura(corpo, 'id="link-aba-camadas"')).not.toContain('aria-current');
	});

	it('?aba=camadas mostra a aba Camadas e esconde a Divisão', () => {
		const corpo = renderizarEm(`${base}?aba=camadas`);
		expect(abertura(corpo, 'id="aba-camadas" aria-label')).not.toContain('hidden');
		expect(abertura(corpo, 'id="aba-divisao" aria-label')).toContain('hidden');
		expect(abertura(corpo, 'id="link-aba-camadas"')).toContain('aria-current="page"');
	});

	// Ficha da área (`?area=`): sem área válida, a orientação do Django; área válida só desenha o quadro e espera o fetch.
	it('?aba=divisao sem área ou com área hostil mostra a orientação, sem ficha', () => {
		for (const endereco of [`${base}?aba=divisao`, `${base}?aba=divisao&area=abc`, `${base}?aba=divisao&area=-1`, `${base}?aba=divisao&area=0`]) {
			const corpo = renderizarEm(endereco);
			expect(corpo).toContain('id="ficha-area-vazia"');
		}
	});

	it('?aba=divisao&area=101 não mostra a orientação e espera a ficha do servidor', () => {
		const corpo = renderizarEm(`${base}?aba=divisao&area=101`);
		expect(corpo).not.toContain('id="ficha-area-vazia"');
		expect(corpo).not.toContain('Subarea');
	});

	it('os links são ?aba= e nenhum contador aparece antes de os dados chegarem (ausente não vira zero)', () => {
		const corpo = renderizarEm(base);
		for (const aba of ['mapa', 'divisao', 'camadas']) {
			expect(corpo).toContain(`href="?aba=${aba}"`);
		}
		expect(corpo).not.toContain('contador-aba');
		expect(corpo).not.toMatch(/contador-aba">0</);
	});

	// A ficha da área lê a sessão antes de tratar o 404: sessão vencida leva ao login, não a "sem ficha" (conferido na fonte).
	it('ficha da área manda sessão vencida ao login antes de tratar o 404', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		const inicio = fonte.indexOf('async function carregarFichaDaArea');
		const trecho = fonte.slice(inicio, fonte.indexOf('$effect(() => {', inicio));
		const posLogin = trecho.indexOf('if (irParaLoginSeVencida(resposta)) return;');
		expect(posLogin).toBeGreaterThan(-1);
		expect(posLogin).toBeLessThan(trecho.indexOf('resposta.status === 404'));
	});

	// Se só o GeoJSON falha, `ids` nunca é preenchido: a ficha da área tem de sair dos ids da rota (mutação: voltar a `ids` falha aqui).
	it('o efeito da ficha lê os ids da rota (idsDaFazenda), não ids, que só chega com o catálogo e as camadas', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		const inicio = fonte.indexOf('$effect(() => {', fonte.indexOf('async function carregarFichaDaArea'));
		const efeito = fonte.slice(inicio, fonte.indexOf('});', inicio));
		expect(efeito).toContain('const alvo = idsDaFazenda;');
		expect(efeito).not.toContain('const alvo = ids;');
	});
});

// Achados da PR 211 (rodada 3): corrida da ficha da área, ficha da feição fora do mapa e falha da aba Camadas.
describe('rodada 3 da PR 211 (corrida da ficha, ficha fora do mapa, falha da aba Camadas)', () => {
	const fonteDaPagina = () => readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

	it('a ficha da área confere a geração depois do json: a resposta de uma área antiga não sobrescreve a nova', () => {
		const fonte = fonteDaPagina();
		const inicio = fonte.indexOf('async function carregarFichaDaArea');
		const trecho = fonte.slice(inicio, fonte.indexOf('$effect(() => {', inicio));
		const posJson = trecho.indexOf('await resposta.json()');
		const posGeracao = trecho.indexOf('if (versao !== versaoFicha) return;', posJson);
		expect(posJson).toBeGreaterThan(-1);
		expect(posGeracao).toBeGreaterThan(posJson);
		expect(posGeracao).toBeLessThan(trecho.indexOf('fichaArea = lerFichaDaArea(corpo);'));
	});

	it('busca e coordenada conferem a geração depois do json, antes de gravar (mutação: tirar a conferência pós-corpo falha aqui)', () => {
		const fonte = fonteDaPagina();
		const casos = [
			{ de: 'async function buscar', ate: 'async function consultarCoordenada', geracao: 'geracaoBusca', atribuicao: 'resultadoBusca = lida;' },
			{ de: 'async function consultarCoordenada', ate: '// Consulta por clique', geracao: 'geracaoCoordenada', atribuicao: 'resultadoCoordenada = coordenada;' }
		];
		for (const { de, ate, geracao, atribuicao } of casos) {
			const inicio = fonte.indexOf(de);
			const trecho = fonte.slice(inicio, fonte.indexOf(ate, inicio));
			const posJson = trecho.indexOf('await resposta.json()');
			const posGeracao = trecho.indexOf(`if (geracao !== ${geracao}) return;`, posJson);
			expect(posJson, de).toBeGreaterThan(-1);
			expect(posGeracao, de).toBeGreaterThan(posJson);
			expect(posGeracao, de).toBeLessThan(trecho.indexOf(atribuicao));
		}
	});

	it('a ficha da feição sai de cena quando a aba não é o Mapa (mutação: tirar "aba !== mapa" falha aqui)', () => {
		expect(fonteDaPagina()).toContain(`hidden={ficha.length === 0 || aba !== 'mapa'}`);
	});

	it('falha no carregamento mostra erro na aba Camadas, não "Carregando camadas…" (mutação: sem falhaCarga falha aqui)', () => {
		const fonte = fonteDaPagina();
		expect(fonte).toContain('falhaCarga = true;');
		expect(fonte).toContain('{#if catalogo === null && falhaCarga}');
		expect(fonte).toContain('Não foi possível carregar as camadas da fazenda.');
	});
});
