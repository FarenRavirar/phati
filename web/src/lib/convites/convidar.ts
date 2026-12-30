import { buscarTokenCsrf, obterToken } from '../acesso/login';
import { sessaoVencida } from '../acesso/sessao';
import type { Categoria } from '../cargos/cargos';
import { ehId, ehObjeto, lerLista } from '../validacao';

// Textos iguais aos do Django (pessoas_paginas.py: SEM_ALCANCE, TAMANHO_DO_EMAIL, _ler_convite, _ler_periodo, _campos_do_convite).
export const TEXTOS = {
	titulo: 'Convidar pessoa',
	carregando: 'Carregando o formulário de convite.',
	falhaCarregar: 'Não foi possível carregar o formulário de convite. Tente de novo.',
	negado: 'Você não tem permissão para convidar pessoas nesta empresa.',
	escolhaVazia: 'Escolha uma opção',
	ajudaOnde: 'O cargo vale só neste lugar e nas áreas abaixo dele.',
	ajudaCategorias: 'Só vale para Técnico e Usuário. Sem marcar, a pessoa não vê nenhuma categoria.',
	ajudaCategoriaDesabilitada: 'Uma categoria fica desabilitada quando ela não pode ser concedida junto com as já marcadas.',
	avisoCategorias: 'A mudança de cargo ou lugar removeu categorias que não podem ser concedidas nessa combinação.',
	ajudaInicio: 'Em branco, começa agora.',
	ajudaFim: 'Em branco, sem prazo. O acesso vale até o fim deste dia.',
	ajudaFimComLimite: 'Seu acesso tem prazo: informe o último dia do convite dentro dele.',
	enviar: 'Enviar convite',
	enviando: 'Enviando o convite.',
	cancelar: 'Cancelar',
	voltar: 'Voltar para Pessoas',
	enviadoPendente: 'Convite enviado.',
	enviadoNovo: 'Convite enviado. A pessoa recebe por e-mail o link para criar a senha.',
	falhaEnviar: 'Não foi possível enviar o convite. Tente de novo.',
	semAlcance: 'Você não pode conceder este cargo neste lugar.',
	sessaoExpirada: 'Sua sessão expirou.',
	recusaCsrf: 'Sua sessão de envio expirou. Tente de novo.',
	nomeInvalido: 'Informe um nome de 1 a 200 caracteres.',
	emailInvalido: 'Informe um e-mail válido.',
	emailLongo: 'Informe um e-mail de até 254 caracteres.',
	cpfVazio: 'Informe o CPF.',
	cpfInvalido: 'CPF inválido.',
	convitesDemais: 'Convites demais na última hora.',
	cargoInvalido: 'Escolha um cargo da lista.',
	escopoInvalido: 'Escolha onde o acesso vale.',
	dataInvalida: 'Use uma data válida.',
	periodoInvalido: 'O fim precisa ser depois do início.',
	fimObrigatorio: 'Informe o último dia do acesso: seu acesso tem prazo.',
	fimAcimaDoLimite: 'O acesso não pode passar do prazo de quem convida.'
} as const;

// Limites do Django e do servidor: nome 200 e e-mail 254 (TAMANHO_DO_EMAIL).
export const LIMITE_NOME = 200;
export const LIMITE_EMAIL = 254;

export type CampoConvite = 'nome' | 'email' | 'cpf' | 'cargo' | 'escopo' | 'inicio' | 'fim';
export type ErrosConvite = Partial<Record<CampoConvite, string>>;

// Valores do formulário como o usuário digitou (strings). `escopo` é 'empresa', 'fazenda-<id>' ou 'sub-<fazenda>-<sub-área>' (valorDoLugar).
export type Formulario = {
	nome: string;
	email: string;
	cpf: string;
	cargo: string;
	escopo: string;
	categorias: number[];
	inicio: string;
	fim: string;
};

// Corpo de POST /convites (crates/web/src/convidar.rs, `deny_unknown_fields`): só estes campos.
export type CorpoConvite = {
	nome: string;
	email: string;
	cpf: string;
	cargo_id: number;
	empresa_id: number;
	fazenda_id: number | null;
	sub_area_id: number | null;
	inicio?: string;
	fim?: string;
	categorias: number[];
};

