<script lang="ts">
	import { onMount } from 'svelte';
	import Casca from '../../../../lib/casca/Casca.svelte';
	import { definirTrilhaDoTopo } from '../../../../lib/casca/trilha.svelte';
	import { urlDeLoginPorSessao } from '../../../../lib/acesso/sessao';
	import { textosDeErro } from '../../../../lib/erro/textos';
	import { buscarEscopo } from '../../../../lib/escopo/escopo';
	import { buscarCargos, empresaValida, nomeDoNivel, TEXTOS, type Cargo } from '../../../../lib/cargos/cargos';
	import { page } from '$app/state';

	// Empresa vem da URL (`/empresa/<id>/cargos`), lida na montagem. `null` é "ainda não lida"; número inválido é 404.
	let empresa = $state<number | null>(null);
	let cargos = $state<Cargo[] | null>(null);
	let motivo = $state<'negado' | 'nao_encontrado' | 'falha' | null>(null);
	let carregando = $state(true);
	// Nome da empresa vem do /escopo (a lista de cargos não traz o nome). Sem ele: "Sem informação", nunca vazio.
	let nomeEmpresa = $state<string | null>(null);

	onMount(() => {
		definirTrilhaDoTopo(['Gestão', TEXTOS.tituloCargos]);
		empresa = empresaValida(page.params.empresa);
		void carregar();
		return () => definirTrilhaDoTopo([]);
	});

	function irParaLogin() {
		window.location.assign(urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`));
	}

	async function carregar() {
		const id = empresa;
		if (id === null) return;
		carregando = true;
		const [resultado, escopo] = await Promise.all([buscarCargos(id), buscarEscopo()]);
		carregando = false;
		nomeEmpresa = escopo.ok ? (escopo.empresas.find((e) => e.id === id)?.nome ?? null) : null;
		if (resultado.ok) {
			cargos = resultado.itens;
			motivo = null;
		} else if (resultado.motivo === 'sessao') {
			irParaLogin();
		} else {
			cargos = null;
			motivo = resultado.motivo;
		}
	}
</script>

<svelte:head>
	<title>{TEXTOS.tituloCargos} · GeoPortal</title>
</svelte:head>

<Casca>
	<div class="ag-cabecalho">
		<div class="ag-cabecalho-texto">
			<div class="ag-cabecalho-titulo"><h1>{TEXTOS.tituloCargos}</h1></div>
			{#if empresa !== null && motivo === null}<p class="ag-cabecalho-descricao">{nomeEmpresa ?? TEXTOS.semInformacao}</p>{/if}
		</div>
	</div>

	{#if empresa === null}
		<p class="ag-painel-corpo" role="status">{TEXTOS.carregandoCargos}</p>
	{:else if motivo === 'nao_encontrado'}
		<div class="ag-vazio"><p class="ag-vazio-texto">{textosDeErro(404).titulo}. {textosDeErro(404).aviso}</p></div>
	{:else if motivo === 'negado'}
		<div class="ag-vazio"><p class="ag-vazio-texto">{textosDeErro(403).titulo}. {textosDeErro(403).aviso}</p></div>
	{:else}
		<section class="ag-painel" data-sem-margem="">
			{#if carregando && !cargos}
				<p class="ag-painel-corpo" role="status">{TEXTOS.carregandoCargos}</p>
			{:else if motivo === 'falha'}
				<p class="ag-painel-corpo" role="alert">{TEXTOS.falhaCargos}</p>
			{:else if cargos && cargos.length > 0}
				<div class="ag-tabela-wrap">
					<table class="ag-tabela">
						<caption class="so-leitor">Cargos</caption>
						<thead>
							<tr>
								<th scope="col">Cargo</th>
								<th scope="col">Empresa</th>
								<th scope="col">Nível</th>
								<th scope="col" class="ag-coluna-acoes"><span class="so-leitor">Ações</span></th>
							</tr>
						</thead>
						<tbody>
							{#each cargos as cargo (cargo.id)}
								<tr>
									<td><div class="ag-celula-principal">{cargo.nome}</div></td>
									<td>{nomeEmpresa ?? TEXTOS.semInformacao}</td>
									<td>{nomeDoNivel(cargo.nivel)}</td>
									<td>{#if cargo.de_base}<span class="ag-celula-sub">{TEXTOS.somenteLeitura}</span>{/if}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{:else if cargos}
				<div class="ag-vazio"><p class="ag-vazio-texto">{TEXTOS.vazioCargos}</p></div>
			{/if}
		</section>
	{/if}
</Casca>
