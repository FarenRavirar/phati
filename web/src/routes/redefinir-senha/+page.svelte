<script lang="ts">
	import { onMount } from 'svelte';
	import { confirmarRedefinicao, obterTokenRedefinir, segredoDoFragmento, TEXTOS, validarSenhas } from '../../lib/acesso/redefinir';

	let segredo = $state('');
	let senha = $state('');
	let repeticao = $state('');
	let token = $state('');
	let erro = $state('');
	let sucesso = $state(false);
	let encerrado = $state(false);
	let enviando = $state(false);
	let buscandoToken = $state(false);

	onMount(() => {
		// O segredo sai do fragmento e a barra de endereço perde o fragmento antes de qualquer envio (como o script Django).
		segredo = segredoDoFragmento(window.location.hash);
		// Mantém history.state: o SvelteKit guarda ali a navegação; null apagaria.
		history.replaceState(history.state, '', window.location.pathname);
		if (segredo === '') {
			erro = TEXTOS.invalido;
			encerrado = true;
			return;
		}
		void carregarToken();
	});

	// Chamada na montagem e pelo botão de nova tentativa: sem token o envio segue bloqueado.
	async function carregarToken() {
		buscandoToken = true;
		const resultado = await obterTokenRedefinir();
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
		if (!token || enviando || encerrado) return;
		const diferenca = validarSenhas(senha, repeticao);
		if (diferenca) {
			erro = diferenca;
			return;
		}
		erro = '';
		enviando = true;
		const resultado = await confirmarRedefinicao(segredo, senha, token);
		enviando = false;
		if (resultado.ok) {
			sucesso = true;
			encerrado = true;
			return;
		}
		erro = resultado.mensagem;
		if (resultado.definitivo) encerrado = true;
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
	{:else if sucesso}
		<p role="status">{TEXTOS.sucesso}</p>
	{/if}

	{#if erro && token === '' && !encerrado}
		<button type="button" onclick={carregarToken} disabled={buscandoToken}>Tentar de novo</button>
	{/if}

	{#if !encerrado && !sucesso}
		<!-- method=post: o segredo e a senha nunca vão na URL. Sem JS o POST é negado (CSRF), como no login. -->
		<form method="post" action="/redefinir-senha/confirmar" onsubmit={enviar}>
			<label for="senha_nova">{TEXTOS.senha}</label>
			<input id="senha_nova" name="senha_nova" type="password" autocomplete="new-password" required bind:value={senha} />

			<label for="repeticao">{TEXTOS.repeticao}</label>
			<input id="repeticao" name="repeticao" type="password" autocomplete="new-password" required bind:value={repeticao} />

			<button type="submit" disabled={enviando || token === ''}>{TEXTOS.botao}</button>
		</form>
	{/if}

	{#if sucesso || encerrado}
		<p><a href="/entrar">Entrar</a></p>
	{/if}
</main>
