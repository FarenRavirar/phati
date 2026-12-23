import { describe, expect, it } from 'vitest';
import { unicoTitulo } from './titulo';

// Sonar (PageWithoutTitleCheck) e regra do produto: cada página do build tem exatamente um <title>.
const PADRAO = '<title>GeoPortal</title>';
const CASCA = `<head>${PADRAO}<script>x</script></head>`;

describe('unicoTitulo (um só <title> por página do build)', () => {
	it('com título próprio na página, tira o padrão da casca e mantém o próprio', () => {
		const html = `<head>${PADRAO}<title>Entrar · GeoPortal</title></head>`;
		expect(unicoTitulo(html)).toBe('<head><title>Entrar · GeoPortal</title></head>');
	});

	it('sem título próprio (só a casca), mantém o padrão', () => {
		expect(unicoTitulo(CASCA)).toBe(CASCA);
	});

	it('HTML sem nenhum título continua igual (caso infeliz)', () => {
		const html = '<head><meta charset="utf-8" /></head>';
		expect(unicoTitulo(html)).toBe(html);
	});
});
