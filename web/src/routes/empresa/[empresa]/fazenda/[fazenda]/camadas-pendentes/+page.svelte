<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { page } from '$app/state';
	import { lerId } from '../../../../../../lib/territorio/escrita';
	import {
		buscarPendencias,
		nomeDaCamada,
		TEXTO_AUSENTE,
		type Pendencias
	} from '../../../../../../lib/territorio/pendencias';
	import { formatarUtc } from '../../../../../../lib/territorio/matricula';

	type Motivo = '' | 'sessao' | 'nao_encontrado' | 'acesso_negado' | 'falha';
	type EstadoInicial = { carregando?: boolean; motivo?: Motivo; dados?: Pendencias | null };

	// A Casca é do layout empresa/+layout.svelte: a página não duplica a navegação.
	// `estadoInicial` existe só para o teste renderizar os estados sem DOM; em produção fica o padrão (carregando).
	let { estadoInicial }: { estadoInicial?: EstadoInicial } = $props();
	const empresa = lerId(page.params.empresa) ?? '';
	const fazenda = lerId(page.params.fazenda) ?? '';
	let dados = $state<Pendencias | null>(untrack(() => estadoInicial?.dados ?? null));
	let carregando = $state(untrack(() => estadoInicial?.carregando ?? true));
	let motivo = $state<Motivo>(untrack(() => estadoInicial?.motivo ?? ''));
	// Pedido mais novo vence: clique rápido não mostra resposta de página antiga.
	let pedido = 0;

	onMount(() => {
		void carregar(1);
	});

	async function carregar(pagina: number) {
		const este = ++pedido;
		carregando = true;
		motivo = '';
		const resultado = await buscarPendencias(empresa, fazenda, pagina);
		if (este !== pedido) return;
		carregando = false;
		if (resultado.ok) dados = resultado.dados;
		else {
			dados = null;
			motivo = resultado.motivo;
		}
	}
</script>

<svelte:head>
	<title>Camadas · GeoPortal</title>
</svelte:head>

<section class="ag-painel">
		<div class="ag-painel-topo">
			<div>
				<h1>Camadas</h1>
				<p class="ag-painel-sub">Envios em análise que aguardam publicação. Nada é publicado antes da confirmação da pessoa que publica.</p>
			</div>
		</div>
		<div class="ag-painel-corpo">
			{#if carregando}
				<p role="status">Carregando camadas…</p>
			{:else if motivo === 'sessao'}
				<div class="ag-aviso" data-tipo="aviso" role="status">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Sua sessão venceu. <a href="/entrar" data-sveltekit-reload>Entre de novo</a>.</p>
					</div>
				</div>
			{:else if motivo === 'nao_encontrado'}
				<div class="ag-aviso" data-tipo="erro" role="alert">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Não encontrado.</p>
					</div>
				</div>
			{:else if motivo === 'acesso_negado'}
				<div class="ag-aviso" data-tipo="erro" role="alert">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Acesso negado.</p>
					</div>
				</div>
			{:else if motivo === 'falha'}
				<div class="ag-aviso" data-tipo="erro" role="alert">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Não foi possível carregar as camadas. Tente novamente.</p>
					</div>
				</div>
				<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={() => carregar(1)}>Tentar de novo</button>
			{:else if dados !== null}
				{#if dados.itens.length > 0}
					<div class="ag-tabela-wrap">
						<table class="ag-tabela">
							<caption>Camadas aguardando publicação</caption>
							<thead>
								<tr>
									<th scope="col">Camada</th>
									<th scope="col">Enviada por</th>
									<th scope="col">Enviada em</th>
									<th scope="col">Vence em</th>
								</tr>
							</thead>
							<tbody>
								{#each dados.itens as item (item.publico_id)}
									<tr>
										<td>{nomeDaCamada(item)}</td>
										<td>{item.criado_por ?? TEXTO_AUSENTE}</td>
										<td>{formatarUtc(item.criado_em) ?? TEXTO_AUSENTE}</td>
										<td>{formatarUtc(item.expira_em) ?? TEXTO_AUSENTE}</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
					<nav aria-label="Paginação das camadas">
						<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" disabled={dados.pagina <= 1} onclick={() => carregar(dados ? dados.pagina - 1 : 1)}>Anterior</button>
						<span>Página {dados.pagina} de {dados.totalPaginas}</span>
						<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" disabled={dados.pagina >= dados.totalPaginas} onclick={() => carregar(dados ? dados.pagina + 1 : 1)}>Próxima</button>
					</nav>
				{:else}
					<p><strong>Nenhuma camada aguardando publicação</strong></p>
					<p>Os envios que você pode publicar aparecem aqui até serem publicados ou vencerem.</p>
				{/if}
			{/if}
		</div>
</section>
