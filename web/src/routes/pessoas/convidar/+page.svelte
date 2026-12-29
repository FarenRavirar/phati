<script lang="ts">
	import { onMount } from 'svelte';
	import Casca from '../../../lib/casca/Casca.svelte';
	import { definirTrilhaDoTopo } from '../../../lib/casca/trilha.svelte';
	import { urlDeLoginPorSessao } from '../../../lib/acesso/sessao';
	import { textosDeErro } from '../../../lib/erro/textos';
	import { buscarPessoas } from '../../../lib/pessoas/pessoas';
	import { empresaValida, type Categoria } from '../../../lib/cargos/cargos';
	import {
		buscarOpcoes,
		enviarConvite,
		hojeEmSaoPaulo,
		mensagemDeFalha,
		montarCorpo,
		TEXTOS,
		valorDoLugar,
		validarFormulario,
		type ErrosConvite,
		type Formulario,
		type Lugar,
		type OpcaoCargo
	} from '../../../lib/convites/convidar';
	import { page } from '$app/state';

	type Estado = 'carregando' | 'negado' | 'nao_encontrado' | 'falha' | 'formulario' | 'enviado';

	// Empresa vem da URL (`/pessoas/convidar?empresa=<id>`). A autoridade é do servidor: o botão de entrada e o formulário
	// só existem quando `GET /pessoas` devolve `pode_convidar: true`; o POST /convites confere de novo.
	let estado = $state<Estado>('carregando');
	let empresa = $state(0);
	let cargos = $state<OpcaoCargo[]>([]);
	let lugares = $state<Lugar[]>([]);
	let categorias = $state<Categoria[]>([]);
	let formulario = $state<Formulario>({
		nome: '',
		email: '',
		cpf: '',
		cargo: '',
		escopo: 'empresa',
		categorias: [],
		inicio: '',
		fim: ''
	});
	let erros = $state<ErrosConvite>({});
	let erroGeral = $state('');
	let enviando = $state(false);
	let pendente = $state(false);
	let nomeEmpresa = $state('');

	const negado = textosDeErro(403);
	const naoEncontrado = textosDeErro(404);

	onMount(() => {
		definirTrilhaDoTopo(['Gestão', 'Pessoas']);
		const id = empresaValida(new URLSearchParams(window.location.search).get('empresa') ?? undefined);
		if (id === null) {
			estado = 'nao_encontrado';
		} else {
			empresa = id;
			void abrir(id);
		}
		return () => definirTrilhaDoTopo([]);
	});

	function irParaLogin() {
		window.location.assign(urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`));
	}

	async function abrir(id: number) {
		const pessoas = await buscarPessoas(id, 1);
		if (!pessoas.ok) {
			if (pessoas.motivo === 'sessao') return irParaLogin();
			estado = pessoas.motivo === 'negado' ? 'negado' : pessoas.motivo === 'nao_encontrado' ? 'nao_encontrado' : 'falha';
			return;
		}
		if (!pessoas.lista.pode_convidar) {
			estado = 'negado';
			return;
		}
		nomeEmpresa = pessoas.lista.empresa_nome;
		// Cargos, categorias e lugares vêm de uma só consulta (`/convites/opcoes`): o que a pessoa pode conceder, decidido pelo banco.
		const opcoes = await buscarOpcoes(id);
		if (!opcoes.ok) {
			if (opcoes.motivo === 'sessao') return irParaLogin();
			estado = opcoes.motivo === 'negado' ? 'negado' : opcoes.motivo === 'nao_encontrado' ? 'nao_encontrado' : 'falha';
			return;
		}
		// Sem a lista o formulário não sai: campo que some em silêncio mudaria o convite.
		cargos = opcoes.opcoes.cargos;
		lugares = opcoes.opcoes.lugares;
		formulario.escopo = lugares[0] ? valorDoLugar(lugares[0]) : '';
		categorias = opcoes.opcoes.categorias;
		estado = 'formulario';
	}

	async function enviar(evento: SubmitEvent) {
		evento.preventDefault();
		// Duplo envio: enquanto um POST está em voo, o segundo clique não manda nada.
		if (enviando) return;
		erroGeral = '';
		erros = validarFormulario(formulario, hojeEmSaoPaulo());
		if (Object.keys(erros).length > 0) return;
		enviando = true;
		const resultado = await enviarConvite(montarCorpo(formulario, empresa));
		enviando = false;
		if (resultado.ok) {
			pendente = resultado.pendente;
			estado = 'enviado';
			return;
		}
		if (resultado.motivo === 'sessao') return irParaLogin();
		// Os valores digitados ficam: só o aviso aparece.
		erroGeral = mensagemDeFalha(resultado);
	}
</script>

<svelte:head>
	<title>{TEXTOS.titulo} · GeoPortal</title>
</svelte:head>

<Casca>
	<div class="ag-cabecalho">
		<div class="ag-cabecalho-texto">
			<div class="ag-cabecalho-titulo"><h1>{TEXTOS.titulo}</h1></div>
			{#if nomeEmpresa}<p class="ag-cabecalho-descricao">{nomeEmpresa}</p>{/if}
		</div>
	</div>

	{#if estado === 'carregando'}
		<section class="ag-painel"><p class="ag-painel-corpo" role="status">{TEXTOS.carregando}</p></section>
	{:else if estado === 'nao_encontrado'}
		<div class="ag-vazio"><p class="ag-vazio-texto">{naoEncontrado.titulo}. {naoEncontrado.aviso}</p></div>
	{:else if estado === 'negado'}
		<div class="ag-vazio"><p class="ag-vazio-texto">{negado.titulo}. {TEXTOS.negado}</p></div>
	{:else if estado === 'falha'}
		<div class="ag-aviso-resultado"><div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{TEXTOS.falhaCarregar}</p></div></div></div>
	{:else if estado === 'enviado'}
		<section class="ag-painel"><div class="ag-painel-corpo">
			<p role="status">{pendente ? TEXTOS.enviadoPendente : TEXTOS.enviadoNovo}</p>
			<div class="ag-painel-acoes ag-acoes-corpo">
				<a class="ag-botao" data-variante="primario" data-tamanho="md" href="/pessoas?empresa={empresa}">{TEXTOS.voltar}</a>
			</div>
		</div></section>
	{:else}
		{#if erroGeral}
			<div class="ag-aviso-resultado"><div class="ag-aviso" data-tipo="erro" role="alert"><div class="ag-aviso-corpo"><p class="ag-aviso-texto">{erroGeral}</p></div></div></div>
		{/if}
		<section class="ag-painel"><div class="ag-painel-corpo">
			<form onsubmit={enviar} novalidate>
				<div class="ag-campo" data-tamanho="md">
					<label class="ag-rotulo" for="nome">Nome</label>
					<div class="ag-controle-wrap"><input class="ag-controle" id="nome" name="nome" type="text" autocomplete="name" bind:value={formulario.nome} aria-invalid={erros.nome ? 'true' : undefined} /></div>
					{#if erros.nome}<p role="alert" data-tipo="erro">{erros.nome}</p>{/if}
				</div>
				<div class="ag-campo" data-tamanho="md">
					<label class="ag-rotulo" for="email">E-mail</label>
					<div class="ag-controle-wrap"><input class="ag-controle" id="email" name="email" type="email" autocomplete="email" bind:value={formulario.email} aria-invalid={erros.email ? 'true' : undefined} /></div>
					{#if erros.email}<p role="alert" data-tipo="erro">{erros.email}</p>{/if}
				</div>
				<div class="ag-campo" data-tamanho="md">
					<label class="ag-rotulo" for="cpf">CPF</label>
					<div class="ag-controle-wrap"><input class="ag-controle" id="cpf" name="cpf" type="text" inputmode="numeric" spellcheck="false" maxlength="32" bind:value={formulario.cpf} aria-invalid={erros.cpf ? 'true' : undefined} /></div>
					{#if erros.cpf}<p role="alert" data-tipo="erro">{erros.cpf}</p>{/if}
				</div>
				<div class="ag-campo" data-tamanho="md">
					<label class="ag-rotulo" for="cargo">Cargo</label>
					<div class="ag-controle-wrap">
						<select class="ag-controle" id="cargo" name="cargo" bind:value={formulario.cargo} aria-invalid={erros.cargo ? 'true' : undefined}>
							<option value="">{TEXTOS.escolhaVazia}</option>
							{#each cargos as cargo (cargo.id)}<option value={String(cargo.id)}>{cargo.nome}</option>{/each}
						</select>
					</div>
					{#if erros.cargo}<p role="alert" data-tipo="erro">{erros.cargo}</p>{/if}
				</div>
				<div class="ag-campo" data-tamanho="md">
					<label class="ag-rotulo" for="escopo">Onde vale</label>
					<div class="ag-controle-wrap">
						<select class="ag-controle" id="escopo" name="escopo" bind:value={formulario.escopo} aria-describedby="ajuda-escopo" aria-invalid={erros.escopo ? 'true' : undefined}>
							{#each lugares as lugar (valorDoLugar(lugar))}<option value={valorDoLugar(lugar)}>{lugar.onde}</option>{/each}
						</select>
					</div>
					<p id="ajuda-escopo">{TEXTOS.ajudaOnde}</p>
					{#if erros.escopo}<p role="alert" data-tipo="erro">{erros.escopo}</p>{/if}
				</div>
				{#if categorias.length > 0}
					<fieldset class="ag-campo" data-tamanho="md">
						<legend class="ag-rotulo">Categorias</legend>
						{#each categorias as categoria (categoria.id)}
							<label><input type="checkbox" name="categorias" value={categoria.id} bind:group={formulario.categorias} /> {categoria.nome}</label>
						{/each}
						<p>{TEXTOS.ajudaCategorias}</p>
					</fieldset>
				{/if}
				<div class="ag-campo" data-tamanho="md">
					<label class="ag-rotulo" for="inicio">Início do acesso</label>
					<div class="ag-controle-wrap"><input class="ag-controle" id="inicio" name="inicio" type="date" bind:value={formulario.inicio} aria-describedby="ajuda-inicio" aria-invalid={erros.inicio ? 'true' : undefined} /></div>
					<p id="ajuda-inicio">{TEXTOS.ajudaInicio}</p>
					{#if erros.inicio}<p role="alert" data-tipo="erro">{erros.inicio}</p>{/if}
				</div>
				<div class="ag-campo" data-tamanho="md">
					<label class="ag-rotulo" for="fim">Último dia do acesso</label>
					<div class="ag-controle-wrap"><input class="ag-controle" id="fim" name="fim" type="date" bind:value={formulario.fim} aria-describedby="ajuda-fim" aria-invalid={erros.fim ? 'true' : undefined} /></div>
					<p id="ajuda-fim">{TEXTOS.ajudaFim}</p>
					{#if erros.fim}<p role="alert" data-tipo="erro">{erros.fim}</p>{/if}
				</div>
				<div class="ag-painel-acoes ag-acoes-corpo">
					<button class="ag-botao" data-variante="primario" data-tamanho="md" type="submit" disabled={enviando}>{TEXTOS.enviar}</button>
					<a class="ag-botao" data-variante="secundario" data-tamanho="md" href="/pessoas?empresa={empresa}">{TEXTOS.cancelar}</a>
				</div>
			</form>
		</div></section>
	{/if}
</Casca>
