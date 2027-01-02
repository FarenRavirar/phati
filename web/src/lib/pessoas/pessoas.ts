import { buscarTokenCsrf, obterToken, TEXTOS as TEXTOS_LOGIN } from '../acesso/login';
import { sessaoVencida } from '../acesso/sessao';
import { ehId, ehObjeto, lerLista as lerListaTipada } from '../validacao';

// Textos iguais aos do Django (pessoas.html, pessoas_paginas.py, redefinicao_pedida.html e a confirmação de redefinir).
export const TEXTOS = {
	titulo: 'Pessoas',
	// Botão de entrada para a tela de convite: só aparece com `pode_convidar` do servidor (pessoas.svelte).
	convidar: 'Convidar pessoa',
	// Subtítulo igual ao do Django (pessoas_paginas.py `_cabecalho_da_lista`).
	descricao: (empresa: string) => `Quem acessa a ${empresa}, com qual cargo e onde.`,
	vazio: 'Nenhuma pessoa com acesso a esta empresa.',
	carregando: 'Carregando pessoas.',
	falhaCarregar: 'Não foi possível carregar as pessoas.',
	semAcessoAtivo: 'Sem acesso ativo nesta empresa.',
	nuncaEntrou: 'Nunca entrou',
	semSenha: 'ainda não definiu a senha',
	semInformacao: 'Sem informação',
	redefinir: 'Redefinir senha',
	tituloRedefinir: (nome: string) => `Redefinir a senha de ${nome}?`,
	textoRedefinir: 'A pessoa recebe por e-mail um link para escolher uma senha nova.',
	efeitosRedefinir: [
		'O link vale 10 minutos e funciona uma vez.',
		'A senha atual continua valendo até a pessoa escolher outra.',
		'Você não vê a senha nova.'
	],
	botaoRedefinir: 'Enviar link',
	cancelar: 'Cancelar',
	redefinicaoPedida:
		'O pedido foi registrado. A pessoa recebe por e-mail um link para escolher a senha nova; ele vale 10 minutos e funciona uma vez. Um pedido feito há menos de 1 minuto continua valendo no lugar deste.',
	falhaRedefinir: 'Não foi possível pedir a redefinição. Tente de novo.',
	recusaCsrf: 'Sua sessão de envio expirou. Tente de novo.',
	indisponivel: TEXTOS_LOGIN.indisponivel
} as const;

// Forma de cada item, como a API entrega (`crates/web/src/pessoas.rs`). Dado externo entra como unknown e só vira
// tipo depois de `lerPessoa`.
export type Concessao = { cargo: string; tom: 'marca' | 'neutro'; onde: string; comeca: string | null; fim: string | null };
export type Pessoa = {
	id: number;
	nome: string | null;
	email: string | null;
	deve_trocar_senha: boolean;
	concessoes: Concessao[];
	situacao: string;
	redefinir: boolean;
	conceder: boolean;
	tem_menu: boolean;
	// `undefined`: sem permissão de ver (a chave não veio). `null`: nunca entrou. Texto: a data em RFC 3339 UTC.
	ultimo_acesso?: string | null;
};
// `pode_convidar` e `empresa_nome` vêm da lista (`crates/web/src/pessoas.rs`, SaidaLista): a ação de convidar só aparece com `pode_convidar`.
export type Lista = { itens: Pessoa[]; pagina: number; limite: number; total: number; pode_convidar: boolean; empresa_nome: string };

export type ResultadoLista = { ok: true; lista: Lista } | { ok: false; motivo: 'sessao' | 'negado' | 'nao_encontrado' | 'falha' };
export type ResultadoRedefinir = { ok: true } | { ok: false; motivo: 'sessao' | 'nao_encontrado' | 'indisponivel' | 'csrf' | 'falha' };

export const TAMANHO_PAGINA = 25;

function ehTextoOuNulo(valor: unknown): valor is string | null {
	return valor === null || typeof valor === 'string';
}

function lerConcessao(valor: unknown): Concessao | null {
	if (!ehObjeto(valor)) return null;
	const { cargo, tom, onde, comeca, fim } = valor;
	if (typeof cargo !== 'string' || (tom !== 'marca' && tom !== 'neutro') || typeof onde !== 'string') return null;
	if (!ehTextoOuNulo(comeca) || !ehTextoOuNulo(fim)) return null;
	return { cargo, tom, onde, comeca, fim };
}