// `GET /convites/opcoes` (crates/web/src/convite_opcoes.rs): só o que a pessoa pode conceder, já decidido pelo banco.
export type OpcaoCargo = { id: number; nome: string; base: string };
export type Lugar = { fazenda_id: number | null; sub_area_id: number | null; onde: string };
// Uma concessão de quem convida: o que ela permite pedir para o cargo/lugar. `fim_limite` nulo aceita convite aberto;
// com valor, o fim do convite tem de caber nele.
export type Combinacao = {
	cargo_id: number;
	fazenda_id: number | null;
	sub_area_id: number | null;
	fim_limite: string | null;
	categorias: number[];
};
export type Opcoes = { cargos: OpcaoCargo[]; categorias: Categoria[]; lugares: Lugar[]; combinacoes: Combinacao[] };
export type ResultadoOpcoes = { ok: true; opcoes: Opcoes } | { ok: false; motivo: 'sessao' | 'negado' | 'nao_encontrado' | 'falha' };

export type ResultadoEnvio =
	| { ok: true; pendente: boolean }
	| { ok: false; motivo: 'sessao' | 'falha' | 'sem_alcance' | 'csrf' | 'codigo'; codigo?: string };

// Fuso do Django (TIME_ZONE = America/Sao_Paulo). Offset fixo de -03:00: Brasil sem horário de verão desde 2019 (inferência a confirmar).
const DESLOCAMENTO = '-03:00';
const DATA = /^(\d{4})-(\d{2})-(\d{2})$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ESCOPO_DE_LUGAR = /^(fazenda-[1-9]\d*|sub-[1-9]\d*-[1-9]\d*)$/;

function ajustar(ano: number, mes: number, dia: number): Date {
	const data = new Date(0);
	data.setUTCFullYear(ano, mes - 1, dia);
	return data;
}

// Data `AAAA-MM-DD` de calendário real, entre o ano 1 e o 9999 (faixa que o servidor aceita).
function dataValida(texto: string): boolean {
	const m = DATA.exec(texto);
	if (!m) return false;
	const [ano, mes, dia] = [Number(m[1]), Number(m[2]), Number(m[3])];
	if (ano < 1) return false;
	const data = ajustar(ano, mes, dia);
	return data.getUTCFullYear() === ano && data.getUTCMonth() === mes - 1 && data.getUTCDate() === dia;
}

// Dia seguinte em `AAAA-MM-DD`, ou null se estoura o ano 9999. O Django soma um dia ao fim (o `fim` gravado é exclusivo).
export function diaSeguinte(texto: string): string | null {
	const m = DATA.exec(texto);
	if (!m) return null;
	const data = ajustar(Number(m[1]), Number(m[2]), Number(m[3]) + 1);
	const ano = data.getUTCFullYear();
	if (ano > 9999) return null;
	const dois = (n: number) => String(n).padStart(2, '0');
	return `${String(ano).padStart(4, '0')}-${dois(data.getUTCMonth() + 1)}-${dois(data.getUTCDate())}`;
}

// Conferência de formato no cliente, para dar retorno antes do envio. Quem decide é o servidor (autoridade, CPF, cota).
// `hoje` é `AAAA-MM-DD` no fuso da tela; sem início, o acesso começa agora, então o fim não pode ser antes de hoje.
// `limiteFim` é o instante máximo (RFC 3339 UTC) da combinação escolhida: com limite, o fim é obrigatório e o fim
// exclusivo do último dia não pode passar dele.
export function validarFormulario(f: Formulario, hoje: string, limiteFim: string | null = null): ErrosConvite {
	const erros: ErrosConvite = {};
	const nome = f.nome.trim();
	if (nome === '' || f.nome.length > LIMITE_NOME) erros.nome = TEXTOS.nomeInvalido;
	const email = f.email.trim();
	if (email.length > LIMITE_EMAIL) erros.email = TEXTOS.emailLongo;
	else if (!EMAIL.test(email)) erros.email = TEXTOS.emailInvalido;
	if (f.cpf.trim() === '') erros.cpf = TEXTOS.cpfVazio;
	if (!/^[1-9]\d*$/.test(f.cargo)) erros.cargo = TEXTOS.cargoInvalido;
	if (f.escopo !== 'empresa' && !ESCOPO_DE_LUGAR.test(f.escopo)) erros.escopo = TEXTOS.escopoInvalido;
	if (f.inicio !== '' && !dataValida(f.inicio)) erros.inicio = TEXTOS.dataInvalida;
	if (f.fim !== '' && (!dataValida(f.fim) || diaSeguinte(f.fim) === null)) erros.fim = TEXTOS.dataInvalida;
	if (!erros.fim && !erros.inicio && f.fim !== '') {
		// Fim exclusivo no servidor: o fim do dia escolhido tem de ser depois do início (ou de agora, sem início).
		const de = f.inicio !== '' ? f.inicio : hoje;
		if (f.fim < de) erros.fim = TEXTOS.periodoInvalido;
	}
	if (limiteFim !== null) {
		if (f.fim === '') {
			if (!erros.fim) erros.fim = TEXTOS.fimObrigatorio;
		} else if (!erros.fim) {
			const seguinte = diaSeguinte(f.fim);
			const fimExclusivo = seguinte === null ? NaN : Date.parse(`${seguinte}T00:00:00${DESLOCAMENTO}`);
			const limite = Date.parse(limiteFim);
			if (Number.isFinite(limite) && Number.isFinite(fimExclusivo) && fimExclusivo > limite) {
				erros.fim = TEXTOS.fimAcimaDoLimite;
			}
		}
	}
	return erros;
}

