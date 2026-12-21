// Testes do serviço `importar` da pilha Rust (spec 020 T5.16) em infra/rust/compose.yaml.
// Roda com: node --test scripts/compose-importar.test.js
// Usa `docker compose config` com valores fictícios; não lê .env nem grava nada.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.resolve(__dirname, '..');
const PASTA_RUST = path.join(RAIZ, 'infra', 'rust');

// Ambiente mínimo: nada herdado de quem roda, para o teste não depender da VM.
const ambienteLimpo = (extra = {}) => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME || os.tmpdir(),
  ...extra,
});

// Arquivo de env vazio: impede que um infra/rust/.env real entre no config.
const vazio = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'compose-importar-')), 'vazio.env');
fs.writeFileSync(vazio, '');

function configurar({ profile, env = {} } = {}) {
  const args = ['compose', '--env-file', vazio, '-p', 'phati-rust', '-f', 'compose.yaml', '-f', 'compose.implantacao.yaml'];
  if (profile) args.push('--profile', profile);
  args.push('config', '--format', 'json');
  const r = spawnSync('docker', args, {
    cwd: PASTA_RUST,
    env: ambienteLimpo({ PHATI_ALVO_DIR: '/tmp/ficticio', ...env }),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `docker compose config rc ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

const FICTICIO = {
  PHATI_IMPORTAR_ORIGEM_URL: 'postgres://usuario-ficticio@origem-ficticia/db',
  PHATI_CHAVE_CPF_ORIGEM: 'chave-ficticia-origem',
  PHATI_CHAVE_CPF: 'chave-ficticia-destino',
  PHATI_SEGREDO_RLS: 'segredo-ficticio',
  PHATI_BANCO_DONO_SENHA: 'senha-ficticia-dono',
};

test('feliz: com o profile importar, o serviço roda o binário e entra na rede da origem', () => {
  const cfg = configurar({ profile: 'importar', env: FICTICIO });
  const s = cfg.services.importar;
  assert.ok(s, 'serviço importar ausente com o profile importar');
  assert.deepEqual(s.command, ['banco', 'importar']);
  assert.deepEqual(Object.keys(s.networks).sort(), ['default', 'django_origem']);
  assert.equal(s.environment.PHATI_BANCO_HOST, 'phati-rust-banco-1');
  assert.equal(s.environment.PHATI_IMPORTAR_ORIGEM_URL, FICTICIO.PHATI_IMPORTAR_ORIGEM_URL);
});

test('feliz: sem profile, o `up` do deploy não inclui o importar', () => {
  const cfg = configurar({ env: FICTICIO });
  assert.equal(cfg.services.importar, undefined);
  assert.ok(cfg.services.app_azul, 'o deploy continua com o app azul');
});

test('infeliz: sem as variáveis de segredo e de origem, o config passa com tudo vazio (o binário recusa)', () => {
  const cfg = configurar({ profile: 'importar' });
  const env = cfg.services.importar.environment;
  for (const nome of ['PHATI_BANCO_DONO_SENHA', 'PHATI_CHAVE_CPF', 'PHATI_SEGREDO_RLS', 'PHATI_IMPORTAR_ORIGEM_URL', 'PHATI_CHAVE_CPF_ORIGEM']) {
    assert.equal(env[nome], '', `${nome} deve ficar vazio sem a variável no .env`);
  }
});

test('isolamento: só o importar entra na rede django_origem', () => {
  const cfg = configurar({ profile: '*', env: FICTICIO });
  for (const [nome, servico] of Object.entries(cfg.services)) {
    if (nome === 'importar' || nome.startsWith('x-')) continue;
    const redes = Object.keys(servico.networks || {});
    assert.ok(!redes.includes('django_origem'), `${nome} não pode entrar na rede da origem`);
  }
});

test('destino: o importar nunca resolve o banco pelo nome "banco" (existe também na rede Django)', () => {
  const cfg = configurar({ profile: 'importar', env: FICTICIO });
  assert.notEqual(cfg.services.importar.environment.PHATI_BANCO_HOST, 'banco');
});
