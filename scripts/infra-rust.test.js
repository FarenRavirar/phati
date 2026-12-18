'use strict';
// Infra da pilha Rust (spec 020 T5.1): prova, no repositório, que o compose de produção não publica porta no host,
// que o exemplo de ambiente não traz segredo, que o provisionamento do segredo RLS é idempotente e não sobrescreve
// segredo divergente, que o alvo inicial aponta um serviço do compose, que o Dockerfile constrói os artefatos
// esperados, que o compose+override efetivo sobe as duas cores com o alvo obrigatório e que o harness de navegador
// usa o compose de desenvolvimento. O `docker compose config` é o aceite da VM/CI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const RUST = path.join(RAIZ, 'infra', 'rust');
const compose = fs.readFileSync(path.join(RUST, 'compose.yaml'), 'utf8');
const composeImplantacao = fs.readFileSync(path.join(RUST, 'compose.implantacao.yaml'), 'utf8');
const composeDev = fs.readFileSync(path.join(RUST, 'compose.dev.yaml'), 'utf8');
const exemplo = fs.readFileSync(path.join(RUST, '.env.exemplo'), 'utf8');
const dockerfile = fs.readFileSync(path.join(RUST, 'Dockerfile'), 'utf8');
const runnerNavegador = fs.readFileSync(path.join(RAIZ, 'scripts', 'turbo', 'testes-navegador-rust.sh'), 'utf8');
const alvo = fs.readFileSync(path.join(RUST, 'alvo', 'alvo.conf'), 'utf8').trim();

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

test('compose de produção provisiona app.rls_segredo depois da migração, antes do app, sem sobrescrever segredo divergente', () => {
  assert.match(compose, /^  provisionar:/m, 'serviço provisionar ausente');
  assert.match(compose, /INSERT INTO app\.rls_segredo/);
  assert.match(compose, /ON CONFLICT \(id\) DO NOTHING/);
  assert.doesNotMatch(compose, /ON CONFLICT \(id\) DO UPDATE SET segredo/, 'não pode sobrescrever o segredo em uso');
  assert.match(compose, /\\getenv segredo PHATI_SEGREDO_RLS/);
  assert.match(compose, /AS rls_ok \\gset/);
  assert.match(compose, /AS canonico \\gset/, 'provisionar precisa validar base64url canônico antes de gravar');
  assert.match(compose, /PHATI_SEGREDO_RLS fora da forma base64url canonica/);
  assert.match(compose, /provisionar: \{condition: service_completed_successfully\}/, 'o app precisa depender do provisionar');
  assert.match(compose, /migracao: \{condition: service_completed_successfully\}/, 'provisionar precisa rodar depois da migração');
});

test('alvo inicial da pilha Rust aponta um serviço definido no compose', () => {
  const m = alvo.match(/^set \$alvo ([a-z0-9_]+);$/m);
  assert.ok(m, `alvo.conf sem set $alvo: ${alvo}`);
  const servicos = [...compose.matchAll(/^  ([a-z0-9_]+):/gm)].map((x) => x[1]);
  assert.ok(servicos.includes(m[1]), `$alvo=${m[1]} não é serviço do compose (${servicos.join(', ')})`);
});

test('nginx da pilha Rust monta diretório conf.d (não arquivo: inode obsoleto após git checkout)', () => {
  for (const [nome, texto] of [['compose.yaml', compose], ['compose.implantacao.yaml', composeImplantacao]]) {
    assert.match(texto, /-\s+\.\/nginx:\/etc\/nginx\/conf\.d:ro/, `${nome}: mount do diretório nginx ausente`);
    assert.doesNotMatch(texto, /\.\/nginx\.conf:/, `${nome}: mount de arquivo nginx.conf (inode obsoleto)`);
  }
  assert.ok(fs.existsSync(path.join(RUST, 'nginx', 'default.conf')), 'infra/rust/nginx/default.conf ausente');
});

