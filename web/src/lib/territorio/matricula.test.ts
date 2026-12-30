import { describe, expect, it } from 'vitest';
import {
	lerArea,
	lerCartorioId,
	lerIdPositivo,
	lerMotivo,
	LIMITES,
	validarCns,
	validarTexto,
	validarUf
} from './matricula';

describe('ids vindos de URL e do campo de cartório', () => {
	it('aceita inteiro positivo na forma', () => {
		expect(lerIdPositivo('12')).toBe(12);
		expect(lerIdPositivo(' 7 ')).toBe(7);
		expect(lerCartorioId('12')).toEqual({ ok: true, valor: 12 });
	});

	it('recusa vazio, zero, negativo, decimal, letra e ausente (caminho infeliz)', () => {
		for (const valor of ['0', '-1', '1.5', 'abc', '1e3', '', null, undefined]) {
			expect(lerIdPositivo(valor)).toBeNull();
		}
		expect(lerCartorioId('')).toEqual({ ok: false, mensagem: 'Informe o número do cartório cadastrado.' });
		expect(lerCartorioId('x').ok).toBe(false);
	});
});

describe('área em hectares', () => {
	it('aceita vírgula e ponto decimal e converte para número', () => {
		expect(lerArea('12,5')).toEqual({ ok: true, valor: 12.5 });
		expect(lerArea('0.25')).toEqual({ ok: true, valor: 0.25 });
		expect(lerArea('0')).toEqual({ ok: true, valor: 0 });
	});

	it('recusa vazio, negativo, NaN, notação científica e valor acima do limite (ausente não vira 0)', () => {
		for (const valor of ['', '   ', '-3', 'NaN', 'Infinity', '1e3', '12a', '10000000000', ',5']) {
			const resultado = lerArea(valor);
			expect(resultado.ok, valor).toBe(false);
		}
		expect(lerArea('')).toEqual({ ok: false, mensagem: 'Informe a área em hectares.' });
	});
});

describe('textos obrigatórios e limites do servidor', () => {
	it('vazio ou só espaço é recusado; no limite passa; acima do limite é recusado', () => {
		expect(validarTexto('   ', 'O perímetro', LIMITES.perimetro)).toBe('Informe o perímetro.');
		expect(validarTexto('a'.repeat(200), 'A titularidade', 200)).toBeNull();
		expect(validarTexto('a'.repeat(201), 'A titularidade', 200)).toBe('A titularidade: passa de 200 caracteres.');
	});

	it('conta caracteres, não bytes; NUL é recusado', () => {
		expect(validarTexto('ç'.repeat(200), 'A titularidade', 200)).toBeNull();
		expect(validarTexto('abc\u0000', 'A titularidade', 200)).toBe('A titularidade: caractere inválido.');
	});

	it('motivo em branco é ausente (null), não texto vazio; motivo preenchido passa aparado', () => {
		expect(lerMotivo('   ')).toEqual({ ok: true, valor: null });
		expect(lerMotivo(' Revisão ')).toEqual({ ok: true, valor: 'Revisão' });
		expect(lerMotivo('m'.repeat(501)).ok).toBe(false);
	});
});

describe('UF e CNS do cartório', () => {
	it('aceita duas maiúsculas e seis dígitos', () => {
		expect(validarUf('MG')).toBeNull();
		expect(validarCns('123456')).toBeNull();
	});

	it('recusa minúscula (não converte), letra, tamanho errado e vazio', () => {
		expect(validarUf('mg')).not.toBeNull();
		expect(validarUf('M')).not.toBeNull();
		expect(validarUf('')).not.toBeNull();
		expect(validarCns('12345')).not.toBeNull();
		expect(validarCns('12345a')).not.toBeNull();
		expect(validarCns('')).not.toBeNull();
	});
});
