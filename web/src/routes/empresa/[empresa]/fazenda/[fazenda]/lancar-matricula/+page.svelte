<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import Casca from '../../../../../../lib/casca/Casca.svelte';
	import Escrita from '../../../../../../lib/territorio/MoldeEscrita.svelte';
	import {
		enviarEscritaCampos,
		lerId,
		obterTokenEscrita,
		podeEnviar
	} from '../../../../../../lib/territorio/escrita';
	import { buscarCartorios, LIMITES, type Cartorio } from '../../../../../../lib/territorio/matricula';
	import { buscarEscopo, podeTornarVigenteNoEscopo } from '../../../../../../lib/escopo/escopo';
	import { montarCorpoMatricula, type Montagem } from '../../../../../../lib/territorio/corpos';

	const empresa = lerId(page.params.empresa) ?? '';
	const fazenda = lerId(page.params.fazenda) ?? '';
	let cartorio = $state('');
	let numero = $state('');
	let perimetro = $state('');
	let area = $state('');
	let titularidade = $state('');
	let motivo = $state('');
	let token = $state('');
	let enviando = $state(false);
	let erro = $state('');
	let cartorios = $state<Cartorio[]>([]);
	let cartoriosCarregados = $state(false);
	let podeTornarVigente = $state(false);
	let lancada = $state<{ id: number; versaoId: number } | null>(null);
	const pronto = $derived(token !== '');

	onMount(() => {
		void carregar();
	});

	async function carregar() {
		const [tokenLido, escopo, lista] = await Promise.all([
			obterTokenEscrita(),
			buscarEscopo(),
			buscarCartorios(empresa)
		]);
		if (tokenLido.ok) token = tokenLido.token;
		else erro = tokenLido.mensagem;
		podeTornarVigente = podeTornarVigenteNoEscopo(escopo, Number(empresa), Number(fazenda));
		if (lista === null) erro = erro || 'Não foi possível carregar os cartórios.';
		else cartorios = lista;
		cartoriosCarregados = true;
	}

	function validar(): Montagem {
		return montarCorpoMatricula({ cartorio, numero, perimetro, area, titularidade, motivo });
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
		const resultado = await enviarEscritaCampos(
			`/fazenda/${fazenda}/matriculas`,
			pronta.corpo,
			token,
			['id', 'versao_id']
		);
		enviando = false;
		if (!resultado.ok) {
			erro = resultado.mensagem;
			return;
		}
		const id = resultado.ids.id;
		const versaoId = resultado.ids.versao_id;
		if (id === undefined || versaoId === undefined) erro = 'Não foi possível salvar. Tente novamente.';
		else lancada = { id, versaoId };
	}
</script>

<svelte:head>
	<title>Lançar matrícula · GeoPortal</title>
</svelte:head>

<Casca>
	{#if lancada === null}
		<Escrita
			titulo="Lançar matrícula"
			rotuloEnvio="Lançar matrícula"
			cancelarHref="/lista-fazendas"
			{pronto}
			{enviando}
			{erro}
			aoEnviar={enviar}
		>
			<div class="ag-campo" data-tamanho="lg">
				<label class="ag-rotulo" for="cartorio">Cartório</label>
				<div class="ag-controle-wrap">
					<select class="ag-controle" id="cartorio" name="cartorio" autocomplete="off" disabled={cartorios.length === 0} bind:value={cartorio}>
						<option value="">Selecione o cartório</option>
						{#each cartorios as item (item.id)}
							<option value={String(item.id)}>{item.nome} — CNS {item.cns}</option>
						{/each}
					</select>
				</div>
				{#if cartoriosCarregados && cartorios.length === 0 && !erro}
					<div class="ag-aviso" data-tipo="aviso" role="note">
						<div class="ag-aviso-corpo">
							<p class="ag-aviso-texto">Nenhum cartório cadastrado nesta empresa. Cadastre um cartório antes de lançar a matrícula.</p>
						</div>
					</div>
				{/if}
			</div>
			<div class="ag-campo" data-tamanho="md">
				<label class="ag-rotulo" for="numero">Número da matrícula</label>
				<div class="ag-controle-wrap">
					<input class="ag-controle" id="numero" name="numero" maxlength={LIMITES.numero} bind:value={numero} />
				</div>
			</div>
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
			<div class="ag-painel-topo"><h1>Matrícula lançada</h1></div>
			<div class="ag-painel-corpo">
				<div class="ag-aviso" data-tipo="sucesso" role="status">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Matrícula número {lancada.id}, versão {lancada.versaoId}, registrada.</p>
					</div>
				</div>
				{#if podeTornarVigente}
					<p>Para tornar esta versão vigente, informe a justificativa na próxima tela.</p>
				{/if}
				<div class="ag-painel-acoes">
					{#if podeTornarVigente}
						<a class="ag-botao" data-variante="primario" data-tamanho="md" href={`/matricula/${lancada.id}/tornar-vigente?versao=${lancada.versaoId}`}>Tornar vigente</a>
					{/if}
					<a class="ag-botao" data-variante="secundario" data-tamanho="md" href={`/matricula/${lancada.id}/ajustar`}>Ajustar matrícula</a>
				</div>
			</div>
		</section>
	{/if}
</Casca>
