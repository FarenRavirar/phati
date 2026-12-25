<script lang="ts">
	// Equivale ao `{% icone %}` do Django (spec 012, R4): SVG inline, `currentColor`, traço 1.75 e 16 px por padrão.
	// Sem rótulo é decorativo (aria-hidden); com rótulo é imagem com nome. O miolo vem de um SVG do próprio repositório.
	import { lerIcone } from './icones';

	let {
		nome,
		tamanho = 16,
		traco = 1.75,
		rotulo,
		classe = ''
	}: { nome: string; tamanho?: number; traco?: number; rotulo?: string; classe?: string } = $props();

	const icone = $derived(lerIcone(nome));
</script>

<svg
	class={classe ? `ag-icone ${classe}` : 'ag-icone'}
	width={tamanho}
	height={tamanho}
	viewBox={icone.viewBox}
	fill="none"
	stroke="currentColor"
	stroke-width={traco}
	stroke-linecap="round"
	stroke-linejoin="round"
	role={rotulo ? 'img' : undefined}
	aria-label={rotulo}
	aria-hidden={rotulo ? undefined : 'true'}
	focusable="false"
>
	{@html icone.miolo}
</svg>
