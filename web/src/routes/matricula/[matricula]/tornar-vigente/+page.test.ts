import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';
import { carregarAcesso, type EstadoCarregarAcesso } from '../../../../lib/territorio/matricula';

import { estado, sairDoLoad } from '../../../../lib/territorio/apoio-teste';
vi.mock('$app/state', async () => ({
	page: (await import('../../../../lib/territorio/apoio-teste')).paginaFalsa
}));
estado.params = { matricula: '30' } as Record<string, string>;
estado.url = 'https://local.invalido/matricula/30/tornar-vigente';

describe('tornar vigente: tela', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

	it('antes da resposta da permissão mostra carregando, sem o formulário', () => {
		const { body } = render(Pagina);
		expect(body).toContain('Tornar vigente');
		expect(body).toContain('Verificando permissão');
		expect(body).not.toContain('name="justificativa"');
	});

	it('a permissão vem do servidor por matrícula; sem pode_aprovar mostra negado sem o formulário', () => {
		expect(fonte).toContain('buscarPodeAprovar(matricula)');
		expect(fonte).toContain('{:else if !podeAprovar}');
		expect(fonte).toContain('Você não tem permissão para tornar vigente nesta matrícula.');
		expect(fonte).toMatch(/\{:else if vigente === null\}\s*<Escrita/);
		expect(fonte).toMatch(/\{#if podeAprovar === null\}[\s\S]*\{:else if !podeAprovar\}[\s\S]*\{:else if vigente === null\}/);
	});

	it('tentar de novo zera o erro anterior antes de recarregar', async () => {
		let liberaToken!: (valor: { ok: true; token: string }) => void;
		const tokenPendente = new Promise<{ ok: true; token: string }>((resolve) => {
			liberaToken = resolve;
		});
		const estado: EstadoCarregarAcesso = {
			erro: 'Falha de conexão. Tente novamente.',
			motivoFalha: 'falha',
			podeAprovar: null,
			token: ''
		};
		const recarga = carregarAcesso(
			estado,
			() => tokenPendente,
			async () => ({ ok: true, pode: true })
		);
		expect(estado.erro).toBe('');
		expect(estado.motivoFalha).toBe('');
		expect(estado.podeAprovar).toBeNull();
		liberaToken({ ok: true, token: 'abc' });
		await recarga;
		expect(estado.erro).toBe('');
		expect(estado.token).toBe('abc');
		expect(estado.podeAprovar).toBe(true);
	});

	it('falha de rede, 500 ou sessão vencida não viram sem permissão: mostra erro com tentar de novo', async () => {
		expect(fonte).toContain("let motivoFalha = $state<'' | 'sessao' | 'falha'>('');");
		expect(fonte).toContain('Não foi possível verificar a permissão. Tente novamente.');
		expect(fonte).toContain('Tentar de novo');
		expect(fonte).toContain('onclick={() => carregar()}');
		expect(fonte).toContain('Sua sessão venceu.');
		expect(fonte).toContain('motivoFalha ===');
		const estado: EstadoCarregarAcesso = { erro: '', motivoFalha: '', podeAprovar: null, token: '' };
		await carregarAcesso(
			estado,
			async () => ({ ok: false, mensagem: 'Sua sessão venceu. Entre de novo.' }),
			async () => ({ ok: false, motivo: 'sessao' })
		);
		expect(estado.podeAprovar).toBeNull();
		expect(estado.motivoFalha).toBe('sessao');
		expect(estado.erro).toBe('Sua sessão venceu. Entre de novo.');
	});

	it('?versao=9 pré-preenche a versão e mostra o aviso de troca da vigente', () => {
		expect(fonte).toContain('const versaoInicial = lerIdPositivo(page.url.searchParams.get(\'versao\'));');
		expect(fonte).toContain('id="versao"');
		expect(fonte).toContain('bind:value={versao}');
		expect(fonte).toContain('Esta ação troca a versão vigente da matrícula');
		expect(fonte).toContain('Justificativa');
	});
});

describe('tornar vigente: a versão mostrada como vigente é a enviada', () => {
	const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

	it('caminho feliz: a versão é guardada antes do await e é ela que vira vigente', () => {
		const guardada = fonte.indexOf('const versaoEnviada = lerIdPositivo(versao);');
		const envio = fonte.indexOf('await enviarEscrita(');
		expect(guardada).toBeGreaterThan(-1);
		expect(guardada).toBeLessThan(envio);
		expect(fonte).toContain('if (resultado.ok) vigente = versaoEnviada;');
	});

	it('infeliz: o campo não é relido depois do await (editar o campo durante o envio não troca a vigente)', () => {
		expect(fonte).not.toMatch(/vigente = lerIdPositivo\(versao\)/);
	});
});

describe('tornar vigente: load do id de URL', () => {
	it('matrícula válida carrega; fora da forma sai 404', () => {
		expect(sairDoLoad(rota.load, { matricula: '30' })).toBeNull();
		expect(sairDoLoad(rota.load, { matricula: 'abc' })?.status).toBe(404);
	});
});
