<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import Casca from '../../../../../../lib/casca/Casca.svelte';
	import Escrita from '../../../../../../lib/territorio/MoldeEscrita.svelte';
	import { buscarEscopo } from '../../../../../../lib/escopo/escopo';
	import {
		acharFazendaNoEscopo,
		enviarEscrita,
		lerId,
		obterTokenEscrita,
		podeEnviar,
		TEXTOS_ESCRITA,
		validarNome
	} from '../../../../../../lib/territorio/escrita';

	const empresa = lerId(page.params.empresa) ?? '';
	const fazenda = lerId(page.params.fazenda) ?? '';
	let nome = $state('');
	let municipio = $state('');
	let token = $state('');
	let carregado = $state(false);
	let carregando = $state(true);
	let enviando = $state(false);
	let erro = $state('');
	const pronto = $derived(token !== '' && carregado);

	onMount(() => {
		void carregar();
	});

	// Nome e município atuais vêm do escopo (filtrado pelo servidor). Sem a fazenda no escopo, nada é preenchido.
	async function carregar() {
		const [tokenLido, escopo] = await Promise.all([obterTokenEscrita(), buscarEscopo()]);
		if (tokenLido.ok) token = tokenLido.token;
		else erro = tokenLido.mensagem;
		const atual = acharFazendaNoEscopo(escopo, Number(fazenda));
		if (atual === null) erro = erro || TEXTOS_ESCRITA.carregarNome;
		else {
			nome = atual.nome;
			municipio = atual.municipio ?? '';
			carregado = true;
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
		enviando = true;
		const resultado = await enviarEscrita(
			`/fazenda/${fazenda}/renomear`,
			{ nome: nome.trim(), municipio: municipio.trim() },
			token
		);
		enviando = false;
		if (resultado.ok) window.location.assign(`/empresa/${empresa}/fazenda/${fazenda}`);
		else erro = resultado.mensagem;
	}
</script>

<svelte:head>
	<title>Renomear fazenda · GeoPortal</title>
</svelte:head>

<Casca>
	<Escrita
		titulo="Renomear fazenda"
		rotuloEnvio="Salvar"
		cancelarHref={`/empresa/${empresa}/fazenda/${fazenda}`}
		{pronto}
		{enviando}
		{erro}
		aoEnviar={enviar}
	>
		{#if carregando}
			<p class="ag-painel-sub">Carregando fazenda…</p>
		{/if}
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="nome">Nome da fazenda</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="nome" name="nome" bind:value={nome} disabled={!carregado} />
			</div>
		</div>
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="municipio">Município</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="municipio" name="municipio" bind:value={municipio} disabled={!carregado} />
			</div>
		</div>
	</Escrita>
</Casca>
