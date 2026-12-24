import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

// O status vem do axum (casca de erro com o status real). Aqui o $app/state é trocado por um status fixo.
vi.mock('$app/state', () => ({ page: { status: 404 } }));

describe('página de erro da casca (P8)', () => {
	it('caminho feliz: 404 mostra o título e o aviso do Django, sem HTML cru', async () => {
		const { default: Erro } = await import('./+error.svelte');
		const { body } = render(Erro);
		expect(body).toContain('Página não encontrada');
		expect(body).toContain('Esta página não existe ou você não tem acesso a ela.');
		expect(body).toContain('href="/"');
		expect(body).not.toContain('<script>alert');
	});
});
