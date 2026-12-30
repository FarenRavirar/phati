<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import Casca from '../../../../../../lib/casca/Casca.svelte';
	import Escrita from '../../../../../../lib/territorio/MoldeEscrita.svelte';
	import {
		enviarEscrita,
		lerId,
		lerPai,
		obterTokenEscrita,
		podeEnviar,
		validarNome
	} from '../../../../../../lib/territorio/escrita';

	const empresa = lerId(page.params.empresa) ?? '';
	const fazenda = lerId(page.params.fazenda) ?? '';
	let nome = $state('');
	const paiDaUrl = lerPai(page.url.searchParams.get('pai') ?? '');
	let pai = $state(paiDaUrl.ok && paiDaUrl.valor !== null ? String(paiDaUrl.valor) : '');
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
		const paiLido = lerPai(pai);
		if (!paiLido.ok) {
			erro = paiLido.mensagem;
			return;
		}
		erro = '';
		enviando = true;
		const resultado = await enviarEscrita(
			`/fazenda/${fazenda}/sub-areas`,
			{ nome: nome.trim(), pai_id: paiLido.valor },
			token
		);
		enviando = false;
		if (resultado.ok) window.location.assign(`/empresa/${empresa}/fazenda/${fazenda}/sub-area/${resultado.id}`);
		else erro = resultado.mensagem;
	}
</script>

<svelte:head>
	<title>Nova sub-área · GeoPortal</title>
</svelte:head>

<Casca>
	<Escrita
		titulo="Nova sub-área"
		rotuloEnvio="Criar sub-área"
		cancelarHref={`/empresa/${empresa}/fazenda/${fazenda}`}
		{pronto}
		{enviando}
		{erro}
		aoEnviar={enviar}
	>
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="nome">Nome da sub-área</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="nome" name="nome" bind:value={nome} />
			</div>
		</div>
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo ag-rotulo-opcional" for="pai">Sub-área pai (número, opcional)</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="pai" name="pai" inputmode="numeric" bind:value={pai} />
			</div>
		</div>
	</Escrita>
</Casca>
