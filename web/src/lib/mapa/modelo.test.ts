import { describe, expect, it } from 'vitest';
import {
	alertasNoMapa,
	camadasDeConsulta,
	camadasOrdenadas,
	CAMPOS_FICHA,
	chaveDaFeicao,
	definicoesDeCamada,
	definicoesDeDesenho,
	envelope,
	feicoesDoClique,
	fichaDasFeicoes,
	filtroGeometria,
	lerCatalogo,
	lerDados,
	moverCamada,
	paresDeCoordenadas,
	renumerar,
	semInformacao,
	type CamadaCatalogo,
	type Feicao
} from './modelo';

const estilo = { cor: '#438851', preenchimento: '#438851', contorno: '#1f5d31', transparencia: 0.45 };
const camada = (id: number, ordem: number, tipo: CamadaCatalogo['tipo'] = 'poligono'): CamadaCatalogo => ({
	id,
	nome: `Camada ${id}`,
	ordem,
	tipo,
	estilo
});

function feicao(camadaId: number, feicaoId: number, atributo = 'nota', coordenadas: unknown = [-48, -15]): Feicao {
	return {
		type: 'Feature',
		id: feicaoId,
		geometry: { type: 'Point', coordinates: coordenadas },
		properties: {
			camada: `Camada ${camadaId}`,
			camada_id: camadaId,
			feicao_id: feicaoId,
			atributo,
			valor: '1',
			unidade: null,
			fonte: null,
			data: null,
			situacao: null,
			ressalva: null,
			origem: null,
			metodo: null
		}
	};
}

