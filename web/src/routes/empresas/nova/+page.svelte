<script lang="ts">
	import { onMount } from 'svelte';
	import Casca from '../../../lib/casca/Casca.svelte';
	import Publica from '../../../lib/molde/Publica.svelte';
	import { urlDeLoginPorSessao } from '../../../lib/acesso/sessao';
	import { textosDeErro } from '../../../lib/erro/textos';
	import {
		aberturaDaSondagem,
		enviarEmpresa,
		mensagemDeErroDaEmpresa,
		TEXTOS,
		type DadosEmpresa,
		type EmpresaCriada
	} from '../../../lib/empresas/empresa-nova';
	import { page } from '$app/state';

	type Estado = 'abrindo' | 'sem_acesso' | 'formulario' | 'criada' | 'falha';

	let estado = $state<Estado>('abrindo');
	let dados = $state<DadosEmpresa>({ nome: '', nome_administrador: '', email_administrador: '', cpf_administrador: '' });
	let enviando = $state(false);
	let erro = $state('');
	let criada = $state<EmpresaCriada | null>(null);

	const naoEncontrado = textosDeErro(404);

	onMount(() => {
		void abrir();
	});

	function irParaLogin() {
		window.location.assign(urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`));
	}

	// shortcut: a sondagem com corpo {} confere a autoridade antes do corpo (crates/web/src/criar_empresa.rs). Sem
	// autoridade é 404; com ela, 400 entrada_invalida, e nada é gravado. Assim o formulário só aparece para quem pode.
	async function abrir() {
		const abertura = aberturaDaSondagem(await enviarEmpresa({}));
		if (abertura === 'login') return irParaLogin();
		estado = abertura;
	}

	async function criar(evento: SubmitEvent) {
		evento.preventDefault();
		enviando = true;
		erro = '';
		const resultado = await enviarEmpresa({ ...dados });
		enviando = false;
		if (resultado.ok) {
			criada = resultado.empresa;
			estado = 'criada';
		} else if (resultado.motivo === 'sessao') {
			irParaLogin();
		} else if (resultado.motivo === 'nao_encontrado') {
			estado = 'sem_acesso';
		} else {
			// Valores digitados ficam: só o aviso muda.
			erro = resultado.motivo === 'codigo' ? mensagemDeErroDaEmpresa(resultado.codigo) : TEXTOS.falhaGenerica;
		}
	}
</script>

<svelte:head>
	<title>{estado === 'criada' ? TEXTOS.criada : TEXTOS.titulo} · GeoPortal</title>
</svelte:head>

{#if estado === 'sem_acesso'}
	<Publica>
		<div class="ag-cabecalho">
			<div class="ag-cabecalho-texto">
				<div class="ag-cabecalho-titulo"><h1>{naoEncontrado.titulo}</h1></div>
			</div>
		</div>
		<div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{naoEncontrado.aviso}</p></div></div>
		<a class="ag-botao" data-variante="primario" data-tamanho="md" href="/">Voltar ao início</a>
	</Publica>
{:else}
	<Casca>
		<div class="ag-cabecalho">
			<div class="ag-cabecalho-texto">
				<div class="ag-cabecalho-titulo"><h1>{estado === 'criada' ? TEXTOS.criada : TEXTOS.titulo}</h1></div>
			</div>
		</div>

		{#if estado === 'abrindo'}
			<section class="ag-painel"><p class="ag-painel-corpo" role="status">Carregando.</p></section>
		{:else if estado === 'falha'}
			<div class="ag-aviso-resultado"><div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{TEXTOS.falhaGenerica}</p></div></div></div>
		{:else if estado === 'criada' && criada}
			<section class="ag-painel"><div class="ag-painel-corpo">
				<p>{criada.nome} foi criada. O primeiro Administrador é {dados.nome_administrador}.</p>
				<div class="ag-aviso" data-tipo="aviso" role="status"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{TEXTOS.aviso}</p></div></div>
				<div class="ag-painel-acoes ag-acoes-corpo"><a class="ag-botao" data-variante="primario" data-tamanho="md" href="/inicio">{TEXTOS.voltar}</a></div>
			</div></section>
		{:else}
			{#if erro}
				<div class="ag-aviso-resultado"><div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erro}</p></div></div></div>
			{/if}
			<section class="ag-painel"><div class="ag-painel-corpo">
				<form onsubmit={criar}>
					<div class="ag-campo" data-tamanho="md">
						<label class="ag-rotulo" for="nome">Nome da empresa</label>
						<div class="ag-controle-wrap"><input class="ag-controle" id="nome" name="nome" type="text" bind:value={dados.nome} required /></div>
					</div>
					<div class="ag-campo" data-tamanho="md">
						<label class="ag-rotulo" for="nome_administrador">Nome do primeiro Administrador</label>
						<div class="ag-controle-wrap"><input class="ag-controle" id="nome_administrador" name="nome_administrador" type="text" autocomplete="name" bind:value={dados.nome_administrador} required /></div>
					</div>
					<div class="ag-campo" data-tamanho="md">
						<label class="ag-rotulo" for="email_administrador">E-mail do Administrador</label>
						<div class="ag-controle-wrap"><input class="ag-controle" id="email_administrador" name="email_administrador" type="email" autocomplete="email" bind:value={dados.email_administrador} required /></div>
					</div>
					<div class="ag-campo" data-tamanho="md">
						<label class="ag-rotulo" for="cpf_administrador">CPF do Administrador</label>
						<div class="ag-controle-wrap"><input class="ag-controle" id="cpf_administrador" name="cpf_administrador" type="text" inputmode="numeric" spellcheck="false" bind:value={dados.cpf_administrador} required /></div>
					</div>
					<div class="ag-painel-acoes ag-acoes-corpo">
						<button class="ag-botao" data-variante="primario" data-tamanho="md" type="submit" disabled={enviando}>{TEXTOS.criar}</button>
						<a class="ag-botao" data-variante="secundario" data-tamanho="md" href="/inicio">{TEXTOS.cancelar}</a>
					</div>
				</form>
			</div></section>
		{/if}
	</Casca>
{/if}
