'use strict';
// Leitura comum dos passos do workflow do CI: usada pelos testes do job rust, do job web e da varredura de segurança.

// Bloco de um passo do workflow: da linha `- name: <nome>` até o próximo item no mesmo recuo ou menos.
function blocoDoPasso(texto, nome) {
  const linhas = texto.split(/\r?\n/);
  const inicio = linhas.findIndex((linha) => linha.trim() === `- name: ${nome}`);
  if (inicio === -1) return null;
  const indentacao = linhas[inicio].match(/^(\s*)/)[1].length;
  let fim = linhas.length;
  for (let i = inicio + 1; i < linhas.length; i += 1) {
    if (linhas[i].trim() === '') continue;
    const recuo = linhas[i].match(/^(\s*)/)[1].length;
    if (recuo <= indentacao) {
      fim = i;
      break;
    }
  }
  return linhas.slice(inicio, fim).join('\n');
}

const ESPACO = /\s/;

// Corta o comentário final ` # ...` por varredura linear; o regex anterior tinha backtracking quadrático.
function cortarComentarioFinal(valor) {
  for (let i = 1; i < valor.length; i += 1) {
    if (valor[i] === '#' && ESPACO.test(valor[i - 1])) {
      let fim = i;
      while (fim > 0 && ESPACO.test(valor[fim - 1])) fim -= 1;
      return valor.slice(0, fim);
    }
  }
  return valor;
}

function condicaoEhFalsa(valor) {
  let expressao = cortarComentarioFinal(valor.trim()).trim();
  if (expressao.startsWith("'") || expressao.startsWith('"')) expressao = expressao.slice(1).trim();
  if (expressao.endsWith("'") || expressao.endsWith('"')) expressao = expressao.slice(0, -1).trim();
  if (expressao.startsWith('${{') && expressao.endsWith('}}')) {
    expressao = expressao.slice(3, -2).trim();
  }
  if (expressao.startsWith('(') && expressao.endsWith(')')) {
    expressao = expressao.slice(1, -1).trim();
  }
  const minuscula = expressao.toLowerCase();
  if (minuscula === 'false' || minuscula === '0') return true;
  return expressao.startsWith('!') && expressao.slice(1).trim().toLowerCase() === 'true';
}

function condicaoIf(passo) {
  for (const linha of passo.split(/\r?\n/)) {
    const texto = linha.trimStart();
    if (texto.startsWith('if:')) return texto.slice(3).trim();
  }
  return null;
}

function passoDesabilitado(passo) {
  const valor = condicaoIf(passo);
  return valor !== null && condicaoEhFalsa(valor);
}

// Passos do front SvelteKit (spec 020, T5.9.9): cada um tem de existir, rodar o comando e não estar desabilitado por `if`.
const PASSOS_WEB = [
  { nome: 'Dependências do front (web/)', comando: 'npm ci --ignore-scripts && ./node_modules/.bin/svelte-kit sync' },
  { nome: 'Tipos do front (svelte-check)', comando: 'npm run tipos' },
  { nome: 'Testes do front (vitest)', comando: 'npm run testes' },
  { nome: 'Build do front', comando: 'npm run build' },
  { nome: 'Testes de navegador Rust (pilha Rust efêmera)', comando: 'bash scripts/turbo/testes-navegador-rust.sh navegador/rust-*.spec.js' },
];

function escaparRegex(texto) {
  return texto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function problemasPassosWeb(ci) {
  const problemas = [];
  for (const { nome, comando } of PASSOS_WEB) {
    const bloco = blocoDoPasso(ci, nome);
    if (!bloco) {
      problemas.push(`passo ausente: ${nome}`);
      continue;
    }
    // O `run:` tem de ser o comando em si: prefixo como `echo` não conta (o passo não rodaria o comando).
    if (!new RegExp(String.raw`^\s*run:\s*${escaparRegex(comando)}\s*$`, 'm').test(bloco)) problemas.push(`passo sem run: ${nome}`);
    if (passoDesabilitado(bloco)) problemas.push(`passo desabilitado por if: ${nome}`);
  }
  return problemas;
}

// Resíduo do wasm (ponte mapa, wasm-bindgen, alvo wasm32) no CI: o front é SvelteKit, sem ponte wasm (spec 020, T5.9).
const RESIDUO_WASM = /wasm-bindgen|wasm32|ponte_mapa/;

function problemasSemWasm(ci) {
  return ci
    .split(/\r?\n/)
    .filter((linha) => RESIDUO_WASM.test(linha))
    .map((linha) => `resíduo wasm: ${linha.trim()}`);
}

function problemasPassosSeguranca(ci) {
  const problemas = [];
  const passos = [
    { nome: 'Licenças, origens e advisories (cargo deny)', comando: 'cargo deny check' },
    { nome: 'Vulnerabilidades (cargo audit)', comando: 'cargo audit' },
  ];
  for (const { nome, comando } of passos) {
    const bloco = blocoDoPasso(ci, nome);
    if (!bloco) {
      problemas.push(`passo ausente: ${nome}`);
      continue;
    }
    const run = new RegExp(
      String.raw`^\s*run:\s*${comando.replaceAll(' ', String.raw`\s+`)}\s*$`,
      'm',
    );
    if (!run.test(bloco)) problemas.push(`passo sem run: ${nome}`);
    if (condicaoIf(bloco) !== null) problemas.push(`passo desabilitado por if: ${nome}`);
  }
  return problemas;
}

// Aplica a mutação usada pelos testes: os dois passos de segurança ganham `if: ${{ false }}`.
function mutarPassosSeguranca(texto) {
  return texto
    .replace(
      '      - name: Licenças, origens e advisories (cargo deny)\n        run: cargo deny check',
      '      - name: Licenças, origens e advisories (cargo deny)\n        if: ${{ false }}\n        run: cargo deny check',
    )
    .replace(
      '      - name: Vulnerabilidades (cargo audit)\n        run: cargo audit',
      '      - name: Vulnerabilidades (cargo audit)\n        if: ${{ false }}\n        run: cargo audit',
    );
}

module.exports = {
  blocoDoPasso,
  condicaoEhFalsa,
  passoDesabilitado,
  problemasPassosSeguranca,
  problemasPassosWeb,
  problemasSemWasm,
  mutarPassosSeguranca,
};