describe('lerCatalogo e lerDados (dado externo passa por validação)', () => {
	const catalogoValido = { fazenda: { id: 1, empresa_id: 1, nome: 'Fazenda' }, camadas: [{ id: 10, nome: 'P', ordem: 1, tipo: 'poligono', estilo }] };

	it('caso feliz: catálogo com camada e fundo ausente vira catálogo sem fundo', () => {
		const lido = lerCatalogo(catalogoValido);
		expect(lido.camadas[0].tipo).toBe('poligono');
		expect(lido.fundo_google).toBeUndefined();
	});

	it('caso feliz: fundo Google vem ligado com a chave e sem a chave quando desligado', () => {
		const ligado = lerCatalogo({ ...catalogoValido, fundo_google: { ativo: true, chave: 'k', origem: 'o' } });
		expect(ligado.fundo_google).toEqual({ ativo: true, chave: 'k', origem: 'o' });
		const desligado = lerCatalogo({ ...catalogoValido, fundo_google: { ativo: false, chave: 'k' } });
		expect(desligado.fundo_google?.ativo).toBe(false);
	});

	it('caso infeliz: tipo de camada desconhecido vira "desconhecido", não erro', () => {
		const lido = lerCatalogo({ ...catalogoValido, camadas: [{ ...catalogoValido.camadas[0], tipo: 'estranho' }] });
		expect(lido.camadas[0].tipo).toBe('desconhecido');
	});

	it('caso infeliz: catálogo nulo, sem camadas ou com camada sem id é recusado', () => {
		expect(() => lerCatalogo(null)).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ fazenda: {} })).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ fazenda: {}, camadas: [{ nome: 'sem id', ordem: 1, estilo }] })).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ fazenda: catalogoValido.fazenda, camadas: [{ nome: 'sem id', ordem: 1, estilo }] })).toThrow('camada do catálogo fora da forma');
	});

	it('caso infeliz: fazenda sem id, empresa ou nome é recusada; área e município ausentes viram null', () => {
		expect(() => lerCatalogo({ ...catalogoValido, fazenda: { empresa_id: 1, nome: 'F' } })).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ ...catalogoValido, fazenda: { id: 1, nome: 'F' } })).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ ...catalogoValido, fazenda: { id: 1, empresa_id: 1, nome: 7 } })).toThrow('catálogo fora da forma');
		expect(lerCatalogo(catalogoValido).fazenda).toEqual({ id: 1, empresa_id: 1, nome: 'Fazenda', area: null, municipio: null });
	});

	it('caso feliz e infeliz de camadas: FeatureCollection aceita e alertas ausentes viram lista vazia', () => {
		const lido = lerDados({ type: 'FeatureCollection', features: [] });
		expect(lido.alertas).toEqual([]);
		expect(() => lerDados({ type: 'Feature', features: [] })).toThrow('camadas fora da forma');
		expect(() => lerDados('texto')).toThrow('camadas fora da forma');
	});

	it('caso infeliz: feição fora da forma (sem geometria, sem propriedades ou tipo errado) derruba a leitura', () => {
		const base = { type: 'Feature', geometry: { type: 'Point', coordinates: [-48, -15] }, properties: {} };
		expect(lerDados({ type: 'FeatureCollection', features: [base] }).features).toHaveLength(1);
		expect(() => lerDados({ type: 'FeatureCollection', features: ['x'] })).toThrow('feição fora da forma');
		expect(() => lerDados({ type: 'FeatureCollection', features: [{ ...base, geometry: null }] })).toThrow('feição fora da forma');
		expect(() => lerDados({ type: 'FeatureCollection', features: [{ ...base, geometry: { coordinates: [] } }] })).toThrow('feição fora da forma');
		expect(() => lerDados({ type: 'FeatureCollection', features: [{ ...base, properties: null }] })).toThrow('feição fora da forma');
		expect(() => lerDados({ type: 'FeatureCollection', features: [{ ...base, type: 'Doc' }] })).toThrow('feição fora da forma');
	});

	it('caso feliz: GeometryCollection (com partes válidas) passa; partes inválidas ou sem lista derrubam a leitura', () => {
		const colecao = { type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [-48, -15] }, { type: 'LineString', coordinates: [[-48, -15], [-47, -14]] }] };
		const feicaoColecao = { type: 'Feature', geometry: colecao, properties: {} };
		expect(lerDados({ type: 'FeatureCollection', features: [feicaoColecao] }).features).toHaveLength(1);
		expect(() => lerDados({ type: 'FeatureCollection', features: [{ ...feicaoColecao, geometry: { type: 'GeometryCollection' } }] })).toThrow('feição fora da forma');
		expect(() => lerDados({ type: 'FeatureCollection', features: [{ ...feicaoColecao, geometry: { type: 'GeometryCollection', geometries: [{ type: 'Point' }] } }] })).toThrow('feição fora da forma');
	});

	it('caso infeliz: alerta com GeometryCollection malformada é recusado', () => {
		const alerta = { id: 1, tipo: 'area', estado: 'aberto', motivo: 'm', visibilidade: 'leitura', geometria: { type: 'GeometryCollection', geometries: [] } };
		expect(lerDados({ type: 'FeatureCollection', features: [], alertas: [alerta] }).alertas).toHaveLength(1);
		expect(() => lerDados({ type: 'FeatureCollection', features: [], alertas: [{ ...alerta, geometria: { type: 'GeometryCollection', geometries: 'x' } }] })).toThrow('alerta fora da forma');
	});

	it('caso infeliz: alerta fora da forma derruba a leitura; alerta válido segue', () => {
		const alerta = { id: 1, tipo: 'ponto', estado: 'aberto', motivo: 'm', visibilidade: 'leitura', geometria: { type: 'Point', coordinates: [-48, -15] } };
		expect(lerDados({ type: 'FeatureCollection', features: [], alertas: [alerta] }).alertas).toHaveLength(1);
		expect(() => lerDados({ type: 'FeatureCollection', features: [], alertas: [{ ...alerta, id: '1' }] })).toThrow('alerta fora da forma');
		expect(() => lerDados({ type: 'FeatureCollection', features: [], alertas: [{ ...alerta, geometria: 'x' }] })).toThrow('alerta fora da forma');
		expect(() => lerDados({ type: 'FeatureCollection', features: [], alertas: [{ ...alerta, motivo: undefined }] })).toThrow('alerta fora da forma');
	});
});

