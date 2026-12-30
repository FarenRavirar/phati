<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import Casca from '../../../../lib/casca/Casca.svelte';
	import Escrita from '../../../../lib/territorio/MoldeEscrita.svelte';
	import { enviarEscrita, lerId, obterTokenEscrita, podeEnviar } from '../../../../lib/territorio/escrita';
	import { montarCorpoCartorio, type Montagem } from '../../../../lib/territorio/corpos';
	import { LIMITES } from '../../../../lib/territorio/matricula';

	const empresa = lerId(page.params.empresa) ?? '';
	let nome = $state('');
	let comarca = $state('');
	let uf = $state('');
	let cns = $state('');
	let token = $state('');
	let enviando = $state(false);
	let erro = $state('');
	let criado = $state<number | null>(null);
	const pronto = $derived(token !== '');

	onMount(() => {
		void carregarToken();
	});

	async function carregarToken() {
		const resultado = await obterTokenEscrita();
		if (resultado.ok) token = resultado.token;
		else erro = resultado.mensagem;
	}

	function montar(): Montagem {
		return montarCorpoCartorio({ nome, comarca, uf, cns });
	}

	async function enviar(evento: SubmitEvent) {
		evento.preventDefault();
		if (!podeEnviar({ pronto, enviando })) return;
		const pronta = montar();
		if (!pronta.ok) {
			erro = pronta.mensagem;
			return;
		}
		erro = '';
		enviando = true;
		const resultado = await enviarEscrita(`/empresa/${empresa}/cartorios`, pronta.corpo, token);
		enviando = false;
		if (resultado.ok) criado = resultado.id;
		else erro = resultado.mensagem;
	}
</script>

<svelte:head>
	<title>Novo cartório · GeoPortal</title>
</svelte:head>

<Casca>
	{#if criado === null}
		<Escrita
			titulo="Novo cartório"
			rotuloEnvio="Cadastrar cartório"
			cancelarHref="/lista-fazendas"
			{pronto}
			{enviando}
			{erro}
			aoEnviar={enviar}
		>
			<div class="ag-campo" data-tamanho="lg">
				<label class="ag-rotulo" for="nome">Nome do cartório</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="nome" name="nome" maxlength={LIMITES.nomeCartorio} bind:value={nome} />
				</div>
			</div>
			<div class="ag-campo" data-tamanho="lg">
				<label class="ag-rotulo" for="comarca">Comarca</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="comarca" name="comarca" maxlength={LIMITES.comarca} bind:value={comarca} />
				</div>
			</div>
			<div class="ag-campo" data-tamanho="sm">
				<label class="ag-rotulo" for="uf">UF</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="uf" name="uf" maxlength="2" autocomplete="off" bind:value={uf} />
				</div>
			</div>
			<div class="ag-campo" data-tamanho="md">
				<label class="ag-rotulo" for="cns">CNS (6 dígitos)</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="cns" name="cns" inputmode="numeric" maxlength="6" autocomplete="off" bind:value={cns} />
				</div>
			</div>
		</Escrita>
	{:else}
		<section class="ag-painel">
			<div class="ag-painel-topo"><h1>Cartório cadastrado</h1></div>
			<div class="ag-painel-corpo">
				<div class="ag-aviso" data-tipo="sucesso" role="status">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Cartório número {criado} cadastrado.</p>
					</div>
				</div>
				<p>Para lançar a matrícula, escolha a fazenda na lista e informe o número {criado} no campo Número do cartório.</p>
				<div class="ag-painel-acoes">
					<a class="ag-botao" data-variante="primario" data-tamanho="md" href="/lista-fazendas">Escolher fazenda</a>
				</div>
			</div>
		</section>
	{/if}
</Casca>