// Item fora da forma vira null: a lista inteira falha, nunca uma tela com pessoa pela metade.
export function lerPessoa(valor: unknown): Pessoa | null {
	if (!ehObjeto(valor)) return null;
	const { id, nome, email, deve_trocar_senha, concessoes, situacao, redefinir, conceder, tem_menu, ultimo_acesso } = valor;
	if (!ehId(id) || !ehTextoOuNulo(nome) || !ehTextoOuNulo(email)) return null;
	if (typeof deve_trocar_senha !== 'boolean' || typeof situacao !== 'string') return null;
	if (typeof redefinir !== 'boolean' || typeof conceder !== 'boolean' || typeof tem_menu !== 'boolean') return null;
	const lidas = lerListaTipada(concessoes, lerConcessao);
	if (lidas === null) return null;
	// Chave ausente (sem permissão) fica `undefined`; `null` e texto passam; qualquer outro tipo recusa a lista.
	if (ultimo_acesso !== undefined && !ehTextoOuNulo(ultimo_acesso)) return null;
	const pessoa: Pessoa = { id, nome, email, deve_trocar_senha, concessoes: lidas, situacao, redefinir, conceder, tem_menu };
	if (ultimo_acesso !== undefined) pessoa.ultimo_acesso = ultimo_acesso;
	return pessoa;
}

