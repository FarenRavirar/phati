import { describe, expect, it, vi } from 'vitest';
import { geolocalizacaoDisponivel, MENSAGEM_SEM_POSICAO, mensagemDeErroDePosicao, pedirPosicao } from './posicao';

describe('posição do aparelho (R24, paridade com mapa.js:190-205)', () => {
	it('só há geolocalização em contexto seguro com a API do navegador', () => {
		expect(geolocalizacaoDisponivel({ isSecureContext: true, navigator: { geolocation: {} } })).toBe(true);
		expect(geolocalizacaoDisponivel({ isSecureContext: false, navigator: { geolocation: {} } })).toBe(false);
		expect(geolocalizacaoDisponivel({ isSecureContext: true, navigator: {} })).toBe(false);
		expect(geolocalizacaoDisponivel({ isSecureContext: true })).toBe(false);
	});

	it('a mensagem sem geolocalização é a do Django', () => {
		expect(MENSAGEM_SEM_POSICAO).toBe('A posição do aparelho só funciona em conexão segura (HTTPS) e em navegador com localização.');
	});

	it('cada código de erro tem a sua mensagem; ausente ou desconhecido cai na genérica', () => {
		expect(mensagemDeErroDePosicao({ code: 1 })).toBe('Permissão de localização negada. O mapa segue como está.');
		expect(mensagemDeErroDePosicao({ code: 3 })).toBe('Tempo esgotado ao obter a posição. Tente de novo.');
		expect(mensagemDeErroDePosicao({ code: 2 })).toBe('Não foi possível obter a posição do aparelho.');
		expect(mensagemDeErroDePosicao(null)).toBe('Não foi possível obter a posição do aparelho.');
		expect(mensagemDeErroDePosicao(undefined)).toBe('Não foi possível obter a posição do aparelho.');
	});

	it('pede a posição com timeout 10000 e maximumAge 60000, e devolve [lon, lat] no acerto', () => {
		const getCurrentPosition = vi.fn((ok: (p: { coords: { longitude: number; latitude: number } }) => void, _erro: unknown, _opcoes: unknown) =>
			ok({ coords: { longitude: -48.1, latitude: -15.2 } })
		);
		const aoAcertar = vi.fn();
		const aoFalhar = vi.fn();
		pedirPosicao({ getCurrentPosition }, aoAcertar, aoFalhar);
		expect(getCurrentPosition.mock.calls[0][2]).toEqual({ timeout: 10000, maximumAge: 60000 });
		expect(aoAcertar).toHaveBeenCalledWith([-48.1, -15.2]);
		expect(aoFalhar).not.toHaveBeenCalled();
	});

	it('negativo: falha do navegador chega como mensagem por código, sem acertar', () => {
		const getCurrentPosition = vi.fn((_ok: unknown, erro: (e: { code: number }) => void) => erro({ code: 1 }));
		const aoAcertar = vi.fn();
		const aoFalhar = vi.fn();
		pedirPosicao({ getCurrentPosition }, aoAcertar, aoFalhar);
		expect(aoAcertar).not.toHaveBeenCalled();
		expect(aoFalhar).toHaveBeenCalledWith('Permissão de localização negada. O mapa segue como está.');
	});
});
