import { buscarTokenCsrf, obterToken } from '../acesso/login';
import { sessaoVencida } from '../acesso/sessao';
import { ehId, ehObjeto, lerLista } from '../validacao';

// Textos iguais aos do Django (cargos.html, categorias_dado.html, cargos_paginas.py e categorias_dado_paginas.py).
export const TEXTOS = {
	tituloCargos: 'Cargos',
	vazioCargos: 'Nenhum cargo nesta empresa.',
	carregandoCargos: 'Carregando cargos.',
	falhaCargos: 'Não foi possível carregar os cargos.',
	somenteLeitura: 'Somente leitura: acompanha todas as permissões.',
	semInformacao: 'Sem informação',
	tituloCategorias: 'Categorias de dado',
	subtituloCategorias: 'Valem para todas as fazendas da empresa. Concessões de Técnico e Usuário usam estas categorias.',
	vazioCategorias: 'Nenhuma categoria de dado',
	textoVazioCategorias: 'Crie a primeira categoria de dado para liberar o envio de anexos.',
	carregandoCategorias: 'Carregando categorias de dado.',
	falhaCategorias: 'Não foi possível carregar as categorias de dado.',
	novaCategoria: 'Nova categoria de dado',
	nomeCategoria: 'Nome da categoria',
	salvarCategoria: 'Salvar categoria de dado',
	renomear: 'Renomear',
	arquivar: 'Arquivar',
	desarquivar: 'Desarquivar',
	tituloArquivadas: 'Categorias arquivadas',
	categoriaArquivada: 'Categoria de dado arquivada.',
	categoriaDesarquivada: 'Categoria de dado desarquivada.',
	salvarNome: 'Salvar',
	cancelar: 'Cancelar',
	categoriaCriada: 'Categoria de dado criada.',
	categoriaAlterada: 'Categoria de dado alterada.',
	nomeInvalidoCategoria: 'Nome de categoria de dado inválido.',
	nomeRepetidoCategoria: 'Já existe uma categoria de dado com este nome nesta empresa.',
	negadoCategoria: 'Você não pode gerenciar categorias de dado nesta empresa.',
	naoEncontradaCategoria: 'Categoria de dado não encontrada.',
	sessaoExpirada: 'Sua sessão expirou.',
	falhaSalvarCategoria: 'Não foi possível salvar a categoria de dado. Tente de novo.'
} as const;

// Nível efetivo da API (`nivel`, `app.cargos_com_permissoes` por `app.nivel_da_base`) → nome da base, como o Django mostra em "Nível".
// Número fora da tabela não é zero nem chute: vira "Sem informação".
const NOMES_DE_NIVEL = new Map<number, string>([
	[4, 'Administrador'],
	[3, 'Curador'],
	[2, 'Técnico'],
	[1, 'Usuário']
]);

export function nomeDoNivel(nivel: number): string {
	return NOMES_DE_NIVEL.get(nivel) ?? TEXTOS.semInformacao;
}

// Forma de cada item, como a API entrega (`crates/web/src/cargos.rs`). Dado externo entra como unknown.
export type Cargo = { id: number; nome: string; nivel: number; de_base: boolean; versao: number };
export type Categoria = { id: number; nome: string; arquivada: boolean };

export type ResultadoListaEmpresa<T> =
	| { ok: true; itens: T[] }
	| { ok: false; motivo: 'sessao' | 'negado' | 'nao_encontrado' | 'falha' };

// Item fora da forma recusa a lista inteira: a tela mostra falha, nunca lista pela metade.
export function lerCargo(valor: unknown): Cargo | null {
	if (!ehObjeto(valor)) return null;
	const { id, nome, nivel, de_base, versao } = valor;
	if (!ehId(id) || typeof nome !== 'string' || typeof de_base !== 'boolean') return null;
	if (typeof nivel !== 'number' || !Number.isSafeInteger(nivel)) return null;
	if (typeof versao !== 'number' || !Number.isSafeInteger(versao)) return null;
	return { id, nome, nivel, de_base, versao };
}

export function lerCategoria(valor: unknown): Categoria | null {
	if (!ehObjeto(valor)) return null;
	const { id, nome, arquivada } = valor;
	if (!ehId(id) || typeof nome !== 'string' || typeof arquivada !== 'boolean') return null;
	return { id, nome, arquivada };
}

// Empresa na URL: número positivo, senão não há lista para pedir.
export function empresaValida(bruta: string | undefined): number | null {
	if (bruta === undefined || !/^\d+$/.test(bruta)) return null;
	const id = Number(bruta);
	return ehId(id) ? id : null;
}

