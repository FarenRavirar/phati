import { sessaoVencida } from '../acesso/sessao';

// Cartório, matrícula e vigência (spec 022, Fase 7): a tela recusa o que o servidor recusaria, sem converter.
// Contrato: crates/web/src/territorio_escrita.rs e crates/banco/src/matricula.rs (`texto`, `uf_valida`, `cns_valido`,
// `validar_versao`). O servidor decide de novo; aqui só se evita envio inválido. Ausente não vira zero.

// Limites copiados do servidor (caracteres, depois de aparar). Nome de cartório e de território: 200 (LIMITE_NOME).
export const LIMITES = {
	nomeCartorio: 200,
	comarca: 200,
	numero: 50,
	perimetro: 5000,
	titularidade: 200,
	motivo: 500,
	justificativa: 500
} as const;

// Área em hectares: 'área (ha)' >= 0 e < 1e10 (numeric(14,4)). Vírgula ou ponto decimal; sinal, letra e vazio não passam.
const AREA_NA_FORMA = /^[0-9]+([.,][0-9]+)?$/;
// Id de cartório ou de versão: inteiro positivo que cabe em Number sem perder precisão.
const INTEIRO_POSITIVO = /^[1-9][0-9]{0,14}$/;
const UF = /^[A-Z]{2}$/;
const CNS = /^[0-9]{6}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export type Resultado<T> = { ok: true; valor: T } | { ok: false; mensagem: string };

// Id vindo de URL (`?versao=`) ou de campo do formulário, ou null quando não está na forma.
export function lerIdPositivo(texto: string | null | undefined): number | null {
	const limpo = texto?.trim() ?? '';
	return INTEIRO_POSITIVO.test(limpo) ? Number(limpo) : null;
}

// Data UTC do servidor (`YYYY-MM-DDTHH:MM:SSZ`) no formato da tela, sem converter de fuso. Fora da forma = null.
export function formatarUtc(iso: string): string | null {
	if (!ISO_UTC.test(iso)) return null;
	const [data, hora] = iso.slice(0, -1).split('T');
	const [ano, mes, dia] = data.split('-');
	return `${dia}/${mes}/${ano} ${hora.slice(0, 5)} UTC`;
}

// Marcação HTML (tag) é recusada; `<` e `>` soltos (ex.: "Área < 5 ha") são legítimos e ficam como digitados.
const TAG_HTML = /<(?:\/?[A-Za-z!?][^>]*|\/?)>/;

export function temMarcacaoHtml(texto: string): boolean {
	return TAG_HTML.test(texto);
}

export function lerCartorioId(texto: string): Resultado<number> {
	const limpo = texto.trim();
	if (limpo === '') return { ok: false, mensagem: 'Selecione o cartório.' };
	const id = lerIdPositivo(limpo);
	return id === null ? { ok: false, mensagem: 'Cartório: selecione um cartório da lista.' } : { ok: true, valor: id };
}

// Área em hectares. Vazio, negativo, NaN, notação científica e valor >= 1e10 são recusados; nunca vira 0.
export function lerArea(texto: string): Resultado<number> {
	const limpo = texto.trim();
	if (limpo === '') return { ok: false, mensagem: 'Informe a área em hectares.' };
	if (!AREA_NA_FORMA.test(limpo)) return { ok: false, mensagem: 'Área: use só números, com vírgula ou ponto decimal.' };
	const valor = Number(limpo.replace(',', '.'));
	if (!Number.isFinite(valor) || valor >= 1e10) return { ok: false, mensagem: 'Área: valor fora do limite.' };
	return { ok: true, valor };
}

// Texto obrigatório: aparado, sem NUL, entre 1 e `maximo` caracteres (code points, como `chars().count()` do servidor).
export function validarTexto(valor: string, rotulo: string, maximo: number): string | null {
	const limpo = valor.trim();
	if (limpo === '') return `Informe ${rotulo.toLowerCase()}.`;
	if (limpo.includes('\u0000')) return `${rotulo}: caractere inválido.`;
	if (Array.from(limpo).length > maximo) return `${rotulo}: passa de ${maximo} caracteres.`;
	return null;
}

// Motivo é opcional: em branco vira null (ausente), nunca texto vazio.
export function lerMotivo(valor: string): Resultado<string | null> {
	const limpo = valor.trim();
	if (limpo === '') return { ok: true, valor: null };
	const erro = validarTexto(limpo, 'Motivo', LIMITES.motivo);
	return erro === null ? { ok: true, valor: limpo } : { ok: false, mensagem: erro };
}

