import { describe, expect, it } from 'vitest';
import { lerPaginaBusca, paginasDaBusca, urlDaBusca, validarTextoBusca } from './busca';

const pagina = {
	alvo: 'feicao',
	pagina: 1,
	tamanho: 25,
	total: 1,
	itens: [
		{
			tipo: 'feicao',
			identificador: 7,
			nome: 'Açude <b>x</b>',
			feicao_id: 7,
			valor: '12 ha',
			rastreabilidade: { origem: 'Medição de campo', unidade: 'ha', fonte: 'Campo', data_referencia: '2026-01-02', metodo: null }
		}
	]
};

describe('lerPaginaBusca (R23, R27)', () => {
	it('caso feliz: lê itens e mantém o texto do servidor literal, sem interpretar HTML', () => {
		const lida = lerPaginaBusca(pagina);
		expect(lida.itens[0].nome).toBe('Açude <b>x</b>');
		expect(lida.itens[0].feicaoId).toBe(7);
		expect(lida.itens[0].origem).toBe('Medição de campo');
		expect(lida.itens[0].metodo).toBeNull();
	});

	it('campo de rastreio ausente vira null e origem ausente vira "Sem informação", nunca zero', () => {
		const lida = lerPaginaBusca({ ...pagina, itens: [{ ...pagina.itens[0], rastreabilidade: {} }] });
		expect(lida.itens[0].origem).toBe('Sem informação');
		expect(lida.itens[0].unidade).toBeNull();
	});

	it('forma errada (página, item ou identificador) vira exceção, sem lista parcial', () => {
		expect(() => lerPaginaBusca(null)).toThrow('busca fora da forma');
		expect(() => lerPaginaBusca({ ...pagina, itens: 'x' })).toThrow('busca fora da forma');
		expect(() => lerPaginaBusca({ ...pagina, itens: [{ tipo: 'feicao', nome: 'sem id' }] })).toThrow('item da busca fora da forma');
	});

	it('identificador é inteiro do servidor: texto, fração e ausente são recusados', () => {
		expect(() => lerPaginaBusca({ ...pagina, itens: [{ ...pagina.itens[0], identificador: '7' }] })).toThrow('item da busca fora da forma');
		expect(() => lerPaginaBusca({ ...pagina, itens: [{ ...pagina.itens[0], identificador: 7.5 }] })).toThrow('item da busca fora da forma');
	});
});

describe('validarTextoBusca (R16, R23)', () => {
	it('caso feliz: texto comum e texto de 100 caracteres passam', () => {
		expect(validarTextoBusca('Açude norte')).toBeNull();
		expect(validarTextoBusca('a'.repeat(100))).toBeNull();
	});

	it('infeliz: vazio, só espaço, NUL e acima de 100 caracteres são recusados', () => {
		expect(validarTextoBusca('   ')).toBe('Digite o que procurar.');
		expect(validarTextoBusca('ab\0c')).toBe('Texto inválido.');
		expect(validarTextoBusca('a'.repeat(101))).toBe('Use até 100 caracteres.');
	});
});

describe('urlDaBusca e paginasDaBusca (R23)', () => {
	it('feição usa a rota da fazenda com parâmetros codificados; imóvel usa a rota da empresa', () => {
		expect(urlDaBusca('10', '20', 'feicao', ' poço & açude ', 2)).toBe('/empresa/10/fazenda/20/busca?texto=po%C3%A7o+%26+a%C3%A7ude&pagina=2&tamanho=25&alvo=feicao');
		expect(urlDaBusca('10', null, 'imovel', 'norte', 1)).toBe('/empresa/10/busca?texto=norte&pagina=1&tamanho=25');
	});

	it('id acima de 2^53 segue como texto, sem perder dígitos', () => {
		expect(urlDaBusca('9007199254740993', '1', 'feicao', 'a', 1)).toBe('/empresa/9007199254740993/fazenda/1/busca?texto=a&pagina=1&tamanho=25&alvo=feicao');
	});

	it('paginação: resultado vazio fica na página 1 sem anterior nem próxima; a última não avança', () => {
		const semItens = { alvo: 'feicao', tamanho: 25, itens: [] };
		expect(paginasDaBusca({ ...semItens, pagina: 1, total: 0 })).toEqual({ anterior: null, proxima: null, total_paginas: 1 });
		expect(paginasDaBusca({ ...semItens, pagina: 3, total: 60 })).toEqual({ anterior: 2, proxima: null, total_paginas: 3 });
		expect(paginasDaBusca({ ...semItens, pagina: 1, total: 60 })).toEqual({ anterior: null, proxima: 2, total_paginas: 3 });
	});
});
