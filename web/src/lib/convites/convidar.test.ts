import { describe, expect, it } from 'vitest';
import {
	buscarOpcoes,
	categoriaPodeSerSelecionada,
	categoriasDoCargoELugar,
	combinacoesDoCargoELugar,
	diaSeguinte,
	enviarConvite,
	hojeEmSaoPaulo,
	limiteDeFim,
	lugaresDoCargo,
	mensagemDeFalha,
	montarCorpo,
	selecaoCategoriaPermitida,
	TEXTOS,
	type ResultadoEnvio,
	validarFormulario,
	valorDoLugar,
	type CorpoConvite,
	type Formulario,
	type Opcoes
} from './convidar';

const HOJE = '2027-03-10';

function formularioValido(extra: Partial<Formulario> = {}): Formulario {
	return {
		nome: 'Ana Sintetica',
		email: 'ana@exemplo.test',
		cpf: '00000000000',
		cargo: '2',
		escopo: 'empresa',
		categorias: [],
		inicio: '',
		fim: '',
		...extra
	};
}

// Resultado de falha, com a checagem de tipo que o teste precisa (falha se o envio deu certo).
function falhaDe(r: ResultadoEnvio): Extract<ResultadoEnvio, { ok: false }> {
	if (r.ok) throw new Error('esperava falha');
	return r;
}

function json(status: number, corpo: unknown): Response {
	return new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });
}

// Fetch falso: `/entrar` entrega o token CSRF; o resto vem de `rota`. Guarda os pedidos para conferir o corpo.
function fetchFalso(rota: (url: string, init?: RequestInit) => Response | Error | Promise<Response>) {
	const pedidos: { url: string; init?: RequestInit }[] = [];
	const fetcher = (async (url: string, init?: RequestInit) => {
		pedidos.push({ url, init });
		if (url === '/entrar') return json(200, { csrf_token: 'tok-sintetico' });
		const r = await rota(url, init);
		if (r instanceof Error) throw r;
		return r;
	}) as typeof fetch;
	return { fetcher, pedidos };
}

describe('validarFormulario (formato no cliente, o servidor decide o resto)', () => {
	it('caminho feliz: formulário completo não tem erro', () => {
		expect(validarFormulario(formularioValido(), HOJE)).toEqual({});
	});

	it('infeliz: nome vazio, só espaço ou acima de 200 caracteres recusa com o texto do Django', () => {
		expect(validarFormulario(formularioValido({ nome: '   ' }), HOJE).nome).toBe(TEXTOS.nomeInvalido);
		expect(validarFormulario(formularioValido({ nome: 'a'.repeat(201) }), HOJE).nome).toBe(TEXTOS.nomeInvalido);
		expect(validarFormulario(formularioValido({ nome: 'a'.repeat(200) }), HOJE).nome).toBeUndefined();
	});

	it('infeliz: e-mail inválido e e-mail de 255 caracteres recusam; 254 passa no formato', () => {
		expect(validarFormulario(formularioValido({ email: 'sem-arroba' }), HOJE).email).toBe(TEXTOS.emailInvalido);
		const longo = `${'a'.repeat(248)}@x.test`;
		expect(longo.length).toBe(255);
		expect(validarFormulario(formularioValido({ email: longo }), HOJE).email).toBe(TEXTOS.emailLongo);
		expect(validarFormulario(formularioValido({ email: `${'a'.repeat(247)}@x.test` }), HOJE).email).toBeUndefined();
	});

	it('infeliz: CPF vazio, cargo fora da lista e escopo inválido recusam; vazio não é zero', () => {
		const erros = validarFormulario(formularioValido({ cpf: ' ', cargo: '', escopo: 'fazenda-0' }), HOJE);
		expect(erros.cpf).toBe(TEXTOS.cpfVazio);
		expect(erros.cargo).toBe(TEXTOS.cargoInvalido);
		expect(erros.escopo).toBe(TEXTOS.escopoInvalido);
	});

	it('escopo de sub-área (sub-<fazenda>-<sub>) passa; sub-área sem fazenda e chave hostil recusam', () => {
		expect(validarFormulario(formularioValido({ escopo: 'sub-9-41' }), HOJE).escopo).toBeUndefined();
		expect(validarFormulario(formularioValido({ escopo: 'sub-41' }), HOJE).escopo).toBe(TEXTOS.escopoInvalido);
		expect(validarFormulario(formularioValido({ escopo: 'sub-9-0' }), HOJE).escopo).toBe(TEXTOS.escopoInvalido);
		expect(validarFormulario(formularioValido({ escopo: "sub-9-1' OR 1=1" }), HOJE).escopo).toBe(TEXTOS.escopoInvalido);
	});

	it('infeliz: data impossível e data sem zero à esquerda recusam', () => {
		expect(validarFormulario(formularioValido({ inicio: '2027-02-30' }), HOJE).inicio).toBe(TEXTOS.dataInvalida);
		expect(validarFormulario(formularioValido({ inicio: '2027-3-1' }), HOJE).inicio).toBe(TEXTOS.dataInvalida);
	});

	it('infeliz: fim antes do início recusa; fim igual ao início (um dia) passa', () => {
		expect(validarFormulario(formularioValido({ inicio: '2027-05-10', fim: '2027-05-09' }), HOJE).fim).toBe(TEXTOS.periodoInvalido);
		expect(validarFormulario(formularioValido({ inicio: '2027-05-10', fim: '2027-05-10' }), HOJE).fim).toBeUndefined();
	});

	it('infeliz: sem início, fim já passado recusa; fim de hoje passa (vale até o fim do dia)', () => {
		expect(validarFormulario(formularioValido({ fim: '2027-03-09' }), HOJE).fim).toBe(TEXTOS.periodoInvalido);
		expect(validarFormulario(formularioValido({ fim: HOJE }), HOJE).fim).toBeUndefined();
	});

	it('valor hostil no nome e no e-mail fica como texto: validação só corta, nunca interpreta', () => {
		const erros = validarFormulario(formularioValido({ nome: '<img src=x onerror=alert(1)>' }), HOJE);
		expect(erros.nome).toBeUndefined();
	});

	it('com limite de fim (convidante temporário): fim vazio recusa e fim que passa do limite recusa', () => {
		const limite = '2027-05-20T03:00:00Z'; // fim exclusivo de 2027-05-19 no fuso da tela (-03:00)
		expect(validarFormulario(formularioValido(), HOJE, limite).fim).toBe(TEXTOS.fimObrigatorio);
		expect(validarFormulario(formularioValido({ fim: '2027-05-20' }), HOJE, limite).fim).toBe(
			TEXTOS.fimAcimaDoLimite
		);
		expect(validarFormulario(formularioValido({ fim: '2027-05-19' }), HOJE, limite).fim).toBeUndefined();
	});
});

