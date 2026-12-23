// Ids da fazenda vindos da URL (`/empresa/[empresa]/fazenda/[fazenda]`): dado externo, validado antes de qualquer pedido.
// O servidor confere o acesso (ids_validos e fazenda_tem_acesso); aqui só se recusa o que nem é número positivo.
const ID_POSITIVO = /^[1-9][0-9]{0,18}$/;

export function lerParametrosDaFazenda(
	parametros: Partial<Record<'empresa' | 'fazenda', string>>
): { empresa: string; fazenda: string } | null {
	const empresa = parametros.empresa ?? '';
	const fazenda = parametros.fazenda ?? '';
	return ID_POSITIVO.test(empresa) && ID_POSITIVO.test(fazenda) ? { empresa, fazenda } : null;
}
