// Abas da fazenda (spec 012 R21; Django `servidor/projeto/fazenda.py:102,195-230`): Mapa, Divisão e Camadas, como links
// `?aba=`. Aba desconhecida ou ausente cai na primeira (Mapa), como o Django. A aba Estudos fica na spec 024.

export const ABAS_DA_FAZENDA = ['mapa', 'divisao', 'camadas'] as const;
export type AbaDaFazenda = (typeof ABAS_DA_FAZENDA)[number];

const ROTULOS: Record<AbaDaFazenda, string> = { mapa: 'Mapa', divisao: 'Divisão', camadas: 'Camadas' };
// Mesmos ícones Lucide do Django (fazenda.py, `icone` de cada aba).
const ICONES: Record<AbaDaFazenda, string> = { mapa: 'map', divisao: 'git-fork', camadas: 'layers' };

export function lerAba(valor: string | null | undefined): AbaDaFazenda {
	return ABAS_DA_FAZENDA.find((aba) => aba === valor) ?? ABAS_DA_FAZENDA[0];
}

export type AbaNaBarra = { valor: AbaDaFazenda; rotulo: string; icone: string; href: string; atual: boolean; contador: number | null };

// Divisão conta sub-áreas; Camadas conta camadas; a Mapa não tem contador.
function contadorDe(
	valor: AbaDaFazenda,
	contadores: { divisao: number | null; camadas: number | null }
): number | null {
	if (valor === 'divisao') return contadores.divisao;
	if (valor === 'camadas') return contadores.camadas;
	return null;
}

// Contador só aparece quando o número é conhecido (ausente não vira zero): a Divisão conta sub-áreas, a Camadas conta camadas.
export function abasDaFazenda(
	atual: AbaDaFazenda,
	contadores: { divisao: number | null; camadas: number | null }
): AbaNaBarra[] {
	return ABAS_DA_FAZENDA.map((valor) => ({
		valor,
		rotulo: ROTULOS[valor],
		icone: ICONES[valor],
		href: `?aba=${valor}`,
		atual: valor === atual,
		contador: contadorDe(valor, contadores)
	}));
}