export function validarUf(valor: string): string | null {
	return UF.test(valor.trim()) ? null : 'UF: informe duas letras maiúsculas (ex.: MG).';
}

export function validarCns(valor: string): string | null {
	return CNS.test(valor.trim()) ? null : 'CNS: informe os seis dígitos.';
}

export type Cartorio = { id: number; nome: string; cns: string };

// Lista de cartórios da empresa vinda do servidor (`GET /empresa/{id}/cartorios`): valida a forma, sem presumir item.
export function lerCartorios(corpo: unknown): Cartorio[] | null {
	if (typeof corpo !== 'object' || corpo === null || !('cartorios' in corpo)) return null;
	const bruto = (corpo as { cartorios: unknown }).cartorios;
	if (!Array.isArray(bruto)) return null;
	const lista: Cartorio[] = [];
	for (const item of bruto) {
		if (typeof item !== 'object' || item === null) return null;
		const { id, nome, cns } = item as Record<string, unknown>;
		if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
		if (typeof nome !== 'string' || typeof cns !== 'string') return null;
		lista.push({ id, nome, cns });
	}
	return lista;
}

// Cartórios da empresa para a escolha no lançamento. Falha, sessão vencida ou forma errada viram null (nunca lista inventada).
export async function buscarCartorios(empresa: string, fetcher: typeof fetch = fetch): Promise<Cartorio[] | null> {
	try {
		const resposta = await fetcher(`/empresa/${empresa}/cartorios`, {
			headers: { Accept: 'application/json' },
			credentials: 'same-origin'
		});
		if (!resposta.ok) return null;
		return lerCartorios(await resposta.json());
	} catch {
		return null;
	}
}

// Permissão de aprovação da matrícula (`GET /matricula/{id}/pode-aprovar`, `{"pode_aprovar": bool}`): o front não tem
// papel fixo. Negado é só resposta válida com `pode_aprovar` false ou 404 (inexistente/fora do escopo, D063); falha de
// rede, 5xx, sessão vencida ou corpo fora da forma viram erro, nunca "sem permissão".
export type ResultadoPodeAprovar =
	| { ok: true; pode: boolean }
	| { ok: false; motivo: 'sessao' | 'falha' };

export async function buscarPodeAprovar(
	matricula: string,
	fetcher: typeof fetch = fetch
): Promise<ResultadoPodeAprovar> {
	let resposta: Response;
	try {
		resposta = await fetcher(`/matricula/${matricula}/pode-aprovar`, {
			headers: { Accept: 'application/json' },
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (resposta.status === 404) return { ok: true, pode: false };
	if (!resposta.ok) return { ok: false, motivo: 'falha' };
	const corpo: unknown = await resposta.json().catch(() => null);
	if (typeof corpo !== 'object' || corpo === null || !('pode_aprovar' in corpo)) {
		return { ok: false, motivo: 'falha' };
	}
	const pode = (corpo as { pode_aprovar: unknown }).pode_aprovar;
	if (typeof pode !== 'boolean') return { ok: false, motivo: 'falha' };
	return { ok: true, pode };
}

export type EstadoCarregarAcesso = {
	erro: string;
	motivoFalha: '' | 'sessao' | 'falha';
	podeAprovar: boolean | null;
	token: string;
};

// Recarga da tela de tornar vigente: limpa erro, motivo e veredito antigos antes de reler token e permissão em paralelo.
// Assim o erro anterior não fica na tela durante a nova tentativa nem sobrevive a uma recarga bem-sucedida.
export async function carregarAcesso(
	estado: EstadoCarregarAcesso,
	lerToken: () => Promise<{ ok: true; token: string } | { ok: false; mensagem: string }>,
	buscarPode: () => Promise<ResultadoPodeAprovar>
): Promise<void> {
	estado.erro = '';
	estado.motivoFalha = '';
	estado.podeAprovar = null;
	const [tokenLido, resultado] = await Promise.all([lerToken(), buscarPode()]);
	if (tokenLido.ok) estado.token = tokenLido.token;
	else estado.erro = tokenLido.mensagem;
	if (resultado.ok) estado.podeAprovar = resultado.pode;
	else estado.motivoFalha = resultado.motivo;
}
