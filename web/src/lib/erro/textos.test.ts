import { describe, expect, it } from 'vitest';
import { textosDeErro } from './textos';

describe('textosDeErro (páginas de erro no molde da casca)', () => {
	it('caminho feliz: 404, 403, 400 e 500 têm os textos do Django', () => {
		expect(textosDeErro(404).titulo).toBe('Página não encontrada');
		expect(textosDeErro(403).titulo).toBe('Acesso negado');
		expect(textosDeErro(400).titulo).toBe('Pedido inválido');
		expect(textosDeErro(500).titulo).toBe('Erro no servidor');
	});

	it('caminho infeliz: 503 cai no texto de erro do servidor, não no genérico', () => {
		expect(textosDeErro(503).titulo).toBe('Erro no servidor');
	});

	it('caminho infeliz: status fora da lista usa o texto genérico, sem causa inventada', () => {
		expect(textosDeErro(401)).toEqual({ titulo: 'Algo deu errado', aviso: 'Tente de novo em instantes.' });
	});
});
