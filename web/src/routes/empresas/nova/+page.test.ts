import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';
import { aberturaDaSondagem } from '../../../lib/empresas/empresa-nova';

// SSR só mostra a casca e o estado de abertura: a sondagem de autoridade (POST /empresas com {}) roda no navegador.
describe('tela /empresas/nova (Nova empresa, spec 021 T5.1)', () => {
	const { body } = render(Pagina);

	it('caminho feliz: tem a casca, o título Nova empresa e o estado de abertura (nada de formulário antes da sondagem)', () => {
		expect(body).toContain('aria-label="Navegação"');
		expect(body).toContain('<h1>Nova empresa</h1>');
		expect(body).toContain('Carregando.');
		expect(body).not.toContain('name="cpf_administrador"');
	});

	it('a rota é estática e segue o SSR padrão (sem ssr = false), para sair pelo build', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toContain('ssr');
		expect(fonte).not.toContain('prerender');
	});

	it('shortcut de autoridade: a sondagem com {} é comentada e a tela a usa pelo mapeamento aberturaDaSondagem', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('shortcut:');
		expect(fonte).toContain('enviarEmpresa({})');
		expect(fonte).toContain('aberturaDaSondagem(');
		// Comportamento do mapeamento que a tela usa: 404 sem formulário, 400 entrada_invalida com formulário.
		expect(aberturaDaSondagem({ ok: false, motivo: 'nao_encontrado' })).toBe('sem_acesso');
		expect(aberturaDaSondagem({ ok: false, motivo: 'codigo', codigo: 'entrada_invalida' })).toBe('formulario');
	});

	it('404 usa a mesma página de não encontrado do app (textosDeErro, como +error.svelte)', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('textosDeErro(404)');
		expect(fonte).toContain('{naoEncontrado.titulo}');
	});

	it('campos, rótulos e botões iguais aos do Django; Cancelar vai ao Início', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('Nome da empresa');
		expect(fonte).toContain('Nome do primeiro Administrador');
		expect(fonte).toContain('E-mail do Administrador');
		expect(fonte).toContain('CPF do Administrador');
		expect(fonte).toContain('autocomplete="name"');
		expect(fonte).toContain('autocomplete="email"');
		expect(fonte).toContain('inputmode="numeric"');
		expect(fonte).toContain('href="/inicio">{TEXTOS.cancelar}');
		expect(fonte).toContain('disabled={enviando}');
	});

	it('texto do servidor sempre literal: nada de {@html} na tela', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toContain('{@html');
	});

	it('acesso negado por URL direta sem sessão leva ao login com o caminho de volta', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('urlDeLoginPorSessao(`${page.url.pathname}${page.url.search}`)');
	});

	it('sucesso: o aviso do link de senha e o link Voltar ao Início estão na tela', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('foi criada. O primeiro Administrador é {dados.nome_administrador}.');
		expect(fonte).toContain('{TEXTOS.aviso}');
		expect(fonte).toContain('{TEXTOS.voltar}');
	});
});
