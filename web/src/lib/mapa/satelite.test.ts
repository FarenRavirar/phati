import { describe, expect, it } from 'vitest';
import { ligarUmaVez } from './satelite';

// Promessa que o teste resolve à mão, para simular criarFundo ainda em curso.
function adiada<T>() {
	let resolver!: (valor: T) => void;
	const promessa = new Promise<T>((r) => (resolver = r));
	return { promessa, resolver };
}

describe('ligarUmaVez (satélite)', () => {
	it('dois cliques antes de a ligação resolver disparam uma só ligação', async () => {
		const espera = adiada<boolean>();
		let chamadas = 0;
		const clicar = ligarUmaVez(() => {
			chamadas += 1;
			return espera.promessa;
		});
		const primeiro = clicar();
		const segundo = clicar();
		expect(chamadas).toBe(1);
		espera.resolver(true);
		await Promise.all([primeiro, segundo]);
		expect(chamadas).toBe(1);
	});

	it('depois de ligado, novos cliques não ligam de novo', async () => {
		let chamadas = 0;
		const clicar = ligarUmaVez(async () => {
			chamadas += 1;
			return true;
		});
		await clicar();
		await clicar();
		expect(chamadas).toBe(1);
	});

	it('falha (retorna false) libera nova tentativa', async () => {
		const resultados = [false, true];
		let chamadas = 0;
		const clicar = ligarUmaVez(async () => {
			chamadas += 1;
			return resultados.shift() ?? false;
		});
		await clicar();
		await clicar();
		await clicar();
		expect(chamadas).toBe(2);
	});

	it('ligação que lança erro libera nova tentativa e repassa o erro', async () => {
		let chamadas = 0;
		const clicar = ligarUmaVez(async () => {
			chamadas += 1;
			if (chamadas === 1) throw new Error('rede');
			return true;
		});
		await expect(clicar()).rejects.toThrow('rede');
		await clicar();
		expect(chamadas).toBe(2);
	});
});
