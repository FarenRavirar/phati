<script lang="ts">
	import { onMount } from 'svelte';
	import Casca from '../../lib/casca/Casca.svelte';
	import { urlDeLoginPorSessao } from '../../lib/acesso/sessao';
	import {
		buscarEnviados,
		buscarRecebidos,
		mensagemDeFalha,
		responderConvite,
		TEXTOS,
		type ConviteRecebido
	} from '../../lib/convites/convites';
	import ConvitesRecebidos from '../../lib/convites/ConvitesRecebidos.svelte';
	import { pedirRecarregarEscopo } from '../../lib/escopo/versao.svelte';
	import { page } from '$app/state';

	let convites = $state<ConviteRecebido[]>([]);
	let falhaConvites = $state(false);
	let pendentes = $state(0);
	let ocupado = $state<number | null>(null);
	let aviso = $state('');
	let erro = $state('');

	onMount(() => {
		void carregarConvites();
		void carregarPendentes();
	});

	function irParaLogin() {
		window.location.assign(urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`));
	}

	async function carregarConvites() {
		const resultado = await buscarRecebidos();
		if (resultado.ok) {
			convites = resultado.itens;
			falhaConvites = false;
		} else if (resultado.motivo === 'sessao') {
			irParaLogin();
		} else {
			// Falha não pode parecer "sem convites": a tela mostra o erro no lugar do painel.
			falhaConvites = true;
		}
	}

	// Link "Convites pendentes (n)": só aparece com 1 ou mais; falha desse GET não derruba a tela.
	async function carregarPendentes() {
		// O total da API (paginada) é a contagem: a página 1 sozinha não serve para o número.
		const resultado = await buscarEnviados();
		if (resultado.ok) pendentes = resultado.lista.total;
		else if (resultado.motivo === 'sessao') irParaLogin();
	}

	async function responder(convite: ConviteRecebido, acao: 'aceitar' | 'recusar') {
		ocupado = convite.id;
		aviso = '';
		erro = '';
		// O bloqueio dura até a releitura terminar (sucesso ou falha): senão os botões reativam sobre a lista velha.
		try {
			const resultado = await responderConvite(convite.id, acao);
			if (resultado.ok) {
				aviso = acao === 'aceitar' ? TEXTOS.aceito(convite.empresa_nome) : TEXTOS.recusado;
				// Convite aceito cria acesso: o seletor da casca lê o /escopo de novo, sem perder este aviso.
				if (acao === 'aceitar') pedirRecarregarEscopo();
			} else if (resultado.motivo === 'sessao') {
				irParaLogin();
				return;
			} else {
				erro = mensagemDeFalha(resultado, 'recebido');
			}
			// Depois de responder, a lista é lida de novo: o convite respondido sai dela.
			await carregarConvites();
		} finally {
			ocupado = null;
		}
	}
</script>

<svelte:head>
	<title>Início · GeoPortal</title>
</svelte:head>

<!-- Tela de "/" para quem tem sessão (T6.1, decisão do mantenedor de 2026-12-23): o seletor de escopo está na casca. -->
<Casca>
	<h1>Início</h1>
	<p>Escolha uma fazenda na lista ao lado para abrir o mapa.</p>

	{#if aviso}
		<div class="ag-aviso-resultado"><div class="ag-aviso" data-tipo="sucesso" role="status"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{aviso}</p></div></div></div>
	{/if}
	{#if erro}
		<div class="ag-aviso-resultado"><div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div></div></div>
	{/if}

	{#if falhaConvites}
		<div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{TEXTOS.falhaCarregar}</p></div></div>
	{:else if convites.length > 0}
		<section class="ag-painel" data-sem-margem="">
			<header class="ag-painel-topo">
				<div>
					<h2>{TEXTOS.tituloInicio}</h2>
					<p class="ag-painel-sub">{TEXTOS.subtituloInicio(convites.length)}</p>
				</div>
			</header>
			<div class="ag-painel-corpo">
				<ConvitesRecebidos itens={convites} {ocupado} onresponder={responder} />
			</div>
		</section>
	{/if}

	{#if pendentes > 0}
		<p class="link-convites"><a href="/pessoas/convites/">Convites pendentes ({pendentes})</a></p>
	{/if}
</Casca>

<style>
	/* Respiro entre o cartão de convites e o link (sem ele, o link encosta na borda do cartão). */
	.link-convites {
		margin-top: var(--espaco-4);
	}
</style>