describe('valorDoLugar (opções de "Onde vale" vindas de /convites/opcoes)', () => {
	it('caminho feliz: empresa inteira, fazenda e sub-área ganham chaves distintas', () => {
		expect(valorDoLugar({ fazenda_id: null, sub_area_id: null, onde: 'Empresa inteira' })).toBe('empresa');
		expect(valorDoLugar({ fazenda_id: 9, sub_area_id: null, onde: 'Fazenda A' })).toBe('fazenda-9');
		expect(valorDoLugar({ fazenda_id: 9, sub_area_id: 41, onde: 'Fazenda A › Sub B' })).toBe('sub-9-41');
	});
});

describe('combinações por cargo e lugar (categorias e limite de fim)', () => {
	const opcoes: Opcoes = {
		cargos: [
			{ id: 2, nome: 'Técnico', base: 'tecnico' },
			{ id: 3, nome: 'Curador', base: 'curador' }
		],
		categorias: [
			{ id: 21, nome: 'Categoria X', arquivada: false },
			{ id: 22, nome: 'Categoria Y', arquivada: false }
		],
		lugares: [
			{ fazenda_id: null, sub_area_id: null, onde: 'Empresa inteira' },
			{ fazenda_id: 11, sub_area_id: null, onde: 'Fazenda A' },
			{ fazenda_id: 11, sub_area_id: 41, onde: 'Fazenda A › Norte' }
		],
		combinacoes: [
			{ cargo_id: 2, fazenda_id: 11, sub_area_id: null, fim_limite: null, categorias: [21] },
			{ cargo_id: 2, fazenda_id: 11, sub_area_id: 41, fim_limite: '2027-05-20T03:00:00Z', categorias: [22] },
			{ cargo_id: 3, fazenda_id: 11, sub_area_id: null, fim_limite: null, categorias: [] }
		]
	};

	it('categorias mudam com o lugar e o cargo, e cargo sem categoria fica sem lista', () => {
		expect(categoriasDoCargoELugar(opcoes, 2, 'fazenda-11').map((c) => c.id)).toEqual([21]);
		expect(categoriasDoCargoELugar(opcoes, 2, 'sub-11-41').map((c) => c.id)).toEqual([22]);
		expect(categoriasDoCargoELugar(opcoes, 3, 'fazenda-11')).toEqual([]);
		expect(combinacoesDoCargoELugar(opcoes, 2, 'empresa')).toEqual([]);
	});

	it('lugares exibidos são os autorizados para o cargo; cargo sem combinação não oferece lugares', () => {
		expect(lugaresDoCargo(opcoes, 2).map((lugar) => valorDoLugar(lugar))).toEqual([
			'fazenda-11',
			'sub-11-41'
		]);
		expect(lugaresDoCargo(opcoes, 3).map((lugar) => valorDoLugar(lugar))).toEqual(['fazenda-11']);
		expect(lugaresDoCargo(opcoes, 99)).toEqual([]);
	});

	it('seleção precisa caber inteira numa concessão; limite de fim sai da concessão compatível', () => {
		const sub = combinacoesDoCargoELugar(opcoes, 2, 'sub-11-41');
		expect(selecaoCategoriaPermitida([22], sub)).toBe(true);
		expect(selecaoCategoriaPermitida([21], sub)).toBe(false);
		const grupos = [
			{ cargo_id: 2, fazenda_id: 11, sub_area_id: null, fim_limite: null, categorias: [21] },
			{ cargo_id: 2, fazenda_id: 11, sub_area_id: null, fim_limite: null, categorias: [22] }
		];
		expect(categoriaPodeSerSelecionada(21, [], grupos)).toBe(true);
		expect(categoriaPodeSerSelecionada(22, [21], grupos)).toBe(false);
		expect(categoriaPodeSerSelecionada(22, [], grupos)).toBe(true);
		expect(limiteDeFim(opcoes, 2, 'sub-11-41', [])).toBe('2027-05-20T03:00:00Z');
		expect(limiteDeFim(opcoes, 2, 'sub-11-41', [22])).toBe('2027-05-20T03:00:00Z');
		expect(limiteDeFim(opcoes, 2, 'fazenda-11', [21])).toBeNull();
	});
});

