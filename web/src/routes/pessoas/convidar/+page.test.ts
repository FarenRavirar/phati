import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Pagina from './+page.svelte';

// SSR mostra a casca e o estado de carregamento; a lista de cargos, fazendas e categorias vem do navegador.
describe('tela /pessoas/convidar (Convidar pessoa)', () => {
	const { body } = render(Pagina);

	it('caminho feliz: tem a casca, o título Convidar pessoa e o estado de carregamento', () => {
		expect(body).toContain('aria-label="Navegação"');
		expect(body).toContain('<h1>Convidar pessoa</h1>');
		expect(body).toContain('Carregando o formulário de convite.');
	});

	it('antes da montagem não mostra o formulário nem a mensagem de negado', () => {
		expect(body).not.toContain('name="cpf"');
		expect(body).not.toContain('Você não tem permissão para convidar pessoas nesta empresa.');
	});

	it('a autoridade vem do servidor: a tela só mostra o formulário depois de GET /pessoas com pode_convidar true', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('buscarPessoas(id, 1)');
		expect(fonte).toContain('if (!pessoas.lista.pode_convidar)');
		expect(fonte).not.toMatch(/papel|role_id|nivel\s*===/);
	});

	it('a rota é estática, segue o SSR padrão e lê a empresa da URL', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).not.toContain('ssr');
		expect(fonte).toContain("page.url.searchParams.get('empresa')");
		expect(fonte).toContain("estado = 'nao_encontrado'");
		expect(fonte).toContain("definirTrilhaDoTopo(['Gestão', 'Pessoas'])");
	});

	it('as opções (cargos, categorias, onde vale) vêm de /convites/opcoes numa consulta só; falha de opções mostra falha, sem formulário', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('await buscarOpcoes(id)');
		expect(fonte).not.toContain('buscarFazendas');
		expect(fonte).not.toContain('buscarCargos');
		expect(fonte).toContain("estado = opcoes.motivo === 'negado' ? 'negado' : opcoes.motivo === 'nao_encontrado' ? 'nao_encontrado' : 'falha';");
	});

	it('duplo envio: o segundo envio não sai enquanto o primeiro está em voo, e o botão fica desabilitado', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('if (enviando) return;');
		expect(fonte).toContain('disabled={enviando}');
	});

	it('acesso negado (403 ou pode_convidar false) e não encontrado (404) viram texto de erro; sessão vencida vai ao login', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain("estado = 'negado'");
		expect(fonte).toContain("'nao_encontrado'");
		expect(fonte).toContain('urlDeLoginPorSessao(');
	});

	it('paridade Django: não pré-seleciona o lugar e lugar não permitido pelo novo cargo volta a vazio', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain("formulario.escopo = ''");
		expect(fonte).not.toContain('lugares[0]');
		expect(fonte).not.toContain('const novo =');
	});

	it('categorias são filtradas pelo cargo e lugar escolhidos, e o limite de fim entra na validação', () => {
		const fonte = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
		expect(fonte).toContain('categoriasDoCargoELugar(');
		expect(fonte).toContain('{#each categoriasVisiveis as categoria');
		expect(fonte).toContain('combinacoesDoCargoELugar(');
		expect(fonte).toContain('validarFormulario(formulario, hojeEmSaoPaulo(), limiteFim)');
	});
});
