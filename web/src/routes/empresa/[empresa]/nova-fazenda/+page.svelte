<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import Casca from '../../../../lib/casca/Casca.svelte';
	import Escrita from '../../../../lib/territorio/MoldeEscrita.svelte';
	import {
		enviarEscrita,
		lerId,
		obterTokenEscrita,
		podeEnviar,
		validarNome
	} from '../../../../lib/territorio/escrita';

	const empresa = lerId(page.params.empresa) ?? '';
	let nome = $state('');
	let municipio = $state('');
	let token = $state('');
	let enviando = $state(false);
	let erro = $state('');
	const pronto = $derived(token !== '');

	onMount(() => {
		void carregarToken();
	});

	async function carregarToken() {
		const resultado = await obterTokenEscrita();
		if (resultado.ok) token = resultado.token;
		else erro = resultado.mensagem;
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
		enviando = true;
		const resultado = await enviarEscrita(
			`/empresa/${empresa}/fazendas`,
			{ nome: nome.trim(), municipio: municipio.trim() },
			token
		);
		enviando = false;
		if (resultado.ok) window.location.assign(`/empresa/${empresa}/fazenda/${resultado.id}`);
		else erro = resultado.mensagem;
	}
</script>

<svelte:head>
	<title>Nova fazenda · GeoPortal</title>
</svelte:head>

<Casca>
	<Escrita
		titulo="Nova fazenda"
		rotuloEnvio="Criar fazenda"
		cancelarHref="/"
		{pronto}
		{enviando}
		{erro}
		aoEnviar={enviar}
	>
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="nome">Nome da fazenda</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="nome" name="nome" bind:value={nome} />
			</div>
		</div>
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="municipio">Município</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="municipio" name="municipio" bind:value={municipio} />
			</div>
		</div>
	</Escrita>
</Casca>
