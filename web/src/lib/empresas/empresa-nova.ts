import { buscarTokenCsrf, obterToken } from '../acesso/login';
import { sessaoVencida } from '../acesso/sessao';
import { textosDeErro } from '../erro/textos';

// Textos iguais aos do Django: `servidor/territorio/cadastro.py` (criar_empresa) e `servidor/identidade/cpf.py`.
// `entrada_invalida` não tem texto próprio no Django; cai no aviso genérico de pedido inválido (textos.ts, 400).
export const TEXTOS = {
	titulo: 'Nova empresa',
	criar: 'Criar empresa',
	cancelar: 'Cancelar',
	criada: 'Empresa criada',
	aviso: 'O Administrador recebe por e-mail o link para criar a senha.',
	voltar: 'Voltar ao Início',
	falhaGenerica: textosDeErro(500).aviso
} as const;

const ERROS_DA_EMPRESA = new Map<string, string>([
	['nome_invalido', 'Informe um nome de 1 a 200 caracteres.'],
	['email_invalido', 'Informe um e-mail válido.'],
	['cpf_invalido', 'CPF inválido.'],
	['cpf_duplicado', 'CPF já cadastrado.'],
	['nome_duplicado', 'Já existe item com esse nome neste lugar.'],
	['entrada_invalida', textosDeErro(400).aviso]
]);

// Código fora da lista cai no aviso genérico, para a tela nunca mostrar código cru.
export function mensagemDeErroDaEmpresa(codigo: string): string {
	return ERROS_DA_EMPRESA.get(codigo) ?? TEXTOS.falhaGenerica;
}

// Corpo do POST /empresas (contrato de `crates/web/src/criar_empresa.rs`). Os valores vão como digitados; o servidor apara.
export type DadosEmpresa = {
	nome: string;
	nome_administrador: string;
	email_administrador: string;
	cpf_administrador: string;
};

export type EmpresaCriada = { id: number; nome: string; administrador_id: number };

export type ResultadoEmpresa =
	| { ok: true; empresa: EmpresaCriada }
	| { ok: false; motivo: 'sessao' | 'falha' | 'nao_encontrado' }
	| { ok: false; motivo: 'codigo'; codigo: string };

// Estado de abertura da tela, decidido pela sondagem com corpo `{}`: 'login' manda para entrar; o resto vira estado da tela.
export type Abertura = 'login' | 'sem_acesso' | 'formulario' | 'falha';

export function aberturaDaSondagem(resultado: ResultadoEmpresa): Abertura {
	if (!resultado.ok && resultado.motivo === 'sessao') return 'login';
	if (!resultado.ok && resultado.motivo === 'nao_encontrado') return 'sem_acesso';
	if (!resultado.ok && resultado.motivo === 'codigo' && resultado.codigo === 'entrada_invalida') return 'formulario';
	return 'falha';
}

// Resposta 201 vem da rede: `unknown` até conferir a forma. Forma fora do contrato vira falha, nunca tela com dado parcial.
function ehId(valor: unknown): valor is number {
	return typeof valor === 'number' && Number.isSafeInteger(valor) && valor > 0;
}

function lerEmpresaCriada(corpo: unknown): EmpresaCriada | null {
	if (typeof corpo !== 'object' || corpo === null) return null;
	const { id, nome, administrador_id } = corpo as Record<string, unknown>;
	if (!ehId(id) || typeof nome !== 'string' || nome === '' || !ehId(administrador_id)) return null;
	return { id, nome, administrador_id };
}

// POST /empresas com CSRF no cabeçalho, um token novo por envio (como convites.ts).
// O corpo `{}` é a sondagem de abertura: sem autoridade o servidor responde 404; com ela, 400 `entrada_invalida`, sem gravar.
export async function enviarEmpresa(corpo: Partial<DadosEmpresa>, fetcher: typeof fetch = fetch): Promise<ResultadoEmpresa> {
	const token = await obterToken(() => buscarTokenCsrf(fetcher));
	if (!token.ok) return { ok: false, motivo: 'falha' };
	let resposta: Response;
	try {
		resposta = await fetcher('/empresas', {
			method: 'POST',
			headers: { 'x-csrf-token': token.token, 'Content-Type': 'application/json', Accept: 'application/json' },
			body: JSON.stringify(corpo),
			credentials: 'same-origin'
		});
	} catch {
		return { ok: false, motivo: 'falha' };
	}
	if (sessaoVencida(resposta)) return { ok: false, motivo: 'sessao' };
	if (resposta.status === 404) return { ok: false, motivo: 'nao_encontrado' };
	if (resposta.status === 201) {
		const empresa = lerEmpresaCriada(await resposta.json().catch(() => null));
		return empresa === null ? { ok: false, motivo: 'falha' } : { ok: true, empresa };
	}
	if (resposta.status === 400) {
		const corpoErro: unknown = await resposta.json().catch(() => null);
		const codigo = typeof corpoErro === 'object' && corpoErro !== null ? (corpoErro as Record<string, unknown>).erro : undefined;
		if (typeof codigo === 'string') return { ok: false, motivo: 'codigo', codigo };
	}
	return { ok: false, motivo: 'falha' };
}

// Quem pode criar empresa é dito pelo servidor (`GET /empresas/pode-criar`, `{"pode_criar": bool}`); o front não tem papel fixo.
// Falha, status de erro ou corpo fora da forma contam como "não pode": o link não aparece, nunca aparece por engano.
export async function podeCriarEmpresa(fetcher: typeof fetch = fetch): Promise<boolean> {
	try {
		const resposta = await fetcher('/empresas/pode-criar', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
		if (!resposta.ok) return false;
		const corpo: unknown = await resposta.json();
		return typeof corpo === 'object' && corpo !== null && 'pode_criar' in corpo && corpo.pode_criar === true;
	} catch {
		return false;
	}
}
