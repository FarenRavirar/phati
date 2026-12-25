// Texto da consulta sem feição (espelho de mapa.js: mostrarConsulta :456-469 e formatarCoordenada :187).
export const TEXTO_FICHA_VAZIA = 'A ficha, as fontes e as ressalvas aparecem aqui.';

const formatar = (valor: number) => valor.toLocaleString('pt-BR', { minimumFractionDigits: 5, maximumFractionDigits: 5 });

export function textoDasCoordenadasDaConsulta(lat: number, lng: number) {
	return `Latitude ${formatar(lat)}, longitude ${formatar(lng)}`;
}
