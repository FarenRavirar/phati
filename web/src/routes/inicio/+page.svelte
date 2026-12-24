<script lang="ts">
	import Casca from '../../lib/casca/Casca.svelte';
	// Tokens da 012 (cores, espaçamento, tipografia), lidos do próprio build do Django: sem cópia e sem CDN.
	import '../../../../servidor/projeto/static/projeto/agrion/tokens/colors.css';
	import '../../../../servidor/projeto/static/projeto/agrion/tokens/spacing.css';
	import '../../../../servidor/projeto/static/projeto/agrion/tokens/typography.css';
</script>

<svelte:head>
	<title>Início · GeoPortal</title>
</svelte:head>

<!-- Tela de "/" para quem tem sessão (T6.1, decisão do mantenedor de 2026-12-23): o seletor de escopo está na casca. -->
<Casca>
	<h1>Início</h1>
	<p>Escolha uma fazenda na lista ao lado para abrir o mapa.</p>
</Casca>
