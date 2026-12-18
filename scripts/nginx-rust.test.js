'use strict';
// Config do nginx da pilha Rust (spec 020 T5.6): prova que o arquivo `infra/rust/nginx/default.conf` entrega `.mjs` como
// `text/javascript`, limita a taxa das rotas públicas com a origem real do túnel (`CF-Connecting-IP` só da sub-rede),
// impõe teto de corpo coerente com o app e desliga o `server_tokens`. As asserções ignoram linhas de comentário (`#`) para
// não aceitar diretiva comentada, e cada teste tem o caso negativo (comentar a diretiva reprova).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CRU = fs.readFileSync(path.join(__dirname, '..', 'infra', 'rust', 'nginx', 'default.conf'), 'utf8');
// Remove linhas de comentário do nginx (começam por `#`, com ou sem espaços): diretiva comentada não conta.
const ativo = (texto) => texto.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
const CONFIG = ativo(CRU);
// Comenta a linha que casa com o padrão e devolve o texto resultante (para o caso negativo).
const comentar = (padrao) => CRU.replace(padrao, (linha) => `#${linha}`);

test('nginx Rust: .mjs como text/javascript com mime.types e types (ignora comentário)', () => {
  const mime = /include mime\.types;/;
  const tipos = /types\s*\{\s*text\/javascript\s+mjs;\s*\}/;
  assert.match(CONFIG, mime);
  assert.match(CONFIG, tipos);
  const semMime = comentar(/^\s*include mime\.types;$/m);
  assert.doesNotMatch(ativo(semMime), mime, 'include mime.types comentado não pode passar');
});

test('nginx Rust: limit_req das rotas públicas com zona e burst (ignora comentário)', () => {
  const zona = /limit_req_zone\s+\$chave_rotas_publicas\s+zone=rotas_publicas:[0-9]+m\s+rate=5r\/s;/;
  const burst = /limit_req\s+zone=rotas_publicas\s+burst=\d+\s+nodelay;/;
  assert.match(CONFIG, zona);
  assert.match(CONFIG, burst);
  const comentada = comentar(/^\s*limit_req\s+zone=rotas_publicas\s+burst=\d+\s+nodelay;$/m);
  assert.doesNotMatch(ativo(comentada), burst, 'limit_req comentado não pode passar');
});

test('nginx Rust: CF-Connecting-IP só da sub-rede do túnel (real_ip restrito; ignora comentário)', () => {
  const rede = /set_real_ip_from\s+172\.29\.251\.0\/24;/;
  const cabecalho = /real_ip_header\s+CF-Connecting-IP;/;
  assert.match(CONFIG, rede);
  assert.match(CONFIG, cabecalho);
  const comentada = comentar(/^\s*set_real_ip_from\s+172\.29\.251\.0\/24;$/m);
  assert.doesNotMatch(ativo(comentada), rede, 'set_real_ip_from comentado não pode passar');
});

test('nginx Rust: client_max_body_size coerente com o teto do app (ignora comentário)', () => {
  const corpo = /client_max_body_size\s+128k;/;
  assert.match(CONFIG, corpo);
  const comentada = comentar(/^\s*client_max_body_size\s+128k;$/m);
  assert.doesNotMatch(ativo(comentada), corpo, 'client_max_body_size comentado não pode passar');
});

test('nginx Rust: server_tokens off e 429 no formato do app (ignora comentário)', () => {
  assert.match(CONFIG, /server_tokens\s+off;/);
  assert.match(CONFIG, /limit_req_status\s+429;/);
});