test('Dockerfile da pilha Rust constrói os binários e a ponte wasm, roda como usuário não-root e executa o web', () => {
  assert.match(dockerfile, /FROM rust:1\.100-bookworm@sha256:[0-9a-f]{64} AS construcao/, 'imagem de build sem digest fixo');
  assert.match(dockerfile, /FROM debian:bookworm-slim@sha256:[0-9a-f]{64}/, 'imagem final sem digest fixo');
  assert.match(dockerfile, /cargo build --locked --release -p banco -p web/);
  assert.match(dockerfile, /cargo build --locked --release -p ponte_mapa --target wasm32-unknown-unknown/);
  assert.match(dockerfile, /wasm-bindgen target\/wasm32-unknown-unknown\/release\/ponte_mapa\.wasm --target web/);
  assert.match(dockerfile, /COPY --from=construcao \/workspace\/target\/release\/banco \/usr\/local\/bin\/banco/);
  assert.match(dockerfile, /COPY --from=construcao \/workspace\/target\/release\/web \/usr\/local\/bin\/web/);
  assert.match(dockerfile, /COPY --from=construcao .*ponte_mapa\.js \/srv\/ponte\/ponte_mapa\.js/);
  assert.match(dockerfile, /COPY --from=construcao .*ponte_mapa_bg\.wasm \/srv\/ponte\/ponte_mapa_bg\.wasm/);
  assert.match(dockerfile, /^USER aplicacao$/m);
  assert.match(dockerfile, /^CMD \["web"\]$/m);
});

test('compose de desenvolvimento (harness) segue separado do de produção', () => {
  assert.ok(fs.existsSync(path.join(RUST, 'compose.dev.yaml')), 'compose.dev.yaml ausente');
  assert.ok(fs.existsSync(path.join(RUST, 'Dockerfile')), 'Dockerfile ausente');
  assert.ok(fs.existsSync(path.join(RUST, 'pilha.conf')), 'pilha.conf ausente');
});

test('compose.yaml + compose.implantacao.yaml efetivos: duas cores, restart, alvo obrigatório e rejeição sem PHATI_ALVO_DIR', () => {
  const base = ['compose', '-f', path.join(RUST, 'compose.yaml'), '-f', path.join(RUST, 'compose.implantacao.yaml'), 'config', '--format', 'json'];
  const env = { ...process.env, PHATI_ALVO_DIR: '/tmp/phati-alvo-teste' };
  const r = spawnSync('docker', base, { cwd: RAIZ, encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(r.stdout);
  assert.ok(cfg.services.app_azul && cfg.services.app_verde, 'as duas cores precisam estar disponíveis');
  assert.equal((cfg.services.app_verde.profiles ?? []).length, 0, 'profiles: !reset [] precisa liberar o app_verde');
  assert.equal(cfg.services.app_azul.restart, 'unless-stopped');
  assert.equal(cfg.services.app_verde.restart, 'unless-stopped');
  assert.equal(cfg.services.app_verde.depends_on.provisionar.condition, 'service_completed_successfully');
  assert.ok(cfg.services.nginx.volumes.some((v) => v.type === 'bind' && v.target === '/etc/nginx/alvo'), 'montagem do alvo no nginx ausente');
  assert.ok(cfg.services.nginx.volumes.some((v) => v.type === 'bind' && v.target === '/etc/nginx/conf.d'), 'montagem do diretório conf.d ausente');

  const envSem = { ...process.env };
  delete envSem.PHATI_ALVO_DIR;
  const sem = spawnSync('docker', base, { cwd: RAIZ, encoding: 'utf8', env: envSem });
  assert.notEqual(sem.status, 0, 'sem PHATI_ALVO_DIR o compose de implantação precisa recusar');
  assert.match(sem.stderr, /PHATI_ALVO_DIR/);
});

test('runner de navegador da pilha Rust usa compose.dev.yaml, que define os serviços, portas e rede do harness', () => {
  assert.match(runnerNavegador, /-f "\$raiz\/infra\/rust\/compose\.dev\.yaml"/);
  for (const servico of ['banco', 'migracao', 'provisionar', 'app']) {
    assert.match(composeDev, new RegExp(`^  ${servico}:`, 'm'), `compose.dev.yaml sem o serviço ${servico}`);
  }
  assert.match(composeDev, /127\.0\.0\.1:55499:5432/);
  assert.match(composeDev, /network_mode: host/);
  assert.match(composeDev, /PHATI_PORTA: "30001"/);
});
