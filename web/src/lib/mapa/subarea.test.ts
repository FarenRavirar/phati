import { describe, expect, it } from 'vitest';
import { lerDadosSubarea, lerParametrosDaSubarea, rotuloDoNivel, urlDaSubarea } from './subarea';

const dadosValidos = {
	id: 101,
	nome: 'Subarea Sintetica Filha',
	nivel: 2,
	nome_nivel: 'Quadra',
	pai_id: 100,
	arquivada: false,
	fazenda_id: 20,
	menu: { cadastrar_dentro: true, renomear: true, arquivar: true, desarquivar: false },
	arvore: [{ id: 102, nome: 'Neta', nivel: 3, filhos: [] }]
};

describe('lerParametrosDaSubarea (ids da URL são dado externo)', () => {
	it('caso feliz: três ids numéricos positivos passam como texto', () => {
		expect(lerParametrosDaSubarea({ empresa: '10', fazenda: '20', sub_area: '101' })).toEqual({
			empresa: '10',
			fazenda: '20',
			subArea: '101'
		});
	});

	it('caso infeliz: zero, negativo, letras, vazio, ausente e caminho são recusados', () => {
		expect(lerParametrosDaSubarea({ empresa: '10', fazenda: '20', sub_area: '0' })).toBeNull();
		expect(lerParametrosDaSubarea({ empresa: '10', fazenda: '20', sub_area: '-1' })).toBeNull();
		expect(lerParametrosDaSubarea({ empresa: '10', fazenda: '20', sub_area: 'abc' })).toBeNull();
		expect(lerParametrosDaSubarea({ empresa: '10', fazenda: '20', sub_area: '' })).toBeNull();
		expect(lerParametrosDaSubarea({ empresa: '10', fazenda: '20' })).toBeNull();
		expect(lerParametrosDaSubarea({ empresa: '10', fazenda: '20', sub_area: '1/../x' })).toBeNull();
		expect(lerParametrosDaSubarea({ empresa: '10', fazenda: '20', sub_area: '1'.repeat(20) })).toBeNull();
	});
});

describe('urlDaSubarea', () => {
	it('monta o endereço da página da sub-área', () => {
		expect(urlDaSubarea('10', '20', 101)).toBe('/empresa/10/fazenda/20/sub-area/101');
	});
});

describe('lerDadosSubarea (resposta de /dados)', () => {
	it('caso feliz: lê nível, nome do nível, pai e a árvore dentro da sub-área', () => {
		const dados = lerDadosSubarea(dadosValidos);
		expect(dados.nome).toBe('Subarea Sintetica Filha');
		expect(dados.nivel).toBe(2);
		expect(dados.nomeNivel).toBe('Quadra');
		expect(dados.paiId).toBe(100);
		expect(dados.menu.cadastrarDentro).toBe(true);
		expect(dados.dentro.map((no) => no.id)).toEqual([102]);
	});

	it('caso infeliz: forma errada lança erro (a página não desenha nada)', () => {
		expect(() => lerDadosSubarea(null)).toThrow('sub-área fora da forma');
		expect(() => lerDadosSubarea({ ...dadosValidos, nome: 7 })).toThrow('sub-área fora da forma');
		expect(() => lerDadosSubarea({ ...dadosValidos, nivel: 1.5 })).toThrow('sub-área fora da forma');
		expect(() => lerDadosSubarea({ ...dadosValidos, arquivada: 'não' })).toThrow('sub-área fora da forma');
		expect(() => lerDadosSubarea({ ...dadosValidos, menu: {} })).toThrow('sub-área fora da forma');
		expect(() => lerDadosSubarea({ ...dadosValidos, menu: { cadastrar_dentro: 'sim', renomear: true, arquivar: true, desarquivar: false } })).toThrow('sub-área fora da forma');
		expect(() => lerDadosSubarea({ ...dadosValidos, arvore: 'x' })).toThrow();
	});

	it('caso negado: menu.cadastrar_dentro false não oferece a ação', () => {
		const dados = lerDadosSubarea({ ...dadosValidos, menu: { cadastrar_dentro: false, renomear: false, arquivar: false, desarquivar: false } });
		expect(dados.menu.cadastrarDentro).toBe(false);
	});

	it('caso infeliz: nome do nível ausente vira null, e rotuloDoNivel mostra "Sem informação"', () => {
		const dados = lerDadosSubarea({ ...dadosValidos, nome_nivel: null });
		expect(dados.nomeNivel).toBeNull();
		expect(rotuloDoNivel(dados.nomeNivel)).toBe('Sem informação');
		expect(rotuloDoNivel('   ')).toBe('Sem informação');
		expect(rotuloDoNivel('Quadra')).toBe('Quadra');
	});
});
