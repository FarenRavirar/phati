'use strict';
// Testes de navegador (spec 002, R19): Chromium nos dois tamanhos exigidos pelo AGENTS.md
// (1280×720 e 320×568). O endereço vem do ambiente; o padrão é o nginx do compose do job.
const { defineConfig } = require('@playwright/test');

const baseURL = process.env.PHATI_URL_NAVEGADOR || 'http://127.0.0.1:8080';

// WebGL2 por software (spec 004 R16, T0.4): o MapLibre exige WebGL2 e o runner do Actions não tem GPU. Fallback documentado
// pelo Chromium (docs/gpu/swiftshader.md); medido localmente em 2026-11-03 que WebGL2 já vem ligado sem estas opções e que
// com elas segue ligado. O Playwright 1.64.1 já acrescenta `--enable-unsafe-swiftshader`; as outras duas fixam o caminho.
// O que o runner Linux de fato precisa fica registrado na T1.11.
const argumentosWebgl = ['--use-gl=angle', '--use-angle=swiftshader-webgl', '--enable-unsafe-swiftshader'];

// Fundo Google (spec 004 Fase 3): a prova exige o servidor com a flag do Google ligada, então roda à parte
// (`PHATI_PROVA_GOOGLE=1`) e fica fora da rodada comum, que sobe sem a flag.
const soGoogle = process.env.PHATI_PROVA_GOOGLE === '1';

// Página com o mapa desligado (padrão de produção; spec 004, T5.3): o servidor sobe com a flag em 0, então também roda à parte
// (`PHATI_PROVA_MAPA_DESLIGADO=1`). O job `navegador` comum sobe com o mapa ligado e não enxerga essa página.
const soDesligado = process.env.PHATI_PROVA_MAPA_DESLIGADO === '1';
// Anexos desligados (016 R2): sem `PHATI_ARMAZENAMENTO_TESTE` e sem `CLOUDINARY_URL`, roda à parte (`PHATI_PROVA_ANEXOS_DESLIGADOS=1`).
const soAnexosDesligados = process.env.PHATI_PROVA_ANEXOS_DESLIGADOS === '1';
// O servidor sobe com uma flag de cada vez: as provas juntas não têm servidor que as atenda (achado do Sourcery, PR #49).
const provas = [soGoogle, soDesligado, soAnexosDesligados].filter(Boolean).length;
if (provas > 1) throw new Error('PHATI_PROVA_GOOGLE, PHATI_PROVA_MAPA_DESLIGADO e PHATI_PROVA_ANEXOS_DESLIGADOS são exclusivas.');
let proveSozinha = null;
if (soGoogle) proveSozinha = 'fundo-google.spec.js';
else if (soDesligado) proveSozinha = 'mapa-desligado.spec.js';
else if (soAnexosDesligados) proveSozinha = 'anexos_desligado.spec.js';

// Specs Rust: dependem da pilha Wasm/Rust e não do Django. Ficam fora da rodada Django e entram só quando o runner Rust
// define PHATI_ALVO_RUST=1 (scripts/turbo/testes-navegador-rust.sh); a partição comum do CI também usa esta config.
const soRust = process.env.PHATI_ALVO_RUST === '1';
const specsRust = [/\/rust-[^/]*\.spec\.js$/];

// `testIgnore` de projeto substitui o da raiz (não soma), então cada projeto repete a exclusão das provas à parte.
const foraDaRodadaComum = [...(proveSozinha ? [] : [/fundo-google\.spec\.js$/, /mapa-desligado\.spec\.js$/, /anexos_desligado\.spec\.js$/]), ...specsRust];
const ignoradosProjetos = soRust ? [] : foraDaRodadaComum;

module.exports = defineConfig({
  testDir: 'navegador',
  testMatch: soRust ? 'rust-*.spec.js' : (proveSozinha ?? '*.spec.js'),
  testIgnore: ignoradosProjetos,
  fullyParallel: false,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  // Trace e captura só em falha: a evidência da falha intermitente no CI sai pelo passo `Guardar evidência da falha do navegador`.
  use: { baseURL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'computador-1280x720', testIgnore: ignoradosProjetos, use: { browserName: 'chromium', viewport: { width: 1280, height: 720 }, launchOptions: { args: argumentosWebgl } } },
    { name: 'celular-320x568', testIgnore: soRust ? [/zoom\.spec\.js$/] : [/zoom\.spec\.js$/, ...ignoradosProjetos], use: { browserName: 'chromium', viewport: { width: 320, height: 568 }, launchOptions: { args: argumentosWebgl } } },
  ],
});
