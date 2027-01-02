import type { EmpresaEscopo, LinkDoMenu } from '../escopo/escopo';

// Ações de cadastro da lista de fazendas (spec 022): montadas só com o que o servidor mandou no `/escopo`.
// Sem a flag da permissão, o link não aparece (a rota continua protegida no servidor; esconder não é a barreira).
export function acoesDaEmpresa(empresa: EmpresaEscopo): LinkDoMenu[] {
	const acoes: LinkDoMenu[] = [];
	if (empresa.menu.nova_fazenda) {
		acoes.push({ rotulo: 'Nova fazenda', href: `/empresa/${empresa.id}/nova-fazenda` });
	}
	if (empresa.menu.editar_empresa) {
		acoes.push({ rotulo: 'Editar empresa', href: `/empresa/${empresa.id}/editar` });
	}
	if (empresa.menu.novo_cartorio) {
		acoes.push({ rotulo: 'Novo cartório', href: `/empresa/${empresa.id}/novo-cartorio` });
	}
	if (empresa.menu.arquivar) {
		acoes.push({ rotulo: 'Arquivar empresa', href: `/empresa/${empresa.id}/arquivar` });
	}
	return acoes;
}

export function acoesDaFazenda(
	empresas: EmpresaEscopo[],
	empresaId: number,
	fazendaId: number
): LinkDoMenu[] {
	const empresa = empresas.find((item) => item.id === empresaId);
	const fazenda = empresa?.fazendas.find((item) => item.id === fazendaId);
	if (empresa === undefined || fazenda === undefined) return [];
	const acoes: LinkDoMenu[] = [];
	if (fazenda.menu.renomear_fazenda) {
		acoes.push({
			rotulo: 'Renomear fazenda',
			href: `/empresa/${empresaId}/fazenda/${fazendaId}/renomear`
		});
	}
	if (fazenda.menu.nova_sub_area) {
		acoes.push({
			rotulo: 'Nova sub-área',
			href: `/empresa/${empresaId}/fazenda/${fazendaId}/nova-sub-area`
		});
	}
	if (fazenda.menu.lancar_matricula) {
		acoes.push({
			rotulo: 'Lançar matrícula',
			href: `/empresa/${empresaId}/fazenda/${fazendaId}/lancar-matricula`
		});
	}
	if (fazenda.menu.camadas_pendentes) {
		acoes.push({
			rotulo: 'Camadas pendentes',
			href: `/empresa/${empresaId}/fazenda/${fazendaId}/camadas-pendentes`
		});
	}
	if (fazenda.menu.arquivar) {
		acoes.push({
			rotulo: 'Arquivar fazenda',
			href: `/empresa/${empresaId}/fazenda/${fazendaId}/arquivar`
		});
	}
	return acoes;
}
