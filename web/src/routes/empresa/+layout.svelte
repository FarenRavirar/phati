<script lang="ts">
	import Casca from '../../lib/casca/Casca.svelte';
	// Tokens da 012 (cores, espaçamento, tipografia), lidos do próprio build do Django: sem cópia e sem CDN.
	import '../../../../servidor/projeto/static/projeto/agrion/tokens/colors.css';
	import '../../../../servidor/projeto/static/projeto/agrion/tokens/spacing.css';
	import '../../../../servidor/projeto/static/projeto/agrion/tokens/typography.css';

	let { children } = $props();
</script>

<Casca>
	{@render children()}
</Casca>
