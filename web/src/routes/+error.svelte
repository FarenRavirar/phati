<script lang="ts">
	import { page } from '$app/state';
	import { textosDeErro } from '../lib/erro/textos';

	// O axum devolve esta casca com o status real; o texto vem do status, nunca de dado da URL.
	const texto = $derived(textosDeErro(page.status));
</script>

<svelte:head>
	<title>{texto.titulo} · GeoPortal</title>
</svelte:head>

<main>
	<h1>{texto.titulo}</h1>
	<p role="alert">{texto.aviso}</p>
	<p><a href="/">Voltar ao início</a></p>
</main>
