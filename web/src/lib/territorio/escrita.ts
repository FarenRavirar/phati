import { buscarTokenCsrf, obterToken } from '../acesso/login';
import { sessaoVencida } from '../acesso/sessao';
import type { ResultadoEscopo } from '../escopo/escopo';
import { lerArvore, type NoArvore } from '../mapa/arvore';
import { temMarcacaoHtml } from './matricula';

// Escrita do cadastro de território (spec 022, Fase 7 T7.1): criar e renomear empresa, fazenda e sub-área.
// Contrato: crates/web/src/territorio_escrita.rs. Sucesso devolve `{ id }`; erro de domínio devolve `{ erro, mensagem }`;
// 404 é o mesmo para inexistente, outra empresa e sem ação (D063). Quem pode e o que é nome válido é do servidor.

// Id de URL: número positivo na forma. Dado externo (AGENTS.md §Código): só passa o que tem essa forma.
const ID_POSITIVO = /^[1-9][0-9]{0,18}$/;
// Pai da sub-área: cabe em Number sem perder precisão (até 15 dígitos).
const ID_PAI = /^[1-9][0-9]{0,14}$/;

export const TEXTOS_ESCRITA = {
	nomeVazio: 'Informe um nome.',
	nomeComMarcacao: 'O nome não pode conter marcação HTML (tags).',
	paiInvalido: 'Informe o número da sub-área pai ou deixe em branco.',
	naoEncontrado: 'Não encontrado.',
	indisponivel: 'Serviço indisponível. Tente novamente.',
	conexao: 'Falha de conexão. Tente novamente.',
	generico: 'Não foi possível salvar. Tente novamente.',
	carregarNome: 'Não foi possível carregar o nome atual.',
	sessaoVencida: 'Sua sessão venceu. Entre de novo.'
} as const;

export type ResultadoEscrita = { ok: true; id: number } | { ok: false; mensagem: string };

function campo(corpo: unknown, nome: string): unknown {
	if (typeof corpo !== 'object' || corpo === null || !(nome in corpo)) return undefined;
	return corpo[nome as keyof typeof corpo];
}

// Id de URL válido ou null. Sem id válido não há tela: o `load` devolve 404.
export function lerId(valor: string | undefined): string | null {
	return valor !== undefined && ID_POSITIVO.test(valor) ? valor : null;
}

// Nome com espaço nas pontas não conta. Mensagem ou null quando válido para enviar.
// Tag HTML é recusada; `<` e `>` soltos (ex.: "Área < 5 ha") passam como digitados.
export function validarNome(nome: string): string | null {
	const limpo = nome.trim();
	if (limpo === '') return TEXTOS_ESCRITA.nomeVazio;
	if (temMarcacaoHtml(limpo)) return TEXTOS_ESCRITA.nomeComMarcacao;
	return null;
}

// Pai em branco é "sem pai" (null, raiz da fazenda). Texto fora da forma é recusado aqui, sem chegar ao servidor.
export function lerPai(texto: string): { ok: true; valor: number | null } | { ok: false; mensagem: string } {
	const limpo = texto.trim();
	if (limpo === '') return { ok: true, valor: null };
	if (!ID_PAI.test(limpo)) return { ok: false, mensagem: TEXTOS_ESCRITA.paiInvalido };
	return { ok: true, valor: Number(limpo) };
}

// Mensagem do erro: 404 é "não encontrado" (mesmo texto do inexistente); 5xx é indisponível; senão, a mensagem do servidor.
export function mensagemDeErro(status: number, corpo: unknown): string {
	if (status === 404) return TEXTOS_ESCRITA.naoEncontrado;
	if (status >= 500) return TEXTOS_ESCRITA.indisponivel;
	const mensagem = campo(corpo, 'mensagem');
	return typeof mensagem === 'string' && mensagem !== '' ? mensagem : TEXTOS_ESCRITA.generico;
}

function ehIdPositivo(valor: unknown): valor is number {
	return typeof valor === 'number' && Number.isSafeInteger(valor) && valor > 0;
}

export type ResultadoCampos = { ok: true; ids: Record<string, number> } | { ok: false; mensagem: string };

