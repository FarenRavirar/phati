import { describe, expect, it } from 'vitest';
import { alternarAberto, contarSubareas, lerArquivadas, lerArvore, lerNivelUm, textoDoSubtituloDivisao } from './arvore';

const no = (id: number, nivel: number, filhos: unknown[] = [], nome = `Área ${id}`) => ({ id, nome, nivel, filhos });

describe('lerArvore (R5, P5)', () => {
	it('caminho feliz: lê a árvore com filhos aninhados na ordem recebida', () => {
		const arvore = lerArvore({ fazenda_id: 20, niveis_maximos: 3, arvore: [no(1, 1, [no(2, 2, [no(3, 3)])])] });
		expect(arvore).toEqual([{ id: 1, nome: 'Área 1', nivel: 1, filhos: [{ id: 2, nome: 'Área 2', nivel: 2, filhos: [{ id: 3, nome: 'Área 3', nivel: 3, filhos: [] }] }] }]);
	});

	it('nível 4 (descendente de sub-área) é aceito: o teto de 3 níveis é do servidor, não do parser', () => {
		const [raiz] = lerArvore({ arvore: [no(1, 1, [no(2, 2, [no(3, 3, [no(4, 4)])])])] });
		expect(raiz.filhos[0].filhos[0].filhos[0].nivel).toBe(4);
	});

	it('sem sub-áreas devolve lista vazia, não erro', () => {
		expect(lerArvore({ arvore: [] })).toEqual([]);
	});

	it('forma errada lança erro (caminho infeliz)', () => {
		expect(() => lerArvore(null)).toThrow('árvore fora da forma');
		expect(() => lerArvore({})).toThrow('árvore fora da forma');
		expect(() => lerArvore({ arvore: [{ id: 'x', nome: 'A', nivel: 1, filhos: [] }] })).toThrow('sub-área fora da forma');
		expect(() => lerArvore({ arvore: [{ id: 1, nome: 'A', nivel: 0, filhos: [] }] })).toThrow('sub-área fora da forma');
		expect(() => lerArvore({ arvore: [{ id: 1, nome: 'A', nivel: 1.5, filhos: [] }] })).toThrow('sub-área fora da forma');
		expect(() => lerArvore({ arvore: [{ id: 1, nome: 'A', nivel: 1 }] })).toThrow('sub-área fora da forma');
	});

	it('texto hostil fica como texto puro, sem interpretação', () => {
		const [raiz] = lerArvore({ arvore: [no(1, 1, [], '<script>alert(1)</script>')] });
		expect(raiz.nome).toBe('<script>alert(1)</script>');
	});
});

describe('contarSubareas e alternarAberto', () => {
	it('conta todos os níveis', () => {
		expect(contarSubareas(lerArvore({ arvore: [no(1, 1, [no(2, 2), no(3, 2)]), no(4, 1)] }))).toBe(4);
		expect(contarSubareas([])).toBe(0);
	});

	it('alterna sem mutar o conjunto anterior', () => {
		const inicial = new Set<number>();
		const aberto = alternarAberto(inicial, 7);
		expect([...aberto]).toEqual([7]);
		expect(inicial.size).toBe(0);
		expect([...alternarAberto(aberto, 7)]).toEqual([]);
	});
});

describe('subtítulo da Divisão (paridade com fazenda.py:130)', () => {
	it('mostra o nível 1 configurado e o plural de áreas', () => {
		expect(textoDoSubtituloDivisao('Talhão', 2, 5)).toBe('2 Talhão · 5 áreas');
	});

	it('singular quando há uma área; zero continua sendo número', () => {
		expect(textoDoSubtituloDivisao('Setor', 1, 1)).toBe('1 Setor · 1 área');
		expect(textoDoSubtituloDivisao('Setor', 0, 0)).toBe('0 Setor · 0 áreas');
	});
});

describe('lerNivelUm (nome e quantidade do nível 1 vindos de /arvore)', () => {
	it('lê o nome configurado e a quantidade', () => {
		expect(lerNivelUm({ nome_nivel_um: 'Talhão', quantidade_nivel_um: 3 })).toEqual({ nome: 'Talhão', quantidade: 3 });
	});

	it('negativo: nome vazio, ausente ou quantidade não inteira não viram valor', () => {
		expect(() => lerNivelUm({ nome_nivel_um: '', quantidade_nivel_um: 1 })).toThrow('nivel um fora da forma');
		expect(() => lerNivelUm({ quantidade_nivel_um: 1 })).toThrow('nivel um fora da forma');
		expect(() => lerNivelUm({ nome_nivel_um: 'Talhão', quantidade_nivel_um: 1.5 })).toThrow('nivel um fora da forma');
		expect(() => lerNivelUm({ nome_nivel_um: 'Talhão', quantidade_nivel_um: '2' })).toThrow('nivel um fora da forma');
	});
});

describe('lerArquivadas (painel Arquivadas da Divisão)', () => {
	it('lê a lista com a flag do servidor e texto hostil fica puro', () => {
		const lista = lerArquivadas({
			arquivadas: [
				{ id: 7, nome: '<script>x</script>', pode_desarquivar: true },
				{ id: 8, nome: 'Filha', pode_desarquivar: false }
			]
		});
		expect(lista).toEqual([
			{ id: 7, nome: '<script>x</script>', podeDesarquivar: true },
			{ id: 8, nome: 'Filha', podeDesarquivar: false }
		]);
	});

	it('forma errada lança erro (sem botão por palpite)', () => {
		expect(() => lerArquivadas(null)).toThrow('arquivadas fora da forma');
		expect(() => lerArquivadas({})).toThrow('arquivadas fora da forma');
		expect(() => lerArquivadas({ arquivadas: [{ id: 0, nome: 'A', pode_desarquivar: true }] })).toThrow('arquivadas fora da forma');
		expect(() => lerArquivadas({ arquivadas: [{ id: 1, nome: 'A', pode_desarquivar: 'sim' }] })).toThrow('arquivadas fora da forma');
	});
});
