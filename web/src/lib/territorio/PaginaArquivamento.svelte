<script lang="ts">
	import { page } from '$app/state';
	import Casca from '../casca/Casca.svelte';
	import ConfirmacaoArquivamento from './ConfirmacaoArquivamento.svelte';
	import {
		idsDaPaginaDaUrl,
		urlsDoArquivamento,
		type AcaoArquivamento,
		type TipoPaginaArquivamento
	} from './arquivamento';

	// Página única das seis rotas de confirmação (empresa, fazenda e sub-área × arquivar/desarquivar): lê os ids da
	// URL, monta os endereços do contrato e entrega o componente de confirmação. Nenhuma regra de negócio aqui.
	let { tipo, acao }: { tipo: TipoPaginaArquivamento; acao: AcaoArquivamento } = $props();
	const urls = $derived.by(() => {
		const ids = idsDaPaginaDaUrl(tipo, page.params);
		return ids === null ? null : urlsDoArquivamento(tipo, acao, ids);
	});
</script>

<Casca>
	{#if urls}
		<ConfirmacaoArquivamento
			{acao}
			urlDados={urls.urlDados}
			urlAcao={urls.urlAcao}
			cancelarHref={urls.cancelarHref}
			cancelarRecarrega={urls.cancelarRecarrega}
			destinoSucesso={urls.destinoSucesso}
		/>
	{/if}
</Casca>
