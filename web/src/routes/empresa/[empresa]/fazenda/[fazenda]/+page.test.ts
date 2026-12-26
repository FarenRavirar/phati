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

	// T6.2: a trilha agora é do topo da casca (casca.html:58-75): a página só define o texto (empresa e fazenda, sem link),
	// e Casca.test.ts confere a renderização. A ficha tem o botão de fechar.
	it('a página define a trilha do topo como texto (empresa e fazenda) e a ficha tem "Fechar ficha" (T6.2)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('definirTrilhaDoTopo([semInformacao(nomeEmpresa), titulo])');
		expect(body).not.toContain('aria-label="Você está em"');
		expect(body).toContain('id="fechar-ficha"');
		expect(body).toContain('Fechar ficha');
	});

	// Spec 012 R4 e fazenda.py: ícone Lucide em cada aba e em Compartilhar (quatro SVG decorativos, sem rótulo).
	it('ícones Lucide nas três abas e em Compartilhar, e os painéis de Divisão e Camadas no molde ag-painel', () => {
		expect(body.match(/<svg class="ag-icone"/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
		expect(body).toContain('aria-hidden="true"');
		expect(body).toContain('<path');
		// O SSR acrescenta a classe de escopo do Svelte (svelte-xxxx) a cada elemento: a checagem ignora o hash.
		expect(body).toMatch(/<section id="aba-divisao" aria-label="Divisão da fazenda" class="ag-painel painel-divisao( svelte-[a-z0-9]+)?"/);
		expect(body).toMatch(/<section id="aba-camadas" aria-label="Camadas da fazenda" class="ag-painel( svelte-[a-z0-9]+)?"/);
		expect(body).toMatch(/<h2( class="svelte-[a-z0-9]+")?>Divisão da fazenda<\/h2>/);
		expect(body).toMatch(/<h2( class="svelte-[a-z0-9]+")?>Camadas da fazenda<\/h2>/);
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
		expect(body).toContain('Sem informação · Sem informação · atualizado em Sem informação');
		expect(body).not.toContain('fonte: Sem informação');
		// Com o catálogo carregado é que vale o texto do Django (fazenda.html:9); sem catálogo ainda não há ausência para afirmar.
		expect(body).not.toContain('área sem dados');
		expect(body).not.toContain('Arquivada</span>');
		expect(body).not.toContain('>Arquivada<');
	});

	// Django fazenda.html: "Neutro" quando não há pacote; Ativa só com o catálogo carregado (sem catálogo, nada de selo).
	it('fundo sem pacote tem o rótulo do Django "Neutro", e o selo Ativa só existe com o catálogo', () => {
		expect(body).toContain('>Neutro</button>');
		expect(body).not.toContain('Fundo neutro');
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('{:else if catalogo}<span class="ag-selo" data-tom="sucesso"><span class="ag-selo-ponto" aria-hidden="true"></span>Ativa</span>{/if}');
		expect(body).not.toContain('>Ativa</span>');
	});

	// T6.5: texto do servidor (nome, camada, alerta, busca) sai como texto; HTML cru na página faz este teste falhar.
	it('a página não usa HTML cru: sem {@html} e sem innerHTML (T6.5)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toContain('{@html');
		expect(fonte).not.toContain('innerHTML');
	});

	it('ficha começa escondida e o status começa em carregando', () => {
		expect(body).toMatch(/id="ficha"[^>]*hidden/);
		expect(body).toContain('Mapa carregando.');
	});

	// Paridade visual: o status do mapa é só para leitor de tela (o Django não mostra "Mapa pronto." na tela).
	// Caminho infeliz: se a classe sair do elemento ou a regra sumir do CSS, este teste falha.
	it('o status do mapa fica fora da tela (so-leitor), mas continua no DOM para leitor de tela', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toMatch(/<p id="status-mapa" class="so-leitor" role="status" aria-live="polite">/);
		expect(fonte).toMatch(/\.so-leitor \{[^}]*position: absolute;[^}]*clip: rect\(0 0 0 0\);/);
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

// Subir e Descer têm o visual de botão do Django (mapa.js:282-290 e camadas.css:33): secundário, em grupo, com 44 px de
// toque. O texto "Subir" e "Descer" continua visível e o nome acessível começa com ele (os specs usam getByRole).
describe('painel de camadas: botões Subir e Descer (paridade com mapa.js:328-329)', () => {
	it('são botões secundários de 44 px dentro de .ag-camada-ordem, com nome acessível', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('<div class="ag-camada-ordem">');
		expect(fonte).toContain('class="ag-botao botao-camada" data-variante="secundario" data-tamanho="md" aria-label={`Subir ${camada.nome} na ordem de desenho`}');
		expect(fonte).toContain('class="ag-botao botao-camada" data-variante="secundario" data-tamanho="md" aria-label={`Descer ${camada.nome} na ordem de desenho`}');
		expect(fonte).not.toContain('data-variante="fantasma" data-tamanho="sm" onclick={() => reordenar');
		const { css } = compile(fonte, { filename: '+page.svelte' });
		expect(css?.code).toMatch(/\.botao-camada[^{]*\{[^}]*min-height:\s*44px/);
		expect(css?.code).toMatch(/\.ag-camada-ordem[^{]*\{[^}]*display:\s*flex/);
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
			// O mapa (quadro, controles e flutuantes) fica no mesmo bloco da aba Mapa: o bloco é que some com a aba.
			expect(abertura(corpo, 'class="ag-mapa-area-aba')).not.toContain('hidden');
			expect(abertura(corpo, 'class="ag-mapa-controles')).not.toContain('hidden');
			expect(abertura(corpo, 'id="aba-divisao" aria-label')).toContain('hidden');
			expect(abertura(corpo, 'id="aba-camadas" aria-label')).toContain('hidden');
		}
	});

	it('?aba=divisao mostra a Divisão e esconde o mapa; a aba atual é a única com aria-current', () => {
		const corpo = renderizarEm(`${base}?aba=divisao`);
		expect(abertura(corpo, 'id="aba-divisao" aria-label')).not.toContain('hidden');
		expect(abertura(corpo, 'class="ag-mapa-area-aba')).toContain('hidden');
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
		expect(corpo).not.toContain('ag-aba-contador');
		expect(corpo).not.toMatch(/ag-aba-contador">0</);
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
		expect(fonteDaPagina()).toContain('hidden={!fichaAberta}');
	});

	it('falha no carregamento mostra erro na aba Camadas, não "Carregando camadas…" (mutação: sem falhaCarga falha aqui)', () => {
		const fonte = fonteDaPagina();
		expect(fonte).toContain('falhaCarga = true;');
		expect(fonte).toContain('{#if catalogo === null && falhaCarga}');
		expect(fonte).toContain('Não foi possível carregar as camadas da fazenda.');
	});

	// Enquadrar e a carga inicial usam a margem do Django (mapa.js:572); padding fixo de 40 deixava a extensão sob o painel.
	// Fiação da câmera: o comportamento (centro, margem absoluta, sem diferença não anima) está em camera.test.ts com mapa falso.
	// Mutações medidas: voltar a `padding: 40` ou tirar a chamada de enquadrarFazenda/centralizarNoToque faz este teste falhar.
	it('a página liga a câmera pelos módulos e não usa padding fixo', () => {
		const fonte = fonteDaPagina();
		expect(fonte).toContain('enquadrarFazenda(mapa, caixa, window.innerWidth');
		expect(fonte).toContain('centralizarNoToque(mapaAtual, evento.lngLat, window.innerWidth');
		expect(fonte).toContain('ajustarMargemDaCamera(mapaDaTela, window.innerWidth');
		expect(fonte).toContain('onresize={() => { medirTelaEstreita(); ajustarMargemDaTela(fichaAberta); }}');
		expect(fonte).toContain('ajustarMargemDaTela(fichaAberta);');
		// Painel de camadas e controles inertes só com a folha aberta em tela estreita (mapa.js:422-424); sem isso o painel fica tocável sob a folha.
		expect(fonte).toContain('class="ag-mapa-flutuante ag-camadas" hidden={!camadasAbertas} inert={fichaAberta && telaEstreita}>');
		expect(fonte).toContain('class="ag-mapa-controles" inert={fichaAberta && telaEstreita}>');
		expect(fonte).toContain('medirTelaEstreita();');
		expect(fonte).toContain('await tick();');
		expect(fonte).not.toContain('padding: 40');
	});

	// Toque sem feição (mapa.js:456-469): a folha abre com a coordenada e "Sem informação", não some.
	it('toque sem feição abre a ficha com as coordenadas e Sem informação', () => {
		const fonte = fonteDaPagina();
		expect(fonte).toContain('data-coordenadas-consulta');
		expect(fonte).toContain('<p>Sem informação.</p>');
		expect(fonte).toContain('consultaAberta = true;');
	});

	// Esc, camada e troca de fazenda (mapa.js:576, :267-269 e a carga da fazenda): a consulta some pelos três caminhos.
	// Mutação medida: tirar `fecharFicha();` de ligarCamada faz este teste falhar.
	it('Esc usa a folha aberta, ligar camada e trocar de fazenda limpam a consulta', () => {
		const fonte = fonteDaPagina();
		expect(fonte).toContain("if (evento.key !== 'Escape' || !fichaAberta) return;");
		expect(fonte).toMatch(/function ligarCamada[\s\S]*?fecharFicha\(\);\n\t\}/);
		expect(fonte).toContain('mapaDaTela = mapaAtual;\n\t\t// Troca de fazenda');
	});
});

// Paridade com o Django nos itens de cabeçalho, painel, atribuição, localização e Divisão (spec 020 P5 a P7; mapa.js e fazenda.html).
// O comportamento no navegador roda em navegador/rust-mapa-ui.spec.js; aqui a forma do código e do SSR.
describe('paridade do cabeçalho, do painel e da atribuição com o Django', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	const { body } = render(Pagina);

	it('aviso "Fazenda arquivada / Só leitura" só existe com o catálogo marcando arquivada (fazenda.html:22)', () => {
		expect(fonte).toMatch(/\{#if catalogo\?\.fazenda\.arquivada\}[\s\S]*?Fazenda arquivada[\s\S]*?Só leitura\. Desarquive para editar\./);
		expect(body).not.toContain('id="aviso-arquivada"');
	});

	it('cabeçalho mostra a data da área e "atualizado em" com a data da linha, não com a da área (fazenda.html:9)', () => {
		// A data da área e a atualização vêm do mesmo helper (modelo.test.ts confere cada posição: area_data na área, atualizado no fim).
		expect(fonte).toContain('{textoDaMetaDaFazenda(catalogo)}');
		expect(fonte).not.toContain('atualizado em {semInformacao');
	});

	it('rótulos "Origem do valor" na ficha do raster e "Ficha técnica" no título da ficha (componentes/ficha.html:6; mapa.js:450)', () => {
		expect(fonte).toContain('<dt>Origem do valor</dt>');
		expect(fonte).not.toContain('<dt>Origem</dt>');
		expect(body).toContain('Ficha técnica');
	});

	it('o mapa tem o controle de atribuição padrão do MapLibre (mapa.js não desliga) e o crédito do Google fica escondido sem satélite (mapa.html:35)', () => {
		expect(fonte).not.toContain('attributionControl: false');
		expect(body).toMatch(/id="credito-fundo"[^>]*hidden/);
		expect(fonte).toContain('.credito-fundo[hidden] { display: none; }');
	});

	it('404 do catálogo ou das camadas é "sem permissão", como estadoDaResposta do Django (mapa.js:182)', () => {
		expect(fonte).toMatch(/\[respostaCatalogo\.status, respostaCamadas\.status\]\.some\(\(status\) => status === 403 \|\| status === 404\)/);
	});

	it('localização usa a checagem de contexto seguro, timeout 10000 e mensagens por código (mapa.js:190-205 e :680)', () => {
		expect(fonte).toContain('geolocalizacaoDisponivel(window)');
		expect(fonte).toContain('pedirPosicao(');
		expect(fonte).toContain('MENSAGEM_SEM_POSICAO');
		expect(fonte).not.toContain("'Geolocalização não disponível.'");
		expect(fonte).not.toContain("'Não foi possível obter sua localização.'");
	});

	it('a aba Divisão usa o subtítulo "N <nível 1> · M áreas" vindo de /arvore (fazenda.py:130)', () => {
		expect(fonte).toContain('textoDoSubtituloDivisao(nivelUm.nome, nivelUm.quantidade, totalSubareas)');
		expect(fonte).not.toMatch(/<p class="estado-divisao">\{totalSubareas\} áreas<\/p>/);
	});

	it('o painel mostra a amostra de cor e o percentual de opacidade ao lado do controle (painel_camadas.html)', () => {
		expect(fonte).toContain('class="ag-camada-amostra" style:background={camada.estilo.cor}');
		expect(fonte).toContain('class="ag-camada-opacidade-valor">{opacidadePct[camada.id]');
	});
});

// Painel de camadas no padrão do Django (mapa.js:336-343, painel_camadas.html): olho Mostrar/Ocultar, grupo como cabeçalho,
// logo do Google do SVG do Django. A forma do código; o comportamento no navegador roda em navegador/rust-mapa-ui.spec.js.
describe('painel de camadas com olho, grupo e logo (paridade com o Django)', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	const lista = fonte.slice(fonte.indexOf('<ul id="lista-camadas">'), fonte.indexOf('<h2>Rasters</h2>'));

	it('cada camada tem o botão olho com aria-pressed e o rótulo Mostrar/Ocultar, e não há checkbox na lista de camadas', () => {
		expect(lista).toContain('data-olho');
		expect(lista).toContain("aria-pressed={ligada(camada.id) ? 'true' : 'false'}");
		expect(lista).toContain("{ligada(camada.id) ? 'Ocultar' : 'Mostrar'}");
		expect(lista).not.toContain('type="checkbox"');
	});

	it('o controle de opacidade só aparece com a camada ligada (painel_camadas.html: hidden quando desligada)', () => {
		expect(lista).toMatch(/<label class="ag-camada-opacidade" hidden=\{!ligada\(camada\.id\)\}>/);
	});

	it('o hidden do rótulo de opacidade vence o display:flex de #lista-camadas label (regra com id e [hidden])', () => {
		const { css } = compile(fonte, { filename: '+page.svelte' });
		// Mutação: sem esta regra, `#lista-camadas label {display:flex}` ganha do UA `[hidden]{display:none}` e o rótulo aparece desligado.
		expect(css?.code).toMatch(/#lista-camadas[^{]*label\[hidden\][^{]*\{[^}]*display:\s*none/);
	});

	it('a atribuição do MapLibre usa a classe regiao-mapa do quadro, como o Django (agrion-proprio.css:55, global no layout)', () => {
		expect(fonte).toContain('<div class="ag-mapa-quadro regiao-mapa">');
		const cssDjango = readFileSync(new URL('../../../../../../../servidor/projeto/static/projeto/agrion-proprio.css', import.meta.url), 'utf8');
		expect(cssDjango).toMatch(/\.regiao-mapa \.maplibregl-ctrl-bottom-right \{ top: var\(--espaco-4\); bottom: auto; \}/);
	});

	it('o grupo da camada vira cabeçalho quando muda (camadas_sinteticas: grupo = tema do estudo)', () => {
		expect(lista).toContain('<li class="ag-camadas-grupo">{camada.grupo}</li>');
			// Regressão do axe (rust-mapa.spec.js, regras `list` e `color-contrast`): li com role=presentation dentro da ul reprova,
			// e nome de camada oculta com opacity 0.45 dá 2,59:1 sobre o branco. Mutação: voltar o role ou a opacity reprova aqui.
			expect(lista).not.toContain('role="presentation"');
			expect(fonte).toMatch(/\.ag-camada\[data-oculta\] \.ag-camada-nome \{\s*opacity: 1;\s*color: var\(--texto-secundario\);\s*\}/);
		expect(fonte).toContain('camadas[posicao - 1].grupo !== camada.grupo');
	});

	it('o crédito do Google usa o logo do Django (mapa.html:35)', () => {
		expect(fonte).toContain('import { LOGO_GOOGLE } from');
		expect(fonte).toContain('src={LOGO_GOOGLE} alt="Google Maps"');
	});

	// Painel de camadas (mapa.js:313): cada camada mostra o detalhe ("N polígonos · situação") ao lado do nome.
	it('o painel mostra o detalhe de cada camada (mapa.js detalheDaCamada, mapa.js:313)', () => {
		expect(fonte).toContain('detalheDaCamada(');
		expect(fonte).toContain('<span class="ag-camada-detalhe">{detalhesDasCamadas.get(camada.id)}</span>');
	});

	// Carregamento com prazo de 15 s (mapa.js:694-705): os dois pedidos e a leitura dos corpos passam pelo comPrazo.
	// O comportamento do prazo (corpo travado, abort, rede) está em prazo.test.ts.
	it('o carregamento da fazenda passa pelo comPrazo de 15 s, com o sinal nos pedidos e a mensagem de camadas (mapa.html:7)', () => {
		expect(fonte).toContain('comPrazo(async (sinal) => {');
		expect(fonte).toContain('signal: sinal');
		expect(fonte).toContain('TEMPO_LIMITE_CAMADAS_MS, FALHA_CAMADAS);');
	});

	// Aviso do motor (componentes/mapa.html:31, mapa.js:938): a regra de erro fatal está em erro.test.ts; aqui, só a ligação.
	it('erro fatal do motor liga o aviso do Django, e só o listener de error decide isso (mapa.html:31)', () => {
		// Isola o bloco do listener `mapaAtual.on('error', ...)`: a checagem não pode casar com o catch de abertura.
		const listener = fonte.match(/mapaAtual\.on\('error', \(evento\) => \{[\s\S]*?\n\t*\}\);/)?.[0] ?? '';
		expect(listener).toContain('if (erroDoMapaEhFatal(evento)) mapaIndisponivel = true;');
		// Negativo: erro de tile (não fatal) não tira o painel de carregando. Mutação: pôr falhaCarga no listener reprova aqui.
		expect(listener).not.toContain('falhaCarga');
		expect(fonte).toContain('{#if mapaIndisponivel}');
	});

	it('falha ao abrir o mapa liga o aviso e tira o painel de "Carregando camadas…" (mapa.svelte catch de abertura)', () => {
		const abertura = fonte.match(/\}\)\(\)\.catch\(\(\) => \{[\s\S]*?\n\t*\}\);/)?.[0] ?? '';
		expect(abertura).toContain('mapaIndisponivel = true;');
		expect(abertura).toContain('falhaCarga = true;');
		expect(abertura).toContain('Não foi possível abrir o mapa neste navegador.');
	});
});
