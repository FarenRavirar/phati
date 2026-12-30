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

export type Resultado<T> = { ok: true; valor: T } | { ok: false; mensagem: string };

// Id vindo de URL (`?versao=`) ou de campo do formulário, ou null quando não está na forma.
export function lerIdPositivo(texto: string | null | undefined): number | null {
	const limpo = texto?.trim() ?? '';
	return INTEIRO_POSITIVO.test(limpo) ? Number(limpo) : null;
}

export function lerCartorioId(texto: string): Resultado<number> {
	const limpo = texto.trim();
	if (limpo === '') return { ok: false, mensagem: 'Informe o número do cartório cadastrado.' };
	const id = lerIdPositivo(limpo);
	return id === null ? { ok: false, mensagem: 'Cartório: informe o número (ex.: 12).' } : { ok: true, valor: id };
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