// Lugar da opção de "Onde vale": a chave carrega fazenda e sub-área, sem busca extra. Sub-área sem fazenda não existe na API.
export function valorDoLugar(lugar: Lugar): string {
	if (lugar.fazenda_id === null) return 'empresa';
	if (lugar.sub_area_id === null) return `fazenda-${lugar.fazenda_id}`;
	return `sub-${lugar.fazenda_id}-${lugar.sub_area_id}`;
}

// Chave de lugar para uma combinação (só tem fazenda e sub-área, sem `onde`).
function chaveDoLugar(combinacao: Pick<Combinacao, 'fazenda_id' | 'sub_area_id'>): string {
	return valorDoLugar({ ...combinacao, onde: '' });
}

// Concessões de quem convida que cobrem exatamente este cargo e lugar escolhidos.
export function combinacoesDoCargoELugar(opcoes: Opcoes, cargoId: number, escopo: string): Combinacao[] {
	return opcoes.combinacoes.filter((c) => c.cargo_id === cargoId && chaveDoLugar(c) === escopo);
}

// Lugares em que o cargo escolhido aparece em ao menos uma combinação permitida.
export function lugaresDoCargo(opcoes: Opcoes, cargoId: number): Lugar[] {
	const permitidos = new Set(opcoes.combinacoes.filter((c) => c.cargo_id === cargoId).map(chaveDoLugar));
	return opcoes.lugares.filter((lugar) => permitidos.has(valorDoLugar(lugar)));
}

// Categorias que o cargo/lugar escolhido aceita (união dos grupos das concessões que cobrem o par). Cargo que não aceita
// categoria (Curador/Administrador) sai sem nenhuma; mudar o cargo ou o lugar muda a lista.
export function categoriasDoCargoELugar(opcoes: Opcoes, cargoId: number, escopo: string): Categoria[] {
	const permitidas = new Set(combinacoesDoCargoELugar(opcoes, cargoId, escopo).flatMap((c) => c.categorias));
	return opcoes.categorias.filter((categoria) => permitidas.has(categoria.id));
}

// A seleção só é aceita pelo servidor se couber inteira numa mesma concessão (as regras não se somam entre concessões).
export function selecaoCategoriaPermitida(selecionadas: number[], combinacoes: Combinacao[]): boolean {
	return combinacoes.some((c) => selecionadas.every((id) => c.categorias.includes(id)));
}

// Checkbox habilitado só quando a seleção resultante cabe inteira numa concessão.
export function categoriaPodeSerSelecionada(id: number, selecionadas: number[], combinacoes: Combinacao[]): boolean {
	return selecaoCategoriaPermitida([...selecionadas.filter((atual) => atual !== id), id], combinacoes);
}

// Limite de fim (RFC 3339 UTC) para a combinação e a seleção atuais: nulo quando alguma concessão compatível aceita
// convite aberto; com prazo, o maior limite entre as concessões compatíveis (dentro do que qualquer uma aceita).
export function limiteDeFim(
	opcoes: Opcoes,
	cargoId: number,
	escopo: string,
	selecionadas: number[]
): string | null {
	const grupos = combinacoesDoCargoELugar(opcoes, cargoId, escopo).filter((c) =>
		selecionadas.every((id) => c.categorias.includes(id))
	);
	if (grupos.length === 0 || grupos.some((c) => c.fim_limite === null)) return null;
	let maior = grupos[0].fim_limite as string;
	let maiorMs = Date.parse(maior);
	for (const grupo of grupos) {
		const limite = grupo.fim_limite as string;
		const ms = Date.parse(limite);
		if (Number.isFinite(ms) && (!Number.isFinite(maiorMs) || ms > maiorMs)) {
			maior = limite;
			maiorMs = ms;
		}
	}
	return maior;
}

