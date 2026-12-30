import { lerArea, lerCartorioId, lerIdPositivo, lerMotivo, LIMITES, temMarcacaoHtml, validarCns, validarTexto, validarUf } from './matricula';

// Validação e montagem do corpo das telas de cartório, matrícula, versão e vigência (spec 022, Fase 7).
// Primeiro erro na ordem dos campos, sem converter nada: ausente nunca vira zero, motivo em branco vira null.
// O servidor decide de novo; aqui só se evita envio inválido e se monta o corpo na forma do contrato.

export type Montagem = { ok: true; corpo: Record<string, unknown> } | { ok: false; mensagem: string };

export type EntradaCartorio = { nome: string; comarca: string; uf: string; cns: string };

// Cartório: nome, comarca, UF e CNS, nessa ordem. Corpo com campos aparados.
export function montarCorpoCartorio(entrada: EntradaCartorio): Montagem {
	const nome = validarTexto(entrada.nome, 'O nome', LIMITES.nomeCartorio);
	if (nome) return { ok: false, mensagem: nome };
	if (temMarcacaoHtml(entrada.nome)) {
		return { ok: false, mensagem: 'O nome não pode conter marcação HTML (tags).' };
	}
	const comarca = validarTexto(entrada.comarca, 'A comarca', LIMITES.comarca);
	if (comarca) return { ok: false, mensagem: comarca };
	const uf = validarUf(entrada.uf);
	if (uf) return { ok: false, mensagem: uf };
	const cns = validarCns(entrada.cns);
	if (cns) return { ok: false, mensagem: cns };
	return {
		ok: true,
		corpo: { nome: entrada.nome.trim(), comarca: entrada.comarca.trim(), uf: entrada.uf.trim(), cns: entrada.cns.trim() }
	};
}

export type EntradaVersao = { perimetro: string; area: string; titularidade: string; motivo: string };

type CamposVersao = { perimetro: string; area_ha: number; titularidade: string; motivo: string | null };

// Campos comuns de uma versão (matrícula nova e ajuste): perímetro, área, titularidade e motivo, na ordem do contrato.
function montarCamposVersao(entrada: EntradaVersao): { ok: true; campos: CamposVersao } | { ok: false; mensagem: string } {
	const perimetro = validarTexto(entrada.perimetro, 'O perímetro', LIMITES.perimetro);
	if (perimetro) return { ok: false, mensagem: perimetro };
	const area = lerArea(entrada.area);
	if (!area.ok) return area;
	const titularidade = validarTexto(entrada.titularidade, 'A titularidade', LIMITES.titularidade);
	if (titularidade) return { ok: false, mensagem: titularidade };
	const motivo = lerMotivo(entrada.motivo);
	if (!motivo.ok) return motivo;
	return {
		ok: true,
		campos: {
			perimetro: entrada.perimetro.trim(),
			area_ha: area.valor,
			titularidade: entrada.titularidade.trim(),
			motivo: motivo.valor
		}
	};
}

export type EntradaMatricula = {
	cartorio: string;
	numero: string;
	perimetro: string;
	area: string;
	titularidade: string;
	motivo: string;
};

// Matrícula nova: cartório (id), número, perímetro, área (ha), titularidade e motivo opcional.
export function montarCorpoMatricula(entrada: EntradaMatricula): Montagem {
	const cartorio = lerCartorioId(entrada.cartorio);
	if (!cartorio.ok) return cartorio;
	const numero = validarTexto(entrada.numero, 'O número da matrícula', LIMITES.numero);
	if (numero) return { ok: false, mensagem: numero };
	const versao = montarCamposVersao(entrada);
	if (!versao.ok) return versao;
	return {
		ok: true,
		corpo: {
			cartorio_id: cartorio.valor,
			numero: entrada.numero.trim(),
			...versao.campos
		}
	};
}

// Nova versão da matrícula (ajustar): sem número nem cartório, que já são da matrícula.
export function montarCorpoVersao(entrada: EntradaVersao): Montagem {
	const versao = montarCamposVersao(entrada);
	if (!versao.ok) return versao;
	return { ok: true, corpo: { ...versao.campos } };
}

export type EntradaVigencia = { versao: string; justificativa: string };

// Tornar vigente: versão (id positivo) e justificativa obrigatória.
export function montarCorpoVigencia(entrada: EntradaVigencia): Montagem {
	const versao = lerIdPositivo(entrada.versao);
	if (versao === null) return { ok: false, mensagem: 'Versão: informe o número da versão (ex.: 9).' };
	const justificativa = validarTexto(entrada.justificativa, 'A justificativa', LIMITES.justificativa);
	if (justificativa) return { ok: false, mensagem: justificativa };
	return { ok: true, corpo: { versao_id: versao, justificativa: entrada.justificativa.trim() } };
}
