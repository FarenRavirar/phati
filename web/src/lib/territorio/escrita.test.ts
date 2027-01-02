import { describe, expect, it, vi } from 'vitest';
import {
	acharEmpresaNoEscopo,
	acharFazendaNoEscopo,
	acharNomeNaArvore,
	buscarArvoreDaFazenda,
	enviarEscrita,
	enviarEscritaCampos,
	lerId,
	lerPai,
	mensagemDeErro,
	podeEnviar,
	TEXTOS_ESCRITA,
	validarNome
} from './escrita';

const escopo = {
	ok: true as const,
	empresas: [
		{
			id: 10,
			nome: 'Empresa <b>x</b>',
			menu: { pessoas: false, cargos: false, categorias: false, nova_fazenda: false, editar_empresa: false, novo_cartorio: false, arquivar: false },
			fazendas: [{ id: 20, nome: 'Fazenda A', municipio: null, menu: { renomear_fazenda: false, nova_sub_area: false, lancar_matricula: false, tornar_revisao_vigente: false, camadas_pendentes: false, arquivar: false } }]
		},
		{
			id: 11,
			nome: 'Outra',
			menu: { pessoas: false, cargos: false, categorias: false, nova_fazenda: false, editar_empresa: false, novo_cartorio: false, arquivar: false },
			fazendas: []
		}
	]
};

const arvore = [
	{ id: 1, nome: 'Nível 1', nivel: 1, filhos: [{ id: 2, nome: 'Filha', nivel: 2, filhos: [{ id: 3, nome: 'Neta', nivel: 3, filhos: [] }] }] }
];

function respostaJson(status: number, corpo: unknown): Response {
	return new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });
}

describe('ids de URL', () => {
	it('aceita número positivo na forma', () => {
		expect(lerId('10')).toBe('10');
	});

	it('recusa zero, negativo, letra, caminho e vazio (caminho infeliz)', () => {
		for (const valor of ['0', '-1', 'abc', '1/../x', '', undefined, '99999999999999999999']) {
			expect(lerId(valor)).toBeNull();
		}
	});
});

describe('validação de nome e de pai', () => {
	it('nome só com espaço é vazio', () => {
		expect(validarNome('   ')).toBe(TEXTOS_ESCRITA.nomeVazio);
		expect(validarNome(' Sede ')).toBeNull();
	});

	it('tag HTML é recusada com erro claro; menor e maior legítimos passam como digitados', () => {
		expect(validarNome('Área < 5 ha')).toBeNull();
		expect(validarNome('Lote > 2')).toBeNull();
		expect(validarNome('<script>alert(1)</script>')).toBe(TEXTOS_ESCRITA.nomeComMarcacao);
		expect(validarNome('Fazenda <b>Boa</b>')).toBe(TEXTOS_ESCRITA.nomeComMarcacao);
		expect(validarNome('<>')).toBe(TEXTOS_ESCRITA.nomeComMarcacao);
	});

	it('pai em branco é sem pai; pai na forma vira número; texto hostil é recusado', () => {
		expect(lerPai('  ')).toEqual({ ok: true, valor: null });
		expect(lerPai('42')).toEqual({ ok: true, valor: 42 });
		expect(lerPai('4x2')).toEqual({ ok: false, mensagem: TEXTOS_ESCRITA.paiInvalido });
		expect(lerPai('0')).toEqual({ ok: false, mensagem: TEXTOS_ESCRITA.paiInvalido });
	});
});

describe('leitura do escopo e da árvore (ausente não vira nome inventado)', () => {
	it('acha empresa e fazenda pelo id; fora do escopo é null', () => {
		expect(acharEmpresaNoEscopo(escopo, 10)).toBe('Empresa <b>x</b>');
		expect(acharFazendaNoEscopo(escopo, 20)).toEqual({ nome: 'Fazenda A', municipio: null });
		expect(acharEmpresaNoEscopo(escopo, 99)).toBeNull();
		expect(acharFazendaNoEscopo({ ok: false, motivo: 'falha' }, 20)).toBeNull();
	});

	it('acha sub-área em qualquer nível da árvore e null quando não existe', () => {
		expect(acharNomeNaArvore(arvore, 3)).toBe('Neta');
		expect(acharNomeNaArvore(arvore, 77)).toBeNull();
	});

	it('árvore fora da forma ou falha de rede vira null', async () => {
		const ruim = vi.fn<typeof fetch>(async () => respostaJson(200, { nada: true }));
		expect(await buscarArvoreDaFazenda('10', '20', ruim as unknown as typeof fetch)).toBeNull();
		const caida = vi.fn<typeof fetch>(async () => {
			throw new TypeError('rede');
		});
		expect(await buscarArvoreDaFazenda('10', '20', caida as unknown as typeof fetch)).toBeNull();
		const ok = vi.fn<typeof fetch>(async () => respostaJson(200, { arvore }));
		expect(await buscarArvoreDaFazenda('10', '20', ok as unknown as typeof fetch)).toEqual(arvore);
		expect(ok.mock.calls[0]?.[0]).toBe('/empresa/10/fazenda/20/arvore');
	});
});