describe('diaSeguinte e montarCorpo', () => {
	it('caminho feliz: dia seguinte dentro do calendário, inclusive virada de mês e de ano', () => {
		expect(diaSeguinte('2027-02-28')).toBe('2027-03-01');
		expect(diaSeguinte('2027-12-31')).toBe('2028-01-01');
	});

	it('infeliz: 9999-12-31 estoura o ano 9999 (null); data mal formada também', () => {
		expect(diaSeguinte('9999-12-31')).toBeNull();
		expect(diaSeguinte('amanha')).toBeNull();
	});

	it('empresa inteira manda fazenda_id e sub_area_id nulos; fazenda manda o id; período vira 00:00 do dia e fim do dia seguinte', () => {
		const empresaInteira = montarCorpo(formularioValido({ inicio: '2027-05-10', fim: '2027-05-20' }), 3);
		expect(empresaInteira).toEqual({
			nome: 'Ana Sintetica',
			email: 'ana@exemplo.test',
			cpf: '00000000000',
			cargo_id: 2,
			empresa_id: 3,
			fazenda_id: null,
			sub_area_id: null,
			inicio: '2027-05-10T00:00:00-03:00',
			fim: '2027-05-21T00:00:00-03:00',
			categorias: []
		});
		const deFazenda = montarCorpo(formularioValido({ escopo: 'fazenda-9', categorias: [4, 5] }), 3);
		expect(deFazenda.fazenda_id).toBe(9);
		expect(deFazenda.sub_area_id).toBeNull();
		expect(deFazenda.categorias).toEqual([4, 5]);
		expect(deFazenda).not.toHaveProperty('inicio');
		expect(deFazenda).not.toHaveProperty('fim');
	});

	it('sub-área manda fazenda e sub-área, os dois ids (a API exige os dois no lugar)', () => {
		const deSubArea = montarCorpo(formularioValido({ escopo: 'sub-9-41' }), 3);
		expect(deSubArea.fazenda_id).toBe(9);
		expect(deSubArea.sub_area_id).toBe(41);
	});

	it('período sem data de fim no ano 9999 não monta: a validação recusa antes', () => {
		expect(() => montarCorpo(formularioValido({ fim: '9999-12-31' }), 3)).toThrow();
		expect(validarFormulario(formularioValido({ fim: '9999-12-31' }), HOJE).fim).toBe(TEXTOS.dataInvalida);
	});
});

