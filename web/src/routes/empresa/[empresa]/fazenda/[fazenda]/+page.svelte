<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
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
	import { alertasPorVisibilidade, dataDaAreaBr, detalheDaCamada, textoDaMetaDaFazenda } from '../../../../../lib/mapa/modelo';
	import { comPrazo, FALHA_CAMADAS, TEMPO_LIMITE_CAMADAS_MS } from '../../../../../lib/mapa/prazo';
	import { erroDoMapaEhFatal } from '../../../../../lib/mapa/erro';
	import { alternarAberto, contarSubareas, lerArquivadas, lerArvore, lerNivelUm, textoDoSubtituloDivisao, type NoArvore, type SubareaArquivada } from '../../../../../lib/mapa/arvore';
	import { geolocalizacaoDisponivel, MENSAGEM_SEM_POSICAO, pedirPosicao } from '../../../../../lib/mapa/posicao';
	import { LOGO_GOOGLE } from '../../../../../lib/mapa/logo';
	import { abasDaFazenda, lerAba } from '../../../../../lib/mapa/abas';
	import Icone from '../../../../../lib/icones/Icone.svelte';
	import { definirTrilhaDoTopo } from '../../../../../lib/casca/trilha.svelte';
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
	import { ajustarMargemDaCamera, centralizarNoToque, enquadrarFazenda } from '../../../../../lib/mapa/camera';
		import { TEXTO_FICHA_VAZIA, textoDasCoordenadasDaConsulta } from '../../../../../lib/mapa/consulta';
	import type { FundoOnline, MapaFundo } from '../../../../../lib/mapa/fundo-google';
	import { ancoraDosDados, criarLigacaoDoSatelite } from '../../../../../lib/mapa/satelite';
	import { sessaoVencida, urlDeLoginPorSessao } from '../../../../../lib/acesso/sessao';
	import { buscarEscopo } from '../../../../../lib/escopo/escopo';

	// Tolerância de toque para linha e ponto (pixels): o clique não precisa acertar o traço em cheio.
	const TOLERANCIA_DE_TOQUE_PX = 6;
	// Textos do Django (servidor/projeto/templates/componentes/mapa.html, P6 e P7 da spec 020).
	const TEXTO_SEM_PERMISSAO = 'Você não tem permissão para ver esta região.';
	const TEXTO_CONSULTA_VAZIA = 'Escolha um ponto no mapa para consultar.';
	// Só estas duas mensagens de 400/404 da consulta de coordenada chegam à tela; o resto vira o texto genérico.
	const MENSAGENS_COORDENADA_PROPRIAS = ['Coordenada inválida.', 'Ponto fora do alcance desta fazenda.'];

	let status = $state('Mapa carregando.');
	let mensagem = $state('');
	let titulo = $state('Mapa da fazenda');
	// Nome da empresa da trilha: vem do /escopo (o catálogo da fazenda não traz o nome da empresa). Vazio = "Sem informação".
	let nomeEmpresa = $state('');
	let podeArquivarFazenda = $state(false);
	// Trilha do topo da casca (texto, sem link, como casca.html:60): empresa e fazenda. Sem nome da empresa, "Sem informação".
	$effect(() => {
		definirTrilhaDoTopo([semInformacao(nomeEmpresa), titulo]);
		return () => definirTrilhaDoTopo([]);
	});
	let catalogo = $state<Catalogo | null>(null);
	// Falha no carregamento do catálogo ou das camadas: a aba Camadas mostra o erro em vez de "Carregando camadas…".
	let falhaCarga = $state(false);
	// Texto da falha mostrado no painel Camadas da aba Mapa (mesma frase do status, como o Django).
	let textoFalhaCarga = $state('');
	// Falha ao abrir o mapa (import do MapLibre ou WebGL): mostra o aviso do Django (componentes/mapa.html:31).
	let mapaIndisponivel = $state(false);
	let dados = $state<DadosCamadas | null>(null);
	let camadas = $state<CamadaCatalogo[]>([]);
	// Detalhe de cada camada no painel (mapa.js:313): "N polígonos · situação", das feições da própria camada.
	const detalhesDasCamadas = $derived(new Map(camadas.map((c) => [c.id, detalheDaCamada((dados?.features ?? []).filter((f) => f.properties.camada_id === c.id))])));
	let visiveis = $state<number[]>([]);
	let fichaBruta = $state<Feicao[]>([]);
	let camadasAbertas = $state(true);
	let semPermissao = $state(false);
	let avisoCopia = $state('');
	let arvore = $state<NoArvore[]>([]);
	let arquivadas = $state<SubareaArquivada[]>([]);
	let estadoArvore = $state<'carregando' | 'pronta' | 'erro'>('carregando');
	// Nível 1 da Divisão (Django fazenda.py:130): nome configurado e quantas sub-áreas são desse nível. Vem de /arvore.
	let nivelUm = $state<{ nome: string; quantidade: number } | null>(null);
	// Opacidade escolhida por camada (percentual): o rótulo "N%" acompanha o controle sem voltar ao valor da origem.
	let opacidadePct = $state<Record<number, number>>({});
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

	// Camada ligada no painel: o olho e a legenda seguem esta lista.
	function ligada(id: number): boolean {
		return visiveis.includes(id);
	}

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

	// Mapa da tela para a margem acompanhar a ficha (mapa.js: mapaDaTela). Nasce nulo: antes do mapa não há câmera.
	let mapaDaTela: MapLibreMapa | null = null;
	// Consulta aberta por qualquer toque (mapa.js mostrarFlutuante); com feição, a ficha mostra a seleção. Derivada: a margem acompanha.
	let consultaAberta = $state(false);
	let pontoDaConsulta = $state<{ lat: number; lng: number } | null>(null);
	const fichaAberta = $derived((ficha.length > 0 || consultaAberta) && aba === 'mapa');
		// Tela estreita (até 48 rem) medida no cliente. Com a folha aberta, painel de camadas e controles ficam inertes (mapa.js:422-424).
		let telaEstreita = $state(false);
		function medirTelaEstreita() {
			telaEstreita = window.matchMedia('(max-width: 48rem)').matches;
		}
	// A margem recebe `aberta` como argumento: o $effect lê fichaAberta antes da guarda de mapaDaTela (1ª execução sem mapa).
	function ajustarMargemDaTela(aberta: boolean) {
		if (mapaDaTela) ajustarMargemDaCamera(mapaDaTela, window.innerWidth, mapaDaTela.getContainer().clientHeight, aberta);
	}
	$effect(() => {
		ajustarMargemDaTela(fichaAberta);
	});

	function enquadrarExtensao() {
		const caixa = envelope(dados?.features ?? []);
		if (!caixa || !mapa) return;
		// Mesma margem do Django (mapa.js:572 e :640): o painel de camadas e a ficha aberta em tela estreita não cobrem a extensão.
		enquadrarFazenda(mapa, caixa, window.innerWidth, mapa.getContainer().clientHeight, fichaAberta);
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
			if (resposta.status === 400) throw new Error(MENSAGENS_COORDENADA_PROPRIAS[0]);
			if (resposta.status === 404) throw new Error(MENSAGENS_COORDENADA_PROPRIAS[1]);
			if (!resposta.ok) throw new Error('Não foi possível consultar a coordenada.');
			const coordenada = lerRespostaCoordenada(await resposta.json());
			// Depois do corpo: uma coordenada trocada enquanto o corpo chegava não pode voltar a centralizar o mapa.
			if (geracao !== geracaoCoordenada) return;
			resultadoCoordenada = coordenada;
			mapa?.flyTo({ center: [lon, lat], zoom: 15 });
		} catch (falha) {
			if (geracao !== geracaoCoordenada) return;
			resultadoCoordenada = null;
			// Só as mensagens próprias de 400/404 passam; rede caída e demais falhas viram o texto genérico (sem "Failed to fetch").
			erroCoordenada = falha instanceof Error && MENSAGENS_COORDENADA_PROPRIAS.includes(falha.message) ? falha.message : 'Não foi possível consultar a coordenada.';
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
	async function carregarNomeEmpresa(empresaId: string, fazendaId: string) {
		const resultado = await buscarEscopo();
		const empresa = resultado.ok ? resultado.empresas.find((item) => String(item.id) === empresaId) : undefined;
		nomeEmpresa = empresa ? empresa.nome : '';
		const fazenda = empresa?.fazendas.find((item) => String(item.id) === fazendaId);
		podeArquivarFazenda = fazenda?.menu.arquivar === true;
	}

	// Ficha em folha (abaixo de 48 rem): fechar limpa a seleção; a ficha é derivada de fichaBruta.
	function fecharFicha() {
		fichaBruta = [];
		consultaAberta = false;
		pontoDaConsulta = null;
	}

	function aoPressionarTecla(evento: KeyboardEvent) {
		// Esc fecha a folha de qualquer consulta (com ou sem feição), só em tela estreita (mapa.js:576).
		if (evento.key !== 'Escape' || !fichaAberta) return;
		if (window.matchMedia('(max-width: 48rem)').matches) fecharFicha();
	}

	function ligarCamada(camada: CamadaCatalogo, ligada: boolean) {
		visiveis = ligada ? [...visiveis.filter((id) => id !== camada.id), camada.id] : visiveis.filter((id) => id !== camada.id);
		for (const id of idsDaCamada(camada)) mapa?.setLayoutProperty(id, 'visibility', ligada ? 'visible' : 'none');
		// Ligar ou desligar uma camada limpa a consulta (mapa.js limparConsulta :267-269): o resultado antigo não vale mais.
		fecharFicha();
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

	// Posição só depois do toque, no navegador (R24): opções e mensagens por código em lib/mapa/posicao.ts (mapa.js:190-205).
	function minhaLocalizacao() {
		mensagem = '';
		if (!geolocalizacaoDisponivel(window)) {
			mensagem = MENSAGEM_SEM_POSICAO;
			return;
		}
		pedirPosicao(
			navigator.geolocation,
			(centro) => mapa?.flyTo({ center: centro, zoom: 15 }),
			(texto) => (mensagem = texto)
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
			const corpo: unknown = await resposta.json();
			arvore = lerArvore(corpo);
			arquivadas = lerArquivadas(corpo);
			nivelUm = lerNivelUm(corpo);
			estadoArvore = 'pronta';
		} catch {
			// A divisão falha sozinha: o mapa segue, e o painel mostra o próprio erro.
			estadoArvore = 'erro';
		}
	}

	async function carregar(empresa: string, fazenda: string, mapaAtual: MapLibreMapa) {
		mapaDaTela = mapaAtual;
		// Troca de fazenda reaproveita o componente: a consulta da fazenda anterior não vale para esta.
		fecharFicha();
		// A Divisão carrega por conta própria: falha no catálogo ou nas camadas não deixa a aba presa em "Carregando".
		void carregarArvore(empresa, fazenda);
		// O prazo cobre os dois pedidos e a leitura dos corpos (como o Django, mapa.js:694-705). Corpo só é lido de resposta boa:
		// erro e sessão vencida seguem pelo status e pelo redirect, como antes.
		const { respostaCatalogo, respostaCamadas, corpoCatalogo, corpoCamadas } = await comPrazo(async (sinal) => {
			const opcoes: RequestInit = { credentials: 'same-origin', signal: sinal };
			// Rede caída e JSON quebrado viram o texto do Django (mapa.js:727-728); o erro cru do navegador ("Failed to fetch") não chega à tela.
			try {
				const [respostaCatalogo, respostaCamadas] = await Promise.all([
					fetch(`/empresa/${empresa}/fazenda/${fazenda}/catalogo`, opcoes),
					fetch(`/empresa/${empresa}/fazenda/${fazenda}/camadas.geojson`, opcoes)
				]);
				const boas = [respostaCatalogo, respostaCamadas].every((resposta) => resposta.ok && !sessaoVencida(resposta));
				const corpoCatalogo: unknown = boas ? await respostaCatalogo.json() : undefined;
				const corpoCamadas: unknown = boas ? await respostaCamadas.json() : undefined;
				return { respostaCatalogo, respostaCamadas, corpoCatalogo, corpoCamadas };
			} catch {
				throw new Error(FALHA_CAMADAS);
			}
		}, TEMPO_LIMITE_CAMADAS_MS, FALHA_CAMADAS);
		// Sessão vencida: o fetch segue o redirect para /entrar e recebe HTML 200. Vai ao login, como o SSR antigo.
		if (sessaoVencida(respostaCatalogo) || sessaoVencida(respostaCamadas)) {
			window.location.assign(urlDeLoginPorSessao(`${window.location.pathname}${window.location.search}`));
			return;
		}
		// Sem permissão (403 ou 404) é o texto do Django (mapa.js estadoDaResposta: 403 e 404 são "sem permissão").
		if ([respostaCatalogo.status, respostaCamadas.status].some((status) => status === 403 || status === 404)) {
			semPermissao = true;
			throw new Error(TEXTO_SEM_PERMISSAO);
		}
		if (!respostaCatalogo.ok) throw new Error('Não foi possível carregar o catálogo.');
		if (!respostaCamadas.ok) throw new Error('Não foi possível carregar as camadas.');
		const catalogoLido = lerCatalogo(corpoCatalogo);
		const dadosLidos = lerDados(corpoCamadas);
		rasters = lerRasters(corpoCatalogo && typeof corpoCatalogo === 'object' ? (corpoCatalogo as { rasters?: unknown }).rasters : undefined);
		ids = { empresa, fazenda };
		catalogo = catalogoLido;
		dados = dadosLidos;
		camadas = renumerar(camadasOrdenadas(catalogoLido.camadas));
		titulo = catalogoLido.fazenda.nome;
		void carregarNomeEmpresa(empresa, fazenda);
		instalarCamadas(mapaAtual);
		instalarAlertasNoMapa(mapaAtual, dadosLidos.alertas);
		mapaAtual.on('click', async (evento) => {
			fichaBruta = feicoesNoPonto(evento);
			consultaAberta = true;
			pontoDaConsulta = { lat: evento.lngLat.lat, lng: evento.lngLat.lng };
			void consultarPonto(evento.lngLat.lng, evento.lngLat.lat);
			// Depois do efeito da margem: um easeTo de padding depois dele cancelaria o centro do toque (mapa.js:665).
			await tick();
			centralizarNoToque(mapaAtual, evento.lngLat, window.innerWidth, mapaAtual.getContainer().clientHeight, fichaAberta);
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
		medirTelaEstreita();
			const parametros = lerParametrosDaFazenda(page.params);
		if (!parametros) {
			falhaCarga = true;
			textoFalhaCarga = 'Endereço da fazenda inválido.';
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
				});
			mapa = mapaAtual;
			(elementoMapa as HTMLElement & { mapa?: MapLibreMapa }).mapa = mapaAtual;
			removerMapa = () => mapaAtual.remove();
			// Erro fatal do motor (sem tile) mostra o aviso do Django (mapa.js:938); erro de tile não derruba o mapa.
				mapaAtual.on('error', (evento) => {
					if (erroDoMapaEhFatal(evento)) mapaIndisponivel = true;
				});
				mapaAtual.on('load', () => {
				if (carregado) return;
				carregado = true;
				carregar(parametros.empresa, parametros.fazenda, mapaAtual).catch((erro: unknown) => {
					falhaCarga = true;
					// Sem permissão mostra o próprio texto; forma errada e erro ao desenhar mostram o do Django (mapa.js:728).
					textoFalhaCarga = erro instanceof Error && erro.message === TEXTO_SEM_PERMISSAO ? TEXTO_SEM_PERMISSAO : FALHA_CAMADAS;
					texto(textoFalhaCarga);
				});
			});
		})().catch(() => {
			mapaIndisponivel = true;
			// Sem mapa, a aba Camadas não tem o que carregar: mostra o erro em vez de ficar em "Carregando camadas…".
			falhaCarga = true;
			textoFalhaCarga = 'Não foi possível abrir o mapa neste navegador.';
			texto(textoFalhaCarga);
		});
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
			<dt>Origem do valor</dt>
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

<svelte:window onkeydown={aoPressionarTecla} onresize={() => { medirTelaEstreita(); ajustarMargemDaTela(fichaAberta); }} />

<main id="aplicacao-mapa">
	<header class="ag-fazenda-cabecalho">
		<div class="ag-fazenda-cabecalho-linha">
			<div class="ag-fazenda-identidade">
				<div class="ag-fazenda-titulo">
					<h1 id="titulo-fazenda">{titulo}</h1>
					{#if catalogo?.fazenda.arquivada}<span class="ag-selo" data-tom="neutro"><span class="ag-selo-ponto" aria-hidden="true"></span>Arquivada</span>{:else if catalogo}<span class="ag-selo" data-tom="sucesso"><span class="ag-selo-ponto" aria-hidden="true"></span>Ativa</span>{/if}
				</div>
				<p class="ag-fazenda-meta">{textoDaMetaDaFazenda(catalogo)}</p>
			</div>
			<div class="ag-fazenda-acoes">
				{#if podeArquivarFazenda && idsDaFazenda}
					<a class="ag-botao" data-variante="secundario" data-tamanho="md" href={`/empresa/${idsDaFazenda.empresa}/fazenda/${idsDaFazenda.fazenda}/arquivar`}>Arquivar fazenda</a>
				{/if}
				<button id="compartilhar" class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={copiarLink}><Icone nome="share-2" />Compartilhar</button>
				<p id="aviso-copia" role="status" aria-live="polite">{avisoCopia}</p>
			</div>
		</div>
		<!-- Só para leitor de tela: o Django não mostra esta linha ("Mapa pronto." ficava visível sob o título, fora do desenho). -->
		<p id="status-mapa" class="so-leitor" role="status" aria-live="polite">{status}</p>
		<nav class="ag-abas" aria-label="Seções da fazenda">
			{#each barraDeAbas as item (item.valor)}
				<a class="ag-aba" id={`link-aba-${item.valor}`} href={item.href} aria-current={item.atual ? 'page' : undefined} data-sveltekit-noscroll>
					<Icone nome={item.icone} />{item.rotulo}{#if item.contador !== null}<span class="ag-aba-contador">{item.contador}</span>{/if}
				</a>
			{/each}
		</nav>
	</header>
	{#if semPermissao}
		<p id="sem-permissao" role="alert" class="aviso-permissao">{TEXTO_SEM_PERMISSAO}</p>
	{/if}
		{#if catalogo?.fazenda.arquivada}
			<div class="ag-aviso" data-tipo="aviso" id="aviso-arquivada"><div class="ag-aviso-corpo"><p class="ag-aviso-titulo">Fazenda arquivada</p><p class="ag-aviso-texto">Só leitura. Desarquive para editar.</p></div></div>
		{/if}
		<div class="ag-mapa-area-aba" hidden={aba !== 'mapa'}>
		<div class="ag-mapa-quadro regiao-mapa">
		{#if !camadasAbertas}
			<button id="reabrir-camadas" class="ag-botao ag-mapa-flutuante ag-mapa-reabrir" data-variante="secundario" data-tamanho="md" type="button" onclick={() => (camadasAbertas = true)}><Icone nome="layers" />Camadas</button>
		{/if}
		<aside aria-label="Camadas" class="ag-mapa-flutuante ag-camadas" hidden={!camadasAbertas} inert={fichaAberta && telaEstreita}>
			<div class="ag-camadas-topo">
				<h2>Camadas</h2>
				<div class="ag-camadas-acoes">
					<button id="recolher-camadas" class="ag-botao" data-variante="fantasma" data-tamanho="sm" data-icone="" type="button" onclick={() => (camadasAbertas = false)}><span class="so-leitor">Recolher camadas</span><Icone nome="panel-left-close" tamanho={16} /></button>
				</div>
			</div>
			<div class="ag-camadas-lista">
				<!-- Estado da carga no painel, como o Django (definirEstado em mapa.js): carregando ou a falha, visíveis na aba Mapa. -->
				{#if catalogo === null}
					{#if falhaCarga}
						<p id="estado-camadas-mapa" class="estado-raster erro-divisao" role="alert">{textoFalhaCarga}</p>
					{:else}
						<p id="estado-camadas-mapa" class="estado-raster" role="status">Carregando camadas…</p>
					{/if}
				{/if}
				<ul id="lista-camadas">
				{#each camadas as camada, posicao (camada.id)}
						{#if posicao === 0 || camadas[posicao - 1].grupo !== camada.grupo}
							<li class="ag-camadas-grupo">{camada.grupo}</li>
						{/if}
						<li class="ag-camada" data-oculta={ligada(camada.id) ? undefined : ''}>
							<span class="ag-camada-amostra" style:background={camada.estilo.cor} aria-hidden="true"></span>
							<span class="ag-camada-nome"><b>{semInformacao(camada.nome)}</b><span class="ag-camada-detalhe">{detalhesDasCamadas.get(camada.id)}</span></span>
							<button type="button" class="ag-botao" data-variante="fantasma" data-tamanho="sm" data-olho data-camada-id={camada.id} aria-pressed={ligada(camada.id) ? 'true' : 'false'} onclick={() => ligarCamada(camada, !ligada(camada.id))}>
								<span class="so-leitor">{ligada(camada.id) ? 'Ocultar' : 'Mostrar'} {semInformacao(camada.nome)}</span>
								<Icone nome={ligada(camada.id) ? 'eye' : 'eye-off'} tamanho={16} />
							</button>
							<label class="ag-camada-opacidade" hidden={!ligada(camada.id)}>
								<span class="so-leitor">Opacidade de {semInformacao(camada.nome)}</span>
								<input
									type="range"
									min="0"
									max="100"
									step="5"
									value={opacidadePct[camada.id] ?? percentualDeOpacidade(camada.estilo.transparencia)}
									aria-label={`Opacidade de ${camada.nome}, em porcentagem`}
									oninput={(evento) => { opacidadePct[camada.id] = Number(evento.currentTarget.value); opacidade(camada, opacidadePct[camada.id]); }}
								/>
								<span class="ag-camada-opacidade-valor">{opacidadePct[camada.id] ?? percentualDeOpacidade(camada.estilo.transparencia)}%</span>
							</label>
							<div class="ag-camada-ordem">
								<button type="button" class="ag-botao botao-camada" data-variante="secundario" data-tamanho="md" aria-label={`Subir ${camada.nome} na ordem de desenho`} onclick={() => reordenar(camada.id, -1)}>Subir</button>
								<button type="button" class="ag-botao botao-camada" data-variante="secundario" data-tamanho="md" aria-label={`Descer ${camada.nome} na ordem de desenho`} onclick={() => reordenar(camada.id, 1)}>Descer</button>
							</div>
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
					<button type="submit" class="ag-botao" data-variante="secundario" data-tamanho="md">Buscar</button>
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
						<button type="button" class="ag-botao" data-variante="secundario" data-tamanho="md" disabled={paginacaoBusca.anterior === null} onclick={() => paginacaoBusca.anterior !== null && buscar(paginacaoBusca.anterior)}>Página anterior</button>
						<button type="button" class="ag-botao" data-variante="secundario" data-tamanho="md" disabled={paginacaoBusca.proxima === null} onclick={() => paginacaoBusca.proxima !== null && buscar(paginacaoBusca.proxima)}>Próxima página</button>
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
					<button type="submit" class="ag-botao" data-variante="secundario" data-tamanho="md">Consultar coordenada</button>
				</form>
				{#if erroCoordenada}<p role="alert" class="erro-campo">{erroCoordenada}</p>{/if}
				{#if carregandoCoordenada}<p role="status">Consultando…</p>{/if}
				{#if resultadoCoordenada}{@render estadoRaster(resultadoCoordenada)}{/if}
			</section>
			</div>
		</aside>
		{#if mapaIndisponivel}<div id="aviso-mapa-indisponivel" class="ag-aviso" data-tipo="aviso"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">Não foi possível abrir o mapa neste navegador.</p></div></div>{/if}
		<section bind:this={elementoMapa} id="mapa" class="mapa" aria-label="Mapa da fazenda"></section>
		<div class="ag-mapa-controles" inert={fichaAberta && telaEstreita}>
			<p id="coordenada-ponteiro" class="ag-mapa-coordenadas" data-coordenadas>{coordenadaDoPonteiro}</p>
			<button id="minha-localizacao" class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={minhaLocalizacao}>Centralizar na minha posição</button>
			<div class="ag-mapa-flutuante ag-mapa-zoom" role="group" aria-label="Zoom do mapa">
				<button id="zoom-mais" class="ag-botao ag-mapa-zoom-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={aproximar}><span class="so-leitor">Aproximar</span><Icone nome="plus" /></button>
				<button id="zoom-menos" class="ag-botao ag-mapa-zoom-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={afastar}><span class="so-leitor">Afastar</span><Icone nome="minus" /></button>
				<button id="enquadrar" class="ag-botao ag-mapa-zoom-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={enquadrarExtensao}><span class="so-leitor">Enquadrar a fazenda</span><Icone nome="scan" /></button>
			</div>
		</div>
		<div class="ag-mapa-flutuante ag-mapa-fundo-seletor" role="group" aria-label="Fundo do mapa" hidden={!googleAtivo}>
			<button id="fundo-neutro" class="ag-botao" data-variante="secundario" data-tamanho="sm" type="button" aria-pressed={!satelite} onclick={fundoNeutro}>Neutro</button>
			<button id="fundo-google" class="ag-botao" data-variante="secundario" data-tamanho="sm" type="button" aria-label="Satélite" aria-pressed={satelite} onclick={() => ligacaoSatelite.clicar()}>Satélite</button>
		</div>
		<aside id="ficha" class="ag-mapa-flutuante ag-ficha-flutuante" aria-label="Ficha da feição" hidden={!fichaAberta}>
			<div class="ag-ficha-flutuante-topo">
				<div class="ag-ficha-flutuante-texto"><h2 class="ag-ficha-nome">Ficha técnica</h2></div>
				<button id="fechar-ficha" class="ag-botao" data-variante="fantasma" data-tamanho="sm" type="button" data-fechar-ficha onclick={fecharFicha}><span class="so-leitor">Fechar ficha</span><Icone nome="x" tamanho={16} /></button>
			</div>
			<div class="ag-ficha-flutuante-corpo" id="ficha-itens">
				{#if ficha.length === 0 && pontoDaConsulta}
					<p data-coordenadas-consulta>{textoDasCoordenadasDaConsulta(pontoDaConsulta.lat, pontoDaConsulta.lng)}</p>
					<p>Sem informação.</p>
					<p>{TEXTO_FICHA_VAZIA}</p>
				{/if}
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
		</aside>
		</div>
		<p id="mensagem-mapa" role="alert" aria-live="polite">{mensagem}</p>
		<p id="consulta-vazia" hidden={fichaAberta}>{TEXTO_CONSULTA_VAZIA}</p>
		{#if resultadoPonto}
			<section id="raster-ponto" aria-label="Raster no ponto">{@render estadoRaster(resultadoPonto)}</section>
		{/if}
		</div>
	<section id="aba-divisao" aria-label="Divisão da fazenda" class="ag-painel painel-divisao" hidden={aba !== 'divisao'}>
		<header class="ag-painel-topo"><div><h2>Divisão da fazenda</h2></div></header>
		<div class="ag-painel-corpo">
		{#if estadoArvore === 'carregando'}
			<p class="estado-divisao">Carregando divisão…</p>
		{:else if estadoArvore === 'erro'}
			<p class="estado-divisao erro-divisao" role="alert">Não foi possível carregar a divisão da fazenda.</p>
		{:else if totalSubareas === 0}
			<p class="estado-divisao">Sem sub-áreas cadastradas.</p>
		{:else}
			{#if nivelUm}<p class="estado-divisao">{textoDoSubtituloDivisao(nivelUm.nome, nivelUm.quantidade, totalSubareas)}</p>{/if}
			{@render arvoreDeNos(arvore)}
		{/if}
		{#if arquivadas.length > 0}
			<section class="ag-painel" id="painel-arquivadas">
				<header class="ag-painel-topo"><div><h2>Arquivadas</h2></div></header>
				<div class="ag-painel-corpo">
					<div class="ag-tabela-wrap">
						<table class="ag-tabela ag-tabela-arquivadas">
							<caption class="so-leitor">Sub-áreas arquivadas</caption>
							<tbody>
								{#each arquivadas as item (item.id)}
									<tr>
										<td>
											<div class="ag-celula-principal">
												{#if idsDaFazenda}
													<a href={urlDaSubarea(idsDaFazenda.empresa, idsDaFazenda.fazenda, item.id)}>{item.nome}</a>
												{:else}
													<span>{item.nome}</span>
												{/if}
											</div>
										</td>
										<td class="ag-celula-acoes">
											{#if item.podeDesarquivar && idsDaFazenda}
												<a class="ag-botao" data-variante="secundario" data-tamanho="sm" href={`/empresa/${idsDaFazenda.empresa}/fazenda/${idsDaFazenda.fazenda}/sub-area/${item.id}/desarquivar`}>Desarquivar</a>
											{/if}
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				</div>
			</section>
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
		</div>
	</section>
	<section id="aba-camadas" aria-label="Camadas da fazenda" class="ag-painel" hidden={aba !== 'camadas'}>
		<header class="ag-painel-topo"><div><h2>Camadas da fazenda</h2></div></header>
		<div class="ag-painel-corpo">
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
		</div>
	</section>
	<p id="credito-fundo" class="credito-fundo" role="note" aria-label="Crédito do fundo" hidden={!satelite}><img class="mapa-logo-google" src={LOGO_GOOGLE} alt="Google Maps" width="98" height="18" /> <span>Google Maps</span> <span bind:this={elementoCredito}></span></p>
</main>

<style>
	main {
		padding: 12px;
		max-width: 1600px;
		margin: auto;
		font-family: var(--fonte-texto, system-ui, sans-serif);
		color: var(--cinza-800, #2a2f2b);
	}
	.abrir-subarea {
		margin-left: 8px;
	}
	.so-leitor {
		position: absolute;
		width: 1px;
		height: 1px;
		margin: -1px;
		padding: 0;
		overflow: hidden;
		clip: rect(0 0 0 0);
		white-space: nowrap;
		border: 0;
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
	/* Com id na frente, `.ag-camada-opacidade[hidden]` perderia para `#lista-camadas label` (display:flex): o id entra no seletor. */
	#lista-camadas label[hidden] {
		display: none;
	}
	/* Camada oculta: o Django esmaecia o nome com opacity 0.45 (servidor/.../styles/mapa.css:12), que dá 2,59:1 sobre o branco
	   (axe color-contrast, WCAG 1.4.3). Aqui só a amostra segue esmaecida (é decorativa, aria-hidden); o nome vira texto secundário (5,99:1). */
	.ag-camada[data-oculta] .ag-camada-nome {
		opacity: 1;
		color: var(--texto-secundario);
	}
	/* Mesmo visual do Django (camadas.css:33 e agrion-proprio.css:260): botões de ordem secundários, de 44 px de toque. */
	.ag-camada-ordem {
		grid-column: 1 / -1;
		display: flex;
		gap: 6px;
	}
	.botao-camada {
		min-height: 44px;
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
	/* O mapa ocupa o quadro (agrion-proprio.css, .ag-mapa-quadro, 520 px no mínimo): assim os flutuantes do Django se ancoram ao mapa inteiro. */
	#mapa {
		flex: 1 1 auto;
		width: 100%;
		background: #dfe8df;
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
	@media (max-width: 600px) {
		main {
			padding: 8px;
		}
	}
	.credito-fundo { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 0; padding: 10px 10px 5px; font-size: 0.875rem; color: var(--texto-secundario); }
	.credito-fundo[hidden] { display: none; }
	.mapa-logo-google { height: 18px; width: auto; }
	.ag-camadas-grupo { list-style: none; font-size: 0.75rem; color: var(--texto-secundario); margin: 8px 0 2px; }
	.ag-camada-amostra { display: inline-block; width: 12px; height: 12px; border-radius: 2px; margin-right: 6px; vertical-align: middle; }
</style>
