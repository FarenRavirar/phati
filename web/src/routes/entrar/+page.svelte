<script lang="ts">
	import { onMount } from 'svelte';
	import { buscarTokenCsrf, entrar, lerConsulta, obterToken, TEXTOS } from '../../lib/acesso/login';
	import Publica from '../../lib/molde/Publica.svelte';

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

<Publica>
	<div class="ag-cabecalho">
		<div class="ag-cabecalho-texto">
			<div class="ag-cabecalho-titulo"><h1>{TEXTOS.titulo}</h1></div>
			<p class="ag-cabecalho-descricao">{TEXTOS.subtitulo}</p>
		</div>
	</div>

	{#if erro}
		<div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div></div>
	{:else if aviso}
		<div class="ag-aviso" data-tipo="aviso" role="status"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{aviso}</p></div></div>
	{/if}

	{#if erro && token === ''}
		<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={carregarToken} disabled={buscandoToken}>Tentar de novo</button>
	{/if}

	<!-- method=post: antes da hidratação o envio nativo não pode levar CPF e senha na URL (GET). Sem JS o POST é negado (CSRF). -->
	<form method="post" action="/entrar" onsubmit={enviar} class="ag-publica-formulario">
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="cpf">CPF</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="cpf" name="cpf" autocomplete="username" inputmode="numeric" placeholder="000.000.000-00" bind:value={cpf} />
			</div>
		</div>

		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="senha">Senha</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="senha" name="senha" type="password" autocomplete="current-password" bind:value={senha} />
			</div>
		</div>

		<!-- Link da paridade (spec 020, linha P1 de "Entrar"): leva à tela de esqueci a senha (T6.1, SvelteKit + axum). -->
		<p class="ag-publica-esqueci"><a href="/esqueci-senha">{TEXTOS.esqueci}</a></p>

		<button class="ag-botao" data-variante="primario" data-tamanho="lg" data-bloco type="submit" disabled={enviando || token === ''}>{TEXTOS.titulo}</button>
	</form>
</Publica>
