import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import Pagina from './+page.svelte';
import * as rota from './+page';

const estado = vi.hoisted(() => ({
	params: { matricula: '30' } as Record<string, string>,
	busca: '' as string
}));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return new URL(`https://local.invalido/matricula/30/tornar-vigente${estado.busca}`);
		},
		get params() {
			return estado.params;
		}
	}
}));

describe('tornar vigente: tela', () => {
	it('?versao=9 pré-preenche a versão e mostra o aviso de troca da vigente', () => {
		estado.busca = '?versao=9';
		const { body } = render(Pagina);
		expect(body).toMatch(/id="versao"[^>]*value="9"/);
		expect(body).toContain('Esta ação troca a versão vigente da matrícula');
		expect(body).toContain('Justificativa');
	});

	it('sem ?versao, o campo fica vazio; versão fora da forma não é pré-preenchida', () => {
		estado.busca = '';
		expect(render(Pagina).body).not.toMatch(/id="versao"[^>]*value="\d/);
		estado.busca = '?versao=0';
		expect(render(Pagina).body).not.toMatch(/id="versao"[^>]*value="0"/);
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
	const sairDoLoad = (params: Partial<Record<string, string>>): { status?: number } | null => {
		try {
			rota.load({ params } as never);
		} catch (erro) {
			return erro as { status?: number };
		}
		return null;
	};

	it('matrícula válida carrega; fora da forma sai 404', () => {
		expect(sairDoLoad({ matricula: '30' })).toBeNull();
		expect(sairDoLoad({ matricula: 'abc' })?.status).toBe(404);
	});
});
