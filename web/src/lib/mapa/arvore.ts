// Árvore de sub-áreas da fazenda (R5, P5; telas.md "Aba Divisão"). O servidor já filtra por pode()/RLS e limita a 3 níveis;
// aqui só se confere a forma recebida, sem regra de acesso no cliente.

export type NoArvore = { id: number; nome: string; nivel: number; filhos: NoArvore[] };

function objeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === 'object' && valor !== null && !Array.isArray(valor);
}

function lerNo(valor: unknown): NoArvore {
	if (
		!objeto(valor) ||
		typeof valor.id !== 'number' ||
		typeof valor.nome !== 'string' ||
		typeof valor.nivel !== 'number' ||
		!Number.isInteger(valor.nivel) ||
		valor.nivel < 1 ||
		!Array.isArray(valor.filhos)
	) {
		throw new Error('sub-área fora da forma');
	}
	return { id: valor.id, nome: valor.nome, nivel: valor.nivel, filhos: valor.filhos.map(lerNo) };
}

// Lê a resposta de /arvore. Forma errada lança erro: a página mostra o estado de erro, sem desenhar nada.
export function lerArvore(valor: unknown): NoArvore[] {
	if (!objeto(valor) || !Array.isArray(valor.arvore)) throw new Error('árvore fora da forma');
	return valor.arvore.map(lerNo);
}

export type SubareaArquivada = { id: number; nome: string; podeDesarquivar: boolean };

// Lista de sub-áreas arquivadas da Divisão (Django fazenda.py:105-115), vinda no mesmo /arvore em `arquivadas`.
// Forma errada lança erro: a página mostra o erro da divisão, sem botão de desarquivar por palpite.
export function lerArquivadas(valor: unknown): SubareaArquivada[] {
	if (!objeto(valor) || !Array.isArray(valor.arquivadas)) throw new Error('arquivadas fora da forma');
	return valor.arquivadas.map((item) => {
		if (
			!objeto(item) ||
			typeof item.id !== 'number' ||
			!Number.isSafeInteger(item.id) ||
			item.id <= 0 ||
			typeof item.nome !== 'string' ||
			typeof item.pode_desarquivar !== 'boolean'
		) {
			throw new Error('arquivadas fora da forma');
		}
		return { id: item.id, nome: item.nome, podeDesarquivar: item.pode_desarquivar };
	});
}

export function contarSubareas(nos: NoArvore[]): number {
	return nos.reduce((total, no) => total + 1 + contarSubareas(no.filhos), 0);
}

// Devolve um conjunto novo: o estado da página troca de referência e o Svelte percebe a mudança.
export function alternarAberto(abertos: ReadonlySet<number>, id: number): Set<number> {
	const proximo = new Set(abertos);
	if (proximo.has(id)) proximo.delete(id);
	else proximo.add(id);
	return proximo;
}

// Subtítulo da aba Divisão (Django fazenda.py:130): "N <nome do nível 1> · M áreas"; M singular quando é 1.
export function textoDoSubtituloDivisao(nomeNivelUm: string, quantidadeNivelUm: number, totalSubareas: number): string {
	return `${quantidadeNivelUm} ${nomeNivelUm} · ${totalSubareas} ${totalSubareas === 1 ? 'área' : 'áreas'}`;
}

// Nome e quantidade do nível 1 vindos de /arvore (`nome_nivel_um`, `quantidade_nivel_um`). Forma errada lança erro: sem número inventado.
export function lerNivelUm(valor: unknown): { nome: string; quantidade: number } {
	if (!objeto(valor) || typeof valor.nome_nivel_um !== 'string' || valor.nome_nivel_um === '') throw new Error('nivel um fora da forma');
	if (typeof valor.quantidade_nivel_um !== 'number' || !Number.isInteger(valor.quantidade_nivel_um) || valor.quantidade_nivel_um < 0) {
		throw new Error('nivel um fora da forma');
	}
	return { nome: valor.nome_nivel_um, quantidade: valor.quantidade_nivel_um };
}
