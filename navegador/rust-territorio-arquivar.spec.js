const { test, expect } = require('@playwright/test');
const { violacoes } = require('./axe');

// Arquivar e desarquivar território (spec 022 Fase 3, T3.3 e A8) contra a pilha Rust real, em 1280x720 e 320x568.
// Dado sintético: conta de plataforma 9020 (navegador/rust-empresa-nova-seed.sql) cria empresa, fazenda e sub-área
// próprias por execução/projeto; pessoa 1 (sem arquivar) prova o acesso negado e a resposta igual à de inexistente.

const base = process.env.PHATI_URL_NAVEGADOR;
const SENHA = process.env.PHATI_SENHA_SINTETICA;
const CPF_PLATAFORMA = '11144477735';
const CPF_SEM_ARQUIVAR = '52998224725';

test.beforeAll(() => {
	expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
	expect(SENHA, 'PHATI_SENHA_SINTETICA').toBeTruthy();
});

function gerarCpf() {
	const base9 = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
	if (new Set(base9).size === 1) base9[0] = (base9[0] + 1) % 10;
	for (const tamanho of [9, 10]) {
		let soma = 0;
		for (let i = 0; i < tamanho; i++) soma += base9[i] * (tamanho + 1 - i);
		base9.push(((soma * 10) % 11) % 10);
	}
	return base9.join('');
}

function sufixo() {
	return `${test.info().project.name.startsWith('celular') ? 'c' : 'p'}${Date.now()}-${Math.floor(Math.random() * 1000)}`;
}

async function entrar(page, cpf) {
	await page.goto('/entrar');
	await page.waitForLoadState('networkidle');
	await page.getByLabel('CPF', { exact: true }).fill(cpf);
	await page.getByLabel('Senha', { exact: true }).fill(SENHA);
	await page.getByRole('button', { name: 'Entrar' }).click();
	await page.waitForURL(/\/painel$/);
}

async function abrirMenu(page) {
	const botao = page.locator('button[aria-controls="gaveta-conteudo"]');
	if ((await botao.isVisible()) && (await botao.getAttribute('aria-expanded')) === 'false') await botao.click();
}

async function semRolagem(page) {
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'rolagem horizontal').toBe(true);
}

async function acessivel(page) {
	expect(await violacoes(page), 'violações de acessibilidade').toEqual([]);
}