describe('texto de ausência e ordem das camadas', () => {
	it('ausente vira "Sem informação"; zero continua zero', () => {
		expect(semInformacao(null)).toBe('Sem informação');
		expect(semInformacao(undefined)).toBe('Sem informação');
		expect(semInformacao('')).toBe('Sem informação');
		expect(semInformacao(0)).toBe('0');
	});

	it('camadas ordenam por ordem e depois por id', () => {
		const ordenadas = camadasOrdenadas([camada(3, 2), camada(1, 2), camada(2, 1)]);
		expect(ordenadas.map((c) => c.id)).toEqual([2, 1, 3]);
	});

	it('renumerar devolve ordem de 1 em diante sem mudar o original', () => {
		const original = [camada(5, 9), camada(6, 4)];
		const novas = renumerar(camadasOrdenadas(original));
		expect(novas.map((c) => [c.id, c.ordem])).toEqual([[6, 1], [5, 2]]);
		expect(original[0].ordem).toBe(9);
	});

	it('mover sobe e desce a camada; na borda a ordem não muda (caso infeliz)', () => {
		const base = [camada(10, 1), camada(11, 2)];
		expect(moverCamada(base, 11, -1).map((c) => c.id)).toEqual([11, 10]);
		expect(moverCamada(base, 10, 1).map((c) => c.id)).toEqual([11, 10]);
		expect(moverCamada(base, 10, -1).map((c) => c.id)).toEqual([10, 11]);
		expect(moverCamada(base, 99, 1).map((c) => c.id)).toEqual([10, 11]);
	});
});

describe('definições de desenho', () => {
	it('polígono, linha e ponto geram uma definição cada, invisíveis por padrão', () => {
		expect(definicoesDeCamada(camada(10, 1, 'poligono')).map((d) => [d.id, d.type])).toEqual([['camada-10', 'fill']]);
		expect(definicoesDeCamada(camada(10, 1, 'linha'))[0].type).toBe('line');
		expect(definicoesDeCamada(camada(10, 1, 'ponto'))[0].type).toBe('circle');
		expect(definicoesDeCamada(camada(10, 1, 'poligono'))[0].layout).toEqual({ visibility: 'none' });
	});

	it('tipo desconhecido vira três definições com filtro por geometria', () => {
		const defs = definicoesDeCamada(camada(12, 1, 'desconhecido'));
		expect(defs.map((d) => d.id)).toEqual(['camada-12-poligono', 'camada-12-linha', 'camada-12-ponto']);
		expect(JSON.stringify(defs[0].filter)).toContain('Polygon');
		expect(JSON.stringify(defs[2].filter)).toContain('Point');
	});

	it('filtro de geometria monta a expressão "in" com o literal', () => {
		expect(filtroGeometria(['Point'])).toEqual(['in', ['geometry-type'], ['literal', ['Point']]]);
	});

	it('a última camada da lista desenha primeiro, para a primeira ficar por cima', () => {
		const ids = definicoesDeDesenho([camada(10, 1), camada(11, 2)]).map((d) => d.id);
		expect(ids).toEqual(['camada-11', 'camada-10']);
	});
});