describe('enviarConvite (POST /convites)', () => {
	const corpo: CorpoConvite = montarCorpo(formularioValido(), 3);

	it('caminho feliz: 201 com pendente false (CPF novo) e pendente true (CPF já existe)', async () => {
		const novo = fetchFalso(() => json(201, { pendente: false, id: 7, concessao_id: 8 }));
		expect(await enviarConvite(corpo, novo.fetcher)).toEqual({ ok: true, pendente: false });
		const existente = fetchFalso(() => json(201, { pendente: true }));
		expect(await enviarConvite(corpo, existente.fetcher)).toEqual({ ok: true, pendente: true });
	});

	it('envia POST com CSRF, JSON e a mesma credencial da sessão', async () => {
		const { fetcher, pedidos } = fetchFalso(() => json(201, { pendente: true }));
		await enviarConvite(corpo, fetcher);
		const envio = pedidos.find((p) => p.url === '/convites');
		expect(envio?.init?.method).toBe('POST');
		expect(envio?.init?.credentials).toBe('same-origin');
		expect((envio?.init?.headers as Record<string, string>)['x-csrf-token']).toBe('tok-sintetico');
		expect(JSON.parse(String(envio?.init?.body))).toEqual(corpo);
	});

	it('infeliz: 404 é sem alcance (mesma resposta da rota inexistente), com o texto do Django', async () => {
		const { fetcher } = fetchFalso(() => new Response(null, { status: 404 }));
		const r = await enviarConvite(corpo, fetcher);
		expect(r).toEqual({ ok: false, motivo: 'sem_alcance' });
		expect(mensagemDeFalha(falhaDe(r))).toBe('Você não pode conceder este cargo neste lugar.');
	});

	it('infeliz: 400 com código vira motivo codigo; código sem texto cai no genérico', async () => {
		const { fetcher } = fetchFalso(() => json(400, { erro: 'convites_demais' }));
		const r = await enviarConvite(corpo, fetcher);
		expect(r).toEqual({ ok: false, motivo: 'codigo', codigo: 'convites_demais' });
		expect(mensagemDeFalha(falhaDe(r))).toBe('Convites demais na última hora.');
		const cpf = await enviarConvite(corpo, fetchFalso(() => json(400, { erro: 'cpf_invalido' })).fetcher);
		expect(mensagemDeFalha(falhaDe(cpf))).toBe('CPF inválido.');
		const periodo = await enviarConvite(corpo, fetchFalso(() => json(400, { erro: 'periodo_invalido' })).fetcher);
		expect(mensagemDeFalha(falhaDe(periodo))).toBe(TEXTOS.periodoInvalido);
	});

	it('infeliz: 403 no POST é recusa de CSRF (o servidor não usa 403 para falta de alcance), com aviso de sessão de envio', async () => {
		const r = await enviarConvite(corpo, fetchFalso(() => new Response(null, { status: 403 })).fetcher);
		expect(r).toEqual({ ok: false, motivo: 'csrf' });
		expect(mensagemDeFalha(falhaDe(r))).toBe('Sua sessão de envio expirou. Tente de novo.');
	});

	it('infeliz: 500, 201 sem forma e falha de rede são falha genérica, nunca sucesso', async () => {
		expect(await enviarConvite(corpo, fetchFalso(() => json(500, { erro: 'interno' })).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await enviarConvite(corpo, fetchFalso(() => json(201, { oi: 1 })).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(await enviarConvite(corpo, fetchFalso(() => new Error('rede caiu')).fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('infeliz: sessão vencida (redirecionado para /entrar) vai ao login, não à falha', async () => {
		const redirecionada = new Response('{}', { status: 200 });
		Object.defineProperty(redirecionada, 'redirected', { value: true });
		Object.defineProperty(redirecionada, 'url', { value: 'https://local/entrar?aviso=sessao_expirada' });
		expect(await enviarConvite(corpo, fetchFalso(() => redirecionada).fetcher)).toEqual({ ok: false, motivo: 'sessao' });
	});

	it('infeliz: sem token CSRF nada é enviado (falha, sem POST)', async () => {
		const pedidos: string[] = [];
		const semToken = (async (url: string) => {
			pedidos.push(url);
			return new Response('{}', { status: 500 });
		}) as typeof fetch;
		expect(await enviarConvite(corpo, semToken)).toEqual({ ok: false, motivo: 'falha' });
		expect(pedidos).toEqual(['/entrar']);
	});
});

describe('hojeEmSaoPaulo (fuso do Django)', () => {
	it('caminho feliz: 02:30 UTC ainda é o dia anterior em São Paulo; 15:00 UTC é o mesmo dia', () => {
		expect(hojeEmSaoPaulo(new Date('2027-03-10T02:30:00Z'))).toBe('2027-03-09');
		expect(hojeEmSaoPaulo(new Date('2027-03-10T15:00:00Z'))).toBe('2027-03-10');
	});
});

describe('buscarOpcoes (GET /convites/opcoes)', () => {
	const opcoes = {
		cargos: [{ id: 2, nome: 'Técnico', base: 'tecnico' }],
		categorias: [{ id: 4, nome: 'Análises', arquivada: false }],
		lugares: [
			{ fazenda_id: null, sub_area_id: null, onde: 'Empresa inteira' },
			{ fazenda_id: 9, sub_area_id: null, onde: 'Fazenda A' },
			{ fazenda_id: 9, sub_area_id: 41, onde: 'Fazenda A › Sub B' }
		],
		combinacoes: [
			{ cargo_id: 2, fazenda_id: 9, sub_area_id: null, fim_limite: null, categorias: [4] },
			{ cargo_id: 2, fazenda_id: 9, sub_area_id: 41, fim_limite: '2999-01-01T00:00:00Z', categorias: [] }
		]
	};

	it('caminho feliz: lê cargos, categorias, lugares e combinações e manda empresa na URL', async () => {
		const { fetcher, pedidos } = fetchFalso(() => json(200, opcoes));
		expect(await buscarOpcoes(3, fetcher)).toEqual({ ok: true, opcoes });
		expect(pedidos.find((p) => p.url !== '/entrar')?.url).toBe('/convites/opcoes?empresa=3');
	});

	it('infeliz: lista vazia é válida (sem o que conceder); item fora da forma derruba tudo', async () => {
		const vazias = { cargos: [], categorias: [], lugares: [], combinacoes: [] };
		expect(await buscarOpcoes(3, fetchFalso(() => json(200, vazias)).fetcher)).toEqual({ ok: true, opcoes: vazias });
		const cargoRuim = { ...opcoes, cargos: [{ id: 'x', nome: 'A', base: 'a' }] };
		expect(await buscarOpcoes(3, fetchFalso(() => json(200, cargoRuim)).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		const semBase = { ...opcoes, cargos: [{ id: 2, nome: 'A' }] };
		expect(await buscarOpcoes(3, fetchFalso(() => json(200, semBase)).fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('infeliz: sub-área sem fazenda não vira empresa inteira: a lista inteira falha', async () => {
		const lugarRuim = { ...opcoes, lugares: [{ fazenda_id: null, sub_area_id: 41, onde: 'Sub B' }] };
		expect(await buscarOpcoes(3, fetchFalso(() => json(200, lugarRuim)).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		const combinacaoRuim = { ...opcoes, combinacoes: [{ ...opcoes.combinacoes[0], categorias: [999] }] };
		expect(await buscarOpcoes(3, fetchFalso(() => json(200, combinacaoRuim)).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		const semCombinacoes = { cargos: [], categorias: [], lugares: [] };
		expect(await buscarOpcoes(3, fetchFalso(() => json(200, semCombinacoes)).fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('infeliz: 403 é negado (com acesso, sem convidar), 404 é não encontrado, sessão vencida é sessão, rede caída é falha', async () => {
		expect(await buscarOpcoes(3, fetchFalso(() => new Response(null, { status: 403 })).fetcher)).toEqual({ ok: false, motivo: 'negado' });
		expect(await buscarOpcoes(3, fetchFalso(() => new Response(null, { status: 404 })).fetcher)).toEqual({ ok: false, motivo: 'nao_encontrado' });
		expect(await buscarOpcoes(3, fetchFalso(() => new Error('rede')).fetcher)).toEqual({ ok: false, motivo: 'falha' });
		const redirecionada = new Response('{}', { status: 200 });
		Object.defineProperty(redirecionada, 'redirected', { value: true });
		Object.defineProperty(redirecionada, 'url', { value: 'https://local/entrar?aviso=sessao_expirada' });
		expect(await buscarOpcoes(3, fetchFalso(() => redirecionada).fetcher)).toEqual({ ok: false, motivo: 'sessao' });
	});
});
