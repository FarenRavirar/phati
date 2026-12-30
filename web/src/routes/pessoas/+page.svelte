<script lang="ts">
	import { onMount } from 'svelte';
	import Casca from '../../lib/casca/Casca.svelte';
	import { definirTrilhaDoTopo } from '../../lib/casca/trilha.svelte';
	import { urlDeLoginPorSessao } from '../../lib/acesso/sessao';
	import { textosDeErro } from '../../lib/erro/textos';
	import {
		buscarPessoas,
		mensagemDeRedefinicao,
		pedirRedefinicao,
		TAMANHO_PAGINA,
		TEXTOS,
		separarConcessoes,
		textoMaisConcessoes,
		textoPrazo,
		ultimoAcessoVisivel,
		type Pessoa,
		type ResultadoLista
	} from '../../lib/pessoas/pessoas';
	import { page } from '$app/state';

	// Empresa vem da URL (`/pessoas?empresa=<id>`), lida na montagem (a casca não tem a URL no servidor). `null` é "ainda não
	// lida"; só número positivo passa; o resto (0) é página de não encontrado.
	let empresa = $state<number | null>(null);

	let resultado = $state<ResultadoLista | null>(null);
	let pagina = $state(1);
	let carregando = $state(true);
	let confirmando = $state<Pessoa | null>(null);
	let enviando = $state(false);
	let aviso = $state('');
	let erro = $state('');

	const lista = $derived(resultado?.ok ? resultado.lista : null);
	// Cada linha já leva as concessões separadas (3 + "mais N") e o último acesso no relógio da tela.
	const linhas = $derived(
		(lista?.itens ?? []).map((pessoa) => ({
			pessoa,
			partes: separarConcessoes(pessoa.concessoes),
			ultimo: ultimoAcessoVisivel(pessoa.ultimo_acesso, new Date())
		}))
	);
	const paginas = $derived(lista ? Math.max(1, Math.ceil(lista.total / TAMANHO_PAGINA)) : 1);
	// Coluna "Último acesso" só existe quando a API a manda (quem pode ver o último acesso).
	const mostrarUltimo = $derived(lista?.itens.some((p) => p.ultimo_acesso !== undefined) ?? false);

	// Trocar só `?empresa=` no menu reaproveita a página: relê a URL, limpa o estado da empresa antiga e carrega a nova.
	$effect(() => {
		const bruta = page.url.searchParams.get('empresa') ?? '';
		const nova = /^\d+$/.test(bruta) && Number(bruta) > 0 ? Number(bruta) : 0;
		if (nova === empresa) return;
		empresa = nova;
		pagina = 1;
		resultado = null;
		aviso = '';
		erro = '';
		confirmando = null;
		carregando = true;
		void carregar();
	});

	onMount(() => {
		definirTrilhaDoTopo(['Gestão', 'Pessoas']);
		return () => definirTrilhaDoTopo([]);
	});

	function irParaLogin() {
		window.location.assign(urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`));
	}

	async function carregar() {
		const id = empresa;
		if (!id) return;
		carregando = true;
		const r = await buscarPessoas(id, pagina);
		// Resposta atrasada de outra empresa não sobrepõe a empresa escolhida agora.
		if (empresa !== id) return;
		carregando = false;
		resultado = r;
		if (!r.ok && r.motivo === 'sessao') irParaLogin();
	}

	async function trocarPagina(nova: number) {
		pagina = nova;
		await carregar();
	}

	async function confirmarRedefinicao() {
		if (!confirmando) return;
		const alvo = confirmando;
		erro = '';
		if (!empresa) return;
		enviando = true;
		const r = await pedirRedefinicao(empresa, alvo.id);
		enviando = false;
		confirmando = null;
		if (r.ok) {
			aviso = TEXTOS.redefinicaoPedida;
		} else if (r.motivo === 'sessao') {
			irParaLogin();
		} else {
			erro = mensagemDeRedefinicao(r);
		}
	}
</script>

<svelte:head>
	<title>{TEXTOS.titulo} · GeoPortal</title>
</svelte:head>

<Casca>
	<div class="ag-cabecalho">
		<div class="ag-cabecalho-texto">
			<div class="ag-cabecalho-titulo"><h1>{TEXTOS.titulo}</h1></div>
			{#if lista}<p class="ag-cabecalho-descricao">{TEXTOS.descricao(lista.empresa_nome)}</p>{/if}
		</div>
		{#if lista?.pode_convidar}
			<a class="ag-botao" data-variante="primario" data-tamanho="md" href="/pessoas/convidar?empresa={empresa}">{TEXTOS.convidar}</a>
		{/if}
	</div>

	{#if empresa === null}
		<p class="ag-painel-corpo" role="status">{TEXTOS.carregando}</p>
	{:else if empresa === 0}
		<div class="ag-vazio"><p class="ag-vazio-texto">{textosDeErro(404).titulo}. {textosDeErro(404).aviso}</p></div>
	{:else if resultado && !resultado.ok && resultado.motivo === 'negado'}
		<div class="ag-vazio"><p class="ag-vazio-texto">{textosDeErro(403).titulo}. {textosDeErro(403).aviso}</p></div>
	{:else if resultado && !resultado.ok && resultado.motivo === 'nao_encontrado'}
		<div class="ag-vazio"><p class="ag-vazio-texto">{textosDeErro(404).titulo}. {textosDeErro(404).aviso}</p></div>
	{:else}
		{#if aviso}
			<div class="ag-aviso-resultado"><div class="ag-aviso" data-tipo="sucesso" role="status"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{aviso}</p></div></div></div>
		{/if}
		{#if erro}
			<div class="ag-aviso-resultado"><div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div></div></div>
		{/if}

		{#if confirmando}
			<section class="ag-painel" aria-labelledby="titulo-confirmacao">
				<div class="ag-painel-corpo">
					<h2 id="titulo-confirmacao">{TEXTOS.tituloRedefinir(confirmando.nome ?? '')}</h2>
					<p>{TEXTOS.textoRedefinir}</p>
					<ul>
						{#each TEXTOS.efeitosRedefinir as efeito (efeito)}<li>{efeito}</li>{/each}
					</ul>
					<div class="ag-painel-acoes ag-acoes-corpo">
						<button class="ag-botao" data-variante="primario" data-tamanho="md" type="button" disabled={enviando} onclick={confirmarRedefinicao}>{TEXTOS.botaoRedefinir}</button>
						<button class="ag-botao" data-variante="secundario" data-tamanho="md" type="button" disabled={enviando} onclick={() => (confirmando = null)}>{TEXTOS.cancelar}</button>
					</div>
				</div>
			</section>
		{/if}

		<nav class="ag-abas abas-pessoas" aria-label="Seções de pessoas">
			<span aria-current="page">Todas ({lista?.total ?? 0})</span>
			<a href="/pessoas/convites">Convites pendentes</a>
		</nav>

		<section class="ag-painel" data-sem-margem="">
			{#if carregando && !lista}
				<p class="ag-painel-corpo" role="status">{TEXTOS.carregando}</p>
			{:else if resultado && !resultado.ok}
				<p class="ag-painel-corpo" role="alert">{TEXTOS.falhaCarregar}</p>
			{:else if lista && lista.itens.length > 0}
				<div class="ag-tabela-wrap">
					<table class="ag-tabela">
						<caption class="so-leitor">Pessoas</caption>
						<thead>
							<tr>
								<th scope="col">Pessoa</th>
								<th scope="col">Cargo</th>
								<th scope="col">Onde</th>
								<th scope="col">Situação</th>
								{#if mostrarUltimo}<th scope="col">Último acesso</th>{/if}
								<th scope="col" class="ag-coluna-acoes"><span class="so-leitor">Ações</span></th>
							</tr>
						</thead>
						<tbody>
							{#each linhas as { pessoa, partes, ultimo } (pessoa.id)}
								<tr>
									<td>
										<div class="ag-celula-texto">
											<div class="ag-celula-principal">{pessoa.nome ?? TEXTOS.semInformacao}</div>
											<div class="ag-celula-sub">{pessoa.email ?? TEXTOS.semInformacao}</div>
											{#if pessoa.deve_trocar_senha}<div class="ag-celula-sub">{TEXTOS.semSenha}</div>{/if}
										</div>
									</td>
									<td>
										{#each partes.primeiras as c, i (i)}
											<div class="ag-concessao"><span>{c.cargo}</span> <span class="ag-celula-sub">{textoPrazo(c)}</span></div>
										{:else}
											{TEXTOS.semAcessoAtivo}
										{/each}
									</td>
									<td>
										{#each partes.primeiras as c, i (i)}
											<div class="ag-concessao"><span>{c.onde}</span></div>
										{/each}
										{#if partes.restantes.length > 0}
											<details class="ag-mais-concessoes">
												<summary>{textoMaisConcessoes(partes.restantes.length)}</summary>
												<ul>
													{#each partes.restantes as c, i (i)}
														<li>{c.cargo} · {c.onde}{#if textoPrazo(c)} · {textoPrazo(c)}{/if}</li>
													{/each}
												</ul>
											</details>
										{/if}
									</td>
									<td>{pessoa.situacao}</td>
									{#if mostrarUltimo}
										<td>
											{#if ultimo?.datetime}<time datetime={ultimo.datetime} title={ultimo.titulo}>{ultimo.rotulo}</time>{:else}{ultimo?.rotulo ?? ''}{/if}
										</td>
									{/if}
									<td class="ag-celula-acoes">
										{#if pessoa.redefinir}
											<button class="ag-botao" data-variante="secundario" data-tamanho="sm" type="button" aria-label="{TEXTOS.redefinir} de {pessoa.nome ?? ''}" onclick={() => (confirmando = pessoa)}>{TEXTOS.redefinir}</button>
										{/if}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				<div class="ag-fazendas-rodape">
					<span>{lista.total} {lista.total === 1 ? 'pessoa' : 'pessoas'}</span>
					<span class="ag-fazendas-paginas">
						<button class="ag-botao" data-variante="secundario" data-tamanho="sm" type="button" disabled={carregando || pagina <= 1} onclick={() => trocarPagina(pagina - 1)}>Anterior</button>
						<button class="ag-botao" data-variante="secundario" data-tamanho="sm" type="button" disabled={carregando || pagina >= paginas} onclick={() => trocarPagina(pagina + 1)}>Próxima</button>
					</span>
				</div>
			{:else if lista}
				<div class="ag-vazio">
					<p class="ag-vazio-texto">{TEXTOS.vazio}</p>
				</div>
			{/if}
		</section>
	{/if}
</Casca>

<style>
	/* Respiro entre as abas e o cartão da lista, como na tela de convites. */
	.abas-pessoas {
		margin-bottom: var(--espaco-4);
	}
</style>