export function lerLista(corpo: unknown): Lista | null {
	if (!ehObjeto(corpo)) return null;
	const { pagina, limite, total, pode_convidar, empresa_nome } = corpo;
	if (!ehId(pagina) || !ehId(limite) || typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return null;
	// Sem `pode_convidar` ou `empresa_nome` a lista inteira falha: nunca se presume "não pode convidar" nem nome vazio.
	if (typeof pode_convidar !== 'boolean' || typeof empresa_nome !== 'string') return null;
	const itens = lerListaTipada(corpo.itens, lerPessoa);
	if (itens === null) return null;
	return { itens, pagina, limite, total, pode_convidar, empresa_nome };
}

// Partes de data e hora no fuso do Django (America/Sao_Paulo). Data inválida não entra aqui.
const PARTES = new Intl.DateTimeFormat('en-CA', {
	timeZone: 'America/Sao_Paulo',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
	hour: '2-digit',
	minute: '2-digit',
	hourCycle: 'h23'
});

function partes(data: Date): Record<'year' | 'month' | 'day' | 'hour' | 'minute', string> {
	const lidas: Record<string, string> = {};
	for (const p of PARTES.formatToParts(data)) lidas[p.type] = p.value;
	return lidas as Record<'year' | 'month' | 'day' | 'hour' | 'minute', string>;
}

// Dia de calendário no fuso de São Paulo como número (ano*10000 + mês*100 + dia), para comparar dias sem hora.
function diaDeCalendario(data: Date): number {
	const p = partes(data);
	return Number(p.year) * 10000 + Number(p.month) * 100 + Number(p.day);
}

// Data dd/mm/aaaa hh:mm no fuso do Django: texto do atributo title do <time>.
export function dataHoraCompleta(data: Date): string {
	const p = partes(data);
	return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

// Hora relativa, a mesma de `componentes.py:_relativa` (telas.md §0): "agora", "há N min", "há N h" (até 3 h no mesmo dia),
// "Hoje, hh:mm", "ontem", dd/mm no ano corrente e dd/mm/aaaa antes. Inferência a confirmar: o prazo de 3 h vem do Django.
export function textoRelativo(local: Date, agora: Date): string {
	const segundos = (agora.getTime() - local.getTime()) / 1000;
	if (segundos < 60) return 'agora';
	if (segundos < 3600) return `há ${Math.floor(segundos / 60)} min`;
	const dia = diaDeCalendario(local);
	const hoje = diaDeCalendario(agora);
	if (dia === hoje) {
		if (segundos < 3 * 3600) return `há ${Math.floor(segundos / 3600)} h`;
		const p = partes(local);
		return `Hoje, ${p.hour}:${p.minute}`;
	}
	const p = partes(local);
	const q = partes(agora);
	if (diaDeCalendarioDeDias(hoje) - diaDeCalendarioDeDias(dia) === 1) return 'ontem';
	return p.year === q.year ? `${p.day}/${p.month}` : `${p.day}/${p.month}/${p.year}`;
}

// Número de dias de calendário desde a era, para subtrair datas (dia no formato ano*10000+mês*100+dia).
function diaDeCalendarioDeDias(codigo: number): number {
	const ano = Math.floor(codigo / 10000);
	const mes = Math.floor((codigo % 10000) / 100);
	const dia = codigo % 100;
	return Math.floor(Date.UTC(ano, mes - 1, dia) / 86400000);
}

// Coluna "Último acesso": `undefined` esconde a coluna (sem permissão); `null` é "Nunca entrou"; data inválida é "Sem
// informação". Texto visível e `datetime`/`titulo` do <time>, como `componentes`/`pessoas.html` do Django.
export type UltimoAcesso = { rotulo: string; datetime: string | null; titulo: string | null };

export function ultimoAcessoVisivel(ultimo: string | null | undefined, agora: Date): UltimoAcesso | null {
	if (ultimo === undefined) return null;
	if (ultimo === null) return { rotulo: TEXTOS.nuncaEntrou, datetime: null, titulo: null };
	const data = new Date(ultimo);
	if (Number.isNaN(data.getTime())) return { rotulo: TEXTOS.semInformacao, datetime: null, titulo: null };
	return { rotulo: textoRelativo(data, agora), datetime: data.toISOString(), titulo: dataHoraCompleta(data) };
}

// Concessões: as três primeiras aparecem; as demais vão no "mais N" (details), como no Django.
export function separarConcessoes(concessoes: Concessao[]): { primeiras: Concessao[]; restantes: Concessao[] } {
	return { primeiras: concessoes.slice(0, 3), restantes: concessoes.slice(3) };
}

export function textoMaisConcessoes(quantidade: number): string {
	return `mais ${quantidade}`;
}

// Prazo da concessão, como `prazo_concessao.html`: "começa em dd/mm/aaaa · até dd/mm/aaaa".
const FORMATO_DATA = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' });

function dataCurta(iso: string): string {
	const data = new Date(iso);
	return Number.isNaN(data.getTime()) ? TEXTOS.semInformacao : FORMATO_DATA.format(data);
}

export function textoPrazo(concessao: Concessao): string {
	const partes: string[] = [];
	if (concessao.comeca !== null) partes.push(`começa em ${dataCurta(concessao.comeca)}`);
	if (concessao.fim !== null) partes.push(`até ${dataCurta(concessao.fim)}`);
	return partes.join(' · ');
}

// Empresa e página na URL da API. Empresa é número positivo (quem chama já conferiu).
export async function buscarPessoas(empresa: number, pagina: number, fetcher: typeof fetch = fetch): Promise<ResultadoLista> {
	const consulta = new URLSearchParams({ empresa: String(empresa), pagina: String(pagina), limite: String(TAMANHO_PAGINA) });
	let resposta: Response;
	try {
		resposta = await fetcher(`/pessoas?${consulta.toString()}`, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (resposta.status === 403) return { ok: false, motivo: 'negado' };
	if (resposta.status === 404) return { ok: false, motivo: 'nao_encontrado' };
	if (!resposta.ok) return { ok: false, motivo: 'falha' };
	const corpo: unknown = await resposta.json().catch(() => null);
	const lista = lerLista(corpo);
	return lista === null ? { ok: false, motivo: 'falha' } : { ok: true, lista };
}

// Pedido de redefinição: POST com o token CSRF da sessão; 204 é sucesso, nada de senha na tela nem no pedido.
export async function pedirRedefinicao(empresa: number, pessoa: number, fetcher: typeof fetch = fetch): Promise<ResultadoRedefinir> {
	const token = await obterToken(() => buscarTokenCsrf(fetcher));
	if (!token.ok) return { ok: false, motivo: 'falha' };
	let resposta: Response;
	try {
		resposta = await fetcher(`/empresa/${empresa}/pessoas/${pessoa}/redefinir-senha`, {
			method: 'POST',
			headers: { 'x-csrf-token': token.token, Accept: 'application/json' },
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (resposta.status === 204) return { ok: true };
	if (resposta.status === 404) return { ok: false, motivo: 'nao_encontrado' };
	if (resposta.status === 503) return { ok: false, motivo: 'indisponivel' };
	if (resposta.status === 403) return { ok: false, motivo: 'csrf' };
	return { ok: false, motivo: 'falha' };
}

export function mensagemDeRedefinicao(resultado: Extract<ResultadoRedefinir, { ok: false }>): string {
	if (resultado.motivo === 'indisponivel') return TEXTOS.indisponivel;
	if (resultado.motivo === 'csrf') return TEXTOS.recusaCsrf;
	return TEXTOS.falhaRedefinir;
}
