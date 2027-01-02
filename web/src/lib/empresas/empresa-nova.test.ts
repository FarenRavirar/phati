import { describe, expect, it, vi } from 'vitest';
import { aberturaDaSondagem, enviarEmpresa, mensagemDeErroDaEmpresa, podeCriarEmpresa, TEXTOS, type DadosEmpresa, type ResultadoEmpresa } from './empresa-nova';

const DADOS: DadosEmpresa = {
	nome: 'Empresa Sintetica',
	nome_administrador: 'Admin Sintetico',
	email_administrador: 'admin@exemplo.test',
	cpf_administrador: '529.982.247-25'
};

type Chamada = { url: string; init?: RequestInit };

// Fetch falso: GET /entrar entrega o token; POST /empresas segue o roteiro (uma função por teste).
function fetchFalso(resposta: () => Response | Promise<Response>, tokenFalha = false) {
	const chamadas: Chamada[] = [];
	const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
		const caminho = String(url);
		chamadas.push({ url: caminho, init });
		if (caminho === '/entrar') {
			if (tokenFalha) throw new TypeError('rede');
			return new Response(JSON.stringify({ csrf_token: 'token-sintetico' }), { status: 200 });
		}
		return resposta();
	}) as typeof fetch;
	return { fetcher, chamadas };
}

const json = (status: number, corpo: unknown) =>
	new Response(JSON.stringify(corpo), { status, headers: { 'Content-Type': 'application/json' } });

// Redirect para o login: o fetch segue o 302 e entrega a URL final de /entrar.
const sessaoVencida = () =>
	({ status: 200, ok: true, redirected: true, url: 'https://local/entrar?aviso=sessao_expirada', json: async () => ({}) }) as unknown as Response;

