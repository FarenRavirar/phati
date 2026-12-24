import { sessaoVencida } from '../acesso/sessao';

// Seletor de escopo (R11, P4): o servidor manda só empresas e fazendas que a pessoa enxerga (RLS em /escopo).
// Aqui só se valida a forma, se filtra pela busca e se entrega a lista agrupada por empresa.
export type FazendaEscopo = { id: number; nome: string; municipio: string | null };
export type EmpresaEscopo = { id: number; nome: string; fazendas: FazendaEscopo[] };

export type ResultadoEscopo =
	| { ok: true; empresas: EmpresaEscopo[] }
	| { ok: false; motivo: 'sessao' | 'falha' };

export const TAMANHO_MAXIMO_BUSCA = 100;

// Dado externo entra como unknown e só vira lista tipada depois da validação (AGENTS.md §Código).
function ehObjeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === 'object' && valor !== null && !Array.isArray(valor);
}

// Id acima de 2^53 chega arredondado no JSON (Number): recusa, para não navegar para o id errado. A API mandar texto é outra correção.
function ehIdValido(valor: unknown): valor is number {
	return typeof valor === 'number' && Number.isSafeInteger(valor) && valor > 0;
}

function lerFazenda(valor: unknown): FazendaEscopo | null {
	if (!ehObjeto(valor)) return null;
	const { id, nome, municipio } = valor;
	if (!ehIdValido(id) || typeof nome !== 'string') return null;
	// Município ausente é "sem informação", nunca vazio nem zero: chega como null e fica null.
	return { id, nome, municipio: typeof municipio === 'string' ? municipio : null };
}

function lerEmpresa(valor: unknown): EmpresaEscopo | null {
	if (!ehObjeto(valor)) return null;
	const { id, nome, fazendas } = valor;
	if (!ehIdValido(id) || typeof nome !== 'string' || !Array.isArray(fazendas)) return null;
	const lidas: FazendaEscopo[] = [];
	for (const item of fazendas) {
		const fazenda = lerFazenda(item);
		if (fazenda === null) return null;
		lidas.push(fazenda);
	}
	return { id, nome, fazendas: lidas };
}

// Corpo inválido (forma errada ou um item quebrado) vira null: a casca mostra falha, não lista parcial.
export function lerEscopo(corpo: unknown): EmpresaEscopo[] | null {
	if (!ehObjeto(corpo) || !Array.isArray(corpo.empresas)) return null;
	const lidas: EmpresaEscopo[] = [];
	for (const item of corpo.empresas) {
		const empresa = lerEmpresa(item);
		if (empresa === null) return null;
		lidas.push(empresa);
	}
	return lidas;
}

// Busca sem acento e sem caixa; a busca vai aparada. O teto de 100 caracteres vale só para o termo digitado (filtrarEscopo), não para nomes.
export function normalizarBusca(bruta: string): string {
	return bruta
		.replaceAll('\0', '')
		.trim()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase();
}

// Empresa que casa com a busca mostra todas as fazendas dela; senão, só as fazendas que casam.
export function filtrarEscopo(empresas: EmpresaEscopo[], busca: string): EmpresaEscopo[] {
	const termo = normalizarBusca(busca).slice(0, TAMANHO_MAXIMO_BUSCA);
	if (termo === '') return empresas;
	const casa = (texto: string) => normalizarBusca(texto).includes(termo);
	const resultado: EmpresaEscopo[] = [];
	for (const empresa of empresas) {
		if (casa(empresa.nome)) {
			resultado.push(empresa);
			continue;
		}
		const fazendas = empresa.fazendas.filter((fazenda) => casa(fazenda.nome));
		if (fazendas.length > 0) resultado.push({ ...empresa, fazendas });
	}
	return resultado;
}

export async function buscarEscopo(fetcher: typeof fetch = fetch): Promise<ResultadoEscopo> {
	let resposta: Response;
	try {
		resposta = await fetcher('/escopo', {
			headers: { Accept: 'application/json' },
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	// Sessão vencida: o servidor manda para o login; a casca não mostra lista de outra sessão.
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (!resposta.ok) return { ok: false, motivo: 'falha' };
	const corpo: unknown = await resposta.json().catch(() => null);
	const empresas = lerEscopo(corpo);
	return empresas === null ? { ok: false, motivo: 'falha' } : { ok: true, empresas };
}
