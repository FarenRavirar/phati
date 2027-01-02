<script lang="ts">
	import type { Snippet } from 'svelte';

	// Molde do formulário de escrita do território: campos vêm por `children`; envio, erro e bloqueio ficam aqui.
	// Envio desligado sem token, enquanto envia, e sem nome carregado (`pronto` falso): evita envio duplicado e nome vazio.
	let {
		titulo,
		rotuloEnvio,
		cancelarHref,
		pronto,
		enviando,
		erro,
		aoEnviar,
		children
	}: {
		titulo: string;
		rotuloEnvio: string;
		cancelarHref: string;
		pronto: boolean;
		enviando: boolean;
		erro: string;
		aoEnviar: (evento: SubmitEvent) => void;
		children: Snippet;
	} = $props();
</script>

<section class="ag-painel">
	<div class="ag-painel-topo"><h1>{titulo}</h1></div>
	<div class="ag-painel-corpo">
		{#if erro}
			<div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div></div>
		{/if}
		<form onsubmit={aoEnviar} novalidate>
			{@render children()}
			<div class="ag-painel-rodape">
				<button class="ag-botao" data-variante="primario" data-tamanho="md" type="submit" disabled={!pronto || enviando}>{rotuloEnvio}</button>
				<!-- data-sveltekit-reload: o cancelar volta à página do mapa; a CSP do satélite vem do documento (fazenda.rs, connect-src). -->
				<a class="ag-botao" data-variante="secundario" data-tamanho="md" href={cancelarHref} data-sveltekit-reload>Cancelar</a>
			</div>
		</form>
	</div>
</section>
