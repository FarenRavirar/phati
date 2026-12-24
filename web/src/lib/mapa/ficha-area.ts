// Ficha da área escolhida na Divisão (`?area=` da fazenda; Django `fazenda_ficha_corpo`). O id da URL é dado externo: só
// número positivo de até 18 dígitos entra (como `TAMANHO_MAXIMO_AREA` do Django). O servidor confere acesso em
// `/…/area/{id}`; aqui só se lê a forma da resposta e se monta o texto que a tela mostra.

import { SEM_INFORMACAO } from './modelo';

const AREA_POSITIVA = /^[1-9][0-9]{0,17}$/;
export const SEM_DADOS = 'Sem dados';

export function lerAreaDaUrl(bruto: string | null | undefined): number | null {
	if (typeof bruto !== 'string' || !AREA_POSITIVA.test(bruto)) return null;
	const numero = Number(bruto);
	return Number.isSafeInteger(numero) ? numero : null;
}

export function urlDaFichaDaArea(empresa: string, fazenda: string, area: number): string {
	return `/empresa/${empresa}/fazenda/${fazenda}/area/${area}`;
}

export type FichaDaArea = {
	id: number;
	nome: string;
	arquivada: boolean;
	rotuloPai: string | null;
	pai: string | null;
	area: string | null;
	cultura: string | null;
	fonte: string | null;
};

function objeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === 'object' && valor !== null && !Array.isArray(valor);
}

const texto = (valor: unknown): valor is string | null => valor === null || typeof valor === 'string';

// Resposta de `/area/{id}`. Forma errada lança erro: a tela mostra o erro da ficha, sem desenhar nada.
export function lerFichaDaArea(valor: unknown): FichaDaArea {
	if (
		!objeto(valor) ||
		typeof valor.id !== 'number' ||
		typeof valor.nome !== 'string' ||
		typeof valor.arquivada !== 'boolean' ||
		!texto(valor.rotulo_pai) ||
		!texto(valor.pai) ||
		!texto(valor.area) ||
		!texto(valor.cultura) ||
		!texto(valor.fonte)
	) {
		throw new Error('ficha da área fora da forma');
	}
	return {
		id: valor.id,
		nome: valor.nome,
		arquivada: valor.arquivada,
		rotuloPai: valor.rotulo_pai,
		pai: valor.pai,
		area: valor.area,
		cultura: valor.cultura,
		fonte: valor.fonte
	};
}

const naoVazio = (valor: string | null): string | null => (valor !== null && valor.trim() !== '' ? valor : null);

// Linhas da ficha, na ordem do Django: Área, Cultura, nível pai e Fonte. Ausente vira "Sem dados" (área) ou "Sem informação".
export function linhasDaFicha(ficha: FichaDaArea): [string, string][] {
	return [
		['Área', naoVazio(ficha.area) ?? SEM_DADOS],
		['Cultura', naoVazio(ficha.cultura) ?? SEM_INFORMACAO],
		[naoVazio(ficha.rotuloPai) ?? SEM_INFORMACAO, naoVazio(ficha.pai) ?? SEM_INFORMACAO],
		['Fonte', naoVazio(ficha.fonte) ?? SEM_INFORMACAO]
	];
}
