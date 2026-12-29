<script lang="ts">
	import { onMount, tick } from 'svelte';
	import Casca from '../../../lib/casca/Casca.svelte';
	import { definirTrilhaDoTopo } from '../../../lib/casca/trilha.svelte';
	import { urlDeLoginPorSessao } from '../../../lib/acesso/sessao';
	import {
		acaoConviteEnviado,
		buscarEnviados,
		mensagemDeFalha,
		paginar,
		TEXTOS,
		type ConviteEnviado
	} from '../../../lib/convites/convites';
	import ListaConvitesEnviados from '../../../lib/convites/ListaConvitesEnviados.svelte';
	import { page } from '$app/state';

	let itens = $state<ConviteEnviado[]>([]);
	let pagina = $state(1);
	let carregando = $state(true);
	let falha = $state(false);
	let ocupado = $state<number | null>(null);
	let aviso = $state('');
	let erro = $state('');
	let cabecalho = $state<HTMLElement | undefined>();

	// Paginação no cliente (paginar): a API devolve a lista inteira; a página atual vem do estado.
	const visivel = $derived(paginar(itens, pagina));

	onMount(() => {
		definirTrilhaDoTopo(['Gestão', 'Pessoas']);
		void carregar();
		return () => definirTrilhaDoTopo([]);
	});

	function irParaLogin() {
		window.location.assign(urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`));
	}

	async function carregar() {
		carregando = true;
		const resultado = await buscarEnviados();
		carregando = false;
		if (resultado.ok) {
			itens = resultado.itens;
			falha = false;
		} else if (resultado.motivo === 'sessao') {
			irParaLogin();
		} else {
			falha = true;
		}
	}

	async function acao(convite: ConviteEnviado, tipo: 'cancelar' | 'reenviar') {
		ocupado = convite.id;
		aviso = '';
		erro = '';
		// O bloqueio dura até a releitura terminar (sucesso ou falha): senão os botões reativam sobre a lista velha.
		try {
			const resultado = await acaoConviteEnviado(convite.id, tipo);
			if (resultado.ok) {
				aviso = tipo === 'cancelar' ? TEXTOS.cancelado : TEXTOS.reenviado;
			} else if (resultado.motivo === 'sessao') {
				irParaLogin();
				return;
			} else {
				erro = mensagemDeFalha(resultado, 'enviado');
			}
			// Depois da ação, a lista é lida de novo (o convite cancelado sai dela).
			await carregar();
		} finally {
			ocupado = null;
		}
		// A lista some e volta na releitura: o foco vai para o cabeçalho fixo, que não se perde com ela.
		await tick();
		cabecalho?.focus();
	}
</script>

<svelte:head>
	<title>Convites pendentes · GeoPortal</title>
</svelte:head>

<Casca>
	<div class="ag-cabecalho" tabindex="-1" bind:this={cabecalho}>
		<div class="ag-cabecalho-texto">
			<div class="ag-cabecalho-titulo"><h1>Pessoas</h1></div>
		</div>
	</div>

	{#if aviso}
		<div class="ag-aviso-resultado"><div class="ag-aviso" data-tipo="sucesso" role="status"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{aviso}</p></div></div></div>
	{/if}
	{#if erro}
		<div class="ag-aviso-resultado"><div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div></div></div>
	{/if}

	<nav class="ag-abas abas-convites" aria-label="Seções de pessoas">
		<span aria-current="page">Convites pendentes ({itens.length})</span>
	</nav>

	<section class="ag-painel" data-sem-margem="">
		{#if carregando}
			<p class="ag-painel-corpo" role="status">{TEXTOS.carregandoPendentes}</p>
		{:else if falha}
			<p class="ag-painel-corpo" role="alert">{TEXTOS.falhaCarregar}</p>
		{:else if itens.length === 0}
			<div class="ag-vazio"><p class="ag-vazio-texto">{TEXTOS.vazioPendentes}</p></div>
		{:else}
			<ListaConvitesEnviados itens={visivel.itens} {ocupado} onacao={acao} />
			<div class="ag-fazendas-rodape">
				<span>{visivel.total} {visivel.total === 1 ? 'convite' : 'convites'}</span>
				<span class="ag-fazendas-paginas">
					<button class="ag-botao" data-variante="secundario" data-tamanho="sm" type="button" disabled={visivel.pagina <= 1} onclick={() => (pagina = visivel.pagina - 1)}>Anterior</button>
					<button class="ag-botao" data-variante="secundario" data-tamanho="sm" type="button" disabled={visivel.pagina >= visivel.paginas} onclick={() => (pagina = visivel.pagina + 1)}>Próxima</button>
				</span>
			</div>
		{/if}
	</section>
</Casca>

<style>
	/* Respiro entre as abas e o cartão da lista (sem ele, a linha da aba encosta na borda do cartão). */
	.abas-convites {
		margin-bottom: var(--espaco-4);
	}
</style>
