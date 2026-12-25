<script lang="ts">
	import { page } from '$app/state';
	import { textosDeErro } from '../lib/erro/textos';
	import Publica from '../lib/molde/Publica.svelte';

	// O axum devolve esta casca com o status real; o texto vem do status, nunca de dado da URL.
	const texto = $derived(textosDeErro(page.status));
</script>

<svelte:head>
	<title>{texto.titulo} · GeoPortal</title>
</svelte:head>

<Publica>
	<div class="ag-cabecalho">
		<div class="ag-cabecalho-texto">
			<div class="ag-cabecalho-titulo"><h1>{texto.titulo}</h1></div>
		</div>
	</div>
	<div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{texto.aviso}</p></div></div>
	<a class="ag-botao" data-variante="primario" data-tamanho="md" href="/">Voltar ao início</a>
</Publica>
