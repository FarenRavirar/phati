<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import Casca from '../../../../../../../../lib/casca/Casca.svelte';
	import Escrita from '../../../../../../../../lib/territorio/MoldeEscrita.svelte';
	import {
		acharNomeNaArvore,
		buscarArvoreDaFazenda,
		enviarEscrita,
		lerId,
		obterTokenEscrita,
		podeEnviar,
		TEXTOS_ESCRITA,
		validarNome
	} from '../../../../../../../../lib/territorio/escrita';

	const empresa = lerId(page.params.empresa) ?? '';
	const fazenda = lerId(page.params.fazenda) ?? '';
	const subArea = lerId(page.params.sub_area) ?? '';
	let nome = $state('');
	let token = $state('');
	let carregado = $state(false);
	let carregando = $state(true);
	let enviando = $state(false);
	let erro = $state('');
	const pronto = $derived(token !== '' && carregado);

	onMount(() => {
		void carregar();
	});

	// Nome atual vem da árvore da fazenda (filtrada pelo servidor). Sem a sub-área na árvore, o formulário fica desligado.
	async function carregar() {
		const [tokenLido, arvore] = await Promise.all([obterTokenEscrita(), buscarArvoreDaFazenda(empresa, fazenda)]);
		if (tokenLido.ok) token = tokenLido.token;
		else erro = tokenLido.mensagem;
		const atual = arvore === null ? null : acharNomeNaArvore(arvore, Number(subArea));
		if (atual === null) erro = erro || TEXTOS_ESCRITA.carregarNome;
		else {
			nome = atual;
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
		const resultado = await enviarEscrita(`/sub-area/${subArea}/renomear`, { nome: nome.trim() }, token);
		enviando = false;
		if (resultado.ok) window.location.assign(`/empresa/${empresa}/fazenda/${fazenda}/sub-area/${subArea}`);
		else erro = resultado.mensagem;
	}
</script>

<svelte:head>
	<title>Renomear sub-área · GeoPortal</title>
</svelte:head>

<Casca>
	<Escrita
		titulo="Renomear sub-área"
		rotuloEnvio="Salvar"
		cancelarHref={`/empresa/${empresa}/fazenda/${fazenda}/sub-area/${subArea}`}
		{pronto}
		{enviando}
		{erro}
		aoEnviar={enviar}
	>
		{#if carregando}
			<p class="ag-painel-sub">Carregando sub-área…</p>
		{/if}
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="nome">Nome da sub-área</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="nome" name="nome" bind:value={nome} disabled={!carregado} />
			</div>
		</div>
	</Escrita>
</Casca>
