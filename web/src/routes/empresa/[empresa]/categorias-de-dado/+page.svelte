<script lang="ts">
	import { onMount } from 'svelte';
	import Casca from '../../../../lib/casca/Casca.svelte';
	import { definirTrilhaDoTopo } from '../../../../lib/casca/trilha.svelte';
	import { urlDeLoginPorSessao } from '../../../../lib/acesso/sessao';
	import { textosDeErro } from '../../../../lib/erro/textos';
	import { buscarEscopo } from '../../../../lib/escopo/escopo';
	import {
		buscarCategorias,
		criarCategoria,
		arquivarCategoria,
		desarquivarCategoria,
		empresaValida,
		mensagemDeEscritaCategoria,
		renomearCategoria,
		TEXTOS,
		type Categoria,
		type MotivoEscritaCategoria
	} from '../../../../lib/cargos/cargos';
	import { page } from '$app/state';

	// Empresa vem da URL (`/empresa/<id>/categorias-de-dado`), lida na montagem. `null` é "ainda não lida"; número inválido é 404.
	let empresa = $state<number | null>(null);
	let categorias = $state<Categoria[] | null>(null);
	let motivo = $state<'negado' | 'nao_encontrado' | 'falha' | null>(null);
	let carregando = $state(true);
	// Nome da empresa vem do /escopo (a lista de categorias não traz o nome). Sem ele: "Sem informação", nunca vazio.
	let nomeEmpresa = $state<string | null>(null);
	// Criar e renomear: um envio por vez; o nome digitado fica se o servidor recusar (409, 400), para corrigir sem redigitar.
	let nomeNovo = $state('');
	let enviando = $state(false);
	let editandoId = $state<number | null>(null);
	let nomeEditado = $state('');
	let nomeVisto = $state('');
	let aviso = $state<{ tipo: 'ok' | 'erro'; texto: string } | null>(null);
	const ativas = $derived(categorias?.filter((categoria) => !categoria.arquivada) ?? null);
	const arquivadas = $derived(categorias?.filter((categoria) => categoria.arquivada) ?? null);

	onMount(() => {
		definirTrilhaDoTopo(['Gestão', TEXTOS.tituloCategorias]);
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
		const [resultado, escopo] = await Promise.all([buscarCategorias(id), buscarEscopo()]);
		carregando = false;
		nomeEmpresa = escopo.ok ? (escopo.empresas.find((e) => e.id === id)?.nome ?? null) : null;
		if (resultado.ok) {
			categorias = resultado.itens;
			motivo = null;
		} else if (resultado.motivo === 'sessao') {
			irParaLogin();
		} else {
			categorias = null;
			motivo = resultado.motivo;
		}
	}

	// Depois de gravar, a lista vem de novo do servidor (nunca se monta a lista no navegador).
	async function tratarEscrita(resultado: { ok: true } | { ok: false; motivo: MotivoEscritaCategoria }, ok: string): Promise<boolean> {
		if (resultado.ok) {
			aviso = { tipo: 'ok', texto: ok };
			await carregar();
			return true;
		}
		if (resultado.motivo === 'sessao') {
			irParaLogin();
			return false;
		}
		aviso = { tipo: 'erro', texto: mensagemDeEscritaCategoria(resultado.motivo) };
		return false;
	}

	async function criar(evento: SubmitEvent) {
		evento.preventDefault();
		const id = empresa;
		if (id === null || enviando) return;
		enviando = true;
		const feito = await tratarEscrita(await criarCategoria(id, nomeNovo), TEXTOS.categoriaCriada);
		enviando = false;
		if (feito) nomeNovo = '';
	}

	async function alterarArquivo(categoria: Categoria, arquivar: boolean) {
		const id = empresa;
		if (id === null || enviando) return;
		enviando = true;
		await tratarEscrita(
			await (arquivar ? arquivarCategoria(id, categoria.id) : desarquivarCategoria(id, categoria.id)),
			arquivar ? TEXTOS.categoriaArquivada : TEXTOS.categoriaDesarquivada
		);
		enviando = false;
	}

	function comecarRenomear(categoria: Categoria) {
		editandoId = categoria.id;
		nomeEditado = categoria.nome;
		nomeVisto = categoria.nome;
		aviso = null;
	}

	async function salvarRenomear(evento: SubmitEvent, categoria: Categoria) {
		evento.preventDefault();
		const id = empresa;
		if (id === null || enviando) return;
		enviando = true;
		const feito = await tratarEscrita(await renomearCategoria(id, categoria.id, nomeEditado, nomeVisto), TEXTOS.categoriaAlterada);
		enviando = false;
		if (feito) editandoId = null;
	}
</script>

<svelte:head>
	<title>{TEXTOS.tituloCategorias} · GeoPortal</title>
</svelte:head>

<Casca>
	<div class="ag-cabecalho">
		<div class="ag-cabecalho-texto">
			<div class="ag-cabecalho-titulo"><h1>{TEXTOS.tituloCategorias}</h1></div>
			{#if empresa !== null && motivo === null}<p class="ag-cabecalho-descricao">{nomeEmpresa ?? TEXTOS.semInformacao}</p>{/if}
		</div>
	</div>

	{#if empresa === null}
		<p class="ag-painel-corpo" role="status">{TEXTOS.carregandoCategorias}</p>
	{:else if motivo === 'nao_encontrado'}
		<div class="ag-vazio"><p class="ag-vazio-texto">{textosDeErro(404).titulo}. {textosDeErro(404).aviso}</p></div>
	{:else if motivo === 'negado'}
		<div class="ag-vazio"><p class="ag-vazio-texto">{textosDeErro(403).titulo}. {textosDeErro(403).aviso}</p></div>
	{:else}
		<section class="ag-painel">
			<header class="ag-painel-topo"><div><h2>{TEXTOS.tituloCategorias}</h2><p class="ag-painel-sub">{TEXTOS.subtituloCategorias}</p></div></header>
			<div class="ag-painel-corpo">
				{#if aviso}
					<p role={aviso.tipo === 'erro' ? 'alert' : 'status'}>{aviso.texto}</p>
				{/if}
				<form id="nova-categoria" class="ag-formulario" onsubmit={criar}>
					<h3>{TEXTOS.novaCategoria}</h3>
					<label for="nome-nova-categoria">{TEXTOS.nomeCategoria}</label>
					<input id="nome-nova-categoria" name="nome" type="text" required maxlength="100" bind:value={nomeNovo} disabled={enviando} />
					<button type="submit" class="ag-botao" disabled={enviando}>{TEXTOS.salvarCategoria}</button>
				</form>
				{#if carregando && !categorias}
					<p role="status">{TEXTOS.carregandoCategorias}</p>
				{:else if motivo === 'falha'}
					<p role="alert">{TEXTOS.falhaCategorias}</p>
				{:else}
					{#if ativas && ativas.length > 0}
						<div class="ag-tabela-wrap">
							<table class="ag-tabela ag-tabela-arquivadas">
								<caption class="so-leitor">Categorias ativas de dado da empresa</caption>
								<thead><tr><th scope="col">Nome</th><th scope="col">Ações</th></tr></thead>
								<tbody>
									{#each ativas as categoria (categoria.id)}
										<tr>
									{#if editandoId === categoria.id}
										<td><form class="ag-nao-quebra" onsubmit={(e) => salvarRenomear(e, categoria)}>
											<label class="so-leitor" for="nome-categoria-{categoria.id}">{TEXTOS.nomeCategoria}</label>
											<input id="nome-categoria-{categoria.id}" name="nome" type="text" required maxlength="100" bind:value={nomeEditado} disabled={enviando} />
											<button type="submit" class="ag-botao" disabled={enviando}>{TEXTOS.salvarNome}</button>
											<button type="button" class="ag-botao" data-variante="fantasma" disabled={enviando} onclick={() => (editandoId = null)}>{TEXTOS.cancelar}</button>
										</form></td><td></td>
									{:else}
										<td>{categoria.nome}</td><td class="ag-celula-acoes">
											<button type="button" class="ag-botao" data-variante="fantasma" data-tamanho="sm" disabled={enviando} onclick={() => comecarRenomear(categoria)}>{TEXTOS.renomear}</button>
											<button type="button" class="ag-botao" data-variante="fantasma" data-tamanho="sm" disabled={enviando} onclick={() => alterarArquivo(categoria, true)}>{TEXTOS.arquivar}</button>
										</td>
									{/if}
								</tr>
									{/each}
								</tbody>
							</table>
						</div>
					{:else if categorias && arquivadas?.length === 0}
						<div class="ag-vazio"><p class="ag-vazio-titulo">{TEXTOS.vazioCategorias}</p><p class="ag-vazio-texto">{TEXTOS.textoVazioCategorias}</p></div>
					{/if}
					{#if arquivadas && arquivadas.length > 0}
						<h3>{TEXTOS.tituloArquivadas}</h3>
						<ul>{#each arquivadas as categoria (categoria.id)}<li>{categoria.nome} <button type="button" class="ag-botao" data-variante="fantasma" data-tamanho="sm" disabled={enviando} onclick={() => alterarArquivo(categoria, false)}>{TEXTOS.desarquivar}</button></li>{/each}</ul>
					{/if}
				{/if}
			</div>
		</section>
	{/if}
</Casca>
