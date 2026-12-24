<script lang="ts">
	import { onMount } from 'svelte';
	import { obterTokenEsqueci, pedirLink, TEXTOS } from '../../lib/acesso/esqueci';

	let cpf = $state('');
	let token = $state('');
	let erro = $state('');
	let enviado = $state(false);
	let enviando = $state(false);
	let buscandoToken = $state(false);

	onMount(() => {
		void carregarToken();
	});

	// Chamada na montagem e pelo botão de nova tentativa: sem token o envio segue bloqueado.
	async function carregarToken() {
		buscandoToken = true;
		const resultado = await obterTokenEsqueci();
		buscandoToken = false;
		if (resultado.ok) {
			token = resultado.token;
			erro = '';
		} else {
			erro = resultado.mensagem;
		}
	}

	async function enviar(evento: SubmitEvent) {
		evento.preventDefault();
		if (!token) return;
		erro = '';
		// Envio novo zera o aviso de sucesso: um erro depois não pode deixar "enviamos um link" na tela.
		enviado = false;
		enviando = true;
		const resultado = await pedirLink(cpf, token);
		enviando = false;
		if (resultado.ok) {
			enviado = true;
			return;
		}
		erro = resultado.mensagem;
		// Token recusado (CSRF) não é reenviado: sai de uso, e "Tentar de novo" pega um novo.
		if (resultado.tokenRecusado) token = '';
	}
</script>

<svelte:head>
	<title>{TEXTOS.titulo} · GeoPortal</title>
</svelte:head>

<main>
	<h1>{TEXTOS.titulo}</h1>

	{#if erro}
		<p role="alert">{erro}</p>
	{:else if enviado}
		<p role="status">{TEXTOS.aviso}</p>
	{/if}

	{#if erro && token === ''}
		<button type="button" onclick={carregarToken} disabled={buscandoToken}>Tentar de novo</button>
	{/if}

	<!-- method=post: o CPF nunca vai na URL. Sem JS o POST é negado (CSRF), como no login. -->
	<form method="post" action="/esqueci-senha" onsubmit={enviar}>
		<label for="cpf">CPF</label>
		<input id="cpf" name="cpf" autocomplete="username" inputmode="numeric" placeholder="000.000.000-00" bind:value={cpf} />

		<button type="submit" disabled={enviando || token === ''}>{TEXTOS.botao}</button>
	</form>

	<p><a href="/entrar">{TEXTOS.voltar}</a></p>
</main>
