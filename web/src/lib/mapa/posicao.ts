// Posição do aparelho (R24): só depois do toque, só no navegador, nunca enviada ao servidor.
// Paridade com o Django (servidor/projeto/static/projeto/mapa.js:190-205 e :680): mesmas opções e mesmas mensagens.

export const MENSAGEM_SEM_POSICAO = 'A posição do aparelho só funciona em conexão segura (HTTPS) e em navegador com localização.';

export function geolocalizacaoDisponivel(ambiente: { isSecureContext?: boolean; navigator?: { geolocation?: unknown } }): boolean {
	return Boolean(ambiente.isSecureContext && ambiente.navigator?.geolocation);
}

export function mensagemDeErroDePosicao(erro: { code?: number } | null | undefined): string {
	if (erro?.code === 1) return 'Permissão de localização negada. O mapa segue como está.';
	if (erro?.code === 3) return 'Tempo esgotado ao obter a posição. Tente de novo.';
	return 'Não foi possível obter a posição do aparelho.';
}

type Coordenadas = { longitude: number; latitude: number };

// `aoAcertar` recebe [lon, lat]; `aoFalhar` recebe a mensagem já pronta para a pessoa.
export function pedirPosicao(
	geolocalizacao: { getCurrentPosition: (ok: (p: { coords: Coordenadas }) => void, erro: (e: { code?: number }) => void, opcoes: PositionOptions) => void },
	aoAcertar: (centro: [number, number]) => void,
	aoFalhar: (mensagem: string) => void
): void {
	geolocalizacao.getCurrentPosition(
		(posicao) => aoAcertar([posicao.coords.longitude, posicao.coords.latitude]),
		(erro) => aoFalhar(mensagemDeErroDePosicao(erro)),
		{ timeout: 10000, maximumAge: 60000 }
	);
}
