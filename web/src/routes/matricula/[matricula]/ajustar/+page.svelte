<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import Casca from '../../../../lib/casca/Casca.svelte';
	import Escrita from '../../../../lib/territorio/MoldeEscrita.svelte';
	import { enviarEscritaCampos, lerId, obterTokenEscrita, podeEnviar } from '../../../../lib/territorio/escrita';
	import { buscarPodeAprovar, LIMITES } from '../../../../lib/territorio/matricula';
	import { montarCorpoVersao, type Montagem } from '../../../../lib/territorio/corpos';

	const matricula = lerId((page.params as Record<string, string>).matricula) ?? '';
	let perimetro = $state('');
	let area = $state('');
	let titularidade = $state('');
	let motivo = $state('');
	let token = $state('');
	let enviando = $state(false);
	let erro = $state('');
	let podeAprovar = $state(false);
	let versaoId = $state<number | null>(null);
	const pronto = $derived(token !== '');

	onMount(() => {
		void carregar();
	});

	async function carregar() {
		const [tokenLido, resultado] = await Promise.all([
			obterTokenEscrita(),
			buscarPodeAprovar(matricula)
		]);
		if (tokenLido.ok) token = tokenLido.token;
		else erro = tokenLido.mensagem;
		podeAprovar = resultado.ok && resultado.pode;
	}

	function validar(): Montagem {
		return montarCorpoVersao({ perimetro, area, titularidade, motivo });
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
		enviando = true;
		const resultado = await enviarEscritaCampos(`/matricula/${matricula}/versoes`, pronta.corpo, token, ['versao_id']);
		enviando = false;
		if (!resultado.ok) {
			erro = resultado.mensagem;
			return;
		}
		const nova = resultado.ids.versao_id;
		if (nova === undefined) erro = 'Não foi possível salvar. Tente novamente.';
		else versaoId = nova;
	}
</script>

<svelte:head>
	<title>Ajustar matrícula · GeoPortal</title>
</svelte:head>

<Casca>
	{#if versaoId === null}
		<Escrita
			titulo="Nova versão da matrícula"
			rotuloEnvio="Registrar versão"
			cancelarHref="/lista-fazendas"
			{pronto}
			{enviando}
			{erro}
			aoEnviar={enviar}
		>
			<div class="ag-campo" data-tamanho="lg">
				<label class="ag-rotulo" for="perimetro">Perímetro</label>
				<div class="ag-controle-wrap">
					<textarea class="ag-controle" id="perimetro" name="perimetro" rows="4" maxlength={LIMITES.perimetro} bind:value={perimetro}></textarea>
				</div>
			</div>
			<div class="ag-campo" data-tamanho="sm">
				<label class="ag-rotulo" for="area">Área (ha)</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="area" name="area" inputmode="decimal" autocomplete="off" bind:value={area} />
				</div>
			</div>
			<div class="ag-campo" data-tamanho="lg">
				<label class="ag-rotulo" for="titularidade">Titularidade</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="titularidade" name="titularidade" maxlength={LIMITES.titularidade} bind:value={titularidade} />
				</div>
			</div>
			<div class="ag-campo" data-tamanho="lg">
				<label class="ag-rotulo" for="motivo">Motivo (opcional)</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="motivo" name="motivo" maxlength={LIMITES.motivo} bind:value={motivo} />
				</div>
			</div>
		</Escrita>
	{:else}
		<section class="ag-painel">
			<div class="ag-painel-topo"><h1>Versão registrada</h1></div>
			<div class="ag-painel-corpo">
				<div class="ag-aviso" data-tipo="sucesso" role="status">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Versão número {versaoId} registrada.</p>
					</div>
				</div>
				{#if podeAprovar}
					<p>Para tornar esta versão vigente, informe a justificativa na próxima tela.</p>
				{/if}
				<div class="ag-painel-acoes">
					{#if podeAprovar}
						<a class="ag-botao" data-variante="primario" data-tamanho="md" href={`/matricula/${matricula}/tornar-vigente?versao=${versaoId}`}>Tornar vigente</a>
					{/if}
				</div>
			</div>
		</section>
	{/if}
</Casca>
