<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import type { GeoJSONSourceSpecification, LayerSpecification, Map as MapLibreMapa, MapMouseEvent, RasterSourceSpecification } from 'maplibre-gl';
	import 'maplibre-gl/dist/maplibre-gl.css';
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import {
		alertasNoMapa,
		fracaoDeOpacidade,
		percentualDeOpacidade,
		camadasDeConsulta,
		camadasOrdenadas,
		CAMPOS_FICHA,
		chaveDaFeicao,
		definicoesDeCamada,
		definicoesDeDesenho,
		envelope,
		feicoesDoClique,
		fichaDasFeicoes,
		idsDaCamada,
		lerCatalogo,
		lerDados,
		moverCamada,
		renumerar,
		semInformacao,
		SEM_INFORMACAO,
		type Alerta,
		type Catalogo,
		type CamadaCatalogo,
		type DadosCamadas,
		type Feicao
	} from '../../../../../lib/mapa/modelo';
	import { alertasPorVisibilidade, dataDaAreaBr } from '../../../../../lib/mapa/modelo';
	import { alternarAberto, contarSubareas, lerArvore, type NoArvore } from '../../../../../lib/mapa/arvore';
	import { abasDaFazenda, lerAba } from '../../../../../lib/mapa/abas';
	import { urlDaSubarea } from '../../../../../lib/mapa/subarea';
	import { lerAreaDaUrl, lerFichaDaArea, linhasDaFicha, urlDaFichaDaArea, type FichaDaArea } from '../../../../../lib/mapa/ficha-area';
	import {
		lerPaginaBusca,
		paginasDaBusca,
		rotuloDoAlvo,
		urlDaBusca,
		validarTextoBusca,
		type AlvoBusca,
		type PaginaBusca
	} from '../../../../../lib/mapa/busca';
	import {
		lerRasters,
		lerRespostaCoordenada,
		textoDoEstadoCoordenada,
		urlCoordenada,
		urlDoTileRaster,
		validarCoordenadaDigitada,
		type CrsEntrada,
		type RasterCatalogo,
		type RespostaCoordenada
	} from '../../../../../lib/mapa/raster';
	import { lerParametrosDaFazenda } from '../../../../../lib/mapa/rota';
	import { textoDaCoordenadaDoPonteiro } from '../../../../../lib/mapa/ponteiro';
	import type { FundoOnline, MapaFundo } from '../../../../../lib/mapa/fundo-google';
	import { ancoraDosDados, criarLigacaoDoSatelite } from '../../../../../lib/mapa/satelite';
	import { sessaoVencida, urlDeLoginPorSessao } from '../../../../../lib/acesso/sessao';
	import { buscarEscopo } from '../../../../../lib/escopo/escopo';

	// Tolerância de toque para linha e ponto (pixels): o clique não precisa acertar o traço em cheio.
	const TOLERANCIA_DE_TOQUE_PX = 6;
	// Textos do Django (servidor/projeto/templates/componentes/mapa.html, P6 e P7 da spec 020).
	const TEXTO_SEM_PERMISSAO = 'Você não tem permissão para ver esta região.';
	const TEXTO_CONSULTA_VAZIA = 'Escolha um ponto no mapa para consultar.';

	let status = $state('Mapa carregando.');
	let mensagem = $state('');
	let titulo = $state('Mapa da fazenda');
	// Nome da empresa da trilha: vem do /escopo (o catálogo da fazenda não traz o nome da empresa). Vazio = "Sem informação".
	let nomeEmpresa = $state('');
	let catalogo = $state<Catalogo | null>(null);
	// Falha no carregamento do catálogo ou das camadas: a aba Camadas mostra o erro em vez de "Carregando camadas…".
	let falhaCarga = $state(false);
	let dados = $state<DadosCamadas | null>(null);
	let camadas = $state<CamadaCatalogo[]>([]);
	let visiveis = $state<number[]>([]);
	let fichaBruta = $state<Feicao[]>([]);
	let camadasAbertas = $state(true);
	let semPermissao = $state(false);
	let avisoCopia = $state('');
	let arvore = $state<NoArvore[]>([]);
	let estadoArvore = $state<'carregando' | 'pronta' | 'erro'>('carregando');
	let abertos = $state<Set<number>>(new Set());
	// Ficha da área da Divisão (`?area=`, Django `fazenda_ficha_corpo`): a escolha vive na URL; a ficha vem de /area/{id}.
	let fichaArea = $state<FichaDaArea | null>(null);
	let estadoFichaArea = $state<'vazia' | 'carregando' | 'pronta' | 'erro'>('vazia');
	// Fundo do mapa: neutro por padrão; o satélite só entra com a chave no catálogo e o clique do usuário.
	let satelite = $state(false);
	let idsDoSatelite: { fontes: string[]; camadas: string[] } = { fontes: [], camadas: [] };

	// Busca, coordenada e raster (fatia C, R21 a R27). Os ids ficam como texto, já validados por lerParametrosDaFazenda (sem Number).
	let ids = $state<{ empresa: string; fazenda: string } | null>(null);
	// Cada consulta guarda a sua geração: resposta de uma consulta antiga não sobrescreve a mais nova (corrida entre cliques).
	let geracaoBusca = 0;
	let geracaoCoordenada = 0;
	let geracaoPonto = 0;
	let rasters = $state<RasterCatalogo[]>([]);
	let rastersLigados = $state<number[]>([]);
	let alvoBusca = $state<AlvoBusca>('feicao');
	let textoBusca = $state('');
	let erroBusca = $state('');
	let resultadoBusca = $state<PaginaBusca | null>(null);
	let carregandoBusca = $state(false);
	let crsCoordenada = $state<CrsEntrada>('EPSG:4326');
	let lonCoordenada = $state('');
	let latCoordenada = $state('');
	let erroCoordenada = $state('');
	// Coordenada do ponteiro (telas.md 012, linha 134): começa no centro e segue o mouse no mapa.
	let coordenadaDoPonteiro = $state('');
	let carregandoCoordenada = $state(false);
	let resultadoCoordenada = $state<RespostaCoordenada | null>(null);
	let resultadoPonto = $state<RespostaCoordenada | null>(null);
	const paginacaoBusca = $derived(resultadoBusca ? paginasDaBusca(resultadoBusca) : null);
	const grupos = $derived(alertasPorVisibilidade(dados?.alertas ?? []));

	// Ficha e legenda são derivadas: mudar a ordem das camadas reordena as duas sem código extra.
	const ficha = $derived(fichaDasFeicoes(fichaBruta, camadas));
	const legenda = $derived(camadas.filter((camada) => visiveis.includes(camada.id)));
	const alertas = $derived<Alerta[]>(dados?.alertas ?? []);
	const googleAtivo = $derived(catalogo?.fundo_google?.ativo === true);
	const totalSubareas = $derived(contarSubareas(arvore));
	// Aba pela URL (?aba=): desconhecida ou ausente cai no Mapa, como o Django (fazenda.py:102). Contadores só quando conhecidos.
	const aba = $derived(lerAba(page.url?.searchParams.get('aba')));
	const idsDaFazenda = $derived(lerParametrosDaFazenda(page.params));
	// Área escolhida na Divisão pela URL (?area=): sem número positivo, não há escolha e não há ficha.
	const areaEscolhida = $derived(lerAreaDaUrl(page.url?.searchParams.get('area')));
	const barraDeAbas = $derived(
		abasDaFazenda(aba, {
			divisao: estadoArvore === 'pronta' ? totalSubareas : null,
			camadas: catalogo === null ? null : camadas.length
		})
	);

	let elementoMapa: HTMLElement | undefined = $state();
	let elementoCredito: HTMLElement | undefined = $state();
	let mapa: MapLibreMapa | undefined;
	let fundo: FundoOnline | undefined;
	let carregado = false;
	let desmontado = false;

	function texto(valor: string) {
		status = valor;
	}

	function sincronizarOrdemNoMapa() {
		if (!mapa) return;
		for (const definicao of definicoesDeDesenho(camadas)) mapa.moveLayer(definicao.id);
		for (const id of ['alertas-destaque-area', 'alertas-destaque-linha', 'alertas-destaque']) {
			if (mapa.getLayer(id)) mapa.moveLayer(id);
		}
	}

	function instalarCamadas(mapaAtual: MapLibreMapa) {
		for (const camada of camadas) {
			mapaAtual.addSource(`origem-${camada.id}`, {
				type: 'geojson',
				data: { type: 'FeatureCollection', features: (dados?.features ?? []).filter((feicao) => feicao.properties?.camada_id === camada.id) }
			} as GeoJSONSourceSpecification);
		}
		for (const definicao of definicoesDeDesenho(camadas)) mapaAtual.addLayer(definicao as unknown as LayerSpecification);
	}

	function instalarAlertasNoMapa(mapaAtual: MapLibreMapa, lista: Alerta[]) {
		const features = alertasNoMapa(lista);
		mapaAtual.addSource('origem-alertas', { type: 'geojson', data: { type: 'FeatureCollection', features } } as GeoJSONSourceSpecification);
		mapaAtual.addLayer({ id: 'alertas-destaque-area', type: 'fill', source: 'origem-alertas', filter: ['in', ['geometry-type'], ['literal', ['Polygon', 'MultiPolygon']]], paint: { 'fill-color': '#b91c1c', 'fill-opacity': 0.35, 'fill-outline-color': '#fff' } });
		mapaAtual.addLayer({ id: 'alertas-destaque-linha', type: 'line', source: 'origem-alertas', filter: ['in', ['geometry-type'], ['literal', ['LineString', 'MultiLineString']]], paint: { 'line-color': '#b91c1c', 'line-width': 4, 'line-opacity': 0.9 } });
		mapaAtual.addLayer({ id: 'alertas-destaque', type: 'circle', source: 'origem-alertas', filter: ['in', ['geometry-type'], ['literal', ['Point', 'MultiPoint']]], paint: { 'circle-color': '#b91c1c', 'circle-radius': 8, 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
	}

	function enquadrarExtensao() {
		const caixa = envelope(dados?.features ?? []);
		if (!caixa || !mapa) return;
		mapa.fitBounds(caixa, { padding: 40, maxZoom: 16 });
	}

	function aproximar() {
		mapa?.zoomIn();
	}

	function afastar() {
		mapa?.zoomOut();
	}

	// Compartilhar copia o endereço desta página (P5). Sem permissão do navegador, o aviso de falha aparece e nada muda.
	async function copiarLink() {
		try {
			await navigator.clipboard.writeText(window.location.href);
			avisoCopia = 'Link copiado.';
		} catch {
			avisoCopia = 'Não foi possível copiar o link.';
		}
	}

	// Sessão vencida no meio de uma consulta leva ao login, como o carregamento da página.
	function irParaLoginSeVencida(resposta: Response): boolean {
		if (!sessaoVencida(resposta)) return false;
		window.location.assign(urlDeLoginPorSessao(`${window.location.pathname}${window.location.search}`));
		return true;
	}

	// Busca de imóvel (empresa), feição ou atributo (fazenda). O texto é validado antes e o servidor valida de novo (R16, R23).
	async function buscar(pagina: number) {
		const erro = validarTextoBusca(textoBusca);
		if (erro) {
			erroBusca = erro;
			return;
		}
		if (!ids) return;
		const geracao = ++geracaoBusca;
		erroBusca = '';
		carregandoBusca = true;
		try {
			const url = urlDaBusca(ids.empresa, ids.fazenda, alvoBusca, textoBusca, pagina);
			const resposta = await fetch(url, { credentials: 'same-origin' });
			if (geracao !== geracaoBusca) return;
			if (irParaLoginSeVencida(resposta)) return;
			if (resposta.status === 403) throw new Error(TEXTO_SEM_PERMISSAO);
			if (!resposta.ok) throw new Error('Não foi possível buscar agora.');
			const lida = lerPaginaBusca(await resposta.json());
			// Depois do corpo: a busca trocada enquanto o corpo chegava não pode ser sobrescrita pela antiga.
			if (geracao !== geracaoBusca) return;
			resultadoBusca = lida;
		} catch (falha) {
			if (geracao !== geracaoBusca) return;
			resultadoBusca = null;
			erroBusca = falha instanceof Error && falha.message === TEXTO_SEM_PERMISSAO ? TEXTO_SEM_PERMISSAO : 'Não foi possível buscar agora.';
		} finally {
			if (geracao === geracaoBusca) carregandoBusca = false;
		}
	}

	// Coordenada digitada (EPSG:4326 ou 4674): centraliza no ponto e mostra o estado do raster, sem transformar ausente em zero.
	async function consultarCoordenada() {
		const erro = validarCoordenadaDigitada(lonCoordenada, latCoordenada);
		if (erro) {
			erroCoordenada = erro;
			resultadoCoordenada = null;
			return;
		}
		if (!ids) return;
		const geracao = ++geracaoCoordenada;
		erroCoordenada = '';
		carregandoCoordenada = true;
		try {
			const lon = Number(lonCoordenada);
			const lat = Number(latCoordenada);
			const resposta = await fetch(urlCoordenada(ids.empresa, ids.fazenda, crsCoordenada, lon, lat), { credentials: 'same-origin' });
			if (geracao !== geracaoCoordenada) return;
			if (irParaLoginSeVencida(resposta)) return;
			if (resposta.status === 400) throw new Error('Coordenada inválida.');
			if (resposta.status === 404) throw new Error('Ponto fora do alcance desta fazenda.');
			if (!resposta.ok) throw new Error('Não foi possível consultar a coordenada.');
			const coordenada = lerRespostaCoordenada(await resposta.json());
			// Depois do corpo: uma coordenada trocada enquanto o corpo chegava não pode voltar a centralizar o mapa.
			if (geracao !== geracaoCoordenada) return;
			resultadoCoordenada = coordenada;
			mapa?.flyTo({ center: [lon, lat], zoom: 15 });
		} catch (falha) {
			if (geracao !== geracaoCoordenada) return;
			resultadoCoordenada = null;
			erroCoordenada = falha instanceof Error ? falha.message : 'Não foi possível consultar a coordenada.';
		} finally {
			if (geracao === geracaoCoordenada) carregandoCoordenada = false;
		}
	}

	// Consulta por clique: só quando a fazenda tem raster; sem raster não há valor de raster a mostrar.
	async function consultarPonto(lon: number, lat: number) {
		if (!ids || rasters.length === 0) {
			geracaoPonto++;
			resultadoPonto = null;
			return;
		}
		const geracao = ++geracaoPonto;
		try {
			const resposta = await fetch(urlCoordenada(ids.empresa, ids.fazenda, 'EPSG:4326', lon, lat), { credentials: 'same-origin' });
			const lida = resposta.ok ? lerRespostaCoordenada(await resposta.json()) : null;
			if (geracao === geracaoPonto) resultadoPonto = lida;
		} catch {
			if (geracao === geracaoPonto) resultadoPonto = null;
		}
	}

	// Raster entra como fonte de tile do servidor (R22), abaixo das camadas de dados. Desligar tira fonte e camada.
	function ligarRaster(raster: RasterCatalogo, ligado: boolean) {
		if (!ids || !mapa) return;
		const identificador = `raster-${raster.id}`;
		rastersLigados = ligado ? [...rastersLigados.filter((id) => id !== raster.id), raster.id] : rastersLigados.filter((id) => id !== raster.id);
		if (!ligado) {
			if (mapa.getLayer(identificador)) mapa.removeLayer(identificador);
			if (mapa.getSource(identificador)) mapa.removeSource(identificador);
			return;
		}
		if (mapa.getLayer(identificador)) return;
		// Tile por URL absoluta da origem atual: as chaves {z}/{x}/{y} ficam intactas.
		const tile = `${window.location.origin}${urlDoTileRaster(ids.empresa, ids.fazenda, raster.id)}`;
		mapa.addSource(identificador, { type: 'raster', tiles: [tile], tileSize: 256 } as RasterSourceSpecification);
		mapa.addLayer({ id: identificador, type: 'raster', source: identificador, paint: { 'raster-opacity': 0.8 } } as LayerSpecification, ancoraDosDadosNoMapa());
	}

	function feicoesNoPonto(evento: MapMouseEvent): Feicao[] {
		if (!mapa) return [];
		const { x, y } = evento.point;
		const caixa: [[number, number], [number, number]] = [
			[x - TOLERANCIA_DE_TOQUE_PX, y - TOLERANCIA_DE_TOQUE_PX],
			[x + TOLERANCIA_DE_TOQUE_PX, y + TOLERANCIA_DE_TOQUE_PX]
		];
		const { poligono, linhaOuPonto } = camadasDeConsulta(camadas, new Set(visiveis));
		const achadas = [
			...(poligono.length ? mapa.queryRenderedFeatures(evento.point, { layers: poligono }) : []),
			...(linhaOuPonto.length ? mapa.queryRenderedFeatures(caixa, { layers: linhaOuPonto }) : [])
		];
		return feicoesDoClique(achadas as unknown as Feicao[], camadas);
	}

	// Falha no /escopo deixa "Sem informação" na trilha: o nome vem de outra rota e não derruba a página.
	async function carregarNomeEmpresa(empresaId: string) {
		const resultado = await buscarEscopo();
		const empresa = resultado.ok ? resultado.empresas.find((item) => String(item.id) === empresaId) : undefined;
		nomeEmpresa = empresa ? empresa.nome : '';
	}

	// Ficha em folha (abaixo de 48 rem): fechar limpa a seleção; a ficha é derivada de fichaBruta.
	function fecharFicha() {
		fichaBruta = [];
	}

	function aoPressionarTecla(evento: KeyboardEvent) {
		if (evento.key !== 'Escape' || ficha.length === 0) return;
		if (window.matchMedia('(max-width: 48rem)').matches) fecharFicha();
	}

	function ligarCamada(camada: CamadaCatalogo, ligada: boolean) {
		visiveis = ligada ? [...visiveis.filter((id) => id !== camada.id), camada.id] : visiveis.filter((id) => id !== camada.id);
		for (const id of idsDaCamada(camada)) mapa?.setLayoutProperty(id, 'visibility', ligada ? 'visible' : 'none');
		fichaBruta = [];
	}

	// O controle mostra opacidade em porcentagem (0 a 100); o MapLibre recebe a fração.
function opacidade(camada: CamadaCatalogo, percentual: number) {
		for (const definicao of definicoesDeCamada(camada)) {
			const propriedade = definicao.type === 'line' ? 'line-opacity' : definicao.type === 'circle' ? 'circle-opacity' : 'fill-opacity';
			mapa?.setPaintProperty(definicao.id, propriedade, percentual / 100);
		}
	}

	function reordenar(id: number, deslocamento: -1 | 1) {
		camadas = moverCamada(camadas, id, deslocamento);
		sincronizarOrdemNoMapa();
	}

	// Âncora da ordem no mapa de agora (fundo, rasters, vetores, alertas): satélite e raster entram por ela.
	function ancoraDosDadosNoMapa(): string | undefined {
		return ancoraDosDados((mapa?.getStyle().layers ?? []).map((camada) => camada.id));
	}

	// Devolve true só quando o satélite ficou ligado: a ligação tenta de novo nas falhas. Pedido de fundo neutro no meio
	// da ligação cancela: o satélite criado é parado e nada entra no mapa.
	async function ligarSatelite(aindaValido: () => boolean): Promise<boolean> {
		if (fundo) return true;
		if (!mapa || !catalogo?.fundo_google?.chave || !catalogo.fundo_google.origem) return false;
		const mapaAtual = mapa;
		let criado: FundoOnline | undefined;
		// Só o que entrou no mapa vai para a limpeza: se algo falhar no meio, a próxima tentativa começa do zero.
		const fontesAdicionadas: string[] = [];
		const camadasAdicionadas: string[] = [];
		try {
			const modulo = await import('../../../../../lib/mapa/fundo-google');
			criado = await modulo.criarFundo({ chave: catalogo.fundo_google.chave, origem: catalogo.fundo_google.origem });
			if (!aindaValido()) {
				criado.parar?.();
				return false;
			}
			for (const [id, fonte] of Object.entries(criado.fontes)) {
				mapaAtual.addSource(id, fonte as RasterSourceSpecification);
				fontesAdicionadas.push(id);
			}
			// Satélite entra abaixo dos rasters e das camadas de dados; os alertas seguem por cima (sincronizarOrdemNoMapa).
			const antesDoFundo = ancoraDosDadosNoMapa();
			for (const camada of criado.camadas) {
				mapaAtual.addLayer(camada as LayerSpecification, antesDoFundo);
				camadasAdicionadas.push(camada.id);
			}
			if (elementoCredito) criado.aoCriarMapa(mapaAtual as unknown as MapaFundo, { dados: elementoCredito });
			fundo = criado;
				satelite = true;
				idsDoSatelite = { fontes: fontesAdicionadas, camadas: camadasAdicionadas };
			mensagem = 'Satélite ligado.';
			return true;
		} catch (erro) {
			// A mensagem ao usuário é genérica; o motivo real (CSP, rede, sessão recusada) vai ao console para diagnóstico.
			console.error('Falha ao ligar o satélite:', erro);
			// Falha no meio: para o que subiu e tira do mapa, para a próxima tentativa não achar um fundo pela metade.
			criado?.parar?.();
			for (const id of camadasAdicionadas) if (mapaAtual.getLayer(id)) mapaAtual.removeLayer(id);
			for (const id of fontesAdicionadas) if (mapaAtual.getSource(id)) mapaAtual.removeSource(id);
			fundo = undefined;
			mensagem = 'Não foi possível ligar o satélite.';
			return false;
		}
	}

	// Fundo neutro: para o satélite, tira as camadas e fontes dele do mapa e limpa o crédito. Sem satélite ligado, não faz nada.
function fundoNeutro() {
	// Registra a escolha antes de tudo: uma ligação do satélite ainda em curso não pode ligá-lo depois.
	ligacaoSatelite.cancelar();
	if (!fundo || !mapa) return;
	fundo.parar?.();
	for (const id of idsDoSatelite.camadas) if (mapa.getLayer(id)) mapa.removeLayer(id);
	for (const id of idsDoSatelite.fontes) if (mapa.getSource(id)) mapa.removeSource(id);
	fundo = undefined;
	satelite = false;
	idsDoSatelite = { fontes: [], camadas: [] };
	if (elementoCredito) elementoCredito.textContent = '';
	mensagem = 'Fundo neutro.';
}

// Um clique por ligação: o segundo clique enquanto criarFundo roda não cria outra sessão nem outra fonte.
	const ligacaoSatelite = criarLigacaoDoSatelite(ligarSatelite);

	function minhaLocalizacao() {
		if (!navigator.geolocation) {
			mensagem = 'Geolocalização não disponível.';
			return;
		}
		navigator.geolocation.getCurrentPosition(
			(posicao) => mapa?.flyTo({ center: [posicao.coords.longitude, posicao.coords.latitude], zoom: 15 }),
			() => (mensagem = 'Não foi possível obter sua localização.')
		);
	}

	// Escolher uma área na árvore grava `?area=` (e fica na aba Divisão), como o link do Django (`_destino_da_escolha`).
	// `noScroll` e `keepFocus` não existem no tipo de goto desta versão do SvelteKit: a rolagem volta à posição de antes da troca.
	function escolherArea(id: number) {
		const posicao = window.scrollY;
		void goto(`?aba=divisao&area=${id}`, { replaceState: true }).then(() => window.scrollTo(0, posicao));
	}

	// Carrega só a ficha da área escolhida. 404 é área que a pessoa não alcança ou que não existe: sem ficha e sem erro, como o Django.
	let versaoFicha = 0;
	async function carregarFichaDaArea(alvo: { empresa: string; fazenda: string }, area: number) {
		const versao = ++versaoFicha;
		estadoFichaArea = 'carregando';
		try {
			const resposta = await fetch(urlDaFichaDaArea(alvo.empresa, alvo.fazenda, area), { credentials: 'same-origin' });
			if (versao !== versaoFicha) return;
			if (irParaLoginSeVencida(resposta)) return;
			if (resposta.status === 404) {
				fichaArea = null;
				estadoFichaArea = 'vazia';
				return;
			}
			if (!resposta.ok) throw new Error('ficha indisponivel');
			const corpo: unknown = await resposta.json();
			// Depois do await: a área trocada enquanto o corpo chegava não pode ser sobrescrita pela antiga.
			if (versao !== versaoFicha) return;
			fichaArea = lerFichaDaArea(corpo);
			estadoFichaArea = 'pronta';
		} catch {
			if (versao !== versaoFicha) return;
			fichaArea = null;
			estadoFichaArea = 'erro';
		}
	}

	// Os ids vêm da rota, não de `ids` (preenchido só quando catálogo e camadas carregam): se só o GeoJSON falha, a ficha segue.
	$effect(() => {
		const alvo = idsDaFazenda;
		const area = aba === 'divisao' ? areaEscolhida : null;
		if (alvo === null || area === null) {
			versaoFicha++;
			fichaArea = null;
			estadoFichaArea = 'vazia';
			return;
		}
		void carregarFichaDaArea(alvo, area);
	});

	async function carregarArvore(empresa: string, fazenda: string) {
		try {
			const resposta = await fetch(`/empresa/${empresa}/fazenda/${fazenda}/arvore`, { credentials: 'same-origin' });
			if (!resposta.ok) throw new Error('arvore indisponivel');
			arvore = lerArvore(await resposta.json());
			estadoArvore = 'pronta';
		} catch {
			// A divisão falha sozinha: o mapa segue, e o painel mostra o próprio erro.
			estadoArvore = 'erro';
		}
	}

	async function carregar(empresa: string, fazenda: string, mapaAtual: MapLibreMapa) {
		// A Divisão carrega por conta própria: falha no catálogo ou nas camadas não deixa a aba presa em "Carregando".
		void carregarArvore(empresa, fazenda);
		const [respostaCatalogo, respostaCamadas] = await Promise.all([
			fetch(`/empresa/${empresa}/fazenda/${fazenda}/catalogo`, { credentials: 'same-origin' }),
			fetch(`/empresa/${empresa}/fazenda/${fazenda}/camadas.geojson`, { credentials: 'same-origin' })
		]);
		// Sessão vencida: o fetch segue o redirect para /entrar e recebe HTML 200. Vai ao login, como o SSR antigo.
		if (sessaoVencida(respostaCatalogo) || sessaoVencida(respostaCamadas)) {
			window.location.assign(urlDeLoginPorSessao(`${window.location.pathname}${window.location.search}`));
			return;
		}
		// Sem permissão (403) mostra o texto do Django; inexistente e fora do escopo chegam como 404 e caem no erro genérico.
		if (respostaCatalogo.status === 403 || respostaCamadas.status === 403) {
			semPermissao = true;
			throw new Error(TEXTO_SEM_PERMISSAO);
		}
		if (!respostaCatalogo.ok) throw new Error('Não foi possível carregar o catálogo.');
		if (!respostaCamadas.ok) throw new Error('Não foi possível carregar as camadas.');
		const corpoCatalogo: unknown = await respostaCatalogo.json();
		const catalogoLido = lerCatalogo(corpoCatalogo);
		const dadosLidos = lerDados(await respostaCamadas.json());
		rasters = lerRasters(corpoCatalogo && typeof corpoCatalogo === 'object' ? (corpoCatalogo as { rasters?: unknown }).rasters : undefined);
		ids = { empresa, fazenda };
		catalogo = catalogoLido;
		dados = dadosLidos;
		camadas = renumerar(camadasOrdenadas(catalogoLido.camadas));
		titulo = catalogoLido.fazenda.nome;
		void carregarNomeEmpresa(empresa);
		instalarCamadas(mapaAtual);
		instalarAlertasNoMapa(mapaAtual, dadosLidos.alertas);
		mapaAtual.on('click', (evento) => {
			fichaBruta = feicoesNoPonto(evento);
			void consultarPonto(evento.lngLat.lng, evento.lngLat.lat);
		});
		const centro = mapaAtual.getCenter();
		coordenadaDoPonteiro = textoDaCoordenadaDoPonteiro(centro.lat, centro.lng) ?? '';
		mapaAtual.on('mousemove', (evento) => {
			coordenadaDoPonteiro = textoDaCoordenadaDoPonteiro(evento.lngLat.lat, evento.lngLat.lng) ?? '';
		});
		enquadrarExtensao();
		texto('Mapa pronto.');
	}

	onMount(() => {
		const parametros = lerParametrosDaFazenda(page.params);
		if (!parametros) {
			texto('Endereço da fazenda inválido.');
			return;
		}
		let removerMapa: (() => void) | undefined;
		void (async () => {
			// O worker do MapLibre é um asset do build (URL com `?url`): sem isso o navegador não o acha e as feições não processam.
			const [{ Map: MapLibre, setWorkerUrl }, { default: urlDoWorker }] = await Promise.all([
				import('maplibre-gl'),
				import('maplibre-gl/dist/maplibre-gl-worker.mjs?url')
			]);
			if (desmontado || !elementoMapa) return;
			setWorkerUrl(urlDoWorker);
			const mapaAtual = new MapLibre({
				container: elementoMapa,
				center: [-48, -15],
				zoom: 3,
				style: { version: 8, sources: {}, layers: [] },
				attributionControl: false
			});
			mapa = mapaAtual;
			(elementoMapa as HTMLElement & { mapa?: MapLibreMapa }).mapa = mapaAtual;
			removerMapa = () => mapaAtual.remove();
			mapaAtual.on('load', () => {
				if (carregado) return;
				carregado = true;
				carregar(parametros.empresa, parametros.fazenda, mapaAtual).catch((erro: unknown) => {
					falhaCarga = true;
					texto(erro instanceof Error ? erro.message : 'Não foi possível carregar o mapa.');
				});
			});
		})();
		return () => {
			desmontado = true;
			removerMapa?.();
		};
	});

	onDestroy(() => {
		fundo?.parar?.();
	});
</script>

<svelte:head>
	<title>{titulo} — Mapa · GeoPortal</title>
</svelte:head>

{#snippet estadoRaster(resposta: RespostaCoordenada)}
	<p class="estado-raster" data-estado={resposta.estado}>{textoDoEstadoCoordenada(resposta.estado)}</p>
	{#if resposta.valor}
		<dl class="valor-raster">
			<dt>Valor</dt>
			<dd>{`${resposta.valor.valor} ${semInformacao(resposta.valor.unidade)}`}</dd>
			<dt>Origem</dt>
			<dd>{resposta.valor.origem}</dd>
			<dt>Camada</dt>
			<dd>{semInformacao(resposta.valor.camada)}</dd>
			<dt>Fonte</dt>
			<dd>{semInformacao(resposta.valor.fonte)}</dd>
			<dt>Data</dt>
			<dd>{semInformacao(resposta.valor.dataReferencia)}</dd>
			<dt>Método</dt>
			<dd>{semInformacao(resposta.valor.metodo)}</dd>
		</dl>
	{/if}
{/snippet}

{#snippet arvoreDeNos(nos: NoArvore[])}
	<ul class="arvore-lista">
		{#each nos as no (no.id)}
			<li>
				<div class="arvore-linha">
					{#if no.filhos.length > 0}
						<button type="button" class="arvore-seta" aria-expanded={abertos.has(no.id)} aria-label={`Abrir ${no.nome}`} onclick={() => (abertos = alternarAberto(abertos, no.id))}>{abertos.has(no.id) ? '▾' : '▸'}</button>
					{:else}
						<span class="arvore-seta" aria-hidden="true"></span>
					{/if}
					<button type="button" class="arvore-nome" aria-pressed={areaEscolhida === no.id} onclick={() => escolherArea(no.id)}>{no.nome}</button>
						{#if idsDaFazenda}
							<a class="abrir-subarea" href={urlDaSubarea(idsDaFazenda.empresa, idsDaFazenda.fazenda, no.id)} aria-label={`Abrir a sub-área ${no.nome}`}>Abrir</a>
						{/if}
				</div>
				{#if no.filhos.length > 0 && abertos.has(no.id)}
					{@render arvoreDeNos(no.filhos)}
				{/if}
			</li>
		{/each}
	</ul>
{/snippet}

<svelte:window onkeydown={aoPressionarTecla} />

<main id="aplicacao-mapa">
	<header class="cabecalho-mapa">
		<nav class="trilha" aria-label="Você está em">
			<ol>
				<li>{semInformacao(nomeEmpresa)}</li>
				<li aria-hidden="true">/</li>
				<li aria-current="page">{titulo}</li>
			</ol>
		</nav>
		<div class="identidade-fazenda">
			<h1 id="titulo-fazenda">{titulo}</h1>
				{#if catalogo?.fazenda.arquivada}<span class="selo-arquivada">Arquivada</span>{/if}
			<p class="meta-fazenda">{semInformacao(catalogo?.fazenda.municipio)} · {semInformacao(catalogo?.fazenda.area)} · fonte: {semInformacao(catalogo?.fazenda.area_fonte)} · atualizado em {semInformacao(dataDaAreaBr(catalogo?.fazenda.area_data))}</p>
		</div>
		<div class="acoes-fazenda">
			<button id="compartilhar" type="button" onclick={copiarLink}>Compartilhar</button>
			<p id="aviso-copia" role="status" aria-live="polite">{avisoCopia}</p>
		</div>
		<p id="status-mapa" role="status" aria-live="polite">{status}</p>
	</header>
	<nav class="abas-fazenda" aria-label="Seções da fazenda">
		<ul>
			{#each barraDeAbas as item (item.valor)}
				<li>
					<a id={`link-aba-${item.valor}`} href={item.href} aria-current={item.atual ? 'page' : undefined} data-sveltekit-noscroll>
						{item.rotulo}{#if item.contador !== null}<span class="contador-aba">{item.contador}</span>{/if}
					</a>
				</li>
			{/each}
		</ul>
	</nav>
	{#if semPermissao}
		<p id="sem-permissao" role="alert" class="aviso-permissao">{TEXTO_SEM_PERMISSAO}</p>
	{/if}
	<div class="barra-mapa" hidden={aba !== 'mapa'}>
		<button id="minha-localizacao" type="button" onclick={minhaLocalizacao}>Centralizar na minha posição</button>
		<div class="zoom-mapa" role="group" aria-label="Zoom do mapa">
			<button id="zoom-mais" type="button" onclick={aproximar}>Aproximar</button>
			<button id="zoom-menos" type="button" onclick={afastar}>Afastar</button>
			<button id="enquadrar" type="button" onclick={enquadrarExtensao}>Enquadrar a fazenda</button>
		</div>
		<div class="fundo-mapa" role="group" aria-label="Fundo do mapa" hidden={!googleAtivo}>
			<button id="fundo-neutro" type="button" aria-pressed={!satelite} onclick={fundoNeutro}>Fundo neutro</button>
				<button id="fundo-google" type="button" aria-label="Satélite" aria-pressed={satelite} onclick={() => ligacaoSatelite.clicar()}>Satélite</button>
		</div>
		<p id="mensagem-mapa" role="alert" aria-live="polite">{mensagem}</p>
	</div>
	<div class="estrutura-mapa" data-camadas-abertas={camadasAbertas} hidden={aba !== 'mapa'}>
		<aside aria-label="Camadas" class="painel-camadas" hidden={!camadasAbertas}>
			<div class="cabecalho-painel">
				<h2>Camadas</h2>
				<button id="recolher-camadas" type="button" onclick={() => (camadasAbertas = false)}>Recolher camadas</button>
			</div>
			<ul id="lista-camadas">
				{#each camadas as camada (camada.id)}
					<li>
						<label>
							<input
								type="checkbox"
								data-camada-id={camada.id}
								aria-label={`Ligar ${camada.nome}`}
								checked={visiveis.includes(camada.id)}
								onchange={(evento) => ligarCamada(camada, evento.currentTarget.checked)}
							/>
							<span>{semInformacao(camada.nome)}</span>
						</label>
						<input
							type="range"
							min="0"
							max="100"
							step="5"
							value={percentualDeOpacidade(camada.estilo.transparencia)}
							aria-label={`Opacidade de ${camada.nome}, em porcentagem`}
							oninput={(evento) => opacidade(camada, Number(evento.currentTarget.value))}
						/>
						<button type="button" onclick={() => reordenar(camada.id, -1)}>Subir</button>
						<button type="button" onclick={() => reordenar(camada.id, 1)}>Descer</button>
					</li>
				{/each}
			</ul>
			<h2>Rasters</h2>
			{#if rasters.length === 0}
				<p class="estado-raster">Sem dados</p>
			{:else}
				<ul id="lista-rasters">
					{#each rasters as raster (raster.id)}
						<li>
							<label>
								<input
									type="checkbox"
									data-raster-id={raster.id}
									aria-label={`Ligar raster ${raster.nome}`}
									checked={rastersLigados.includes(raster.id)}
									onchange={(evento) => ligarRaster(raster, evento.currentTarget.checked)}
								/>
								<span>{semInformacao(raster.nome)}</span>
							</label>
							<small>{semInformacao(raster.unidade)} · {semInformacao(raster.fonte)} · {semInformacao(raster.dataReferencia)} · {semInformacao(raster.metodo)}</small>
						</li>
					{/each}
				</ul>
			{/if}
			<h2>Legenda</h2>
			<ul id="legenda">
				{#each legenda as camada (camada.id)}
					<li data-camada-id={camada.id} style:border-left-color={camada.estilo.cor}>{semInformacao(camada.nome)}</li>
				{/each}
				{#if alertas.length > 0}
					<li id="legenda-alertas" style:border-left-color="#b91c1c">Alertas</li>
				{/if}
			</ul>
			<section id="alertas" aria-label="Alertas">
				{#each grupos.leitura as alerta (alerta.id)}
					<p data-visibilidade="leitura"><strong>{`${alerta.tipo} — ${alerta.estado}`}</strong><span>{`: ${alerta.motivo}`}</span></p>
				{/each}
				{#if grupos.detalhe.length > 0}
					<h3>Detalhe técnico</h3>
					{#each grupos.detalhe as alerta (alerta.id)}
						<p data-visibilidade="detalhe_tecnico"><strong>{`${alerta.tipo} — ${alerta.estado}`}</strong><span>{`: ${alerta.motivo}`}</span></p>
					{/each}
				{/if}
			</section>
			<section id="busca" aria-label="Buscar na fazenda">
				<h2>Buscar</h2>
				<form onsubmit={(evento) => { evento.preventDefault(); void buscar(1); }}>
					<label>
						Tipo de busca
						<select bind:value={alvoBusca}>
							<option value="feicao">Feição</option>
							<option value="atributo">Atributo</option>
							<option value="imovel">Imóvel</option>
						</select>
					</label>
					<label>
						Texto
						<input type="search" bind:value={textoBusca} />
					</label>
					<button type="submit">Buscar</button>
				</form>
				{#if erroBusca}<p role="alert" class="erro-campo">{erroBusca}</p>{/if}
				{#if carregandoBusca}<p role="status">Buscando…</p>{/if}
				{#if resultadoBusca && paginacaoBusca}
					{#if resultadoBusca.total === 0}
						<p id="busca-vazia" class="estado-raster">Sem dados</p>
					{:else}
						<p id="total-busca">{resultadoBusca.total} resultado(s) · página {resultadoBusca.pagina} de {paginacaoBusca.total_paginas}</p>
						<ul id="resultados-busca">
							{#each resultadoBusca.itens as item (`${item.tipo}-${item.identificador}`)}
								<li>
									<strong>{rotuloDoAlvo(item.tipo as AlvoBusca)}</strong>
									<span>{` ${item.identificador} · ${item.nome}`}</span>
									{#if item.valor !== null}<span>{` · valor ${item.valor}`}</span>{/if}
									<small>{` ${item.origem} · unidade: ${semInformacao(item.unidade)} · fonte: ${semInformacao(item.fonte)} · data: ${semInformacao(dataDaAreaBr(item.dataReferencia))} · método: ${semInformacao(item.metodo)}`}</small>
								</li>
							{/each}
						</ul>
						<button type="button" disabled={paginacaoBusca.anterior === null} onclick={() => paginacaoBusca.anterior !== null && buscar(paginacaoBusca.anterior)}>Página anterior</button>
						<button type="button" disabled={paginacaoBusca.proxima === null} onclick={() => paginacaoBusca.proxima !== null && buscar(paginacaoBusca.proxima)}>Próxima página</button>
					{/if}
				{/if}
			</section>
			<section id="coordenada" aria-label="Coordenada">
				<h2>Coordenada</h2>
				<form onsubmit={(evento) => { evento.preventDefault(); void consultarCoordenada(); }}>
					<label>
						Sistema
						<select bind:value={crsCoordenada}>
							<option value="EPSG:4326">WGS 84 (EPSG:4326)</option>
							<option value="EPSG:4674">SIRGAS 2000 (EPSG:4674)</option>
						</select>
					</label>
					<label>
						Longitude
						<input inputmode="decimal" bind:value={lonCoordenada} />
					</label>
					<label>
						Latitude
						<input inputmode="decimal" bind:value={latCoordenada} />
					</label>
					<button type="submit">Consultar coordenada</button>
				</form>
				{#if erroCoordenada}<p role="alert" class="erro-campo">{erroCoordenada}</p>{/if}
				{#if carregandoCoordenada}<p role="status">Consultando…</p>{/if}
				{#if resultadoCoordenada}{@render estadoRaster(resultadoCoordenada)}{/if}
			</section>
		</aside>
		<div class="coluna-mapa">
			{#if !camadasAbertas}
				<button id="reabrir-camadas" type="button" onclick={() => (camadasAbertas = true)}>Camadas</button>
			{/if}
			<div class="quadro-mapa">
				<section bind:this={elementoMapa} id="mapa" aria-label="Mapa da fazenda"></section>
				<p id="coordenada-ponteiro" data-coordenadas>{coordenadaDoPonteiro}</p>
			</div>
			<p id="consulta-vazia" hidden={ficha.length > 0}>{TEXTO_CONSULTA_VAZIA}</p>
			{#if resultadoPonto}
				<section id="raster-ponto" aria-label="Raster no ponto">{@render estadoRaster(resultadoPonto)}</section>
			{/if}
		</div>
	</div>
	<section id="aba-divisao" aria-label="Divisão da fazenda" class="painel-divisao" hidden={aba !== 'divisao'}>
		<h2>Divisão da fazenda</h2>
		{#if estadoArvore === 'carregando'}
			<p class="estado-divisao">Carregando divisão…</p>
		{:else if estadoArvore === 'erro'}
			<p class="estado-divisao erro-divisao" role="alert">Não foi possível carregar a divisão da fazenda.</p>
		{:else if totalSubareas === 0}
			<p class="estado-divisao">Sem sub-áreas cadastradas.</p>
		{:else}
			<p class="estado-divisao">{totalSubareas} áreas</p>
			{@render arvoreDeNos(arvore)}
		{/if}
		<section id="ficha-area" aria-label="Ficha da área" class="ficha-area">
			{#if areaEscolhida === null}
				<p id="ficha-area-vazia">Escolha uma área na árvore para ver a ficha, as fontes e as ressalvas.</p>
			{:else if estadoFichaArea === 'carregando'}
				<p class="estado-divisao">Carregando ficha…</p>
			{:else if estadoFichaArea === 'erro'}
				<p class="estado-divisao erro-divisao" role="alert">Não foi possível carregar a ficha da área.</p>
			{:else if fichaArea !== null}
				<h3>{fichaArea.nome}</h3>
				{#if fichaArea.arquivada}<span class="selo-arquivada">Arquivada</span>{/if}
				<dl>
					{#each linhasDaFicha(fichaArea) as [rotulo, valor], indice (indice)}
						<dt>{rotulo}</dt>
						<dd>{valor}</dd>
					{/each}
				</dl>
			{/if}
		</section>
	</section>
	<section id="aba-camadas" aria-label="Camadas da fazenda" hidden={aba !== 'camadas'}>
		<h2>Camadas da fazenda</h2>
		{#if catalogo === null && falhaCarga}
			<p class="estado-raster erro-divisao" role="alert">Não foi possível carregar as camadas da fazenda.</p>
		{:else if catalogo === null}
			<p class="estado-raster">Carregando camadas…</p>
		{:else if camadas.length === 0}
			<p id="sem-camadas">Sem camadas ainda</p>
			<p>Envie um shapefile, KML ou GeoJSON para a fazenda.</p>
		{:else}
			<!-- Colunas do Django (fazenda.py COLUNAS_CAMADAS), menos Situação: ela vem da revisão vigente (spec 015/024), que o Rust ainda não tem. -->
			<!-- Versão, Enviada em e Por: "Sem informação" quando ausentes (nunca zero). -->

			<table id="tabela-camadas-fazenda" class="tabela-camadas">
				<caption>Camadas da fazenda</caption>
				<thead>
					<tr>
						<th scope="col">Camada</th>
						<th scope="col">Versão</th>
						<th scope="col" class="alinhar-direita">Feições</th>
						<th scope="col">Enviada em</th>
						<th scope="col">Por</th>
					</tr>
				</thead>
				<tbody>
					{#each camadas as camada (camada.id)}
						<tr>
							<td>{semInformacao(camada.nome)}</td>
							<td>{camada.versao === null || camada.versao === undefined ? SEM_INFORMACAO : `v${camada.versao}`}</td>
							<td class="alinhar-direita">{camada.feicoes ?? SEM_INFORMACAO}</td>
							<td>{semInformacao(dataDaAreaBr(camada.enviada_em))}</td>
							<td>{semInformacao(camada.enviada_por)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		{/if}
	</section>
	<!-- Ficha da feição fica com o mapa (no Django é flutuante dentro do componente do mapa): sai de cena com a aba. -->
	<section id="ficha" aria-label="Ficha da feição" hidden={ficha.length === 0 || aba !== 'mapa'}>
		<div class="cabecalho-ficha">
			<h2>Ficha</h2>
			<button id="fechar-ficha" type="button" onclick={fecharFicha}>Fechar ficha</button>
		</div>
		<div id="ficha-itens">
			<!-- Chave = a mesma de fichaDasFeicoes (id do valor + camada + feição + atributo): dois valores do mesmo atributo na feição não colidem. -->
			{#each ficha as feicao (chaveDaFeicao(feicao))}
				<dl>
					{#each CAMPOS_FICHA as [chave, rotulo] (chave)}
						<dt>{rotulo}</dt>
						<dd>{semInformacao(feicao.properties[chave])}</dd>
					{/each}
				</dl>
			{/each}
		</div>
	</section>
	<p id="credito-fundo" role="note" aria-label="Crédito do fundo" bind:this={elementoCredito}></p>
</main>

<style>
	* {
		box-sizing: border-box;
	}
	main {
		padding: 12px;
		max-width: 1600px;
		margin: auto;
		font-family: var(--fonte-texto, system-ui, sans-serif);
		color: var(--cinza-800, #2a2f2b);
	}
	.cabecalho-mapa,
	.barra-mapa,
	.acoes-fazenda {
		display: flex;
		gap: 8px;
		align-items: center;
		flex-wrap: wrap;
	}
	.cabecalho-mapa {
		justify-content: space-between;
	}
	.meta-fazenda {
		margin: 0;
		color: var(--cinza-500, #6b736d);
	}
	/* `hidden` tem de vencer o display de cada bloco (grid no mapa); sem isso a aba trocada continua na tela. */
	[hidden] {
		display: none !important;
	}
	.abas-fazenda ul {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		list-style: none;
		padding: 0;
		margin: 8px 0;
	}
	.abas-fazenda a[aria-current='page'] {
		font-weight: 700;
		text-decoration: underline;
	}
	.contador-aba {
		margin-left: 4px;
		font-size: 0.875em;
	}
	.abrir-subarea {
		margin-left: 8px;
	}
	.ficha-area dl {
		display: grid;
		grid-template-columns: max-content minmax(0, 1fr);
		gap: 4px 12px;
	}
	.ficha-area dd {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.tabela-camadas {
		width: 100%;
		border-collapse: collapse;
	}
	.tabela-camadas th,
	.tabela-camadas td {
		padding: 6px 8px;
		border-bottom: 1px solid var(--cinza-200, #e0e3e0);
		text-align: left;
	}
	.tabela-camadas .alinhar-direita {
		text-align: right;
	}
	.estrutura-mapa {
		display: grid;
		grid-template-columns: minmax(220px, 260px) minmax(0, 1fr) minmax(180px, 220px);
		gap: 12px;
	}
	.estrutura-mapa[data-camadas-abertas='false'] {
		grid-template-columns: minmax(0, 1fr) minmax(180px, 220px);
	}
	aside {
		border: 1px solid var(--cinza-200, #e0e3e0);
		border-radius: 8px;
		padding: 10px;
		overflow: auto;
		max-height: 70vh;
	}
	.cabecalho-painel {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 8px;
	}
	.coluna-mapa {
		position: relative;
		min-width: 0;
	}
	#reabrir-camadas {
		position: absolute;
		top: 8px;
		left: 8px;
		z-index: 2;
	}
	#lista-camadas {
		list-style: none;
		padding: 0;
		margin: 0;
	}
	#lista-camadas li {
		display: grid;
		gap: 6px;
		padding: 8px 0;
		border-bottom: 1px solid var(--cinza-200, #e0e3e0);
	}
	#lista-camadas label {
		display: flex;
		gap: 6px;
		align-items: center;
	}
	#legenda {
		list-style: none;
		padding: 0;
		margin: 0;
	}
	#legenda li {
		border-left: 12px solid;
		padding: 3px 6px;
		margin: 4px 0;
	}
	#mapa {
		height: 70vh;
		min-height: 320px;
		background: #dfe8df;
	}
	/* Sobre o mapa, canto inferior direito: não recebe toque, para o mapa seguir clicável (telas.md 012, linha 134). */
	.quadro-mapa {
		position: relative;
	}
	#coordenada-ponteiro {
		position: absolute;
		right: 8px;
		bottom: 8px;
		z-index: 2;
		margin: 0;
		padding: 2px 8px;
		border-radius: 4px;
		background: rgba(255, 255, 255, 0.85);
		font-family: monospace;
		font-size: 12px;
		pointer-events: none;
	}
	#consulta-vazia {
		margin: 8px 0 0;
		color: var(--cinza-500, #6b736d);
	}
	.arvore-lista {
		list-style: none;
		padding: 0 0 0 12px;
		margin: 0;
	}
	.arvore-linha {
		display: flex;
		align-items: center;
		gap: 4px;
	}
	.arvore-seta {
		width: 24px;
		min-width: 24px;
		height: 24px;
		padding: 0;
		border: 0;
		background: transparent;
		cursor: pointer;
	}
	.arvore-nome {
		text-align: left;
		padding: 4px;
		border: 0;
		background: transparent;
		cursor: pointer;
	}
	.arvore-nome[aria-pressed='true'] {
		font-weight: 700;
	}
	.estado-divisao {
		color: var(--cinza-500, #6b736d);
	}
	.erro-divisao,
	.aviso-permissao {
		color: var(--vermelho-500, #d93a26);
	}
	.selo-arquivada {
			border: 1px solid var(--cinza-300, #cbd0cc);
			border-radius: 999px;
			padding: 2px 10px;
			color: var(--cinza-500, #6b736d);
		}
		#ficha {
		border: 1px solid var(--cinza-200, #e0e3e0);
		margin-top: 12px;
		padding: 10px;
	}
	#ficha-itens {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
		gap: 12px;
	}
	dl {
		margin: 0;
		border: 1px solid var(--cinza-200, #e0e3e0);
		padding: 8px;
	}
	dt {
		font-weight: 700;
	}
	dd {
		margin: 0 0 6px;
		overflow-wrap: anywhere;
	}
	#mensagem-mapa {
		color: var(--vermelho-500, #d93a26);
	}
	button {
		min-height: 44px;
		min-width: 44px;
		padding: 6px 12px;
		border: 1px solid var(--cinza-300, #cbd0cc);
		border-radius: 6px;
		background: var(--cinza-0, #fff);
		color: var(--cinza-800, #2a2f2b);
		cursor: pointer;
	}
	@media (max-width: 64rem) {
		.estrutura-mapa,
		.estrutura-mapa[data-camadas-abertas='false'] {
			grid-template-columns: 1fr;
		}
		/* No celular o mapa vem primeiro (enquadramento acima do painel, como telas.md); camadas e divisão descem. */
		.coluna-mapa {
			order: 1;
		}
		.painel-camadas {
			order: 2;
			max-height: none;
		}
		.painel-divisao {
			order: 3;
			max-height: none;
		}
	}
	.trilha ol {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		list-style: none;
		padding: 0;
		margin: 0;
		color: var(--cinza-500, #6b736d);
	}
	.cabecalho-ficha {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 8px;
	}
	/* Abaixo de 48 rem a ficha é uma folha na largura toda, do topo de 25% da janela até a base (aproximação: a
	   referência do telas.md é 25% da altura do mapa; inferência a confirmar). Cobre o painel; fechar devolve os controles. */
	@media (max-width: 48rem) {
		#ficha {
			position: fixed;
			top: 25vh;
			right: 0;
			bottom: 0;
			left: 0;
			z-index: 5;
			margin: 0;
			overflow: auto;
			border-radius: 12px 12px 0 0;
			background: var(--cinza-0, #fff);
		}
	}
	@media (max-width: 600px) {
		main {
			padding: 8px;
		}
		#mapa {
			height: 55vh;
			min-height: 280px;
		}
	}
</style>
