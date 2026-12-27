<script lang="ts">
	import { iniciais, textoDoRecebido, type ConviteRecebido } from './convites';

	// Lista do painel "Convites para você" (componentes/lista_convites.html). `ocupado` é o id do convite em envio: os botões param.
	let {
		itens,
		ocupado,
		onresponder
	}: {
		itens: ConviteRecebido[];
		ocupado: number | null;
		onresponder: (convite: ConviteRecebido, acao: 'aceitar' | 'recusar') => void;
	} = $props();
</script>

<ul class="ag-convites">
	{#each itens as convite (convite.id)}
		<li class="ag-convite">
			<span class="ag-avatar" data-tamanho="md" aria-hidden="true">{iniciais(convite.empresa_nome)}</span>
			<div class="ag-convite-texto">
				<span class="ag-convite-titulo">{convite.empresa_nome}</span>
				<span class="ag-convite-detalhe">{textoDoRecebido(convite)}</span>
			</div>
			<div class="ag-convite-acoes">
				<button class="ag-botao" data-variante="secundario" data-tamanho="sm" type="button" disabled={ocupado !== null} onclick={() => onresponder(convite, 'recusar')}>Recusar</button>
				<button class="ag-botao" data-variante="primario" data-tamanho="sm" type="button" disabled={ocupado !== null} onclick={() => onresponder(convite, 'aceitar')}>Aceitar</button>
			</div>
		</li>
	{/each}
</ul>
