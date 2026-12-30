import { describe, expect, it } from 'vitest';
import { montarCorpoCartorio, montarCorpoMatricula, montarCorpoVersao, montarCorpoVigencia } from './corpos';

const cartorioOk = { nome: ' 1º Ofício ', comarca: ' Uberaba ', uf: ' MG ', cns: ' 123456 ' };
const matriculaOk = {
	cartorio: ' 12 ',
	numero: ' 4455 ',
	perimetro: ' Norte: cerca ',
	area: '12,5',
	titularidade: ' Fulano ',
	motivo: ''
};
const versaoOk = { perimetro: 'Sul: rio', area: '3.25', titularidade: 'Beltrano', motivo: '  ' };

describe('montarCorpoCartorio', () => {
	it('feliz: campos aparados no corpo do contrato', () => {
		expect(montarCorpoCartorio(cartorioOk)).toEqual({
			ok: true,
			corpo: { nome: '1º Ofício', comarca: 'Uberaba', uf: 'MG', cns: '123456' }
		});
	});

	it('infeliz: o primeiro erro na ordem dos campos aparece', () => {
		expect(montarCorpoCartorio({ ...cartorioOk, nome: '   ', uf: 'x' })).toEqual({
			ok: false,
			mensagem: 'Informe o nome.'
		});
		expect(montarCorpoCartorio({ ...cartorioOk, comarca: '' })).toEqual({ ok: false, mensagem: 'Informe a comarca.' });
		expect(montarCorpoCartorio({ ...cartorioOk, uf: 'mg' })).toEqual({
			ok: false,
			mensagem: 'UF: informe duas letras maiúsculas (ex.: MG).'
		});
		expect(montarCorpoCartorio({ ...cartorioOk, cns: '12345' })).toEqual({ ok: false, mensagem: 'CNS: informe os seis dígitos.' });
	});

	it('infeliz: nome com caractere NUL é recusado antes do envio', () => {
		const resultado = montarCorpoCartorio({ ...cartorioOk, nome: 'A\u0000B' });
		expect(resultado.ok).toBe(false);
	});

	it('nome com menor ou maior legítimo é preservado; tag HTML é recusada com erro claro', () => {
		const legitimo = montarCorpoCartorio({ ...cartorioOk, nome: 'Área < 5 ha' });
		expect(legitimo.ok && legitimo.corpo.nome).toBe('Área < 5 ha');
		expect(montarCorpoCartorio({ ...cartorioOk, nome: 'Cartório <b>Boa</b>' })).toEqual({
			ok: false,
			mensagem: 'O nome não pode conter marcação HTML (tags).'
		});
	});
});

describe('montarCorpoMatricula', () => {
	it('feliz: área com vírgula vira número; motivo em branco vira null; corpo do contrato', () => {
		expect(montarCorpoMatricula(matriculaOk)).toEqual({
			ok: true,
			corpo: {
				cartorio_id: 12,
				numero: '4455',
				perimetro: 'Norte: cerca',
				area_ha: 12.5,
				titularidade: 'Fulano',
				motivo: null
			}
		});
	});

	it('infeliz: área numérica obrigatória; vazio e letra não viram zero', () => {
		expect(montarCorpoMatricula({ ...matriculaOk, area: '' })).toEqual({ ok: false, mensagem: 'Informe a área em hectares.' });
		expect(montarCorpoMatricula({ ...matriculaOk, area: 'dez' })).toEqual({
			ok: false,
			mensagem: 'Área: use só números, com vírgula ou ponto decimal.'
		});
	});

	it('infeliz: cartório fora da forma e campos obrigatórios vazios são recusados na ordem', () => {
		expect(montarCorpoMatricula({ ...matriculaOk, cartorio: '0' })).toEqual({
			ok: false,
			mensagem: 'Cartório: selecione um cartório da lista.'
		});
		expect(montarCorpoMatricula({ ...matriculaOk, numero: ' ', area: '' })).toEqual({
			ok: false,
			mensagem: 'Informe o número da matrícula.'
		});
		expect(montarCorpoMatricula({ ...matriculaOk, titularidade: '' })).toEqual({
			ok: false,
			mensagem: 'Informe a titularidade.'
		});
	});

	it('feliz: motivo preenchido é mandado aparado', () => {
		const resultado = montarCorpoMatricula({ ...matriculaOk, motivo: ' Compra ' });
		expect(resultado.ok && resultado.corpo.motivo).toBe('Compra');
	});
});

describe('montarCorpoVersao (ajustar matrícula)', () => {
	it('feliz: sem número nem cartório; motivo em branco vira null', () => {
		expect(montarCorpoVersao(versaoOk)).toEqual({
			ok: true,
			corpo: { perimetro: 'Sul: rio', area_ha: 3.25, titularidade: 'Beltrano', motivo: null }
		});
	});

	it('infeliz: área vazia e perímetro em branco são recusados', () => {
		expect(montarCorpoVersao({ ...versaoOk, area: '   ' })).toEqual({ ok: false, mensagem: 'Informe a área em hectares.' });
		expect(montarCorpoVersao({ ...versaoOk, perimetro: '' })).toEqual({ ok: false, mensagem: 'Informe o perímetro.' });
	});

	it('infeliz: área negativa não passa', () => {
		expect(montarCorpoVersao({ ...versaoOk, area: '-1' }).ok).toBe(false);
	});
});

describe('montarCorpoVigencia (tornar vigente)', () => {
	it('feliz: envia versao_id numérico e justificativa aparada', () => {
		expect(montarCorpoVigencia({ versao: ' 9 ', justificativa: '  Revisão aprovada.  ' })).toEqual({
			ok: true,
			corpo: { versao_id: 9, justificativa: 'Revisão aprovada.' }
		});
	});

	it('infeliz: versão fora da forma (zero, letra, vazia) é recusada', () => {
		for (const versao of ['0', 'x', '']) {
			expect(montarCorpoVigencia({ versao, justificativa: 'ok' })).toEqual({
				ok: false,
				mensagem: 'Versão: informe o número da versão (ex.: 9).'
			});
		}
	});

	it('infeliz: justificativa vazia é recusada e a versão é checada antes', () => {
		expect(montarCorpoVigencia({ versao: '9', justificativa: '   ' })).toEqual({
			ok: false,
			mensagem: 'Informe a justificativa.'
		});
		expect(montarCorpoVigencia({ versao: '', justificativa: '' })).toEqual({
			ok: false,
			mensagem: 'Versão: informe o número da versão (ex.: 9).'
		});
	});
});
