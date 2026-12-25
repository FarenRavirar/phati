// Trilha do topo da casca (servidor/projeto/templates/casca.html:58-75): texto, sem link. Cada página define a sua;
// sem página que defina, a trilha some (como `{% if trilha_do_topo %}` no Django).

let partes = $state<string[]>([]);

export const trilhaDoTopo = {
	get partes(): string[] {
		return partes;
	}
};

export function definirTrilhaDoTopo(novas: readonly string[]): void {
	partes = [...novas];
}
