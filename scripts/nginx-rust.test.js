'use strict';
// Config do nginx da pilha Rust (spec 020 T5.6): prova que o arquivo `infra/rust/nginx.conf` entrega `.mjs` como
// `text/javascript`, limita a taxa das rotas públicas com a origem real do túnel (`CF-Connecting-IP` só da sub-rede),
// impõe teto de corpo coerente com o app e desliga o `server_tokens`. Cada checagem é um teste separado para o caminho
// infeliz (remover a diretiva reprova) ser demonstrável por mutação manual.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CONFIG = fs.readFileSync(path.join(__dirname, '..', 'infra', 'rust', 'nginx.conf'), 'utf8');

test('nginx Rust: .mjs como text/javascript com mime.types e types', () => {
  assert.match(CONFIG, /include mime\.types;/);
  assert.match(CONFIG, /types\s*\{\s*text\/javascript\s+mjs;\s*\}/);
});

test('nginx Rust: limit_req das rotas públicas com zona e burst', () => {
  assert.match(CONFIG, /limit_req_zone\s+\$chave_rotas_publicas\s+zone=rotas_publicas:[0-9]+m\s+rate=5r\/s;/);
  assert.match(CONFIG, /limit_req\s+zone=rotas_publicas\s+burst=\d+\s+nodelay;/);
});

test('nginx Rust: CF-Connecting-IP só da sub-rede do túnel (real_ip restrito)', () => {
  assert.match(CONFIG, /set_real_ip_from\s+172\.29\.251\.0\/24;/);
  assert.match(CONFIG, /real_ip_header\s+CF-Connecting-IP;/);
});

test('nginx Rust: client_max_body_size coerente com o teto do app', () => {
  assert.match(CONFIG, /client_max_body_size\s+128k;/);
});

test('nginx Rust: server_tokens off e 429 no formato do app', () => {
  assert.match(CONFIG, /server_tokens\s+off;/);
  assert.match(CONFIG, /limit_req_status\s+429;/);
});
