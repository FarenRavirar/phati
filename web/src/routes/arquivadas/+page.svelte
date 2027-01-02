<script lang="ts">
	import { page } from '$app/state';
	import Casca from '../../lib/casca/Casca.svelte';
	import { urlDeLoginPorSessao } from '../../lib/acesso/sessao';
	import {
		buscarArquivadas,
		paginaDaUrl,
		TEXTOS_ARQUIVAMENTO,
		totalDePaginasArquivadas,
		type PaginaArquivadas
	} from '../../lib/territorio/arquivamento';

	// Seção Arquivadas (spec 022, Fase 3, T3.3; Django territorio_paginas.arquivadas e arquivadas.html): empresas e
	// fazendas arquivadas que a pessoa alcançava, paginadas no servidor em 25. "Desarquivar" só aparece quando o
	// servidor mandou `pode_desarquivar` (permissão + ancestral ativo); a tela não decide acesso nem lista.
	let pagina = $state<PaginaArquivadas | null>(null);
	let carregando = $state(true);
	let motivo = $state<'' | 'sessao' | 'falha'>('');
	let geracao = 0;

	const paginas = $derived(
		pagina === null ? 1 : totalDePaginasArquivadas(pagina.total, pagina.itensPorPagina)
	);
	const paginaAtual = $derived(pagina?.pagina ?? 1);

	function irParaLogin(): void {
		window.location.assign(urlDeLoginPorSessao(`${window.location.pathname}${window.location.search}`));
	}

	async function carregar(alvo: number): Promise<void> {
		const minha = ++geracao;
		carregando = true;
		motivo = '';
		const resultado = await buscarArquivadas(alvo);
		if (minha !== geracao) return;
		carregando = false;
		if (resultado.ok) {
			pagina = resultado.pagina;
			return;
		}
		pagina = null;
		if (resultado.motivo === 'sessao') irParaLogin();
		else motivo = resultado.motivo;
	}

	$effect(() => {
		const alvo = paginaDaUrl(page.url.searchParams.get('pagina'));
		void carregar(alvo);
	});
</script>

<svelte:head>
	<title>Arquivadas · GeoPortal</title>
</svelte:head>

<Casca>
	<section class="ag-painel" data-sem-margem="">
		<div class="ag-painel-topo">
			<div>
				<h1>Arquivadas</h1>
				<p class="ag-painel-sub">{TEXTOS_ARQUIVAMENTO.subtitulo}</p>
			</div>
		</div>
		<div class="ag-painel-corpo">
			{#if carregando}
				<p role="status">{TEXTOS_ARQUIVAMENTO.carregandoLista}</p>
			{:else if motivo === 'sessao'}
				<div class="ag-aviso" data-tipo="aviso" role="status">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Sua sessão venceu. <a href="/entrar" data-sveltekit-reload>Entre de novo</a>.</p>
					</div>
				</div>
			{:else if motivo === 'falha'}
				<div class="ag-aviso" data-tipo="erro" role="alert">
					<div class="ag-aviso-corpo"><p class="ag-aviso-texto">{TEXTOS_ARQUIVAMENTO.falhaLista}</p></div>
				</div>
				<a class="ag-botao" data-variante="secundario" data-tamanho="md" href={`/arquivadas?pagina=${paginaDaUrl(page.url.searchParams.get('pagina'))}`}>Tentar de novo</a>
			{:else if pagina !== null && pagina.itens.length === 0}
				<p>{TEXTOS_ARQUIVAMENTO.nadaArquivado}</p>
			{:else if pagina !== null}
				<div class="ag-tabela-wrap">
					<table class="ag-tabela ag-tabela-arquivadas">
						<caption class="so-leitor">Arquivadas</caption>
						<thead>
							<tr>
								<th scope="col">Nome</th>
								<th scope="col">Tipo</th>
								<th scope="col"><span class="so-leitor">Ações</span></th>
							</tr>
						</thead>
						<tbody>
							{#each pagina.itens as item (`${item.tipo}-${item.tipo === 'Fazenda' ? item.fazendaId : item.id}`)}
								<tr>
									<td>
										<div class="ag-celula-principal">
											{#if item.tipo === 'Fazenda' && item.fazendaId !== null}
												<!-- data-sveltekit-reload: o alvo é a página do mapa, cuja CSP do satélite vem do documento. -->
												<a href={`/empresa/${item.empresaId}/fazenda/${item.fazendaId}`} data-sveltekit-reload>{item.nome}</a>
											{:else}
												<span>{item.nome}</span>
											{/if}
										</div>
									</td>
									<td>{item.tipo}</td>
									<td class="ag-celula-acoes">
										{#if item.podeDesarquivar}
											{#if item.tipo === 'Fazenda' && item.fazendaId !== null}
												<a class="ag-botao" data-variante="secundario" data-tamanho="sm" href={`/empresa/${item.empresaId}/fazenda/${item.fazendaId}/desarquivar`}>Desarquivar</a>
											{:else if item.tipo === 'Empresa'}
												<a class="ag-botao" data-variante="secundario" data-tamanho="sm" href={`/empresa/${item.id}/desarquivar`}>Desarquivar</a>
											{/if}
										{/if}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				{#if paginas > 1}
					<nav class="paginacao" aria-label="Páginas de arquivadas">
						<div class="ag-fazendas-rodape">
							<span class="ag-fazendas-paginas">
								{#if paginaAtual > 1}
									<a class="ag-botao" data-variante="secundario" data-tamanho="md" href={`/arquivadas?pagina=${paginaAtual - 1}`}>Anterior</a>
								{/if}
								<span>Página {paginaAtual} de {paginas}</span>
								{#if paginaAtual < paginas}
									<a class="ag-botao" data-variante="secundario" data-tamanho="md" href={`/arquivadas?pagina=${paginaAtual + 1}`}>Próxima</a>
								{/if}
							</span>
						</div>
					</nav>
				{/if}
			{/if}
		</div>
	</section>
</Casca>
