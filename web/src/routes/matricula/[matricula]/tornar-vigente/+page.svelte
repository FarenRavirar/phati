<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import Casca from '../../../../lib/casca/Casca.svelte';
	import Escrita from '../../../../lib/territorio/MoldeEscrita.svelte';
	import { enviarEscrita, lerId, obterTokenEscrita, podeEnviar } from '../../../../lib/territorio/escrita';
	import {
		buscarPodeAprovar,
		carregarAcesso,
		lerIdPositivo,
		LIMITES,
		type EstadoCarregarAcesso
	} from '../../../../lib/territorio/matricula';
	import { montarCorpoVigencia, type Montagem } from '../../../../lib/territorio/corpos';

	const matricula = lerId((page.params as Record<string, string>).matricula) ?? '';
	// Versão vem de ?versao=ID (link da tela de lançar ou ajustar); fora da forma, o campo fica vazio.
	const versaoInicial = lerIdPositivo(page.url.searchParams.get('versao'));
	let versao = $state(versaoInicial === null ? '' : String(versaoInicial));
	let justificativa = $state('');
	let token = $state('');
	let enviando = $state(false);
	let erro = $state('');
	let podeAprovar = $state<boolean | null>(null);
	let motivoFalha = $state<'' | 'sessao' | 'falha'>('');
	let vigente = $state<number | null>(null);
	const pronto = $derived(token !== '');
	const estadoCarregar: EstadoCarregarAcesso = {
		get erro() {
			return erro;
		},
		set erro(valor) {
			erro = valor;
		},
		get motivoFalha() {
			return motivoFalha;
		},
		set motivoFalha(valor) {
			motivoFalha = valor;
		},
		get podeAprovar() {
			return podeAprovar;
		},
		set podeAprovar(valor) {
			podeAprovar = valor;
		},
		get token() {
			return token;
		},
		set token(valor) {
			token = valor;
		}
	};

	onMount(() => {
		void carregar();
	});

	async function carregar() {
		await carregarAcesso(estadoCarregar, obterTokenEscrita, () => buscarPodeAprovar(matricula));
	}

	function validar(): Montagem {
		return montarCorpoVigencia({ versao, justificativa });
	}

	async function enviar(evento: SubmitEvent) {
		evento.preventDefault();
		if (!podeEnviar({ pronto, enviando })) return;
		const pronta = validar();
		if (!pronta.ok) {
			erro = pronta.mensagem;
			return;
		}
		erro = '';
		// Guardada antes do await: o campo pode ser editado durante o envio, e a vigente é a versão enviada.
		const versaoEnviada = lerIdPositivo(versao);
		enviando = true;
		const resultado = await enviarEscrita(`/matricula/${matricula}/vigencia`, pronta.corpo, token);
		enviando = false;
		if (resultado.ok) vigente = versaoEnviada;
		else erro = resultado.mensagem;
	}
</script>

<svelte:head>
	<title>Tornar vigente · GeoPortal</title>
</svelte:head>

<Casca>
	{#if podeAprovar === null}
		<section class="ag-painel">
			<div class="ag-painel-topo"><h1>Tornar vigente</h1></div>
			<div class="ag-painel-corpo">
				{#if motivoFalha === 'sessao'}
					<div class="ag-aviso" data-tipo="aviso" role="status">
						<div class="ag-aviso-corpo">
							<p class="ag-aviso-texto">Sua sessão venceu. <a href="/entrar" data-sveltekit-reload>Entre de novo</a>.</p>
						</div>
					</div>
					<div class="ag-painel-acoes">
						<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={() => carregar()}>Tentar de novo</button>
					</div>
				{:else if motivoFalha === 'falha'}
					<div class="ag-aviso" data-tipo="erro" role="alert">
						<div class="ag-aviso-corpo">
							<p class="ag-aviso-texto">Não foi possível verificar a permissão. Tente novamente.</p>
						</div>
					</div>
					<div class="ag-painel-acoes">
						<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={() => carregar()}>Tentar de novo</button>
					</div>
				{:else}
					<p>Verificando permissão…</p>
				{/if}
			</div>
		</section>
	{:else if !podeAprovar}
		<section class="ag-painel">
			<div class="ag-painel-topo"><h1>Tornar vigente</h1></div>
			<div class="ag-painel-corpo">
				<div class="ag-aviso" data-tipo="erro" role="alert">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Você não tem permissão para tornar vigente nesta matrícula.</p>
					</div>
				</div>
				<div class="ag-painel-acoes">
					<a class="ag-botao" data-variante="secundario" data-tamanho="md" href="/lista-fazendas">Voltar</a>
				</div>
			</div>
		</section>
	{:else if vigente === null}
		<Escrita
			titulo="Tornar vigente"
			rotuloEnvio="Tornar vigente"
			cancelarHref="/lista-fazendas"
			{pronto}
			{enviando}
			{erro}
			aoEnviar={enviar}
		>
			<div class="ag-aviso" data-tipo="aviso" role="note">
				<div class="ag-aviso-corpo">
					<p class="ag-aviso-texto">
						Esta ação troca a versão vigente da matrícula. A vigente anterior passa a substituída na mesma operação. A pessoa, a data e a justificativa ficam registradas.
					</p>
				</div>
			</div>
			<div class="ag-campo" data-tamanho="sm">
				<label class="ag-rotulo" for="versao">Número da versão</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="versao" name="versao" inputmode="numeric" autocomplete="off" bind:value={versao} />
				</div>
			</div>
			<div class="ag-campo" data-tamanho="lg">
				<label class="ag-rotulo" for="justificativa">Justificativa</label>
				<div class="ag-controle-wrap">
					<textarea class="ag-controle" id="justificativa" name="justificativa" rows="3" maxlength={LIMITES.justificativa} bind:value={justificativa}></textarea>
				</div>
			</div>
		</Escrita>
	{:else}
		<section class="ag-painel">
			<div class="ag-painel-topo"><h1>Versão vigente</h1></div>
			<div class="ag-painel-corpo">
				<div class="ag-aviso" data-tipo="sucesso" role="status">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">A versão {vigente} agora é a vigente desta matrícula.</p>
					</div>
				</div>
			</div>
		</section>
	{/if}
</Casca>
