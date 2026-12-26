import { describe, expect, it } from 'vitest';
import {
	alertasNoMapa,
	alertasPorVisibilidade,
	camadasDeConsulta,
	camadasOrdenadas,
	CAMPOS_FICHA,
	chaveDaFeicao,
	definicoesDeCamada,
	definicoesDeDesenho,
	envelope,
	feicoesDoClique,
	fichaDasFeicoes,
	fracaoDeOpacidade,
	percentualDeOpacidade,
	filtroGeometria,
	lerCatalogo,
	lerDados,
	moverCamada,
	paresDeCoordenadas,
	renumerar,
	semInformacao,
	areaComRotulo,
	dataDaAreaBr,
		detalheDaCamada,
		textoDaMetaDaFazenda,
		type Catalogo,
	type CamadaCatalogo,
	type Feicao
} from './modelo';

const estilo = { cor: '#438851', preenchimento: '#438851', contorno: '#1f5d31', transparencia: 0.45 };
const camada = (id: number, ordem: number, tipo: CamadaCatalogo['tipo'] = 'poligono'): CamadaCatalogo => ({
	id,
	nome: `Camada ${id}`,
	ordem,
	tipo,
	estilo,
	grupo: 'Talhões'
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
	const catalogoValido = { fazenda: { id: 1, empresa_id: 1, nome: 'Fazenda', arquivada: false }, camadas: [{ id: 10, nome: 'P', ordem: 1, tipo: 'poligono', estilo }] };

	it('fonte e data da área: presentes passam; ausentes e vazios viram null (Sem informação na tela)', () => {
		const com = lerCatalogo({ ...catalogoValido, fazenda: { ...catalogoValido.fazenda, area_fonte: 'Levantamento', area_data: '2026-01-15' } });
		expect(com.fazenda.area_fonte).toBe('Levantamento');
		expect(com.fazenda.area_data).toBe('2026-01-15');
		const sem = lerCatalogo({ ...catalogoValido, fazenda: { ...catalogoValido.fazenda, area_fonte: null, area_data: '' } });
		expect(sem.fazenda.area_fonte).toBeNull();
		expect(sem.fazenda.area_data).toBeNull();
		expect(lerCatalogo({ ...catalogoValido, fazenda: { ...catalogoValido.fazenda, atualizado: '2026-02-03' } }).fazenda.atualizado).toBe('2026-02-03');
		expect(lerCatalogo({ ...catalogoValido, fazenda: { ...catalogoValido.fazenda, atualizado: '' } }).fazenda.atualizado).toBeNull();
		// Grupo do painel (Django camadas_sinteticas): vem do tema do estudo; sem valor, "Sem informação" (nunca um grupo inventado).
		expect(lerCatalogo({ ...catalogoValido, camadas: [{ id: 10, nome: 'P', ordem: 1, tipo: 'poligono', estilo, grupo: 'Talhões' }] }).camadas[0].grupo).toBe('Talhões');
		expect(lerCatalogo({ ...catalogoValido, camadas: [{ id: 10, nome: 'P', ordem: 1, tipo: 'poligono', estilo }] }).camadas[0].grupo).toBe('Sem informação');
		expect(lerCatalogo({ ...catalogoValido, camadas: [{ id: 10, nome: 'P', ordem: 1, tipo: 'poligono', estilo, grupo: '' }] }).camadas[0].grupo).toBe('Sem informação');
		const omitido = lerCatalogo(catalogoValido);
		expect(omitido.fazenda.area_fonte).toBeNull();
	});

	it('contagem de feições da camada: número passa; ausente ou fora da forma vira null, nunca zero', () => {
		const com = lerCatalogo({ ...catalogoValido, camadas: [{ ...catalogoValido.camadas[0], feicoes: 7 }] });
		expect(com.camadas[0].feicoes).toBe(7);
		const sem = lerCatalogo(catalogoValido);
		expect(sem.camadas[0].feicoes).toBeNull();
		const texto = lerCatalogo({ ...catalogoValido, camadas: [{ ...catalogoValido.camadas[0], feicoes: '7' }] });
		expect(texto.camadas[0].feicoes).toBeNull();
	});

it('versão, data de envio e quem enviou: presentes passam; ausentes, em branco ou fora da forma viram null', () => {
		const com = lerCatalogo({ ...catalogoValido, camadas: [{ ...catalogoValido.camadas[0], versao: 3, enviada_em: '2026-01-14', enviada_por: 'Pessoa' }] });
		expect(com.camadas[0]).toMatchObject({ versao: 3, enviada_em: '2026-01-14', enviada_por: 'Pessoa' });
		const vazio = lerCatalogo({ ...catalogoValido, camadas: [{ ...catalogoValido.camadas[0], versao: '3', enviada_em: '14/01/2026', enviada_por: '   ' }] });
		expect(vazio.camadas[0]).toMatchObject({ versao: null, enviada_em: null, enviada_por: null });
		const omitido = lerCatalogo(catalogoValido);
		expect(omitido.camadas[0]).toMatchObject({ versao: null, enviada_em: null, enviada_por: null });
	});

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

	it('cor de camada em #rrggbb passa; cor fora desse formato é recusada (mutação: sem a checagem, o valor vai ao estilo)', () => {
		expect(lerCatalogo(catalogoValido).camadas[0].estilo.cor).toBe('#438851');
		for (const cor of ['red; background: url(x)', '#12345', '#GGGGGG', '', '438851']) {
			expect(() => lerCatalogo({ ...catalogoValido, camadas: [{ ...catalogoValido.camadas[0], estilo: { ...estilo, cor } }] })).toThrow('estilo da camada fora da forma');
		}
	});

	it('caso infeliz: catálogo nulo, sem camadas ou com camada sem id é recusado', () => {
		expect(() => lerCatalogo(null)).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ fazenda: {} })).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ fazenda: {}, camadas: [{ nome: 'sem id', ordem: 1, estilo }] })).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ fazenda: catalogoValido.fazenda, camadas: [{ nome: 'sem id', ordem: 1, estilo }] })).toThrow('camada do catálogo fora da forma');
	});

	it('caso infeliz: fazenda sem id, empresa ou nome é recusada; área e município ausentes viram null', () => {
		expect(() => lerCatalogo({ ...catalogoValido, fazenda: { ...catalogoValido.fazenda, id: undefined } })).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ ...catalogoValido, fazenda: { ...catalogoValido.fazenda, empresa_id: undefined } })).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ ...catalogoValido, fazenda: { ...catalogoValido.fazenda, nome: 7 } })).toThrow('catálogo fora da forma');
		expect(lerCatalogo(catalogoValido).fazenda).toEqual({ id: 1, empresa_id: 1, nome: 'Fazenda', area: null, area_fonte: null, area_data: null, atualizado: null, municipio: null, arquivada: false });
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

	it('área do cabeçalho sai como estimativa calculada; ausente vira "Sem informação", nunca zero', () => {
		expect(areaComRotulo('123 ha')).toBe('123 ha (calculada)');
		expect(areaComRotulo(null)).toBe('Sem informação');
		expect(areaComRotulo(undefined)).toBe('Sem informação');
		expect(areaComRotulo('')).toBe('Sem informação');
		expect(areaComRotulo('0 ha')).toBe('0 ha (calculada)');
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
			'Camada', 'Atributo', 'Valor', 'Unidade', 'Origem do valor', 'Método', 'Fonte', 'Data', 'Situação', 'Ressalva'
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

describe('opacidade, área, arquivada e transparência (E1)', () => {
	const base = { fazenda: { id: 1, empresa_id: 1, nome: 'Fazenda', arquivada: false }, camadas: [{ id: 10, nome: 'P', ordem: 1, tipo: 'poligono', estilo }] };

	it('caso feliz: transparência inicial 40 vira opacidade 60; extremos 0 e 1 viram 100 e 0', () => {
		expect(percentualDeOpacidade(0.4)).toBe(60);
		expect(percentualDeOpacidade(0)).toBe(100);
		expect(percentualDeOpacidade(1)).toBe(0);
		expect(fracaoDeOpacidade(0.4)).toBeCloseTo(0.6);
	});

	it('caso feliz: o desenho do MapLibre recebe a opacidade (100 − transparência), não a transparência', () => {
		const [definicao] = definicoesDeCamada({ ...camada(10, 1), estilo: { ...estilo, transparencia: 0.4 } });
		expect(definicao.paint['fill-opacity']).toBeCloseTo(0.6);
	});

	it('caso infeliz: transparência total deixa a camada invisível (opacidade 0), sem percentual negativo', () => {
		const [definicao] = definicoesDeCamada({ ...camada(10, 1), estilo: { ...estilo, transparencia: 1 } });
		expect(definicao.paint['fill-opacity']).toBe(0);
		expect(percentualDeOpacidade(1)).toBe(0);
	});

	it('caso infeliz: transparência fora de 0 a 1 é recusada, e 0 é aceita', () => {
		const com = (transparencia: number) => ({ ...base, camadas: [{ ...base.camadas[0], estilo: { ...estilo, transparencia } }] });
		expect(() => lerCatalogo(com(1.5))).toThrow('estilo da camada fora da forma');
		expect(() => lerCatalogo(com(-0.1))).toThrow('estilo da camada fora da forma');
		expect(() => lerCatalogo(com(NaN))).toThrow('estilo da camada fora da forma');
		expect(lerCatalogo(com(0)).camadas[0].estilo.transparencia).toBe(0);
	});

	it('caso feliz: área do servidor é texto e "Sem dados" vira null (ausente, não zero)', () => {
		const com = lerCatalogo({ ...base, fazenda: { ...base.fazenda, area: '0 ha', municipio: 'Cidade' } });
		expect(com.fazenda.area).toBe('0 ha');
		expect(com.fazenda.municipio).toBe('Cidade');
		expect(lerCatalogo({ ...base, fazenda: { ...base.fazenda, area: 'Sem dados' } }).fazenda.area).toBeNull();
	});

	it('caso feliz e infeliz: arquivada vem como true; ausente ou não booleano é recusado', () => {
		expect(lerCatalogo({ ...base, fazenda: { ...base.fazenda, arquivada: true } }).fazenda.arquivada).toBe(true);
		expect(() => lerCatalogo({ ...base, fazenda: { id: 1, empresa_id: 1, nome: 'F' } })).toThrow('catálogo fora da forma');
		expect(() => lerCatalogo({ ...base, fazenda: { ...base.fazenda, arquivada: 'sim' } })).toThrow('catálogo fora da forma');
	});
});

describe('alertasPorVisibilidade (leitura × detalhe técnico)', () => {
	const base = { tipo: 'sobreposicao', estado: 'aberto', motivo: 'm', geometria: { type: 'Point', coordinates: [0, 0] } };

	it('caso feliz: separa leitura e detalhe; visibilidade desconhecida não aparece em nenhum grupo', () => {
		const grupos = alertasPorVisibilidade([
			{ ...base, id: 1, visibilidade: 'leitura' },
			{ ...base, id: 2, visibilidade: 'detalhe_tecnico' },
			{ ...base, id: 3, visibilidade: 'outra' }
		]);
		expect(grupos.leitura.map((a) => a.id)).toEqual([1]);
		expect(grupos.detalhe.map((a) => a.id)).toEqual([2]);
	});

	it('infeliz: lista vazia gera dois grupos vazios', () => {
		expect(alertasPorVisibilidade([])).toEqual({ leitura: [], detalhe: [] });
	});
});

describe('dataDaAreaBr (data da área em dd/mm/aaaa, decisão do mantenedor, 2026-12-23)', () => {
	it('caso feliz: AAAA-MM-DD vira dd/mm/aaaa', () => {
		expect(dataDaAreaBr('2026-01-15')).toBe('15/01/2026');
	});

	it('ausente, vazio e forma diferente viram null (nunca a data crua)', () => {
		for (const bruto of [null, undefined, '', '15/01/2026', '2026-1-5', '2026-01-15T00:00:00', '<b>2026-01-15</b>']) {
			expect(dataDaAreaBr(bruto), String(bruto)).toBeNull();
		}
	});

	it('data que não existe no calendário vira null (30/02 e 29/02 de ano comum)', () => {
		expect(dataDaAreaBr('2026-02-30')).toBeNull();
		expect(dataDaAreaBr('2026-02-29')).toBeNull();
		expect(dataDaAreaBr('2028-02-29')).toBe('29/02/2028');
	});

	it('ano de 0 a 99 não vira 19xx: 0099-01-15 sai como 15/01/0099 (mutação: voltar a Date.UTC falha aqui)', () => {
		expect(dataDaAreaBr('0099-01-15')).toBe('15/01/0099');
		expect(dataDaAreaBr('0000-03-01')).toBe('01/03/0000');
	});
});

// Ficha da feição na ordem do Django (componentes/ficha.html): Origem do valor vem antes de Método, e Método antes de Fonte.
describe('ordem e rótulos da ficha (componentes/ficha.html)', () => {
	it('caso feliz: rótulos na ordem Camada, Atributo, Valor, Unidade, Origem do valor, Método, Fonte, Data, Situação, Ressalva', () => {
		expect(CAMPOS_FICHA.map(([, rotulo]) => rotulo)).toEqual(['Camada', 'Atributo', 'Valor', 'Unidade', 'Origem do valor', 'Método', 'Fonte', 'Data', 'Situação', 'Ressalva']);
	});

	it('caso feliz: a chave de Origem do valor é origem (o dado do Django), não metodo', () => {
		expect(CAMPOS_FICHA.find(([, rotulo]) => rotulo === 'Origem do valor')?.[0]).toBe('origem');
		expect(CAMPOS_FICHA.find(([, rotulo]) => rotulo === 'Método')?.[0]).toBe('metodo');
	});
});

// Cada chamada é uma feição nova (feicao_id próprio), salvo se o teste passar o id: a API manda uma linha por atributo.
let proximaFeicao = 1000;
const feicaoDoTipo = (tipo: string, situacao: string | null = null, camadaId = 10, feicaoId = (proximaFeicao += 1)) =>
	({ type: 'Feature', geometry: { type: tipo }, properties: { camada_id: camadaId, feicao_id: feicaoId, situacao } }) as unknown as Feicao;

// Detalhe do item do painel (mapa.js detalheDaCamada): quantidade e situação que não seja vigente.
describe('detalhe da camada no painel (mapa.js detalheDaCamada)', () => {
	it('caso feliz: um polígono sai como "1 polígono" e vários como "N polígonos"', () => {
		expect(detalheDaCamada([feicaoDoTipo('Polygon')])).toBe('1 polígono');
		expect(detalheDaCamada([feicaoDoTipo('Polygon'), feicaoDoTipo('MultiPolygon')])).toBe('2 polígonos');
	});

	it('caso feliz: linha e ponto têm o próprio plural; tipos misturados viram "N feições"', () => {
		expect(detalheDaCamada([feicaoDoTipo('LineString')])).toBe('1 linha');
		expect(detalheDaCamada([feicaoDoTipo('Point'), feicaoDoTipo('MultiPoint')])).toBe('2 pontos');
		expect(detalheDaCamada([feicaoDoTipo('Polygon'), feicaoDoTipo('Point')])).toBe('2 feições');
	});

	it('caso feliz: situação diferente de vigente entra depois da quantidade; "Vigente" em qualquer caixa fica de fora', () => {
		expect(detalheDaCamada([feicaoDoTipo('Polygon', 'Rascunho'), feicaoDoTipo('Polygon', 'Vigente')])).toBe('2 polígonos · Rascunho');
		expect(detalheDaCamada([feicaoDoTipo('Polygon', 'vigente')])).toBe('1 polígono');
	});

	it('caso feliz: linhas de atributos da mesma feição contam uma vez (a API manda uma feição por atributo)', () => {
		// Mutação: voltar a contar feicoes.length dá "2 polígonos" aqui.
		expect(detalheDaCamada([feicaoDoTipo('Polygon', null, 10, 7), feicaoDoTipo('Polygon', null, 10, 7)])).toBe('1 polígono');
		expect(detalheDaCamada([feicaoDoTipo('Polygon', null, 10, 7), feicaoDoTipo('Polygon', null, 10, 7), feicaoDoTipo('Polygon', null, 10, 8)])).toBe('2 polígonos');
	});

	it('caso infeliz: lista vazia vira "0 feições"; geometria desconhecida não quebra e vira "feição"', () => {
		expect(detalheDaCamada([])).toBe('0 feições');
		expect(detalheDaCamada([feicaoDoTipo('GeometryCollection')])).toBe('1 feição');
	});

	it('caso infeliz: situação ausente (null) não vira texto nem separador sobrando', () => {
		expect(detalheDaCamada([feicaoDoTipo('Polygon', null)])).toBe('1 polígono');
	});
});

// Cabeçalho da fazenda (componentes fazenda.html:9): "município sem dados" e "área sem dados"; sem prefixo "fonte:".
describe('meta do cabeçalho da fazenda (fazenda.html:9)', () => {
	const fazenda = (extra: Partial<Catalogo['fazenda']> = {}): Catalogo => ({
		fazenda: { id: 1, empresa_id: 1, nome: 'F', area: null, area_fonte: null, area_data: null, atualizado: null, municipio: null, arquivada: false, ...extra },
		camadas: []
	});

	it('caso feliz: com dados sai município · área (calculada) · fonte · data · atualizado, sem "fonte:"', () => {
		const texto = textoDaMetaDaFazenda(fazenda({ municipio: 'Ilhéus', area: '123,4 ha', area_fonte: 'Levantamento', area_data: '2026-01-15', atualizado: '2026-02-01' }));
		expect(texto).toBe('Ilhéus · 123,4 ha (calculada) · Levantamento · 15/01/2026 · atualizado em 01/02/2026');
		expect(texto).not.toContain('fonte:');
	});

	it('caso infeliz: município ausente ou vazio vira "município sem dados"; área ausente vira "área sem dados" e some fonte e data', () => {
		expect(textoDaMetaDaFazenda(fazenda())).toBe('município sem dados · área sem dados · atualizado em Sem informação');
		expect(textoDaMetaDaFazenda(fazenda({ municipio: '' }))).toMatch(/^município sem dados · /);
	});

	it('caso infeliz: área com fonte e data ausentes mostra Sem informação nesses campos, nunca zero', () => {
		expect(textoDaMetaDaFazenda(fazenda({ municipio: 'Ilhéus', area: '10 ha' }))).toBe('Ilhéus · 10 ha (calculada) · Sem informação · Sem informação · atualizado em Sem informação');
	});

	it('caso infeliz: sem catálogo (ainda carregando) escreve Sem informação, sem afirmar que o dado não existe', () => {
		expect(textoDaMetaDaFazenda(null)).toBe('Sem informação · Sem informação · atualizado em Sem informação');
	});
});
