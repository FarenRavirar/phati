// Câmera do mapa da fazenda (espelho de mapa.js: ajustarMargem :415-420, toque em tela estreita :665, fitBounds :572 e :640).
// Recebe o mapa por parâmetro: o teste passa um mapa falso e confere as chamadas, sem MapLibre.
import { margemDaCamera, margemMudou } from './enquadramento';

export type PontoLngLat = { lng: number; lat: number };
export type MapaDaCamera = {
	getPadding(): Partial<Record<'top' | 'right' | 'bottom' | 'left', number>>;
	easeTo(opcoes: Record<string, unknown>): unknown;
	fitBounds(caixa: unknown, opcoes: Record<string, unknown>): unknown;
};

// Estreita = até 48 rem (768 px), a mesma faixa de margemDaCamera.
const estreita = (largura: number) => largura <= 768;

// Fechar, abrir ou cruzar 48 rem muda só o padding; zoom e centro ficam. Sem diferença, não anima (não corta um enquadramento em curso).
export function ajustarMargemDaCamera(mapa: MapaDaCamera, largura: number, altura: number, aberta: boolean) {
	const alvo = margemDaCamera(largura, altura, aberta);
	if (margemMudou(mapa.getPadding(), alvo)) mapa.easeTo({ padding: alvo });
}

// Toque no mapa: em tela estreita a folha cobre a metade de baixo, então o ponto tocado vai para o centro da faixa visível (mapa.js:665).
export function centralizarNoToque(mapa: MapaDaCamera, ponto: PontoLngLat, largura: number, altura: number, aberta: boolean) {
	if (!estreita(largura)) return;
	mapa.easeTo({ center: ponto, padding: margemDaCamera(largura, altura, aberta) });
}

// Enquadrar a fazenda (mapa.js:572 e :640): a margem é absoluta, não soma a que a câmera já guarda.
export function enquadrarFazenda(mapa: MapaDaCamera, caixa: unknown, largura: number, altura: number, aberta: boolean) {
	mapa.fitBounds(caixa, { padding: margemDaCamera(largura, altura, aberta), absolutePadding: true, maxZoom: 16 });
}
