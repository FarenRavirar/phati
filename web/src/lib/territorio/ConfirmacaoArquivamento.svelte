<script lang="ts">
	import { onMount } from 'svelte';
	import { urlDeLoginPorSessao } from '../acesso/sessao';
	import {
		buscarConfirmacao,
		enviarArquivamento,
		TEXTOS_ARQUIVAMENTO,
		textosDosEfeitos,
		type AcaoArquivamento,
		type ConfirmacaoArquivamento
	} from './arquivamento';
	import { obterTokenEscrita } from './escrita';

	// Confirmação de arquivar/desarquivar (Django territorio_paginas.py:304-376, spec 022 T3.3): carrega o nome e os
	// efeitos do servidor, só mostra a confirmação depois de carregar e reenvia o token de efeitos no POST. Erro de
	// efeitos mudados (409) relê e mostra os números novos, como a tela do Django.
	let {
		acao,
		urlDados,
		urlAcao,
		cancelarHref,
		cancelarRecarrega,
		destinoSucesso
	}: {
		acao: AcaoArquivamento;
		urlDados: string;
		urlAcao: string;
		cancelarHref: string;
		cancelarRecarrega: boolean;
		destinoSucesso: string;
	} = $props();

	let confirmacao = $state<ConfirmacaoArquivamento | null>(null);
	let token = $state('');
	let carregando = $state(true);
	let enviando = $state(false);
	let erro = $state('');
	const pronto = $derived(token !== '' && confirmacao !== null && !enviando);
	const titulo = $derived(
		confirmacao === null
			? acao === 'arquivar'
				? 'Arquivar território'
				: 'Desarquivar território'
			: `${acao === 'arquivar' ? 'Arquivar' : 'Desarquivar'} ${confirmacao.nome}?`
	);
	const texto = $derived(
		acao === 'arquivar' ? TEXTOS_ARQUIVAMENTO.textoArquivar : TEXTOS_ARQUIVAMENTO.textoDesarquivar
	);
	const linhas = $derived(
		confirmacao === null
			? []
			: acao === 'arquivar'
				? textosDosEfeitos(confirmacao.efeitos)
				: [TEXTOS_ARQUIVAMENTO.efeitoDesarquivar]
	);
	const rotuloEnvio = $derived(acao === 'arquivar' ? 'Arquivar' : 'Desarquivar');

	onMount(() => {
		void carregarInicial();
	});

	function irParaLogin(): void {
		window.location.assign(urlDeLoginPorSessao(`${window.location.pathname}${window.location.search}`));
	}

	// Lê confirmação e token; devolve a mensagem de erro (ou vazia) sem lançar para o onMount.
	async function carregar(): Promise<string> {
		carregando = true;
		let mensagem = '';
		try {
			const [tokenLido, lida] = await Promise.all([obterTokenEscrita(), buscarConfirmacao(urlDados)]);
			if (tokenLido.ok) token = tokenLido.token;
			else mensagem = tokenLido.mensagem;
			if (!lida.ok) {
				if (lida.motivo === 'sessao') {
					irParaLogin();
					return '';
				}
				confirmacao = null;
				mensagem = mensagem || lida.mensagem;
			} else {
				confirmacao = lida.confirmacao;
			}
		} finally {
			carregando = false;
		}
		return mensagem;
	}

	async function carregarInicial(): Promise<void> {
		const mensagem = await carregar();
		if (!carregando && confirmacao === null) erro = mensagem;
		else if (mensagem !== '') erro = mensagem;
	}

	async function enviar(evento: SubmitEvent): Promise<void> {
		evento.preventDefault();
		if (!pronto || confirmacao === null) return;
		erro = '';
		enviando = true;
		const resultado = await enviarArquivamento(urlAcao, acao, confirmacao.efeitos, token);
		if (resultado.ok) {
			enviando = false;
			window.location.assign(destinoSucesso);
			return;
		}
		if (resultado.motivo === 'sessao') {
			enviando = false;
			irParaLogin();
			return;
		}
		if (resultado.motivo === 'conflito') {
			const relido = await carregar();
			enviando = false;
			erro = resultado.mensagem || relido || TEXTOS_ARQUIVAMENTO.conflito;
			return;
		}
		enviando = false;
		erro = resultado.mensagem;
	}
</script>

<svelte:head>
	<title>{titulo} · GeoPortal</title>
</svelte:head>

<section class="ag-painel">
	<div class="ag-painel-topo"><h1>{titulo}</h1></div>
	<div class="ag-painel-corpo">
		{#if carregando}
			<p role="status">{TEXTOS_ARQUIVAMENTO.carregando}</p>
		{:else if confirmacao === null}
			{#if erro}
				<div class="ag-aviso" data-tipo="erro" role="alert">
					<div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div>
				</div>
			{/if}
		{:else}
			{#if erro}
				<div class="ag-aviso" data-tipo="erro" role="alert">
					<div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div>
				</div>
			{/if}
			<p>{texto}</p>
			<ul class="ag-efeitos">
				{#each linhas as linha, indice (indice)}
					<li>{linha}</li>
				{/each}
			</ul>
			<form onsubmit={enviar} novalidate>
				<div class="ag-painel-rodape">
					<button
						class="ag-botao"
						data-variante={acao === 'arquivar' ? 'perigo' : 'primario'}
						data-tamanho="md"
						type="submit"
						disabled={!pronto || enviando}
					>{rotuloEnvio}</button>
					<a
						class="ag-botao"
						data-variante="secundario"
						data-tamanho="md"
						href={cancelarHref}
						data-sveltekit-reload={cancelarRecarrega ? 'true' : undefined}
					>Cancelar</a>
				</div>
			</form>
		{/if}
	</div>
</section>
