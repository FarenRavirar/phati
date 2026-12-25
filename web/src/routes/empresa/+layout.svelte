<script lang="ts">
	import Casca from '../../lib/casca/Casca.svelte';

	let { children } = $props();
</script>

<Casca>
	{@render children()}
</Casca>