describe('guarda de envio', () => {
	it('só envia com token/nome prontos e sem envio em curso', () => {
		expect(podeEnviar({ pronto: true, enviando: false })).toBe(true);
		expect(podeEnviar({ pronto: false, enviando: false })).toBe(false);
		expect(podeEnviar({ pronto: true, enviando: true })).toBe(false);
	});
});

describe('mensagem de erro', () => {
	it('404 é o mesmo texto do inexistente; 5xx é indisponível; mensagem do servidor passa', () => {
		expect(mensagemDeErro(404, 'nao encontrado')).toBe(TEXTOS_ESCRITA.naoEncontrado);
		expect(mensagemDeErro(500, { erro: 'interno', mensagem: 'x' })).toBe(TEXTOS_ESCRITA.indisponivel);
		expect(mensagemDeErro(409, { erro: 'ja_vigente', mensagem: 'já há revisão vigente' })).toBe('já há revisão vigente');
		expect(mensagemDeErro(400, null)).toBe(TEXTOS_ESCRITA.generico);
	});
});

describe('enviarEscrita', () => {
	const token = 'tok';

	it('feliz: envia JSON com token e devolve o id da resposta 201', async () => {
		const fetcher = vi.fn<typeof fetch>(async () => respostaJson(201, { id: 55 }));
		const resultado = await enviarEscrita('/empresa/10/fazendas', { nome: 'Nova' }, token, fetcher as unknown as typeof fetch);
		expect(resultado).toEqual({ ok: true, id: 55 });
		const init = fetcher.mock.calls[0]?.[1] as RequestInit;
		expect(init.method).toBe('POST');
		expect((init.headers as Record<string, string>)['x-csrf-token']).toBe('tok');
		expect(init.body).toBe(JSON.stringify({ nome: 'Nova' }));
	});

	it('infeliz: 400 de domínio mostra a mensagem do servidor', async () => {
		const fetcher = vi.fn<typeof fetch>(async () => respostaJson(400, { erro: 'nome_duplicado', mensagem: 'nome já existe' }));
		expect(await enviarEscrita('/x', {}, token, fetcher as unknown as typeof fetch)).toEqual({ ok: false, mensagem: 'nome já existe' });
	});

	it('infeliz: 404 não revela se o id existe; CSRF (HTML 403) vira texto genérico', async () => {
		const nao = vi.fn<typeof fetch>(async () => new Response('nao encontrado', { status: 404 }));
		expect(await enviarEscrita('/x', {}, token, nao as unknown as typeof fetch)).toEqual({
			ok: false,
			mensagem: TEXTOS_ESCRITA.naoEncontrado
		});
		const csrf = vi.fn<typeof fetch>(async () => new Response('<html>Formulário vencido</html>', { status: 403 }));
		expect(await enviarEscrita('/x', {}, token, csrf as unknown as typeof fetch)).toEqual({
			ok: false,
			mensagem: TEXTOS_ESCRITA.generico
		});
	});

	it('infeliz: falha de rede e resposta 200 sem id válido não viram sucesso', async () => {
		const caida = vi.fn<typeof fetch>(async () => {
			throw new TypeError('rede');
		});
		expect(await enviarEscrita('/x', {}, token, caida as unknown as typeof fetch)).toEqual({
			ok: false,
			mensagem: TEXTOS_ESCRITA.conexao
		});
		const semId = vi.fn<typeof fetch>(async () => respostaJson(200, { id: 0 }));
		expect(await enviarEscrita('/x', {}, token, semId as unknown as typeof fetch)).toEqual({
			ok: false,
			mensagem: TEXTOS_ESCRITA.generico
		});
	});
});

