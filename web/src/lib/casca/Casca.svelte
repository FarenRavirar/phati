<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { buscarTokenCsrf, obterToken } from '../acesso/login';
	import { sair, TEXTOS_SAIR } from '../acesso/sair';
	import { buscarEscopo, filtrarEscopo, type EmpresaEscopo } from '../escopo/escopo';
	import { urlDeLoginPorSessao } from '../acesso/sessao';
	import { page } from '$app/state';

	// Casca de navegação das telas autenticadas (P3, P4 e P2). Os itens vêm do /escopo, já filtrados pelo servidor.
	let { children }: { children: Snippet } = $props();

	// Trocar de empresa ou fazenda pelo seletor reaproveita a rota: a chave recria a tela e o onMount dela roda de novo.
	const chaveDaTela = $derived(`${page.params.empresa ?? ''}/${page.params.fazenda ?? ''}`);

	let empresas = $state<EmpresaEscopo[]>([]);
	let carregando = $state(true);
	let falha = $state('');
	let busca = $state('');
	let gavetaAberta = $state(false);
	let saindo = $state(false);
	let erroSair = $state('');

	const visiveis = $derived(filtrarEscopo(empresas, busca));

	onMount(() => {
		void carregar();
	});

	async function carregar() {
		carregando = true;
		const resultado = await buscarEscopo();
		carregando = false;
		if (resultado.ok) {
			empresas = resultado.empresas;
			falha = '';
		} else if (resultado.motivo === 'sessao') {
			// Sessão vencida: volta ao login com o mesmo aviso do servidor e o caminho atual (proximo), para não perder fazenda e consulta.
			window.location.assign(urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`));
		} else {
			falha = 'Não foi possível carregar as fazendas.';
		}
	}

	async function sairDaConta() {
		saindo = true;
		erroSair = '';
		const token = await obterToken(() => buscarTokenCsrf());
		if (!token.ok) {
			saindo = false;
			erroSair = TEXTOS_SAIR.falha;
			return;
		}
		const resultado = await sair(token.token);
		saindo = false;
		if (resultado.ok) {
			window.location.assign('/entrar');
		} else {
			erroSair = resultado.mensagem;
		}
	}
</script>

<div class="casca">
	<aside class="gaveta" data-aberta={gavetaAberta} aria-label="Navegação">
		<button type="button" class="botao-gaveta" aria-expanded={gavetaAberta} aria-controls="gaveta-conteudo" onclick={() => (gavetaAberta = !gavetaAberta)}>
			Menu
		</button>
		<div id="gaveta-conteudo" class="gaveta-conteudo">
			<label for="busca-escopo">Buscar fazenda</label>
			<input id="busca-escopo" type="search" maxlength="100" autocomplete="off" bind:value={busca} />

			{#if carregando}
				<p role="status">Carregando fazendas.</p>
			{:else if falha}
				<p role="alert">{falha}</p>
			{:else if visiveis.length === 0}
				<p>Sem dados</p>
			{:else}
				{#each visiveis as empresa (empresa.id)}
					<section>
						<h2>{empresa.nome}</h2>
						<ul>
							{#each empresa.fazendas as fazenda (fazenda.id)}
								<!-- data-sveltekit-reload: a CSP vem do documento (fazenda.rs, connect-src do satélite); sem recarga o documento de /inicio segue sem o satélite. -->
								<li><a href="/empresa/{empresa.id}/fazenda/{fazenda.id}" data-sveltekit-reload>{fazenda.nome}</a></li>
							{/each}
						</ul>
					</section>
				{/each}
			{/if}

			<button type="button" class="sair" onclick={sairDaConta} disabled={saindo}>Sair</button>
			{#if erroSair}
				<p role="alert">{erroSair}</p>
			{/if}
		</div>
	</aside>
	<main class="conteudo">
		{#key chaveDaTela}
			{@render children()}
		{/key}
	</main>
</div>

<style>
	.casca {
		display: grid;
		grid-template-columns: minmax(12rem, 18rem) 1fr;
		min-height: 100vh;
	}
	.gaveta {
		padding: var(--espaco-3, 0.75rem);
		border-right: 1px solid var(--cor-borda, #d0d7de);
	}
	.botao-gaveta {
		display: none;
	}
	/* Alvo de toque de 24 px (WCAG 2.2 AA, target-size, axe): sem isto o link da fazenda fica baixo demais. */
	.gaveta-conteudo a {
		display: inline-flex;
		align-items: center;
		min-height: 1.5rem;
		min-width: 1.5rem;
	}
	.conteudo {
		padding: var(--espaco-4, 1rem);
	}
	@media (max-width: 600px) {
		.casca {
			grid-template-columns: 1fr;
		}
		.gaveta {
			border-right: 0;
		}
		.botao-gaveta {
			display: inline-block;
		}
		.gaveta[data-aberta='false'] .gaveta-conteudo {
			display: none;
		}
	}
</style>