describe('enviarEmpresa (POST /empresas)', () => {
	it('caminho feliz: 201 devolve id, nome e administrador; corpo JSON e CSRF no cabeçalho', async () => {
		const { fetcher, chamadas } = fetchFalso(() => json(201, { id: 7, nome: 'Empresa Sintetica', administrador_id: 9 }));
		const resultado = await enviarEmpresa(DADOS, fetcher);
		expect(resultado).toEqual({ ok: true, empresa: { id: 7, nome: 'Empresa Sintetica', administrador_id: 9 } });
		const post = chamadas.find((c) => c.url === '/empresas');
		expect(post?.init?.method).toBe('POST');
		expect(new Headers(post?.init?.headers).get('x-csrf-token')).toBe('token-sintetico');
		expect(JSON.parse(String(post?.init?.body))).toEqual(DADOS);
	});

	it('sondagem com corpo {}: 404 é nao_encontrado (quem não é da plataforma não vê o formulário)', async () => {
		const { fetcher } = fetchFalso(() => new Response(null, { status: 404 }));
		expect(await enviarEmpresa({}, fetcher)).toEqual({ ok: false, motivo: 'nao_encontrado' });
	});

	it('sondagem com corpo {}: 400 entrada_invalida é código, não falha (tem autoridade)', async () => {
		const { fetcher } = fetchFalso(() => json(400, { erro: 'entrada_invalida' }));
		expect(await enviarEmpresa({}, fetcher)).toEqual({ ok: false, motivo: 'codigo', codigo: 'entrada_invalida' });
	});

	it('cada código de erro da API chega como código', async () => {
		for (const codigo of ['nome_invalido', 'nome_com_marcacao', 'email_invalido', 'cpf_invalido', 'cpf_duplicado', 'nome_duplicado']) {
			const { fetcher } = fetchFalso(() => json(400, { erro: codigo }));
			expect(await enviarEmpresa(DADOS, fetcher)).toEqual({ ok: false, motivo: 'codigo', codigo });
		}
	});

	it('sessão vencida leva ao login (motivo sessao)', async () => {
		const { fetcher } = fetchFalso(sessaoVencida);
		expect(await enviarEmpresa(DADOS, fetcher)).toEqual({ ok: false, motivo: 'sessao' });
	});

	it('falha de rede no envio vira falha', async () => {
		const { fetcher } = fetchFalso(() => {
			throw new TypeError('rede');
		});
		expect(await enviarEmpresa(DADOS, fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('falha ao pegar o token CSRF vira falha e não envia o POST', async () => {
		const { fetcher, chamadas } = fetchFalso(() => json(201, {}), true);
		expect(await enviarEmpresa(DADOS, fetcher)).toEqual({ ok: false, motivo: 'falha' });
		expect(chamadas.some((c) => c.url === '/empresas')).toBe(false);
	});

	it('erro 500 sem código vira falha', async () => {
		const { fetcher } = fetchFalso(() => new Response('erro', { status: 500 }));
		expect(await enviarEmpresa(DADOS, fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('201 com corpo fora do contrato vira falha (nunca tela com dado parcial)', async () => {
		const { fetcher } = fetchFalso(() => json(201, { id: 0, nome: 'X', administrador_id: 9 }));
		expect(await enviarEmpresa(DADOS, fetcher)).toEqual({ ok: false, motivo: 'falha' });
	});

	it('nome com <script> segue literal no corpo enviado (a tela o mostra como texto)', async () => {
		const malicioso = { ...DADOS, nome: '<script>alert(1)</script>' };
		const { fetcher, chamadas } = fetchFalso(() => json(201, { id: 1, nome: '<script>alert(1)</script>', administrador_id: 2 }));
		const resultado = await enviarEmpresa(malicioso, fetcher);
		expect(resultado.ok && resultado.empresa.nome).toBe('<script>alert(1)</script>');
		expect(JSON.parse(String(chamadas.find((c) => c.url === '/empresas')?.init?.body)).nome).toBe('<script>alert(1)</script>');
	});
});

describe('aberturaDaSondagem (estado inicial da tela)', () => {
	it('caminho feliz: entrada_invalida na sondagem (com autoridade) abre o formulário', () => {
		expect(aberturaDaSondagem({ ok: false, motivo: 'codigo', codigo: 'entrada_invalida' })).toBe('formulario');
	});

	it('404 na sondagem (sem autoridade) abre a tela de não encontrado, sem formulário', () => {
		expect(aberturaDaSondagem({ ok: false, motivo: 'nao_encontrado' })).toBe('sem_acesso');
	});

	it('sessão vencida na sondagem manda para o login', () => {
		expect(aberturaDaSondagem({ ok: false, motivo: 'sessao' })).toBe('login');
	});

	it('caminho infeliz: falha de rede ou token, e código que não é entrada_invalida, caem em falha', () => {
		expect(aberturaDaSondagem({ ok: false, motivo: 'falha' })).toBe('falha');
		expect(aberturaDaSondagem({ ok: false, motivo: 'codigo', codigo: 'cpf_invalido' })).toBe('falha');
	});

	it('caminho infeliz: um 201 na sondagem nunca abre o formulário (não é resposta esperada para {})', () => {
		const criada: ResultadoEmpresa = { ok: true, empresa: { id: 1, nome: 'X', administrador_id: 2 } };
		expect(aberturaDaSondagem(criada)).toBe('falha');
	});
});

describe('mensagemDeErroDaEmpresa (textos do Django)', () => {
	it('caminho feliz: cada código tem o texto do Django', () => {
		expect(mensagemDeErroDaEmpresa('nome_invalido')).toBe('Informe um nome de 1 a 200 caracteres.');
		expect(mensagemDeErroDaEmpresa('nome_com_marcacao')).toBe('O nome não pode conter marcação HTML. Remova as tags.');
		expect(mensagemDeErroDaEmpresa('email_invalido')).toBe('Informe um e-mail válido.');
		expect(mensagemDeErroDaEmpresa('cpf_invalido')).toBe('CPF inválido.');
		expect(mensagemDeErroDaEmpresa('cpf_duplicado')).toBe('CPF já cadastrado.');
		expect(mensagemDeErroDaEmpresa('nome_duplicado')).toBe('Já existe item com esse nome neste lugar.');
	});

	it('caminho infeliz: código desconhecido cai no aviso genérico, nunca no código cru', () => {
		expect(mensagemDeErroDaEmpresa('codigo_novo')).toBe(TEXTOS.falhaGenerica);
		expect(mensagemDeErroDaEmpresa('codigo_novo')).not.toContain('codigo_novo');
	});
});

describe('podeCriarEmpresa (permissão vinda do servidor)', () => {
	const fetchCom = (r: Response | Error) =>
		vi.fn(async () => {
			if (r instanceof Error) throw r;
			return r;
		}) as unknown as typeof fetch;
	const json = (status: number, corpo: unknown) =>
		new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } });

	it('caminho feliz: pode_criar true mostra o link', async () => {
		expect(await podeCriarEmpresa(fetchCom(json(200, { pode_criar: true })))).toBe(true);
	});

	it('infeliz: pode_criar false, 403, falha de rede e corpo fora da forma não mostram o link', async () => {
		expect(await podeCriarEmpresa(fetchCom(json(200, { pode_criar: false })))).toBe(false);
		expect(await podeCriarEmpresa(fetchCom(json(403, {})))).toBe(false);
		expect(await podeCriarEmpresa(fetchCom(new TypeError('offline')))).toBe(false);
		expect(await podeCriarEmpresa(fetchCom(json(200, { pode_criar: 'sim' })))).toBe(false);
		expect(await podeCriarEmpresa(fetchCom(json(200, null)))).toBe(false);
	});
});
