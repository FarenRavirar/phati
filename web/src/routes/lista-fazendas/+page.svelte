<script lang="ts">
	import { onMount } from 'svelte';
	import Casca from '../../lib/casca/Casca.svelte';
	import { buscarEscopo, type EmpresaEscopo } from '../../lib/escopo/escopo';
	import { acoesDaEmpresa, acoesDaFazenda } from '../../lib/fazendas/acoes';
	import {
		buscarListagem,
		textoDaContagem,
		totalDePaginas,
		TAMANHO_MAXIMO_BUSCA_FAZENDAS,
		type Listagem
	} from '../../lib/fazendas/listagem';

	// Caminho sem colisão com o axum: `/fazendas` é rota do servidor (GET), por isso esta tela é `/lista-fazendas`.
	let listagem = $state<Listagem | null>(null);
	let carregando = $state(true);
	let motivo = $state<'' | 'sessao' | 'falha'>('');
	let busca = $state('');
	let buscaAplicada = $state('');
	let empresas = $state<EmpresaEscopo[]>([]);
	let escopoFalhou = $state(false);
	// Pedido mais novo vence: clique rápido não mostra resposta de página antiga.
	let pedido = 0;

	const paginas = $derived(listagem === null ? 1 : totalDePaginas(listagem));
	const paginaAtual = $derived(listagem?.pagina ?? 1);
	// Ações de cada alvo montadas uma vez por renderização (o servidor já mandou o menu do /escopo).
	const acoesDaEmpresaPorId = $derived(
		new Map(empresas.map((empresa) => [empresa.id, acoesDaEmpresa(empresa)] as const))
	);
	const acoesDaFazendaPorId = $derived(
		new Map(
			(listagem?.itens ?? []).map(
				(fazenda) =>
					[
						`${fazenda.empresa_id}:${fazenda.id}`,
						acoesDaFazenda(empresas, fazenda.empresa_id, fazenda.id)
					] as const
			)
		)
	);

	onMount(() => {
		void carregar(1);
		void carregarEscopo();
	});

	async function carregarEscopo() {
		escopoFalhou = false;
		const resultado = await buscarEscopo();
		if (resultado.ok) {
			empresas = resultado.empresas;
		} else {
			empresas = [];
			escopoFalhou = true;
		}
	}

	async function carregar(pagina: number) {
		const este = ++pedido;
		carregando = true;
		motivo = '';
		const resultado = await buscarListagem(pagina, buscaAplicada);
		if (este !== pedido) return;
		carregando = false;
		if (resultado.ok) listagem = resultado.listagem;
		else {
			listagem = null;
			motivo = resultado.motivo;
		}
	}

	function aplicarBusca(evento: SubmitEvent) {
		evento.preventDefault();
		buscaAplicada = busca.trim();
		void carregar(1);
	}

	function limparBusca() {
		busca = '';
		buscaAplicada = '';
		void carregar(1);
	}
</script>

<svelte:head>
	<title>Fazendas · GeoPortal</title>
</svelte:head>

<Casca>
	<div class="ag-painel">
		<div class="ag-painel-topo">
			<h1>Fazendas</h1>
		</div>
		<div class="ag-painel-corpo">
			<form class="ag-campo" role="search" onsubmit={aplicarBusca}>
				<label class="ag-rotulo" for="busca-fazendas">Buscar por nome ou município</label>
				<div class="ag-controle-wrap">
					<input
						class="ag-controle"
						id="busca-fazendas"
						type="search"
						maxlength={TAMANHO_MAXIMO_BUSCA_FAZENDAS}
						autocomplete="off"
						bind:value={busca}
					/>
				</div>
				<button class="ag-botao" data-variante="primario" data-tamanho="md" type="submit">Buscar</button>
			</form>

			{#if escopoFalhou}
				<div class="ag-aviso" data-tipo="erro" role="alert">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Não foi possível carregar as ações das fazendas.</p>
					</div>
				</div>
				<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={() => carregarEscopo()}>Tentar de novo</button>
			{/if}

			{#if carregando}
				<p role="status">Carregando fazendas…</p>
			{:else if motivo === 'sessao'}
				<div class="ag-aviso" data-tipo="aviso" role="status">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Sua sessão venceu. <a href="/entrar" data-sveltekit-reload>Entre de novo</a>.</p>
					</div>
				</div>
			{:else if motivo === 'falha'}
				<div class="ag-aviso" data-tipo="erro" role="alert">
					<div class="ag-aviso-corpo">
						<p class="ag-aviso-texto">Não foi possível carregar as fazendas. Tente novamente.</p>
					</div>
				</div>
				<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={() => carregar(1)}>Tentar de novo</button>
			{:else if listagem !== null}
				<p>{textoDaContagem(listagem)}</p>

				{#each empresas as empresa (empresa.id)}
					{#if (acoesDaEmpresaPorId.get(empresa.id) ?? []).length > 0}
						<nav aria-label={`Ações da empresa ${empresa.id}`}>
							<p>Empresa {empresa.nome}</p>
							{#each acoesDaEmpresaPorId.get(empresa.id) ?? [] as acao (acao.href)}
								<a href={acao.href}>{acao.rotulo}</a>
							{/each}
						</nav>
					{/if}
				{/each}

				{#if listagem.itens.length === 0}
					<p>Nenhuma fazenda encontrada.</p>
					{#if buscaAplicada !== ''}
						<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" onclick={limparBusca}>Limpar filtros</button>
					{/if}
				{:else}
					<ul>
						{#each listagem.itens as fazenda (fazenda.id)}
							<li>
								<a href={`/empresa/${fazenda.empresa_id}/fazenda/${fazenda.id}`} data-sveltekit-reload>{fazenda.nome}</a>
								<span>{fazenda.municipio ?? 'Sem município'}</span>
								<span>{fazenda.area}</span>
								{#if (acoesDaFazendaPorId.get(`${fazenda.empresa_id}:${fazenda.id}`) ?? []).length > 0}
									<nav aria-label={`Ações de ${fazenda.nome}`}>
										{#each acoesDaFazendaPorId.get(`${fazenda.empresa_id}:${fazenda.id}`) ?? [] as acao (acao.href)}
											<a href={acao.href}>{acao.rotulo}</a>
										{/each}
										<!-- Camadas pendentes (tela, rota e link) entram na junção m, com o backend de phati-dev-m. -->
									</nav>
								{/if}
							</li>
						{/each}
					</ul>
					<nav aria-label="Paginação das fazendas">
						<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" disabled={paginaAtual <= 1} onclick={() => carregar(paginaAtual - 1)}>Anterior</button>
						<span>Página {paginaAtual} de {paginas}</span>
						<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" disabled={paginaAtual >= paginas} onclick={() => carregar(paginaAtual + 1)}>Próxima</button>
					</nav>
				{/if}
			{/if}
		</div>
	</div>
</Casca>