// Escopo do formulário → fazenda e sub-área do corpo. 'empresa' são nulos; o formato já foi validado em validarFormulario.
function lugarDoEscopo(escopo: string): { fazenda_id: number | null; sub_area_id: number | null } {
	if (escopo === 'empresa') return { fazenda_id: null, sub_area_id: null };
	const sub = /^sub-([1-9]\d*)-([1-9]\d*)$/.exec(escopo);
	if (sub) return { fazenda_id: Number(sub[1]), sub_area_id: Number(sub[2]) };
	return { fazenda_id: Number(escopo.slice('fazenda-'.length)), sub_area_id: null };
}

// Monta o corpo do POST. Início vira 00:00 do dia; fim vira 00:00 do dia seguinte (fim exclusivo, como no Django).
export function montarCorpo(f: Formulario, empresa: number): CorpoConvite {
	const lugar = lugarDoEscopo(f.escopo);
	const corpo: CorpoConvite = {
		nome: f.nome.trim(),
		email: f.email.trim(),
		cpf: f.cpf.trim(),
		cargo_id: Number(f.cargo),
		empresa_id: empresa,
		fazenda_id: lugar.fazenda_id,
		sub_area_id: lugar.sub_area_id,
		categorias: [...f.categorias]
	};
	if (f.inicio !== '') corpo.inicio = `${f.inicio}T00:00:00${DESLOCAMENTO}`;
	if (f.fim !== '') {
		const seguinte = diaSeguinte(f.fim);
		if (seguinte === null) throw new Error('fim fora da faixa: validar antes de montar');
		corpo.fim = `${seguinte}T00:00:00${DESLOCAMENTO}`;
	}
	return corpo;
}

// Código de erro do servidor para a mensagem de campo. Sem texto do Django para o código, cai no genérico.
export function mensagemDeFalha(resultado: Extract<ResultadoEnvio, { ok: false }>): string {
	if (resultado.motivo === 'sem_alcance') return TEXTOS.semAlcance;
	if (resultado.motivo === 'sessao') return TEXTOS.sessaoExpirada;
	if (resultado.motivo === 'csrf') return TEXTOS.recusaCsrf;
	if (resultado.motivo === 'codigo') {
		if (resultado.codigo === 'nome_invalido') return TEXTOS.nomeInvalido;
		if (resultado.codigo === 'email_invalido') return TEXTOS.emailInvalido;
		if (resultado.codigo === 'periodo_invalido') return TEXTOS.periodoInvalido;
		if (resultado.codigo === 'cpf_invalido') return TEXTOS.cpfInvalido;
		if (resultado.codigo === 'convites_demais') return TEXTOS.convitesDemais;
	}
	return TEXTOS.falhaEnviar;
}

