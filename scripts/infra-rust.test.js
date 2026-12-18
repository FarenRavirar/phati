'use strict';
// Infra da pilha Rust (spec 020 T5.1): prova, no repositório, que o compose de produção não publica porta no host e
// que o exemplo de ambiente não traz segredo (só nomes de variável). O `docker compose config` é o aceite da VM/CI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RUST = path.join(__dirname, '..', 'infra', 'rust');
const compose = fs.readFileSync(path.join(RUST, 'compose.yaml'), 'utf8');
const exemplo = fs.readFileSync(path.join(RUST, '.env.exemplo'), 'utf8');

test('compose de produção da pilha Rust não publica porta no host', () => {
  assert.doesNotMatch(compose, /^\s*ports:/m);
  assert.doesNotMatch(compose, /published/);
});

test('exemplo de ambiente da pilha Rust só traz nomes de variável, sem segredo', () => {
  // Os nomes das variáveis sensíveis aparecem vazios; nenhuma linha tem valor não vazio para segredo.
  for (const nome of ['PHATI_BANCO_SUPER_SENHA', 'PHATI_BANCO_DONO_SENHA', 'PHATI_BANCO_APP_SENHA', 'PHATI_CHAVE_CPF', 'PHATI_SEGREDO_RLS', 'PHATI_TUNEL_TOKEN', 'PHATI_ORIGEM_PUBLICA']) {
    const linha = exemplo.split('\n').find((l) => l.startsWith(`${nome}=`));
    assert.ok(linha, `falta a variável ${nome} no .env.exemplo`);
    assert.equal(linha, `${nome}=`, `a variável ${nome} tem valor (segredo) no .env.exemplo`);
  }
});

test('compose de desenvolvimento (harness) segue separado do de produção', () => {
  assert.ok(fs.existsSync(path.join(RUST, 'compose.dev.yaml')), 'compose.dev.yaml ausente');
  assert.ok(fs.existsSync(path.join(RUST, 'Dockerfile')), 'Dockerfile ausente');
  assert.ok(fs.existsSync(path.join(RUST, 'pilha.conf')), 'pilha.conf ausente');
});
