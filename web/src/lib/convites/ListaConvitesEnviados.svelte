<script lang="ts">
	import { textoDataDoEnviado, type ConviteEnviado } from './convites';

	// Lista de "Convites pendentes" de Pessoas (componentes/lista_convites.html com enviados=True). Sem diálogo de confirmação, como o Django.
	let {
		itens,
		ocupado,
		onacao
	}: {
		itens: ConviteEnviado[];
		ocupado: number | null;
		onacao: (convite: ConviteEnviado, acao: 'cancelar' | 'reenviar') => void;
	} = $props();
</script>

<ul class="ag-convites">
	{#each itens as convite (convite.id)}
		<li class="ag-convite">
			<div class="ag-convite-texto">
				<span class="ag-convite-titulo">{convite.cargo_nome} · {convite.onde ?? convite.empresa_nome}</span>
				<span class="ag-convite-detalhe">{textoDataDoEnviado(convite)}</span>
			</div>
			<div class="ag-convite-acoes">
				<button class="ag-botao" data-variante="primario" data-tamanho="sm" type="button" aria-label="Reenviar o convite de {convite.cargo_nome}" disabled={ocupado !== null} onclick={() => onacao(convite, 'reenviar')}>Reenviar</button>
				<button class="ag-botao" data-variante="secundario" data-tamanho="sm" type="button" aria-label="Cancelar o convite de {convite.cargo_nome}" disabled={ocupado !== null} onclick={() => onacao(convite, 'cancelar')}>Cancelar</button>
			</div>
		</li>
	{/each}
</ul>
