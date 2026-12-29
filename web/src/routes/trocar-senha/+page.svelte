<script lang="ts">
	import { onMount } from 'svelte';
	import { confirmarTroca, ehTemporaria, obterTokenTroca, TEXTOS, validarTroca } from '../../lib/acesso/trocar-senha';
	import { urlDeLoginPorSessao } from '../../lib/acesso/sessao';
	import Publica from '../../lib/molde/Publica.svelte';

	let atual = $state('');
	let nova = $state('');
	let repeticao = $state('');
	let proximo = $state('');
	let token = $state('');
	let erro = $state('');
	let enviando = $state(false);
	let buscandoToken = $state(false);
	let temporaria = $state(false);

	onMount(() => {
		// O destino vem da URL (`?proximo=`), como no formulário Django; o servidor confere de novo ao entrar.
		proximo = new URLSearchParams(window.location.search).get('proximo') ?? '';
		void ehTemporaria().then((valor) => (temporaria = valor));
		void carregarToken();
	});

	// Chamada na montagem e pelo botão de nova tentativa: sem token o envio segue bloqueado.
	async function carregarToken() {
		buscandoToken = true;
		const resultado = await obterTokenTroca();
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
		if (!token || enviando) return;
		const diferenca = validarTroca({ atual, nova, repeticao, proximo });
		if (diferenca) {
			erro = diferenca;
			return;
		}
		erro = '';
		enviando = true;
		const resultado = await confirmarTroca({ atual, nova, repeticao, proximo }, token);
		enviando = false;
		if (resultado.ok) {
			window.location.assign(resultado.destino);
			return;
		}
		if (resultado.sessao) {
			window.location.assign(urlDeLoginPorSessao(`${window.location.pathname}${window.location.search}`));
			return;
		}
		erro = resultado.mensagem;
		// Token recusado (CSRF) sai de uso; "Tentar de novo" pega um novo.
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

	{#if temporaria}
		<div class="ag-aviso" data-tipo="aviso" role="status"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{TEXTOS.temporaria}</p></div></div>
	{/if}

	{#if erro}
		<div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div></div>
	{/if}

	{#if erro && token === ''}
		<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={carregarToken} disabled={buscandoToken}>Tentar de novo</button>
	{/if}

	<!-- method=post: as senhas nunca vão na URL. Sem JS o POST é negado (CSRF), como no login. -->
	<form method="post" action="/trocar-senha" onsubmit={enviar} class="ag-publica-formulario">
		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="senha_atual">{TEXTOS.atual}</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="senha_atual" name="senha_atual" type="password" autocomplete="current-password" required bind:value={atual} />
			</div>
		</div>

		<div class="ag-campo" data-tamanho="lg">
			<label class="ag-rotulo" for="senha_nova">{TEXTOS.nova}</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="senha_nova" name="senha_nova" type="password" autocomplete="new-password" required bind:value={nova} />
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
</Publica>
