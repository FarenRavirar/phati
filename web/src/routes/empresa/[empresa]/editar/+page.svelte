<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import Casca from '../../../../lib/casca/Casca.svelte';
	import Escrita from '../../../../lib/territorio/MoldeEscrita.svelte';
	import { buscarEscopo } from '../../../../lib/escopo/escopo';
	import {
		acharEmpresaNoEscopo,
		enviarEscrita,
		lerId,
		obterTokenEscrita,
		podeEnviar,
		TEXTOS_ESCRITA,
		validarNome
	} from '../../../../lib/territorio/escrita';

	const empresa = lerId(page.params.empresa) ?? '';
	let nome = $state('');
	let token = $state('');
	let nomeCarregado = $state(false);
	let carregando = $state(true);
	let enviando = $state(false);
	let erro = $state('');
	let salvo = $state(false);
	const pronto = $derived(token !== '' && nomeCarregado);

	onMount(() => {
		void carregar();
	});

	// Token e nome atual em paralelo. Sem nome do escopo, o formulário fica desligado: não se renomeia às cegas.
	async function carregar() {
		const [tokenLido, escopo] = await Promise.all([obterTokenEscrita(), buscarEscopo()]);
		if (tokenLido.ok) token = tokenLido.token;
		else erro = tokenLido.mensagem;
		const atual = acharEmpresaNoEscopo(escopo, Number(empresa));
		if (atual === null) erro = erro || TEXTOS_ESCRITA.carregarNome;
		else {
			nome = atual;
			nomeCarregado = true;
		}
		carregando = false;
	}

	async function enviar(evento: SubmitEvent) {
		evento.preventDefault();
		if (!podeEnviar({ pronto, enviando })) return;
		const invalido = validarNome(nome);
		if (invalido) {
			erro = invalido;
			return;
		}
		erro = '';
		salvo = false;
		enviando = true;
		const resultado = await enviarEscrita(`/empresa/${empresa}/renomear`, { nome: nome.trim() }, token);
		enviando = false;
		if (resultado.ok) salvo = true;
		else erro = resultado.mensagem;
	}
</script>

<svelte:head>
	<title>Renomear empresa · GeoPortal</title>
</svelte:head>

<Casca>
	<Escrita
		titulo="Renomear empresa"
		rotuloEnvio="Salvar nome"
		cancelarHref="/"
		{pronto}
		{enviando}
		{erro}
		aoEnviar={enviar}
	>
		{#if carregando}
			<p class="ag-painel-sub">Carregando empresa…</p>
		{/if}
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="nome">Nome da empresa</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="nome" name="nome" bind:value={nome} disabled={!nomeCarregado} />
			</div>
		</div>
		{#if salvo}
			<p role="status">Nome salvo.</p>
		{/if}
	</Escrita>
</Casca>
