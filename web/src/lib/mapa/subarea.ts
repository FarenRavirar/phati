// Página da sub-área (spec 012 "Sub-área"; Django `sub_area`). Ids da URL são dado externo: recusa o que não é número positivo
// antes de pedir. O servidor confere acesso (fazenda_tem_acesso e RLS); aqui só se lê a forma da resposta de /dados.

import { lerArvore, type NoArvore } from './arvore';
import { SEM_INFORMACAO } from './modelo';

const ID_POSITIVO = /^[1-9]\d{0,18}$/;

export function lerParametrosDaSubarea(
	parametros: Partial<Record<'empresa' | 'fazenda' | 'sub_area', string>>
): { empresa: string; fazenda: string; subArea: string } | null {
	const empresa = parametros.empresa ?? '';
	const fazenda = parametros.fazenda ?? '';
	const subArea = parametros.sub_area ?? '';
	return ID_POSITIVO.test(empresa) && ID_POSITIVO.test(fazenda) && ID_POSITIVO.test(subArea)
		? { empresa, fazenda, subArea }
		: null;
}

export function urlDaSubarea(empresa: string, fazenda: string, subArea: number | string): string {
	return `/empresa/${empresa}/fazenda/${fazenda}/sub-area/${subArea}`;
}

export type DadosSubarea = {
	id: number;
	nome: string;
	nivel: number;
	nomeNivel: string | null;
	paiId: number | null;
	arquivada: boolean;
	menu: { cadastrarDentro: boolean; renomear: boolean; arquivar: boolean; desarquivar: boolean };
	dentro: NoArvore[];
};

function objeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === 'object' && valor !== null && !Array.isArray(valor);
}

// Resposta de /dados. Forma errada lança erro: a página mostra o estado de erro, sem desenhar nada.
export function lerDadosSubarea(valor: unknown): DadosSubarea {
	if (
		!objeto(valor) ||
		typeof valor.id !== 'number' ||
		typeof valor.nome !== 'string' ||
		typeof valor.nivel !== 'number' ||
		!Number.isInteger(valor.nivel) ||
		(valor.nome_nivel !== null && typeof valor.nome_nivel !== 'string') ||
		(valor.pai_id !== null && typeof valor.pai_id !== 'number') ||
		typeof valor.arquivada !== 'boolean' ||
		!objeto(valor.menu) ||
		typeof valor.menu.cadastrar_dentro !== 'boolean' ||
		typeof valor.menu.renomear !== 'boolean' ||
		typeof valor.menu.arquivar !== 'boolean' ||
		typeof valor.menu.desarquivar !== 'boolean'
	) {
		throw new Error('sub-área fora da forma');
	}
	return {
		id: valor.id,
		nome: valor.nome,
		nivel: valor.nivel,
		nomeNivel: valor.nome_nivel,
		paiId: valor.pai_id,
		arquivada: valor.arquivada,
		menu: {
			cadastrarDentro: valor.menu.cadastrar_dentro,
			renomear: valor.menu.renomear,
			arquivar: valor.menu.arquivar,
			desarquivar: valor.menu.desarquivar
		},
		dentro: lerArvore({ arvore: valor.arvore })
	};
}

// Nome do nível configurado; sem nome cadastrado, "Sem informação" (nunca o número inventado).
export function rotuloDoNivel(nomeNivel: string | null): string {
	return nomeNivel && nomeNivel.trim() !== '' ? nomeNivel : SEM_INFORMACAO;
}
