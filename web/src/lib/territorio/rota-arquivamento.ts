import { error } from '@sveltejs/kit';
import { lerId } from './escrita';

// Loads das rotas de arquivar/desarquivar: o id hostil ou fora da forma vira 404 do kit (o acesso é do servidor).
type Parametros = Partial<Record<'empresa' | 'fazenda' | 'sub_area', string>>;

export function carregarEmpresa({ params }: { params: Parametros }) {
	if (lerId(params.empresa) === null) error(404, 'Não encontrado');
	return {};
}

export function carregarFazenda({ params }: { params: Parametros }) {
	if (lerId(params.empresa) === null || lerId(params.fazenda) === null) error(404, 'Não encontrado');
	return {};
}

export function carregarSubarea({ params }: { params: Parametros }) {
	if (lerId(params.empresa) === null || lerId(params.fazenda) === null || lerId(params.sub_area) === null) {
		error(404, 'Não encontrado');
	}
	return {};
}
