import { describe, expect, it } from 'vitest';
import { LARGURA_DO_PAINEL, margemDaCamera, margemDoEnquadramento, margemMudou } from './enquadramento';

describe('margemDoEnquadramento (espelho do Django)', () => {
	it('acima de 768 px reserva a faixa do painel à esquerda', () => {
		expect(margemDoEnquadramento(1280, 720)).toEqual({ top: 24, right: 24, bottom: 24, left: LARGURA_DO_PAINEL });
	});

	it('em 768 px exatos ainda usa a faixa de baixo (o corte é acima de 768)', () => {
		expect(margemDoEnquadramento(768, 568)).toEqual({ top: 24, right: 24, left: 24, bottom: Math.round(568 * 0.45) + 24 });
	});

	it('abaixo de 768 px a faixa de baixo tem 45% da altura mais 24', () => {
		expect(margemDoEnquadramento(320, 568)).toEqual({ top: 24, right: 24, left: 24, bottom: Math.round(568 * 0.45) + 24 });
	});

	it('altura zero (mapa ainda não medido) não gera margem negativa', () => {
		expect(margemDoEnquadramento(320, 0)).toEqual({ top: 24, right: 24, left: 24, bottom: 24 });
	});
});

describe('margemDaCamera (espelho do Django)', () => {
	it('sem ficha aberta usa a margem do layout, também em tela estreita', () => {
		expect(margemDaCamera(320, 568, false)).toEqual(margemDoEnquadramento(320, 568));
	});

	it('com ficha aberta acima de 768 px continua com a margem do layout', () => {
		expect(margemDaCamera(1280, 720, true)).toEqual(margemDoEnquadramento(1280, 720));
	});

	it('com ficha aberta em tela estreita a folha ocupa a metade de baixo (75%)', () => {
		expect(margemDaCamera(320, 568, true)).toEqual({ top: 24, right: 24, left: 24, bottom: Math.round(568 * 0.75) });
	});
});

describe('margemMudou (ajustarMargem do Django)', () => {
	const base = { top: 24, right: 24, bottom: 24, left: 336 };

	it('margens iguais não animam a câmera', () => {
		expect(margemMudou(base, { ...base })).toBe(false);
	});

	it('uma margem diferente (a folha abriu) pede o ajuste', () => {
		expect(margemMudou(base, { ...base, bottom: 426 })).toBe(true);
	});

	it('o lado esquerdo sozinho também conta', () => {
		expect(margemMudou(base, { ...base, left: 24 })).toBe(true);
	});
});