// POST /convites com CSRF de um token novo por envio. Resposta 201 traz `pendente`; 404 é sem alcance (igual à rota inexistente).
export async function enviarConvite(corpo: CorpoConvite, fetcher: typeof fetch = fetch): Promise<ResultadoEnvio> {
	const token = await obterToken(() => buscarTokenCsrf(fetcher));
	if (!token.ok) return { ok: false, motivo: 'falha' };
	let resposta: Response;
	try {
		resposta = await fetcher('/convites', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': token.token, Accept: 'application/json' },
			credentials: 'same-origin',
			body: JSON.stringify(corpo)
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (resposta.status === 201) {
		const lido: unknown = await resposta.json().catch(() => null);
		if (ehObjeto(lido) && typeof lido.pendente === 'boolean') {
			if (lido.pendente || ehId(lido.id)) return { ok: true, pendente: lido.pendente };
		}
		return { ok: false, motivo: 'falha' };
	}
	if (resposta.status === 404) return { ok: false, motivo: 'sem_alcance' };
	// 403 aqui é a recusa de CSRF (crates/web/src/lib.rs, recusa_csrf); a falta de alcance é 404.
	if (resposta.status === 403) return { ok: false, motivo: 'csrf' };
	if (resposta.status === 400) {
		const lido: unknown = await resposta.json().catch(() => null);
		if (ehObjeto(lido) && typeof lido.erro === 'string') return { ok: false, motivo: 'codigo', codigo: lido.erro };
	}
	return { ok: false, motivo: 'falha' };
}

// Lista de opções inteira ou nada: item fora da forma (ou sub-área sem fazenda) derruba tudo, nunca mostra "Onde vale" pela metade.
function lerOpcoes(corpo: unknown): Opcoes | null {
	if (!ehObjeto(corpo)) return null;
	const cargos = lerLista(corpo.cargos, (item): OpcaoCargo | null =>
		ehObjeto(item) && ehId(item.id) && typeof item.nome === 'string' && typeof item.base === 'string'
			? { id: item.id, nome: item.nome, base: item.base }
			: null
	);
	const categorias = lerLista(corpo.categorias, (item): Categoria | null =>
		ehObjeto(item) && ehId(item.id) && typeof item.nome === 'string'
			? { id: item.id, nome: item.nome, arquivada: false }
			: null
	);
	const lugares = lerLista(corpo.lugares, (item): Lugar | null => {
		if (!ehObjeto(item) || typeof item.onde !== 'string') return null;
		const { fazenda_id: fazenda, sub_area_id: sub } = item;
		if (fazenda !== null && !ehId(fazenda)) return null;
		if (sub !== null && !ehId(sub)) return null;
		if (fazenda === null && sub !== null) return null;
		return { fazenda_id: fazenda, sub_area_id: sub, onde: item.onde };
	});
	const combinacoes = lerLista(corpo.combinacoes, (item): Combinacao | null => {
		if (!ehObjeto(item)) return null;
		const { cargo_id, fazenda_id: fazenda, sub_area_id: sub, fim_limite, categorias: ids } = item;
		if (!ehId(cargo_id)) return null;
		if (fazenda !== null && !ehId(fazenda)) return null;
		if (sub !== null && !ehId(sub)) return null;
		if (fazenda === null && sub !== null) return null;
		if (fim_limite !== null && (typeof fim_limite !== 'string' || Number.isNaN(Date.parse(fim_limite)))) return null;
		const lidas = lerLista(ids, (id): number | null => (ehId(id) ? id : null));
		if (lidas === null || new Set(lidas).size !== lidas.length) return null;
		return { cargo_id, fazenda_id: fazenda, sub_area_id: sub, fim_limite, categorias: lidas };
	});
	if (cargos === null || categorias === null || lugares === null || combinacoes === null) return null;
	const idsDeCargo = new Set(cargos.map((cargo) => cargo.id));
	const idsDeCategoria = new Set(categorias.map((categoria) => categoria.id));
	const chavesDeLugar = new Set(lugares.map(valorDoLugar));
	if (
		combinacoes.some(
			(c) =>
				!idsDeCargo.has(c.cargo_id) ||
				!chavesDeLugar.has(chaveDoLugar(c)) ||
				c.categorias.some((id) => !idsDeCategoria.has(id))
		)
	) {
		return null;
	}
	return { cargos, categorias, lugares, combinacoes };
}

// Opções de convite da empresa (`GET /convites/opcoes`): 404 é sem acesso, 403 é com acesso sem poder convidar.
export async function buscarOpcoes(empresa: number, fetcher: typeof fetch = fetch): Promise<ResultadoOpcoes> {
	let resposta: Response;
	try {
		resposta = await fetcher(`/convites/opcoes?empresa=${empresa}`, {
			headers: { Accept: 'application/json' },
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (resposta.status === 403) return { ok: false, motivo: 'negado' };
	if (resposta.status === 404) return { ok: false, motivo: 'nao_encontrado' };
	if (!resposta.ok) return { ok: false, motivo: 'falha' };
	const opcoes = lerOpcoes(await resposta.json().catch(() => null));
	return opcoes === null ? { ok: false, motivo: 'falha' } : { ok: true, opcoes };
}

// Hoje como `AAAA-MM-DD` no fuso do Django (America/Sao_Paulo): sem início, o acesso começa agora, e o fim não pode ser antes de hoje.
const DIA_SAO_PAULO = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

export function hojeEmSaoPaulo(agora: Date = new Date()): string {
	return DIA_SAO_PAULO.format(agora);
}