describe('geometria, envelope e seleção', () => {
	it('paresDeCoordenadas acha pares em qualquer profundidade', () => {
		expect(paresDeCoordenadas([[[-48, -15], [-47, -14]]])).toEqual([[-48, -15], [-47, -14]]);
		expect(paresDeCoordenadas('nada')).toEqual([]);
	});

	it('envelope cobre as feições e ignora coordenada não finita', () => {
		const caixa = envelope([feicao(10, 1, 'a', [[-48, -15], [-47, -14], [Number.NaN, 0]])]);
		expect(caixa).toEqual([[-48, -15], [-47, -14]]);
	});

	it('envelope inclui as partes de uma GeometryCollection (caso feliz) e fica nulo sem coordenada (caso infeliz)', () => {
		const colecao: Feicao = { type: 'Feature', geometry: { type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [-50, -16] }, { type: 'Point', coordinates: [-47, -14] }] }, properties: {} as Feicao['properties'] };
		expect(envelope([colecao])).toEqual([[-50, -16], [-47, -14]]);
		expect(envelope([{ ...colecao, geometry: { type: 'GeometryCollection', geometries: [] } }])).toBeNull();
	});

	it('envelope de lista vazia ou sem coordenada é nulo (caso infeliz)', () => {
		expect(envelope([])).toBeNull();
		expect(envelope([feicao(10, 1, 'a', 'x')])).toBeNull();
	});

	it('clique repetido é contado uma vez e sai na ordem das camadas', () => {
		const a = feicao(11, 2);
		const b = feicao(10, 1);
		const resultado = feicoesDoClique([a, a, b], [camada(10, 1), camada(11, 2)]);
		expect(resultado.map((f) => f.properties.camada_id)).toEqual([10, 11]);
	});

	it('chave da feição distingue atributos diferentes da mesma feição', () => {
		expect(chaveDaFeicao(feicao(10, 1, 'acidez'))).not.toBe(chaveDaFeicao(feicao(10, 1, 'declividade')));
	});

	it('camadas de consulta só incluem as ligadas, separando área de linha/ponto', () => {
		const camadas = [camada(10, 1, 'poligono'), camada(11, 2, 'linha')];
		expect(camadasDeConsulta(camadas, new Set([10]))).toEqual({ poligono: ['camada-10'], linhaOuPonto: [] });
		expect(camadasDeConsulta(camadas, new Set())).toEqual({ poligono: [], linhaOuPonto: [] });
	});
});

describe('ficha', () => {
	it('mesma feição repetida não vira duas linhas; atributos distintos ficam', () => {
		const a = feicao(10, 1, 'acidez');
		const b = feicao(10, 1, 'declividade');
		const ficha = fichaDasFeicoes([a, a, b], [camada(10, 1)]);
		expect(ficha.map((f) => f.properties.atributo)).toEqual(['acidez', 'declividade']);
	});

	it('dois valores do mesmo atributo na mesma feição ficam, com chaves distintas (regressão each_key_duplicate)', () => {
		const valorA = { ...feicao(10, 1, 'area'), id: 1 };
		const valorB = { ...feicao(10, 1, 'area'), id: 3 };
		const ficha = fichaDasFeicoes([valorA, valorB], [camada(10, 1)]);
		expect(ficha.map((f) => f.id)).toEqual([1, 3]);
		expect(new Set(ficha.map(chaveDaFeicao)).size).toBe(ficha.length);
	});

	it('valor repetido com o mesmo id continua contado uma vez (caso infeliz)', () => {
		const valor = { ...feicao(10, 1, 'area'), id: 1 };
		expect(fichaDasFeicoes([valor, { ...valor }], [camada(10, 1)])).toHaveLength(1);
	});

	it('ficha segue a ordem atual das camadas, não a ordem do clique', () => {
		const ficha = fichaDasFeicoes([feicao(10, 1), feicao(11, 2)], [camada(10, 2), camada(11, 1)]);
		expect(ficha.map((f) => f.properties.camada_id)).toEqual([11, 10]);
	});

	it('ficha tem dez campos na ordem do Django', () => {
		expect(CAMPOS_FICHA.map(([, rotulo]) => rotulo)).toEqual([
			'Camada', 'Atributo', 'Valor', 'Unidade', 'Fonte', 'Data', 'Situação', 'Ressalva', 'Origem', 'Método'
		]);
	});
});

describe('alertas no mapa', () => {
	it('cada alerta vira uma feição com o tipo e a geometria dele; lista vazia continua vazia', () => {
		const alerta = { id: 7, tipo: 'lacuna', estado: 'aberto', motivo: 'x', visibilidade: 'leitura', geometria: { type: 'Point', coordinates: [-48, -15] } };
		expect(alertasNoMapa([alerta])).toEqual([{ type: 'Feature', geometry: alerta.geometria, properties: { id: 7, tipo: 'lacuna' } }]);
		expect(alertasNoMapa([])).toEqual([]);
	});
});
