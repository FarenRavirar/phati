<script lang="ts">
	import Casca from '../../lib/casca/Casca.svelte';
</script>

<svelte:head>
	<title>Início · GeoPortal</title>
</svelte:head>

<!-- Tela de "/" para quem tem sessão (T6.1, decisão do mantenedor de 2026-12-23): o seletor de escopo está na casca. -->
<Casca>
	<h1>Início</h1>
	<p>Escolha uma fazenda na lista ao lado para abrir o mapa.</p>
</Casca>
