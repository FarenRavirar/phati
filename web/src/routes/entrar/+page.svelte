<script lang="ts">
	import { onMount } from 'svelte';
	import { buscarTokenCsrf, entrar, lerConsulta, obterToken, TEXTOS } from '../../lib/acesso/login';

	let cpf = $state('');
	let senha = $state('');
	let token = $state('');
	let proximo = $state('/painel');
	let aviso = $state('');
	let erro = $state('');
	let enviando = $state(false);
	let buscandoToken = $state(false);

	// Página estática: a query só existe no navegador, então lê em onMount.
	onMount(() => {
		const lida = lerConsulta(window.location.search);
		aviso = lida.aviso;
		proximo = lida.proximo;
		void carregarToken();
	});

	// Chamada na montagem e pelo botão de nova tentativa: enquanto não há token, o envio segue bloqueado.
	async function carregarToken() {
		buscandoToken = true;
		const resultado = await obterToken(() => buscarTokenCsrf());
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
		// Sem o token CSRF o axum recusa o envio: enquanto ele não chega (botão desligado), o envio não sai.
		if (!token) return;
		erro = '';
		enviando = true;
		const resultado = await entrar(cpf, senha, proximo, token);
		enviando = false;
		if (resultado.ok) {
			window.location.assign(resultado.destino);
			return;
		}
		erro = resultado.mensagem;
	}
</script>

<svelte:head>
	<title>{TEXTOS.titulo} · GeoPortal</title>
</svelte:head>

<main>
	<h1>{TEXTOS.titulo}</h1>
	<p>{TEXTOS.subtitulo}</p>

	{#if erro}
		<p role="alert">{erro}</p>
	{:else if aviso}
		<p role="status">{aviso}</p>
	{/if}

	{#if erro && token === ''}
		<button type="button" onclick={carregarToken} disabled={buscandoToken}>Tentar de novo</button>
	{/if}

	<!-- method=post: antes da hidratação o envio nativo não pode levar CPF e senha na URL (GET). Sem JS o POST é negado (CSRF). -->
	<form method="post" action="/entrar" onsubmit={enviar}>
		<label for="cpf">CPF</label>
		<input id="cpf" name="cpf" autocomplete="username" inputmode="numeric" placeholder="000.000.000-00" bind:value={cpf} />

		<label for="senha">Senha</label>
		<input id="senha" name="senha" type="password" autocomplete="current-password" bind:value={senha} />

		<button type="submit" disabled={enviando || token === ''}>{TEXTOS.titulo}</button>
	</form>

	<!-- Link da paridade (spec 020, linha P1 de "Entrar"). A rota /esqueci-senha ainda não existe no Rust (T6.1): o clique dá 404. -->
	<p><a href="/esqueci-senha" rel="external">{TEXTOS.esqueci}</a></p>
</main>