// GET da lista de uma empresa. 404 e 403 viram motivos próprios (a API não diz se é "fora do escopo" ou "inexistente").
async function listarDaEmpresa<T>(
	caminho: string,
	empresa: number,
	lerItem: (item: unknown) => T | null,
	fetcher: typeof fetch
): Promise<ResultadoListaEmpresa<T>> {
	let resposta: Response;
	try {
		resposta = await fetcher(`${caminho}?empresa=${empresa}`, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (resposta.status === 403) return { ok: false, motivo: 'negado' };
	if (resposta.status === 404) return { ok: false, motivo: 'nao_encontrado' };
	if (!resposta.ok) return { ok: false, motivo: 'falha' };
	const corpo: unknown = await resposta.json().catch(() => null);
	const itens = lerLista(corpo, lerItem);
	return itens === null ? { ok: false, motivo: 'falha' } : { ok: true, itens };
}

export function buscarCargos(empresa: number, fetcher: typeof fetch = fetch): Promise<ResultadoListaEmpresa<Cargo>> {
	return listarDaEmpresa('/cargos', empresa, lerCargo, fetcher);
}

export function buscarCategorias(empresa: number, fetcher: typeof fetch = fetch): Promise<ResultadoListaEmpresa<Categoria>> {
	return listarDaEmpresa('/categorias-dado', empresa, lerCategoria, fetcher);
}

export type MotivoEscritaCategoria = 'sessao' | 'negado' | 'nao_encontrado' | 'nome_invalido' | 'nome_repetido' | 'categoria_desatualizada' | 'categoria_ja_arquivada' | 'categoria_ja_ativa' | 'categoria_ultima_ativa' | 'falha';
export type ResultadoEscritaCategoria = { ok: true } | { ok: false; motivo: MotivoEscritaCategoria };

// Código de erro do servidor → motivo da tela. Código fora da lista cai em falha: a tela nunca mostra código cru.
const MOTIVO_DO_CODIGO = new Map<string, MotivoEscritaCategoria>([
	['nome_invalido', 'nome_invalido'],
	['nome_repetido', 'nome_repetido'],
	['categoria_desatualizada', 'categoria_desatualizada'],
	['categoria_ja_arquivada', 'categoria_ja_arquivada'],
	['categoria_ja_ativa', 'categoria_ja_ativa'],
	['categoria_ultima_ativa', 'categoria_ultima_ativa']
]);

// Texto do motivo, para o aviso da tela. Cada motivo tem texto próprio; o digitado nunca some por causa dele.
export function mensagemDeEscritaCategoria(motivo: MotivoEscritaCategoria): string {
	if (motivo === 'sessao') return TEXTOS.sessaoExpirada;
	if (motivo === 'negado') return TEXTOS.negadoCategoria;
	if (motivo === 'nao_encontrado') return TEXTOS.naoEncontradaCategoria;
	if (motivo === 'nome_invalido') return TEXTOS.nomeInvalidoCategoria;
	if (motivo === 'nome_repetido') return TEXTOS.nomeRepetidoCategoria;
	if (motivo === 'categoria_desatualizada') return 'Esta categoria mudou enquanto você olhava. Recarregue a página e confira antes de salvar.';
	if (motivo === 'categoria_ja_arquivada') return 'Esta categoria de dado já está arquivada.';
	if (motivo === 'categoria_ja_ativa') return 'Esta categoria de dado já está ativa.';
	if (motivo === 'categoria_ultima_ativa') return 'Mantenha ao menos uma categoria de dado ativa na empresa.';
	return TEXTOS.falhaSalvarCategoria;
}

// POST com CSRF de um token novo por envio (molde de convidar.ts). Sucesso é 200 ou 201; o resto vira motivo.
async function escreverCategoria(caminho: string, corpo: unknown, fetcher: typeof fetch): Promise<ResultadoEscritaCategoria> {
	const token = await obterToken(() => buscarTokenCsrf(fetcher));
	if (!token.ok) return { ok: false, motivo: 'falha' };
	let resposta: Response;
	try {
		resposta = await fetcher(caminho, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': token.token, Accept: 'application/json' },
			credentials: 'same-origin',
			body: JSON.stringify(corpo)
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (resposta.ok) return { ok: true };
	if (resposta.status === 403) return { ok: false, motivo: 'negado' };
	if (resposta.status === 404) return { ok: false, motivo: 'nao_encontrado' };
	if (resposta.status === 400 || resposta.status === 409) {
		const lido: unknown = await resposta.json().catch(() => null);
		const codigo = ehObjeto(lido) ? lido.erro : undefined;
		const motivo = typeof codigo === 'string' ? MOTIVO_DO_CODIGO.get(codigo) : undefined;
		if (motivo !== undefined) return { ok: false, motivo };
	}
	return { ok: false, motivo: 'falha' };
}

// Cria categoria (`POST /categorias-dado`, crates/web/src/cargos.rs). O nome vai como digitado; o servidor apara e confere.
export function criarCategoria(empresa: number, nome: string, fetcher: typeof fetch = fetch): Promise<ResultadoEscritaCategoria> {
	return escreverCategoria('/categorias-dado', { empresa, nome }, fetcher);
}

// Renomeia categoria (`POST /categorias-dado/{id}/renomear`). Id que não é número positivo nem chega à rede.
export function renomearCategoria(empresa: number, id: number, nome: string, nomeVisto: string, fetcher: typeof fetch = fetch): Promise<ResultadoEscritaCategoria> {
	if (!ehId(id)) return Promise.resolve({ ok: false, motivo: 'nao_encontrado' });
	return escreverCategoria(`/categorias-dado/${id}/renomear`, { empresa, nome, nome_visto: nomeVisto }, fetcher);
}

export function arquivarCategoria(empresa: number, id: number, fetcher: typeof fetch = fetch): Promise<ResultadoEscritaCategoria> {
	if (!ehId(id)) return Promise.resolve({ ok: false, motivo: 'nao_encontrado' });
	return escreverCategoria(`/categorias-dado/${id}/arquivar`, { empresa }, fetcher);
}

export function desarquivarCategoria(empresa: number, id: number, fetcher: typeof fetch = fetch): Promise<ResultadoEscritaCategoria> {
	if (!ehId(id)) return Promise.resolve({ ok: false, motivo: 'nao_encontrado' });
	return escreverCategoria(`/categorias-dado/${id}/desarquivar`, { empresa }, fetcher);
}
