<script lang="ts">
	import { page } from '$app/state';
	import { sessaoVencida, urlDeLoginPorSessao } from '../../../../../../../lib/acesso/sessao';
	import { type NoArvore } from '../../../../../../../lib/mapa/arvore';
	import {
		lerDadosSubarea,
		lerParametrosDaSubarea,
		rotuloDoNivel,
		urlDaSubarea,
		type DadosSubarea
	} from '../../../../../../../lib/mapa/subarea';

	// Página da sub-área (spec 012 "Sub-área"; Django sub_area.html). Só consulta: a edição e "Mais ações" ficam nas specs 021 e 022.
	type Estado = 'carregando' | 'pronta' | 'nao_encontrada' | 'erro';

	let estado = $state<Estado>('carregando');
	let dados = $state<DadosSubarea | null>(null);

	const ids = $derived(lerParametrosDaSubarea(page.params));
	const urlFazenda = $derived(ids ? `/empresa/${ids.empresa}/fazenda/${ids.fazenda}?aba=divisao` : '/');
	// Renomear sub-área (spec 022): rota do cliente, sem recarga (o servidor não serve GET dela).
	const urlRenomear = $derived(ids ? `/empresa/${ids.empresa}/fazenda/${ids.fazenda}/sub-area/${ids.subArea}/renomear` : '/');
	// Arquivar e desarquivar a sub-área: telas do cliente, sem recarga (o servidor só confere no POST).
	const urlArquivar = $derived(ids ? `/empresa/${ids.empresa}/fazenda/${ids.fazenda}/sub-area/${ids.subArea}/arquivar` : '/');
	const urlDesarquivar = $derived(ids ? `/empresa/${ids.empresa}/fazenda/${ids.fazenda}/sub-area/${ids.subArea}/desarquivar` : '/');
	// "Cadastrar dentro desta" leva o pai preenchido, como o Django (`?pai={alvo.pk}`, territorio_paginas.py:92).
	const urlNovaSubarea = $derived(ids ? `/empresa/${ids.empresa}/fazenda/${ids.fazenda}/nova-sub-area?pai=${ids.subArea}` : '/');
	// "Voltar à fazenda" abre a fazenda como o Django (`url 'fazenda'`, sem `?aba=`): cai na aba Mapa.
	const urlFazendaBase = $derived(ids ? `/empresa/${ids.empresa}/fazenda/${ids.fazenda}` : '/');

	function irParaLoginSeVencida(resposta: Response): boolean {
		if (!sessaoVencida(resposta)) return false;
		window.location.assign(urlDeLoginPorSessao(`${window.location.pathname}${window.location.search}`));
		return true;
	}

	// Geração: resposta de uma sub-área antiga não sobrescreve a atual quando o kit troca os parâmetros sem recarregar a página.
	let geracao = 0;

	async function carregar(alvo: ReturnType<typeof lerParametrosDaSubarea>): Promise<void> {
		const minha = ++geracao;
		dados = null;
		estado = 'carregando';
		if (!alvo) {
			estado = 'nao_encontrada';
			return;
		}
		try {
			const resposta = await fetch(`${urlDaSubarea(alvo.empresa, alvo.fazenda, alvo.subArea)}/dados`, {
				credentials: 'same-origin'
			});
			if (minha !== geracao) return;
			if (irParaLoginSeVencida(resposta)) return;
			if (resposta.status === 404) {
				estado = 'nao_encontrada';
				return;
			}
			if (!resposta.ok) throw new Error('indisponível');
			const corpo = lerDadosSubarea(await resposta.json());
			if (minha !== geracao) return;
			dados = corpo;
			estado = 'pronta';
		} catch {
			if (minha === geracao) estado = 'erro';
		}
	}

	// Refaz a consulta quando o endereço muda (clique em "Abrir" ou na árvore de dentro, sem recarregar a página).
	$effect(() => {
		void carregar(ids);
	});
</script>

<svelte:head>
	<title>{dados ? `${dados.nome} — Sub-área · GeoPortal` : 'Sub-área · GeoPortal'}</title>
</svelte:head>

