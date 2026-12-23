<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import type { GeoJSONSourceSpecification, LayerSpecification, Map as MapLibreMapa, MapMouseEvent, RasterSourceSpecification } from 'maplibre-gl';
	import 'maplibre-gl/dist/maplibre-gl.css';
	import { page } from '$app/state';
	import {
		alertasNoMapa,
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
		type Alerta,
		type Catalogo,
		type CamadaCatalogo,
		type DadosCamadas,
		type Feicao
	} from '../../../../../lib/mapa/modelo';
	import { lerParametrosDaFazenda } from '../../../../../lib/mapa/rota';
	import type { FundoOnline, MapaFundo } from '../../../../../lib/mapa/fundo-google';
	import { ligarUmaVez } from '../../../../../lib/mapa/satelite';
	import { sessaoVencida, urlDeLoginPorSessao } from '../../../../../lib/acesso/sessao';

	// Tolerância de toque para linha e ponto (pixels): o clique não precisa acertar o traço em cheio.
	const TOLERANCIA_DE_TOQUE_PX = 6;

	let status = $state('Mapa carregando.');
	let mensagem = $state('');
	let titulo = $state('Mapa da fazenda');
	let catalogo = $state<Catalogo | null>(null);
	let dados = $state<DadosCamadas | null>(null);
	let camadas = $state<CamadaCatalogo[]>([]);
	let visiveis = $state<number[]>([]);
	let fichaBruta = $state<Feicao[]>([]);

	// Ficha e legenda são derivadas: mudar a ordem das camadas reordena as duas sem código extra.
	const ficha = $derived(fichaDasFeicoes(fichaBruta, camadas));
	const legenda = $derived(camadas.filter((camada) => visiveis.includes(camada.id)));
	const alertas = $derived<Alerta[]>(dados?.alertas ?? []);
	const googleAtivo = $derived(catalogo?.fundo_google?.ativo === true);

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

	function ligarCamada(camada: CamadaCatalogo, ligada: boolean) {
		visiveis = ligada ? [...visiveis.filter((id) => id !== camada.id), camada.id] : visiveis.filter((id) => id !== camada.id);
		for (const id of idsDaCamada(camada)) mapa?.setLayoutProperty(id, 'visibility', ligada ? 'visible' : 'none');
		fichaBruta = [];
	}

	function transparencia(camada: CamadaCatalogo, valor: number) {
		for (const definicao of definicoesDeCamada(camada)) {
			const propriedade = definicao.type === 'line' ? 'line-opacity' : definicao.type === 'circle' ? 'circle-opacity' : 'fill-opacity';
			mapa?.setPaintProperty(definicao.id, propriedade, valor);
		}
	}

	function reordenar(id: number, deslocamento: -1 | 1) {
		camadas = moverCamada(camadas, id, deslocamento);
		sincronizarOrdemNoMapa();
	}

	// Devolve true só quando o satélite ficou ligado: o ligarUmaVez tenta de novo nas falhas.
	async function ligarSatelite(): Promise<boolean> {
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
			for (const [id, fonte] of Object.entries(criado.fontes)) {
				mapaAtual.addSource(id, fonte as RasterSourceSpecification);
				fontesAdicionadas.push(id);
			}
			// Satélite entra abaixo das camadas de dados; os alertas seguem por cima (sincronizarOrdemNoMapa).
			const primeiraDeDados = (mapaAtual.getStyle().layers ?? []).find((camada) => camada.id.startsWith('camada-'))?.id;
			const antesDoFundo = primeiraDeDados ?? (mapaAtual.getLayer('alertas-destaque') ? 'alertas-destaque' : undefined);
			for (const camada of criado.camadas) {
				mapaAtual.addLayer(camada as LayerSpecification, antesDoFundo);
				camadasAdicionadas.push(camada.id);
			}
			if (elementoCredito) criado.aoCriarMapa(mapaAtual as unknown as MapaFundo, { dados: elementoCredito });
			fundo = criado;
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

	// Um clique por ligação: o segundo clique enquanto criarFundo roda não cria outra sessão nem outra fonte.
	const ligarSateliteUmaVez = ligarUmaVez(ligarSatelite);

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

	async function carregar(empresa: string, fazenda: string, mapaAtual: MapLibreMapa) {
		const [respostaCatalogo, respostaCamadas] = await Promise.all([
			fetch(`/empresa/${empresa}/fazenda/${fazenda}/catalogo`, { credentials: 'same-origin' }),
			fetch(`/empresa/${empresa}/fazenda/${fazenda}/camadas.geojson`, { credentials: 'same-origin' })
		]);
		// Sessão vencida: o fetch segue o redirect para /entrar e recebe HTML 200. Vai ao login, como o SSR antigo.
		if (sessaoVencida(respostaCatalogo) || sessaoVencida(respostaCamadas)) {
			window.location.assign(urlDeLoginPorSessao(`${window.location.pathname}${window.location.search}`));
			return;
		}
		if (!respostaCatalogo.ok) throw new Error('Não foi possível carregar o catálogo.');
		if (!respostaCamadas.ok) throw new Error('Não foi possível carregar as camadas.');
		const catalogoLido = lerCatalogo(await respostaCatalogo.json());
		const dadosLidos = lerDados(await respostaCamadas.json());
		catalogo = catalogoLido;
		dados = dadosLidos;
		camadas = renumerar(camadasOrdenadas(catalogoLido.camadas));
		titulo = catalogoLido.fazenda.nome;
		instalarCamadas(mapaAtual);
		instalarAlertasNoMapa(mapaAtual, dadosLidos.alertas);
		mapaAtual.on('click', (evento) => {
			fichaBruta = feicoesNoPonto(evento);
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
				carregar(parametros.empresa, parametros.fazenda, mapaAtual).catch((erro: unknown) =>
					texto(erro instanceof Error ? erro.message : 'Não foi possível carregar o mapa.')
				);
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

<main id="aplicacao-mapa">
	<header class="cabecalho-mapa">
		<h1 id="titulo-fazenda">{titulo}</h1>
		<p id="status-mapa" role="status" aria-live="polite">{status}</p>
	</header>
	<div class="barra-mapa">
		<button id="enquadrar" type="button" onclick={enquadrarExtensao}>Enquadrar extensão</button>
		<button id="minha-localizacao" type="button" onclick={minhaLocalizacao}>Minha localização</button>
		<button id="fundo-google" type="button" hidden={!googleAtivo} onclick={ligarSateliteUmaVez}>Satélite</button>
		<p id="mensagem-mapa" role="alert" aria-live="polite">{mensagem}</p>
	</div>
	<div class="estrutura-mapa">
		<aside aria-label="Camadas">
			<h2>Camadas</h2>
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
							max="1"
							step="0.05"
							value={camada.estilo.transparencia}
							aria-label={`Transparência ${camada.nome}`}
							oninput={(evento) => transparencia(camada, Number(evento.currentTarget.value))}
						/>
						<button type="button" onclick={() => reordenar(camada.id, -1)}>Subir</button>
						<button type="button" onclick={() => reordenar(camada.id, 1)}>Descer</button>
					</li>
				{/each}
			</ul>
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
				{#each alertas as alerta (alerta.id)}
					<p><strong>{`${alerta.tipo} — ${alerta.estado}`}</strong><span>{`: ${alerta.motivo}`}</span></p>
				{/each}
			</section>
		</aside>
		<section bind:this={elementoMapa} id="mapa" aria-label="Mapa da fazenda"></section>
	</div>
	<section id="ficha" aria-label="Ficha da feição" hidden={ficha.length === 0}>
		<h2>Ficha</h2>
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
	}
	.cabecalho-mapa,
	.barra-mapa {
		display: flex;
		gap: 8px;
		align-items: baseline;
		flex-wrap: wrap;
	}
	.estrutura-mapa {
		display: grid;
		grid-template-columns: minmax(220px, 280px) 1fr;
		gap: 12px;
	}
	aside {
		border: 1px solid #bbb;
		padding: 10px;
		overflow: auto;
		max-height: 70vh;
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
		border-bottom: 1px solid #ddd;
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
	#ficha {
		border: 1px solid #bbb;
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
		border: 1px solid #ddd;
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
		color: #8a1c1c;
	}
	@media (max-width: 600px) {
		main {
			padding: 8px;
		}
		.estrutura-mapa {
			grid-template-columns: 1fr;
		}
		aside {
			max-height: none;
			order: 2;
		}
		#mapa {
			height: 55vh;
			min-height: 280px;
		}
	}
</style>