// Chamada JSON com o token CSRF da sessão atual (o mesmo cabeçalho das telas SvelteKit).
async function api(page, metodo, caminho, corpo) {
	const resultado = await page.evaluate(
		async ({ metodo, caminho, corpo }) => {
			const entrada = await fetch('/entrar', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
			const { csrf_token } = await entrada.json();
			const resposta = await fetch(caminho, {
				method: metodo,
				headers: { 'x-csrf-token': csrf_token, 'content-type': 'application/json', Accept: 'application/json' },
				body: JSON.stringify(corpo ?? {}),
				credentials: 'same-origin'
			});
			return { status: resposta.status, json: await resposta.json().catch(() => null) };
		},
		{ metodo, caminho, corpo }
	);
	expect(resultado.status, `${metodo} ${caminho}: ${JSON.stringify(resultado.json)}`).toBeLessThan(400);
	return resultado.json;
}

async function criarTerritorio(page) {
	const s = sufixo();
	const nomeEmpresa = `Empresa Arquivar ${s}`;
	const nomeFazenda = `Fazenda Arquivar ${s}`;
	const nomeSubarea = `Subarea Arquivar ${s}`;
	const empresa = await api(page, 'POST', '/empresas', {
		nome: nomeEmpresa,
		nome_administrador: `Admin Arquivar ${s}`,
		email_administrador: `arq.${s}@exemplo.invalid`,
		cpf_administrador: gerarCpf()
	});
	const fazenda = await api(page, 'POST', `/empresa/${empresa.id}/fazendas`, {
		nome: nomeFazenda,
		municipio: 'Municipio Sintetico'
	});
	const subarea = await api(page, 'POST', `/fazenda/${fazenda.id}/sub-areas`, {
		nome: nomeSubarea,
		pai_id: null
	});
	return {
		empresa: { id: empresa.id, nome: nomeEmpresa },
		fazenda: { id: fazenda.id, nome: nomeFazenda },
		subarea: { id: subarea.id, nome: nomeSubarea }
	};
}

async function confirmar(page, acao, nome, linhas) {
	await expect(page.getByRole('heading', { name: `${acao === 'arquivar' ? 'Arquivar' : 'Desarquivar'} ${nome}?` })).toBeVisible();
	for (const linha of linhas) await expect(page.locator('.ag-efeitos')).toContainText(linha);
	await semRolagem(page);
	await acessivel(page);
}

test('fluxo completo: arquivar e desarquivar fazenda, sub-área e empresa pelas telas, com Arquivadas e axe', async ({ page }) => {
	await entrar(page, CPF_PLATAFORMA);
	const { empresa, fazenda, subarea } = await criarTerritorio(page);
	const urlFazenda = `/empresa/${empresa.id}/fazenda/${fazenda.id}`;

	// A lista oferece as ações só porque o servidor manda o menu arquivar (a pessoa é da plataforma).
	await page.goto('/lista-fazendas');
	const linhaFazendaAtiva = page.locator('li').filter({ hasText: fazenda.nome });
	await expect(linhaFazendaAtiva.getByRole('link', { name: 'Arquivar fazenda', exact: true })).toBeVisible();
	await linhaFazendaAtiva.getByRole('link', { name: 'Arquivar fazenda', exact: true }).click();
	await page.waitForURL(new RegExp(`/empresa/${empresa.id}/fazenda/${fazenda.id}/arquivar$`));
	await confirmar(page, 'arquivar', fazenda.nome, [
		'1 sub-área arquivada junto.',
		'Nada é apagado. Acessos e dados ficam como estão, só em leitura.'
	]);
	await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
	await page.waitForURL(new RegExp(`${urlFazenda}$`));
	await expect(page.locator('#titulo-fazenda')).toHaveText(fazenda.nome);
	await expect(page.locator('#aviso-arquivada')).toContainText('Fazenda arquivada');
	await expect(page.locator('#aviso-arquivada')).toContainText('Só leitura. Desarquive para editar.');

	// Seção Arquivadas mostra a fazenda e o Desarquivar; o desarquivar restaura tudo do ato.
	await abrirMenu(page);
	await page.getByRole('link', { name: 'Arquivadas', exact: true }).click();
	await page.waitForURL(/\/arquivadas$/);
	await expect(page.getByRole('heading', { name: 'Arquivadas', level: 1 })).toBeVisible();
	const linhaFazenda = page.getByRole('row').filter({ hasText: fazenda.nome });
	await expect(linhaFazenda.getByText('Fazenda', { exact: true })).toBeVisible();
	await expect(linhaFazenda.getByRole('link', { name: 'Desarquivar', exact: true })).toHaveAttribute(
		'href',
		`${urlFazenda}/desarquivar`
	);
	await semRolagem(page);
	await acessivel(page);
	await linhaFazenda.getByRole('link', { name: 'Desarquivar', exact: true }).click();
	await page.waitForURL(new RegExp(`${urlFazenda}/desarquivar$`));
	await confirmar(page, 'desarquivar', fazenda.nome, ['Convites cancelados no arquivamento não voltam; o Administrador reenvia.']);
	await page.getByRole('button', { name: 'Desarquivar', exact: true }).click();
	await page.waitForURL(new RegExp(`${urlFazenda}$`));
	await expect(page.locator('#aviso-arquivada')).toHaveCount(0);

	// Sub-área: arquivar pela página dela, ver o aviso de leitura e o painel Arquivadas da Divisão.
	await page.goto(`/empresa/${empresa.id}/fazenda/${fazenda.id}/sub-area/${subarea.id}`);
	await expect(page.getByRole('heading', { name: subarea.nome, level: 1 })).toBeVisible();
	await page.getByRole('link', { name: 'Arquivar sub-área', exact: true }).click();
	await page.waitForURL(new RegExp(`/sub-area/${subarea.id}/arquivar$`));
	await confirmar(page, 'arquivar', subarea.nome, ['Nada é apagado. Acessos e dados ficam como estão, só em leitura.']);
	await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
	await page.waitForURL(new RegExp(`/sub-area/${subarea.id}$`));
	await expect(page.locator('#aviso-arquivada')).toContainText('Esta sub-área está arquivada: só leitura.');
	await expect(page.getByRole('link', { name: 'Renomear', exact: true })).toHaveCount(0);

	await page.goto(`${urlFazenda}?aba=divisao`);
	await expect(page.getByRole('heading', { name: 'Arquivadas', level: 2 })).toBeVisible();
	const linhaArquivada = page.getByRole('row').filter({ hasText: subarea.nome });
	await expect(linhaArquivada.getByRole('link', { name: 'Desarquivar', exact: true })).toBeVisible();
	await linhaArquivada.getByRole('link', { name: 'Desarquivar', exact: true }).click();
	await page.waitForURL(new RegExp(`/sub-area/${subarea.id}/desarquivar$`));
	await page.getByRole('button', { name: 'Desarquivar', exact: true }).click();
	await page.waitForURL(new RegExp(`/sub-area/${subarea.id}$`));
	await expect(page.locator('#aviso-arquivada')).toHaveCount(0);

	// Empresa: arquivar pela lista, aparecer em Arquivadas como Empresa e desarquivar.
	await page.goto('/lista-fazendas');
	const navEmpresa = page.getByRole('navigation', { name: `Ações da empresa ${empresa.id}` });
	await expect(navEmpresa.getByRole('link', { name: 'Arquivar empresa', exact: true })).toBeVisible();
	await navEmpresa.getByRole('link', { name: 'Arquivar empresa', exact: true }).click();
	await page.waitForURL(new RegExp(`/empresa/${empresa.id}/arquivar$`));
	await confirmar(page, 'arquivar', empresa.nome, [
		'1 fazenda arquivada junto.',
		'1 sub-área arquivada junto.',
		'Nada é apagado. Acessos e dados ficam como estão, só em leitura.'
	]);
	await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
	await page.waitForURL(/\/arquivadas$/);
	const linhaEmpresa = page.getByRole('row').filter({ hasText: empresa.nome });
	await expect(linhaEmpresa.getByText('Empresa', { exact: true })).toBeVisible();
	await expect(linhaEmpresa.getByRole('link', { name: 'Desarquivar', exact: true })).toBeVisible();
	await linhaEmpresa.getByRole('link', { name: 'Desarquivar', exact: true }).click();
	await page.waitForURL(new RegExp(`/empresa/${empresa.id}/desarquivar$`));
	await page.getByRole('button', { name: 'Desarquivar', exact: true }).click();
	await page.waitForURL(/\/lista-fazendas$/);
	await expect(page.locator('.ag-conteudo').getByText(empresa.nome).first()).toBeVisible();
});

test('acesso negado: pessoa sem arquivar não abre a confirmação e outra empresa dá o mesmo 404 de inexistente', async ({ page }) => {
	await entrar(page, CPF_SEM_ARQUIVAR);
	// Pessoa 1 só tem `ver`: a tela de confirmação carrega e mostra a negativa sem botão de arquivar.
	await page.goto('/empresa/1/fazenda/1/arquivar');
	await expect(page.getByRole('alert').filter({ hasText: 'Não encontrado.' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Arquivar', exact: true })).toHaveCount(0);
	await semRolagem(page);
	await acessivel(page);

	const outra = await page.request.get(new URL('/fazenda/3/arquivar/dados', base).toString());
	const inexistente = await page.request.get(new URL('/fazenda/999999/arquivar/dados', base).toString());
	expect(outra.status()).toBe(404);
	expect(inexistente.status()).toBe(404);
	expect(await outra.text()).toBe(await inexistente.text());

	// POST sem o token CSRF é recusado (403) pela camada global.
	const semToken = await page.request.post(new URL('/fazenda/1/arquivar', base).toString(), {
		data: { efeitos: [0, 0, 0] },
		headers: { Origin: base }
	});
	expect(semToken.status()).toBe(403);
});