// Envio com o token CSRF da sessão, lendo os campos de id pedidos na resposta (ex.: ['id', 'versao_id']).
// Resposta é unknown até validar; campo ausente ou fora da forma vira erro, nunca sucesso.
export async function enviarEscritaCampos(
	caminho: string,
	corpo: Record<string, unknown>,
	token: string,
	campos: readonly string[],
	fetcher: typeof fetch = fetch
): Promise<ResultadoCampos> {
	let resposta: Response;
	try {
		resposta = await fetcher(caminho, {
			method: 'POST',
			headers: {
				'x-csrf-token': token,
				Accept: 'application/json',
				'content-type': 'application/json'
			},
			body: JSON.stringify(corpo),
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, mensagem: TEXTOS_ESCRITA.conexao };
	}
	if (sessaoVencida(resposta)) return { ok: false, mensagem: TEXTOS_ESCRITA.sessaoVencida };
	const dados: unknown = await resposta.json().catch(() => null);
	if (!resposta.ok) return { ok: false, mensagem: mensagemDeErro(resposta.status, dados) };
	const ids: Record<string, number> = {};
	for (const nome of campos) {
		const valor = campo(dados, nome);
		if (!ehIdPositivo(valor)) return { ok: false, mensagem: TEXTOS_ESCRITA.generico };
		ids[nome] = valor;
	}
	return { ok: true, ids };
}

// Envio de um único `id` (empresa, fazenda, sub-área). Usa o mesmo molde de `enviarEscritaCampos`.
export async function enviarEscrita(
	caminho: string,
	corpo: Record<string, unknown>,
	token: string,
	fetcher: typeof fetch = fetch
): Promise<ResultadoEscrita> {
	const resultado = await enviarEscritaCampos(caminho, corpo, token, ['id'], fetcher);
	if (!resultado.ok) return resultado;
	const id = resultado.ids.id;
	return id === undefined ? { ok: false, mensagem: TEXTOS_ESCRITA.generico } : { ok: true, id };
}

// Empresa e fazenda atuais, lidas do escopo que o servidor já filtrou. Fora do escopo = null (nunca nome inventado).
export function acharEmpresaNoEscopo(resultado: ResultadoEscopo, id: number): string | null {
	if (!resultado.ok) return null;
	return resultado.empresas.find((empresa) => empresa.id === id)?.nome ?? null;
}

export function acharFazendaNoEscopo(
	resultado: ResultadoEscopo,
	id: number
): { nome: string; municipio: string | null } | null {
	if (!resultado.ok) return null;
	for (const empresa of resultado.empresas) {
		const fazenda = empresa.fazendas.find((item) => item.id === id);
		if (fazenda) return { nome: fazenda.nome, municipio: fazenda.municipio };
	}
	return null;
}

// Nome atual da sub-área, lido da árvore de /arvore (já filtrada pelo servidor). Ausente = null.
export function acharNomeNaArvore(nos: NoArvore[], id: number): string | null {
	for (const no of nos) {
		if (no.id === id) return no.nome;
		const achado = acharNomeNaArvore(no.filhos, id);
		if (achado !== null) return achado;
	}
	return null;
}

// Guarda do envio: sem token/nome carregado ou com envio em curso, não sai pedido (evita envio duplicado).
export function podeEnviar(estado: { pronto: boolean; enviando: boolean }): boolean {
	return estado.pronto && !estado.enviando;
}

// Árvore da fazenda (`/arvore`) para ler o nome atual da sub-área. Falha ou forma errada = null (sem nome inventado).
export async function buscarArvoreDaFazenda(
	empresa: string,
	fazenda: string,
	fetcher: typeof fetch = fetch
): Promise<NoArvore[] | null> {
	try {
		const resposta = await fetcher(`/empresa/${empresa}/fazenda/${fazenda}/arvore`, {
			headers: { Accept: 'application/json' },
			credentials: 'same-origin'
		});
		if (!resposta.ok) return null;
		return lerArvore(await resposta.json());
	} catch {
		return null;
	}
}

// Token da sessão, com uma tentativa. Sem token o envio fica desligado na tela.
export async function obterTokenEscrita(): Promise<{ ok: true; token: string } | { ok: false; mensagem: string }> {
	return obterToken(() => buscarTokenCsrf());
}
