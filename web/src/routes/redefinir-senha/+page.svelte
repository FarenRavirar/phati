<script lang="ts">
	import { onMount } from 'svelte';
	import { confirmarRedefinicao, obterTokenRedefinir, segredoDoFragmento, TEXTOS, validarSenhas } from '../../lib/acesso/redefinir';
	import Publica from '../../lib/molde/Publica.svelte';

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

<Publica>
	<div class="ag-cabecalho">
		<div class="ag-cabecalho-texto">
			<div class="ag-cabecalho-titulo"><h1>{TEXTOS.titulo}</h1></div>
		</div>
	</div>

	{#if erro}
		<div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div></div>
	{:else if sucesso}
		<div class="ag-aviso" data-tipo="sucesso" role="status"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{TEXTOS.sucesso}</p></div></div>
	{/if}

	{#if erro && token === '' && !encerrado}
		<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={carregarToken} disabled={buscandoToken}>Tentar de novo</button>
	{/if}

	{#if !encerrado && !sucesso}
		<!-- method=post: o segredo e a senha nunca vão na URL. Sem JS o POST é negado (CSRF), como no login. -->
		<form method="post" action="/redefinir-senha/confirmar" onsubmit={enviar} class="ag-publica-formulario">
			<div class="ag-campo" data-tamanho="lg">
				<label class="ag-rotulo" for="senha_nova">{TEXTOS.senha}</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="senha_nova" name="senha_nova" type="password" autocomplete="new-password" required bind:value={senha} />
				</div>
			</div>

			<div class="ag-campo" data-tamanho="lg">
				<label class="ag-rotulo" for="repeticao">{TEXTOS.repeticao}</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="repeticao" name="repeticao" type="password" autocomplete="new-password" required bind:value={repeticao} />
				</div>
			</div>

			<button class="ag-botao" data-variante="primario" data-tamanho="lg" data-bloco type="submit" disabled={enviando || token === ''}>{TEXTOS.botao}</button>
		</form>
	{/if}

	{#if sucesso || encerrado}
		<p class="ag-publica-esqueci"><a href="/entrar">Entrar</a></p>
	{/if}
</Publica>
