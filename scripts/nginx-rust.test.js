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
// Lista completa das diretivas ativas de origem confiável (o teste compara a lista inteira, não só a presença).
const origensConfiaveis = (texto) =>
  [...texto.matchAll(/^\s*set_real_ip_from\s+([^;\s]+)\s*;/gm)].map((m) => m[1]);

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

test('nginx Rust: CF-Connecting-IP só da sub-rede do túnel (lista completa de origens; ignora comentário)', () => {
  const cabecalho = /real_ip_header\s+CF-Connecting-IP;/;
  assert.deepEqual(origensConfiaveis(CONFIG), ['172.29.251.0/24'], 'só a sub-rede do túnel pode confiar no cabeçalho');
  assert.match(CONFIG, cabecalho);
  const comentada = comentar(/^\s*set_real_ip_from\s+172\.29\.251\.0\/24;$/m);
  assert.deepEqual(origensConfiaveis(ativo(comentada)), [], 'set_real_ip_from comentado não pode passar');
  const comExcesso = origensConfiaveis(`${CONFIG}\nset_real_ip_from 0.0.0.0/0;\n`);
  assert.notDeepEqual(comExcesso, ['172.29.251.0/24'], 'origem adicional (0.0.0.0/0) precisa reprovar a lista');
});

test('nginx Rust: client_max_body_size coerente com o teto do app (ignora comentário)', () => {
  const corpo = /client_max_body_size\s+128k;/;
  assert.match(CONFIG, corpo);
  const comentada = comentar(/^\s*client_max_body_size\s+128k;$/m);
  assert.doesNotMatch(ativo(comentada), corpo, 'client_max_body_size comentado não pode passar');
});

test('nginx Rust: mapa da chave de limitação só para POST /entrar, por origem (ignora comentário)', () => {
  const bloco = CONFIG.match(/map\s+"\$request_method \$uri"\s+\$chave_rotas_publicas\s*\{([\s\S]*?)\}/);
  assert.ok(bloco, 'map $chave_rotas_publicas ausente');
  const entradas = [...bloco[1].matchAll(/^\s*"~([^"]+)"\s+([^;]+);/gm)].map((m) => ({
    padrao: new RegExp(m[1]),
    valor: m[2].trim(),
  }));
  const post = entradas.find((e) => e.padrao.test('POST /entrar'));
  assert.ok(post, 'POST /entrar precisa receber a chave de limitação');
  assert.equal(post.valor, '$binary_remote_addr', 'POST /entrar precisa limitar por origem');
  assert.equal(entradas.some((e) => e.padrao.test('GET /entrar')), false, 'GET /entrar não pode casar o mapa');
  const esqueci = entradas.find((e) => e.padrao.test('POST /esqueci-senha'));
  assert.ok(esqueci, 'POST /esqueci-senha precisa receber a chave de limitação (T6.1, paridade com o Django)');
  assert.equal(esqueci.valor, '$binary_remote_addr', 'POST /esqueci-senha precisa limitar por origem');
  assert.equal(entradas.some((e) => e.padrao.test('GET /esqueci-senha')), false, 'GET /esqueci-senha não pode casar o mapa');
  assert.equal(entradas.some((e) => e.padrao.test('POST /esqueci-senha/x')), false, 'caminho a mais não pode casar o mapa');
  const confirmar = entradas.find((e) => e.padrao.test('POST /redefinir-senha/confirmar'));
  assert.ok(confirmar, 'POST /redefinir-senha/confirmar precisa receber a chave de limitação (T6.1, tentativas do link)');
  assert.equal(confirmar.valor, '$binary_remote_addr', 'POST /redefinir-senha/confirmar precisa limitar por origem');
  assert.equal(entradas.some((e) => e.padrao.test('GET /redefinir-senha/confirmar')), false, 'GET /redefinir-senha/confirmar não pode casar o mapa');
});

test('nginx Rust: POST /convites e POST /empresas na mesma zona do login, sem casar GET nem subcaminho', () => {
  const bloco = CONFIG.match(/map\s+"\$request_method \$uri"\s+\$chave_rotas_publicas\s*\{([\s\S]*?)\}/);
  assert.ok(bloco, 'map $chave_rotas_publicas ausente');
  const entradas = [...bloco[1].matchAll(/^\s*"~([^"]+)"\s+([^;]+);/gm)].map((m) => ({
    padrao: new RegExp(m[1]),
    valor: m[2].trim(),
  }));
  for (const pedido of ['POST /convites', 'POST /empresas']) {
    const entrada = entradas.find((e) => e.padrao.test(pedido));
    assert.ok(entrada, `${pedido} precisa receber a chave de limitação (Argon2 sem limite de taxa)`);
    assert.equal(entrada.valor, '$binary_remote_addr', `${pedido} precisa limitar por origem`);
  }
  for (const fora of ['GET /convites', 'GET /empresas', 'POST /convites/9/aceitar', 'POST /empresas/9']) {
    assert.equal(entradas.some((e) => e.padrao.test(fora)), false, `${fora} não pode casar o mapa`);
  }
});

test('nginx Rust: server_tokens off, 429 encaminhado para @taxa_pagina com Retry-After (ignora comentário)', () => {
  const tokens = [...CONFIG.matchAll(/^\s*server_tokens\s+([^;]+);/gm)].map((m) => m[1].trim());
  assert.deepEqual(tokens, ['off'], 'server_tokens precisa ser exatamente off');
  assert.match(CONFIG, /limit_req_status\s+429;/);
  const encaminha = /error_page\s+429\s+@taxa_pagina;/;
  assert.match(CONFIG, encaminha, '429 precisa ser encaminhado para @taxa_pagina');
  const pagina = CONFIG.match(/location\s+@taxa_pagina\s*\{([\s\S]*?)\}/);
  assert.ok(pagina, 'location @taxa_pagina ausente');
  assert.match(pagina[1], /add_header\s+Retry-After\s+1\s+always;/);
  assert.match(pagina[1], /return\s+429\b/);
  // Casos negativos: sem o encaminhamento, com server_tokens indesejado ou com diretiva extra reprovam.
  const semEncaminhamento = comentar(/^\s*error_page\s+429\s+@taxa_pagina;$/m);
  assert.doesNotMatch(ativo(semEncaminhamento), encaminha, 'error_page comentado não pode passar');
  const tokensLigados = ativo(CRU.replace(/^\s*server_tokens\s+off;/m, 'server_tokens on;'));
  const encontrados = [...tokensLigados.matchAll(/^\s*server_tokens\s+([^;]+);/gm)].map((m) => m[1].trim());
  assert.notDeepEqual(encontrados, ['off'], 'server_tokens on precisa reprovar');
  const tokensExtras = [...ativo(`${CRU}\nserver_tokens build;\n`).matchAll(/^\s*server_tokens\s+([^;]+);/gm)].map((m) => m[1].trim());
  assert.notDeepEqual(tokensExtras, ['off'], 'diretiva server_tokens adicional precisa reprovar');
});
