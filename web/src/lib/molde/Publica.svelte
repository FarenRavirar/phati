<script lang="ts">
	import type { Snippet } from 'svelte';
	// Logos do próprio build do Django (sem cópia, como os tokens): a marca de cima do formulário e a do painel.
	import logoHorizontal from '../../../../servidor/projeto/static/projeto/agrion/logo/agrion-horizontal.svg?url';
	import simboloBranco from '../../../../servidor/projeto/static/projeto/agrion/logo/agrion-simbolo-branco.svg?url';

	// Molde das telas públicas (Entrar, esqueci a senha, redefinir a senha e erros), igual a `servidor/projeto/templates/publica.html`.
	let { children }: { children: Snippet } = $props();
</script>

<div class="ag-publica">
	<div class="ag-publica-form">
		<header>
			<img src={logoHorizontal} alt="AgriOn" width="146" height="40" />
		</header>
		<main class="ag-publica-caixa">
			{@render children()}
		</main>
		<footer class="ag-publica-pe"><span>© AgriOn</span></footer>
	</div>
	<aside class="ag-publica-marca" aria-hidden="true">
		<img class="ag-publica-marca-topo" src={simboloBranco} alt="" />
		<div class="ag-publica-marca-texto">
			<h2>Gestão e inteligência territorial para o agro.</h2>
			<p>Fazendas, talhões, camadas e pessoas num só lugar — com a permissão certa para cada um.</p>
		</div>
	</aside>
</div>
