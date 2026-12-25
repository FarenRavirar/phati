<script lang="ts">
	import { onMount } from 'svelte';
	import { obterTokenEsqueci, pedirLink, TEXTOS } from '../../lib/acesso/esqueci';
	import Publica from '../../lib/molde/Publica.svelte';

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

<Publica>
	<div class="ag-cabecalho">
		<div class="ag-cabecalho-texto">
			<div class="ag-cabecalho-titulo"><h1>{TEXTOS.titulo}</h1></div>
		</div>
	</div>

	{#if erro}
		<div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div></div>
	{:else if enviado}
		<div class="ag-aviso" data-tipo="info" role="status"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{TEXTOS.aviso}</p></div></div>
	{/if}

	{#if erro && token === ''}
		<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={carregarToken} disabled={buscandoToken}>Tentar de novo</button>
	{/if}

	<!-- method=post: o CPF nunca vai na URL. Sem JS o POST é negado (CSRF), como no login. -->
	<form method="post" action="/esqueci-senha" onsubmit={enviar} class="ag-publica-formulario">
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="cpf">CPF</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="cpf" name="cpf" autocomplete="username" inputmode="numeric" placeholder="000.000.000-00" bind:value={cpf} />
			</div>
		</div>

		<button class="ag-botao" data-variante="primario" data-tamanho="lg" data-bloco type="submit" disabled={enviando || token === ''}>{TEXTOS.botao}</button>
	</form>

	<p class="ag-publica-links"><a href="/entrar">{TEXTOS.voltar}</a></p>
</Publica>
