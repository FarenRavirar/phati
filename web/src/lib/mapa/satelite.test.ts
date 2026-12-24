import { describe, expect, it } from 'vitest';
import { ancoraDosDados, criarLigacaoDoSatelite } from './satelite';

// Promessa que o teste resolve à mão, para simular criarFundo ainda em curso.
function adiada<T>() {
	let resolver!: (valor: T) => void;
	const promessa = new Promise<T>((r) => (resolver = r));
	return { promessa, resolver };
}

describe('criarLigacaoDoSatelite (satélite)', () => {
	it('dois cliques antes de a ligação resolver disparam uma só ligação', async () => {
		const espera = adiada<boolean>();
		let chamadas = 0;
		const satelite = criarLigacaoDoSatelite(() => {
			chamadas += 1;
			return espera.promessa;
		});
		const primeiro = satelite.clicar();
		const segundo = satelite.clicar();
		expect(chamadas).toBe(1);
		espera.resolver(true);
		await Promise.all([primeiro, segundo]);
		expect(chamadas).toBe(1);
	});

	it('depois de ligado, um novo clique volta a chamar ligar (o ligar ignora o que já está ligado)', async () => {
		let chamadas = 0;
		const satelite = criarLigacaoDoSatelite(async () => {
			chamadas += 1;
			return true;
		});
		await satelite.clicar();
		await satelite.clicar();
		expect(chamadas).toBe(2);
	});

	it('falha (retorna false) libera nova tentativa', async () => {
		const resultados = [false, true];
		let chamadas = 0;
		const satelite = criarLigacaoDoSatelite(async () => {
			chamadas += 1;
			return resultados.shift() ?? false;
		});
		await satelite.clicar();
		await satelite.clicar();
		await satelite.clicar();
		expect(chamadas).toBe(3);
	});

	it('ligação que lança erro libera nova tentativa e repassa o erro', async () => {
		let chamadas = 0;
		const satelite = criarLigacaoDoSatelite(async () => {
			chamadas += 1;
			if (chamadas === 1) throw new Error('rede');
			return true;
		});
		await expect(satelite.clicar()).rejects.toThrow('rede');
		await satelite.clicar();
		expect(chamadas).toBe(2);
	});

	it('satélite, neutro e satélite de novo com a criação em curso: a última escolha (satélite) liga ao fim', async () => {
		const espera = adiada<boolean>();
		const validos: (() => boolean)[] = [];
		const satelite = criarLigacaoDoSatelite((valido) => {
			validos.push(valido);
			return validos.length === 1 ? espera.promessa : Promise.resolve(true);
		});
		const primeiro = satelite.clicar();
		satelite.cancelar();
		const segundo = satelite.clicar();
		espera.resolver(false);
		await Promise.all([primeiro, segundo]);
		expect(validos).toHaveLength(2);
		expect(validos[0]()).toBe(false);
		expect(validos[1]()).toBe(true);
	});

	it('neutro pedido durante a ligação descarta o clique pendente anterior (não liga o satélite)', async () => {
		const espera = adiada<boolean>();
		const validos: (() => boolean)[] = [];
		const satelite = criarLigacaoDoSatelite((valido) => {
			validos.push(valido);
			return espera.promessa;
		});
		const primeiro = satelite.clicar();
		void satelite.clicar();
		satelite.cancelar();
		espera.resolver(true);
		await Promise.all([primeiro]);
		expect(validos).toHaveLength(1);
		expect(validos[0]()).toBe(false);
	});

	it('fundo neutro pedido durante a ligação faz aindaValido virar falso (a ligação não liga o satélite)', async () => {
		const espera = adiada<boolean>();
		let aindaValido: (() => boolean) | undefined;
		const satelite = criarLigacaoDoSatelite((valido) => {
			aindaValido = valido;
			return espera.promessa;
		});
		const ligacao = satelite.clicar();
		expect(aindaValido?.()).toBe(true);
		satelite.cancelar();
		expect(aindaValido?.()).toBe(false);
		espera.resolver(false);
		await ligacao;
	});
});

describe('ancoraDosDados (ordem fundo, rasters, vetores, alertas)', () => {
	it('satélite depois do raster fica abaixo do raster: a âncora é o raster', () => {
		expect(ancoraDosDados(['raster-3', 'camada-10', 'alertas-destaque-area'])).toBe('raster-3');
	});

	it('sem vetor, a âncora é o raster ou o alerta; sem nada, indefinida (vai por cima)', () => {
		expect(ancoraDosDados(['raster-3', 'alertas-destaque-area'])).toBe('raster-3');
		expect(ancoraDosDados(['alertas-destaque-area'])).toBe('alertas-destaque-area');
		expect(ancoraDosDados(['fundo-online-tiles'])).toBeUndefined();
	});
});