{#snippet arvoreDeSubareas(nos: NoArvore[])}
	<ul class="arvore-subareas">
		{#each nos as no (no.id)}
			<li>
				<a href={urlDaSubarea(ids?.empresa ?? '', ids?.fazenda ?? '', no.id)}>{no.nome}</a>
				<span class="nivel-no">Nível {no.nivel}</span>
				{#if no.filhos.length > 0}
					{@render arvoreDeSubareas(no.filhos)}
				{/if}
			</li>
		{/each}
	</ul>
{/snippet}

<main id="pagina-subarea">
	{#if estado === 'carregando'}
		<p role="status">Carregando sub-área…</p>
	{:else if estado === 'nao_encontrada'}
		<!-- Texto do 404 do Django (404.html), igual à página de erro de +error.svelte. -->
		<div role="alert" id="subarea-nao-encontrada">
			<h1>Página não encontrada</h1>
			<p>Esta página não existe ou você não tem acesso a ela.</p>
		</div>
	{:else if estado === 'erro' || dados === null}
		<p role="alert" id="subarea-erro">Não foi possível carregar a sub-área.</p>
	{:else}
		<nav aria-label="Você está em" class="trilha">
			<ol>
				<li><a href={urlFazenda}>Divisão da fazenda</a></li>
				<li aria-hidden="true">/</li>
				<li aria-current="page">{dados.nome}</li>
			</ol>
		</nav>
		<header class="ag-fazenda-cabecalho">
			<div class="ag-fazenda-cabecalho-linha">
				<div class="ag-fazenda-identidade">
					<div class="ag-fazenda-titulo">
						<h1>{dados.nome}</h1>
						{#if dados.arquivada}<span class="ag-selo" data-tom="neutro"><span class="ag-selo-ponto" aria-hidden="true"></span>Arquivada</span>{:else}<span class="ag-selo" data-tom="sucesso"><span class="ag-selo-ponto" aria-hidden="true"></span>Ativa</span>{/if}
					</div>
					<p class="ag-fazenda-meta">{rotuloDoNivel(dados.nomeNivel)}</p>
				</div>
			</div>
		</header>
		{#if dados.arquivada}
			<div id="aviso-arquivada" class="ag-aviso" data-tipo="aviso"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">Esta sub-área está arquivada: só leitura.</p></div></div>
		{/if}
		<section aria-label="Dentro desta sub-área" class="ag-painel">
			<header class="ag-painel-topo"><div><h2>Dentro desta</h2></div></header>
			<div class="ag-painel-corpo">
				{#if dados.dentro.length === 0}
					<p id="sem-subareas-dentro">Nada cadastrado dentro desta sub-área.</p>
				{:else}
					{@render arvoreDeSubareas(dados.dentro)}
				{/if}
			</div>
		</section>
		<div class="ag-painel-acoes ag-acoes-corpo">{#if dados.menu.cadastrarDentro}<a class="ag-botao" data-variante="primario" data-tamanho="md" href={urlNovaSubarea}>Cadastrar dentro desta</a> {/if}{#if dados.menu.renomear}<a class="ag-botao" data-variante="primario" data-tamanho="md" href={urlRenomear}>Renomear</a> {/if}{#if dados.menu.arquivar}<a class="ag-botao" data-variante="secundario" data-tamanho="md" href={urlArquivar}>Arquivar sub-área</a> {/if}{#if dados.menu.desarquivar}<a class="ag-botao" data-variante="primario" data-tamanho="md" href={urlDesarquivar}>Desarquivar</a> {/if}<a class="ag-botao" data-variante="secundario" data-tamanho="md" href={urlFazendaBase}>Voltar à fazenda</a></div>
	{/if}
</main>

<style>
	#pagina-subarea {
		padding: 1rem;
		max-width: 60rem;
		margin: 0 auto;
	}
	.trilha ol {
		display: flex;
		gap: 0.5rem;
		list-style: none;
		padding: 0;
		margin: 0 0 1rem;
	}
	.nivel-no {
		margin-left: 0.5rem;
		font-size: 0.875rem;
	}
	.arvore-subareas {
		padding-left: 1.25rem;
	}
</style>
