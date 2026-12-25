<script lang="ts">
	// Visual da 012 em todas as telas (spec 012, R1, R2 e R3): os mesmos arquivos que o Django carrega na casca
	// (`servidor/projeto/templates/casca.html`), na mesma ordem, sem cópia e sem CDN. Fontes Geist pelo próprio build.
	import '../../../servidor/projeto/static/projeto/agrion/tokens/colors.css';
	import '../../../servidor/projeto/static/projeto/agrion/tokens/spacing.css';
	import '../../../servidor/projeto/static/projeto/agrion/tokens/typography.css';
	import '../../../servidor/projeto/static/projeto/agrion/styles/base.css';
	import '../../../servidor/projeto/static/projeto/agrion/styles/componentes.css';
	import '../../../servidor/projeto/static/projeto/agrion/styles/casca.css';
	import '../../../servidor/projeto/static/projeto/agrion/styles/mapa.css';
	import '../../../servidor/projeto/static/projeto/agrion/ui_kits/web/kit.css';
	import '../../../servidor/projeto/static/projeto/fontes.css';
	import '../../../servidor/projeto/static/projeto/base.css';
	import '../../../servidor/projeto/static/projeto/componentes.css';
	import '../../../servidor/projeto/static/projeto/casca.css';
	import '../../../servidor/projeto/static/projeto/agrion-proprio.css';

	let { children } = $props();
</script>

{@render children()}
