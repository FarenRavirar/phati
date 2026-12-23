import { describe, expect, it } from 'vitest';
import { sessaoVencida, urlDeLoginPorSessao } from './sessao';

const resposta = (url: string, redirected: boolean) => ({ url, redirected });

describe('sessaoVencida', () => {
	it('caminho feliz: resposta direta, sem redirect, não é sessão vencida', () => {
		expect(sessaoVencida(resposta('https://geo.local/empresa/1/fazenda/2/catalogo', false))).toBe(false);
	});

	it('sessão vencida: redirect final para /entrar é detectado mesmo com status 200', () => {
		expect(sessaoVencida(resposta('https://geo.local/entrar?aviso=sessao_expirada', true))).toBe(true);
	});

	it('redirect para outro caminho não é sessão vencida', () => {
		expect(sessaoVencida(resposta('https://geo.local/empresa/1/fazenda/2/camadas.geojson', true))).toBe(false);
	});

	it('URL malformada não derruba a tela: trata como não vencida', () => {
		expect(sessaoVencida(resposta('http://[ruim', true))).toBe(false);
	});
});

describe('urlDeLoginPorSessao', () => {
	it('leva ao login com aviso e o caminho codificado para voltar', () => {
		expect(urlDeLoginPorSessao('/empresa/1/fazenda/2?x=a b')).toBe(
			'/entrar?aviso=sessao_expirada&proximo=%2Fempresa%2F1%2Ffazenda%2F2%3Fx%3Da%20b'
		);
	});
});
