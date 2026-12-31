import { describe, expect, it } from 'vitest';
import {
	buscarCartorios,
	buscarPodeAprovar,
	formatarUtc,
	lerArea,
	lerCartorioId,
	lerCartorios,
	lerIdPositivo,
	lerMotivo,
	LIMITES,
	temMarcacaoHtml,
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
		expect(lerCartorioId('')).toEqual({ ok: false, mensagem: 'Selecione o cartório.' });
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

describe('marcação HTML em nome (tag recusada; menor e maior legítimos preservados)', () => {
	it('recusa só tag e preserva menor e maior soltos como digitados', () => {
		for (const texto of ['<script>alert(1)</script>', 'Fazenda <b>Boa</b>', '</span>', '<!-- x -->', '<>']) {
			expect(temMarcacaoHtml(texto), texto).toBe(true);
		}
		for (const texto of ['Área < 5 ha', 'Lote > 2', 'x < y > z', 'Fazenda Sede']) {
			expect(temMarcacaoHtml(texto), texto).toBe(false);
		}
	});
});

describe('cartórios da empresa para o lançamento', () => {
	const corpo = { cartorios: [{ id: 12, nome: '1º Ofício', cns: '123456' }] };
	const resposta = (status: number, body: unknown): Response =>
		new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

	it('feliz: valida a lista do servidor e devolve id, nome e CNS', async () => {
		expect(lerCartorios(corpo)).toEqual([{ id: 12, nome: '1º Ofício', cns: '123456' }]);
		const fetcher = (async () => resposta(200, corpo)) as typeof fetch;
		expect(await buscarCartorios('10', fetcher)).toEqual([{ id: 12, nome: '1º Ofício', cns: '123456' }]);
	});

	it('infeliz: corpo fora da forma, id inválido, 404 e falha de rede viram null (nunca lista inventada)', async () => {
		expect(lerCartorios({})).toBeNull();
		expect(lerCartorios({ cartorios: [{ id: 0, nome: 'X', cns: '123456' }] })).toBeNull();
		expect(lerCartorios({ cartorios: [{ id: 12, nome: 'X', cns: 123456 }] })).toBeNull();
		const negado = (async () => resposta(404, {})) as typeof fetch;
		expect(await buscarCartorios('10', negado)).toBeNull();
		const caido = (async () => {
			throw new TypeError('rede');
		}) as typeof fetch;
		expect(await buscarCartorios('10', caido)).toBeNull();
	});
});

describe('pode_aprovar por matrícula vindo do servidor', () => {
	const resposta = (status: number, body: unknown): Response =>
		new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

	it('feliz: busca pelo id da matrícula e devolve o booleano validado', async () => {
		let url = '';
		const fetcher = (async (alvo: string) => {
			url = alvo;
			return resposta(200, { pode_aprovar: true });
		}) as unknown as typeof fetch;
		expect(await buscarPodeAprovar('30', fetcher)).toEqual({ ok: true, pode: true });
		expect(url).toBe('/matricula/30/pode-aprovar');
	});

	it('negado: só false ou 404 viram negado; corpo fora da forma e falha de rede viram erro', async () => {
		expect(await buscarPodeAprovar('30', (async () => resposta(200, { pode_aprovar: false })) as typeof fetch)).toEqual({ ok: true, pode: false });
		expect(await buscarPodeAprovar('30', (async () => resposta(404, {})) as typeof fetch)).toEqual({ ok: true, pode: false });
		expect(await buscarPodeAprovar('30', (async () => resposta(200, { pode_aprovar: 'sim' })) as typeof fetch)).toEqual({ ok: false, motivo: 'falha' });
		expect(await buscarPodeAprovar('30', (async () => resposta(200, null)) as typeof fetch)).toEqual({ ok: false, motivo: 'falha' });
		expect(
			await buscarPodeAprovar('30', (async () => {
				throw new TypeError('rede');
			}) as typeof fetch)
		).toEqual({ ok: false, motivo: 'falha' });
	});

	it('500 e sessão vencida viram erro, nunca negação de permissão', async () => {
		expect(await buscarPodeAprovar('30', (async () => resposta(500, {})) as typeof fetch)).toEqual({ ok: false, motivo: 'falha' });
		const redirecionada = resposta(200, {});
		Object.defineProperty(redirecionada, 'redirected', { value: true });
		Object.defineProperty(redirecionada, 'url', { value: 'https://geo.local/entrar?aviso=sessao_expirada' });
		expect(await buscarPodeAprovar('30', (async () => redirecionada) as typeof fetch)).toEqual({ ok: false, motivo: 'sessao' });
	});
});

describe('data UTC do servidor', () => {
	it('feliz: formata YYYY-MM-DDTHH:MM:SSZ sem converter de fuso', () => {
		expect(formatarUtc('2026-12-28T14:30:05Z')).toBe('28/12/2026 14:30 UTC');
	});

	it('infeliz: formato fora de UTC vira null', () => {
		expect(formatarUtc('2026-12-28 14:30')).toBeNull();
		expect(formatarUtc('')).toBeNull();
	});
});
