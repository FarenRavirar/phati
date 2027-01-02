<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import { buscarTokenCsrf, obterToken } from '../acesso/login';
	import { sair, TEXTOS_SAIR } from '../acesso/sair';
	import { buscarEscopo, filtrarEscopo, linksDoMenu, type EmpresaEscopo } from '../escopo/escopo';
	import { podeCriarEmpresa } from '../empresas/empresa-nova';
	import { urlDeLoginPorSessao } from '../acesso/sessao';
	import { page } from '$app/state';
	import Icone from '../icones/Icone.svelte';
	import { trilhaDoTopo } from './trilha.svelte';
	import { versaoDoEscopo } from '../escopo/versao.svelte';
	// Logo do próprio build do Django (sem cópia), como na casca do Django (`servidor/projeto/templates/casca.html`).
	import logoHorizontal from '../../../../servidor/projeto/static/projeto/agrion/logo/agrion-horizontal.svg?url';

	// Casca de navegação das telas autenticadas (P3, P4 e P2). Os itens vêm do /escopo, já filtrados pelo servidor.
	let { children }: { children: Snippet } = $props();

	// Trocar de empresa ou fazenda pelo seletor reaproveita a rota: a chave recria a tela e o onMount dela roda de novo.
	const chaveDaTela = $derived(`${page.params.empresa ?? ''}/${page.params.fazenda ?? ''}`);

	let empresas = $state<EmpresaEscopo[]>([]);
	let carregando = $state(true);
	let falha = $state('');
	let busca = $state('');
	let gavetaAberta = $state(false);
	let botaoMenu: HTMLButtonElement | undefined = $state();
	let podeCriar = $state(false);
	let saindo = $state(false);
	let erroSair = $state('');

	const visiveis = $derived(filtrarEscopo(empresas, busca));

	// Lê o /escopo na montagem e de novo quando a versão muda (convite aceito no Início); untrack: carregar não vira dependência.
	$effect(() => {
		void versaoDoEscopo.valor;
		untrack(() => void carregar());
	});

	async function carregar() {
		carregando = true;
		// Link "Cadastrar empresa" do seletor (atalhos_seletor.html): a permissão vem do servidor, nunca de papel fixo.
		void podeCriarEmpresa().then((pode) => (podeCriar = pode));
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
	// Escape fecha a gaveta e devolve o foco ao botão Menu, como casca.js (teclado: fecharGaveta(true)).
	function aoPressionarTecla(evento: KeyboardEvent) {
		if (evento.key !== 'Escape' || !gavetaAberta) return;
		gavetaAberta = false;
		botaoMenu?.focus();
	}
</script>

<svelte:window onkeydown={aoPressionarTecla} />
<div class="ag-casca" data-js data-gaveta={gavetaAberta ? '' : undefined}>
	<aside class="ag-sidebar" aria-label="Navegação">
		<div class="ag-sidebar-marca"><img src={logoHorizontal} alt="AgriOn" width="95" height="26" /></div>
		<div id="gaveta-conteudo" class="ag-sidebar-conteudo">
			<label class="ag-rotulo" for="busca-escopo">Buscar fazenda</label>
			<div class="ag-controle-wrap">
				<input class="ag-controle" id="busca-escopo" type="search" maxlength="100" autocomplete="off" bind:value={busca} />
			</div>

			<nav class="ag-nav-principal" aria-label="Cadastro">
				<!-- Sem data-sveltekit-reload: /lista-fazendas e /arquivadas são páginas SPA servidas pelo axum (GET, lib.rs) e a navegação do cliente chega a elas sem recarga. -->
				<a class="ag-nav-item" href="/lista-fazendas">Lista de fazendas</a>
				<a class="ag-nav-item" href="/arquivadas">Arquivadas</a>
			</nav>

			{#if carregando}
				<p role="status">Carregando fazendas.</p>
			{:else if falha}
				<p role="alert">{falha}</p>
			{:else if visiveis.length === 0}
				<p>Sem dados</p>
			{:else}
				<nav class="ag-nav-principal" aria-label="Fazendas">
					{#each visiveis as empresa (empresa.id)}
						<div class="ag-nav-grupo">
							<h2 class="ag-nav-titulo">{empresa.nome}</h2>
							{#each empresa.fazendas as fazenda (fazenda.id)}
								<!-- data-sveltekit-reload: a CSP vem do documento (fazenda.rs, connect-src do satélite); sem recarga o documento de /inicio segue sem o satélite. -->
								<a class="ag-nav-item" href="/empresa/{empresa.id}/fazenda/{fazenda.id}" data-sveltekit-reload>{fazenda.nome}</a>
							{/each}
							<!-- Gestão da empresa: os links vêm do menu do servidor (linksDoMenu), nunca de papel fixo. -->
							{#each linksDoMenu(empresa) as link (link.href)}
								<a class="ag-nav-item" href={link.href} data-sveltekit-reload>{link.rotulo}</a>
							{/each}
						</div>
					{/each}
				</nav>
			{/if}
			{#if podeCriar}
				<a class="ag-botao" data-variante="fantasma" data-tamanho="sm" href="/empresas/nova" data-sveltekit-reload>Cadastrar empresa</a>
			{/if}
		</div>

		<!-- Avatar, nome e cargo do Django (casca.html:52-53) ficam de fora: a API não entrega o nome da pessoa nem o cargo (/escopo traz só empresas e fazendas). -->
		<div class="ag-sidebar-pe">
			<button type="button" class="ag-botao" data-variante="fantasma" data-tamanho="sm" onclick={sairDaConta} disabled={saindo}><Icone nome="log-out" />Sair</button>
			{#if erroSair}
				<p role="alert">{erroSair}</p>
			{/if}
		</div>
	</aside>
	{#if gavetaAberta}
		<button type="button" class="ag-gaveta-fundo" tabindex="-1" aria-label="Fechar menu" onclick={() => (gavetaAberta = false)}></button>
	{/if}
	<div class="ag-principal">
		<header class="ag-topo">
			<button bind:this={botaoMenu} type="button" class="botao-gaveta ag-botao ag-topo-menu" data-variante="fantasma" data-tamanho="sm" aria-expanded={gavetaAberta} aria-controls="gaveta-conteudo" onclick={() => (gavetaAberta = !gavetaAberta)}>
				<Icone nome="menu" />Menu
			</button>
			{#if trilhaDoTopo.partes.length > 0}
				<div class="ag-topo-trilha">
					<nav aria-label="Você está em">
						<ol class="ag-trilha">
							{#each trilhaDoTopo.partes as parte, indice (indice)}
								<li aria-current={indice === trilhaDoTopo.partes.length - 1 ? 'page' : undefined}>{parte}</li>
								{#if indice < trilhaDoTopo.partes.length - 1}<li aria-hidden="true">/</li>{/if}
							{/each}
						</ol>
					</nav>
				</div>
			{/if}
		</header>
		<main class="ag-conteudo">
			{#key chaveDaTela}
				{@render children()}
			{/key}
		</main>
	</div>
</div>

<style>
	/* Só o que o casca.css do Django não cobre: a lista de fazendas rola dentro da barra lateral. */
	.ag-sidebar-conteudo {
		display: grid;
		align-content: start;
		gap: var(--espaco-2);
		min-height: 0;
		overflow-y: auto;
	}
</style>