describe("enviarEscritaCampos (matrícula: id e versao_id)", () => {
	const token = "tok";

	it("feliz: lê todos os campos pedidos da resposta 201", async () => {
		const fetcher = vi.fn<typeof fetch>(async () => respostaJson(201, { id: 7, versao_id: 9 }));
		const resultado = await enviarEscritaCampos("/fazenda/3/matriculas", { numero: "1" }, token, ["id", "versao_id"], fetcher as unknown as typeof fetch);
		expect(resultado).toEqual({ ok: true, ids: { id: 7, versao_id: 9 } });
	});

	it("infeliz: resposta sem um dos campos pedidos vira erro genérico, não sucesso", async () => {
		const fetcher = vi.fn<typeof fetch>(async () => respostaJson(201, { id: 7 }));
		expect(await enviarEscritaCampos("/x", {}, token, ["id", "versao_id"], fetcher as unknown as typeof fetch)).toEqual({
			ok: false,
			mensagem: TEXTOS_ESCRITA.generico
		});
	});

	it("infeliz: campo com zero, negativo, texto ou decimal é recusado", async () => {
		for (const valor of [0, -3, "7", 1.5]) {
			const fetcher = vi.fn<typeof fetch>(async () => respostaJson(200, { versao_id: valor }));
			expect(await enviarEscritaCampos("/x", {}, token, ["versao_id"], fetcher as unknown as typeof fetch)).toEqual({
				ok: false,
				mensagem: TEXTOS_ESCRITA.generico
			});
		}
	});

	it("infeliz: 409 mostra a mensagem do servidor; 404 mostra o texto do inexistente; rede cai", async () => {
		const conflito = vi.fn<typeof fetch>(async () => respostaJson(409, { erro: "ja_vigente", mensagem: "já vigente" }));
		expect(await enviarEscritaCampos("/x", {}, token, ["id"], conflito as unknown as typeof fetch)).toEqual({ ok: false, mensagem: "já vigente" });
		const nao = vi.fn<typeof fetch>(async () => new Response("nao encontrado", { status: 404 }));
		expect(await enviarEscritaCampos("/x", {}, token, ["id"], nao as unknown as typeof fetch)).toEqual({ ok: false, mensagem: TEXTOS_ESCRITA.naoEncontrado });
		const caida = vi.fn<typeof fetch>(async () => {
			throw new TypeError("rede");
		});
		expect(await enviarEscritaCampos("/x", {}, token, ["id"], caida as unknown as typeof fetch)).toEqual({ ok: false, mensagem: TEXTOS_ESCRITA.conexao });
	});
});

describe("sessão vencida no envio", () => {
	// O fetch segue o 302 para /entrar e entrega 200 com HTML: a checagem é pela URL final (sessaoVencida).
	const vencida = () =>
		({
			ok: true,
			status: 200,
			redirected: true,
			url: "https://local.invalido/entrar?aviso=sessao_expirada&proximo=%2F",
			json: async () => {
				throw new SyntaxError("html");
			}
		}) as unknown as Response;

	it("infeliz: resposta de sessão vencida mostra o aviso de login, não sucesso", async () => {
		const fetcher = vi.fn<typeof fetch>(async () => vencida());
		expect(await enviarEscrita("/empresa/10/fazendas", {}, "tok", fetcher as unknown as typeof fetch)).toEqual({
			ok: false,
			mensagem: "Sua sessão venceu. Entre de novo."
		});
		expect(await enviarEscritaCampos("/x", {}, "tok", ["id"], fetcher as unknown as typeof fetch)).toEqual({
			ok: false,
			mensagem: "Sua sessão venceu. Entre de novo."
		});
	});

	it("feliz: redirecionamento que não vai ao login segue o fluxo normal", async () => {
		const noMesmoSistema = {
			ok: true,
			status: 201,
			redirected: true,
			url: "https://local.invalido/empresa/10",
			json: async () => ({ id: 3 })
		} as unknown as Response;
		const fetcher = vi.fn<typeof fetch>(async () => noMesmoSistema);
		expect(await enviarEscrita("/x", {}, "tok", fetcher as unknown as typeof fetch)).toEqual({ ok: true, id: 3 });
	});
});
