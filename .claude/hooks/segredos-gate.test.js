// Suíte do segredos-gate. Rodar: `node --test segredos-gate.test.js` dentro de .claude/hooks.
// Caminhos de segredo aqui são só texto: nenhum arquivo real é lido.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const gate = require('./segredos-gate.js');

const HOOK = path.join(__dirname, 'segredos-gate.js');
const ARQUIVO_FICTICIO = '/home/usuario-ficticio/.secrets/chave-ficticia';
const AUTH = '/home/usuario-ficticio/.local/share/opencode/auth.json';

function pre(tool_name, tool_input) {
  return gate.decidir({ tool_name, tool_input });
}

test('nega Read, Edit, Grep e Glob em segredo (.secrets, auth.json, .env)', () => {
  assert.match(pre('Read', { file_path: ARQUIVO_FICTICIO }), /segredos-gate/);
  assert.match(pre('Read', { file_path: AUTH }), /segredos-gate/);
  assert.match(pre('Read', { file_path: '/home/usuario-ficticio/projeto/.env' }), /segredos-gate/);
  assert.match(pre('Read', { file_path: '/home/usuario-ficticio/projeto/.env.local' }), /segredos-gate/);
  assert.match(pre('Edit', { file_path: '/home/usuario-ficticio/projeto/.env' }), /segredos-gate/);
  assert.match(pre('Grep', { path: '/home/usuario-ficticio/.secrets' }), /segredos-gate/);
  assert.match(pre('Glob', { path: '/home/usuario-ficticio/.secrets' }), /segredos-gate/);
});

test('permite caminho comum e .env.example', () => {
  assert.equal(pre('Read', { file_path: '/home/usuario-ficticio/projeto/AGENTS.md' }), null);
  assert.equal(pre('Read', { file_path: '/home/usuario-ficticio/projeto/.env.example' }), null);
  assert.equal(pre('Grep', { path: '/home/usuario-ficticio/projeto/servidor' }), null);
  assert.equal(pre('Read', {}), null);
});

test('Bash: nega leitura de segredo por cat, rtk read e cat .env; permite comandos comuns', () => {
  assert.match(pre('Bash', { command: `cat ${ARQUIVO_FICTICIO}` }), /segredos-gate/);
  assert.match(pre('Bash', { command: `rtk read ${AUTH}` }), /segredos-gate/);
  assert.match(pre('Bash', { command: 'cat .env' }), /segredos-gate/);
  assert.equal(pre('Bash', { command: 'rtk git status' }), null);
  assert.equal(pre('Bash', { command: 'ls /home/usuario-ficticio/projeto' }), null);
});

test('Bash: texto livre de git com ".env" solto (mensagem de commit) não é negado', () => {
  assert.equal(pre('Bash', { command: 'git commit -m "Não ler .env nem o .secrets"' }), null);
  assert.match(pre('Bash', { command: 'git show /home/usuario-ficticio/.secrets/chave-ficticia' }), /segredos-gate/);
});

test('entrada malformada ou sem comando não derruba nem nega', () => {
  assert.equal(gate.decidir(null), null);
  assert.equal(gate.decidir({ tool_name: 'Bash' }), null);
  assert.equal(gate.ehSegredo(undefined), false);
});

test('ponta a ponta pelo stdin: deny com JSON e saída vazia quando permitido; JSON quebrado sai 0', () => {
  const negado = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: ARQUIVO_FICTICIO } }), encoding: 'utf8',
  });
  assert.equal(negado.status, 0, negado.stderr);
  assert.equal(JSON.parse(negado.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const livre = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/home/usuario-ficticio/projeto/AGENTS.md' } }), encoding: 'utf8',
  });
  assert.equal(livre.stdout, '');
  const quebrado = spawnSync(process.execPath, [HOOK], { input: '{ximbora', encoding: 'utf8' });
  assert.equal(quebrado.status, 0);
});

// Incidente (2026-12-27): subagente rodou `docker inspect` sem filtro e imprimiu POSTGRES_PASSWORD e
// PHATI_BANCO_APP_SENHA do contêiner de homologação. A barreira nega o que expõe Config/Env e o que não filtra.
const NEGADOS_DOCKER = [
  'docker inspect phati-rust-banco-1',
  'rtk docker inspect phati-rust-banco-1',
  'rtk bypass docker inspect phati-rust-banco-1',
  'docker container inspect phati-rust-banco-1',
  'ssh maruko docker inspect phati-rust-banco-1',
  "docker inspect --format '{{json .}}' phati-rust-banco-1",
  "docker inspect -f '{{.Config.Env}}' phati-rust-banco-1",
  "docker inspect --format='{{range .Config.Env}}{{.}}{{end}}' phati-rust-banco-1",
  "docker inspect -f '{{ . }}' phati-rust-banco-1",
  "docker inspect -f '{{ json . }}' phati-rust-banco-1",
  "docker inspect --format '{{.State.Status}}; {{.Config.Env}}' phati-rust-banco-1",
  "docker inspect --format '{{.State.Status}}' phati-rust-banco-1 && docker inspect phati-rust-banco-1",
  'docker inspect --format $FMT phati-rust-banco-1',
  'docker compose config',
  'rtk docker compose config',
  'docker compose -f compose.yaml config --services',
  'docker compose --profile x config',
  'docker-compose config',
  'echo ok && docker compose config',
  'docker exec phati-app-1 env',
  'docker exec phati-app-1 printenv PHATI_AMBIENTE',
  "rtk bypass docker exec phati-app-1 sh -c 'printenv'",
  "ssh maruko 'docker exec phati-app-1 env'",
  'docker exec phati-app-1 /usr/bin/env',
];

const PERMITIDOS_DOCKER = [
  "docker inspect --format '{{.State.Status}}' phati-rust-banco-1",
  "docker inspect -f '{{.State.Health.Status}}' phati-rust-banco-1",
  "docker inspect --format='{{.NetworkSettings.IPAddress}}' phati-rust-banco-1",
  "docker inspect -f '{{ .State.Running }}' phati-rust-banco-1",
  'docker inspect --format "{{.State.Status}}" phati-rust-banco-1 | grep Env',
  'rtk docker ps',
  'docker logs phati-rust-banco-1 --tail 50',
  'docker compose up -d',
  'docker compose -f config.yaml up -d',
  'docker compose ps',
  "docker exec phati-app-1 psql -c 'select 1'",
  "docker exec phati-app-1 sh -c 'test -n \"$CHAVE\" && echo presente || echo ausente'",
  'git commit -m "barreira: docker inspect sem filtro e docker compose config"',
  'echo docker inspect sem filtro',
];

test('Bash: nega docker inspect sem filtro, com formato de Config/Env ou objeto inteiro, e docker compose config', () => {
  for (const command of NEGADOS_DOCKER) {
    assert.match(pre('Bash', { command }) ?? '', /segredos-gate/, command);
  }
});

test('Bash: permite docker inspect com formato sem Config/Env, comandos docker comuns e texto livre de git', () => {
  for (const command of PERMITIDOS_DOCKER) {
    assert.equal(pre('Bash', { command }), null, command);
  }
});

test('Bash: a negação de docker aponta a barreira e cita o comando', () => {
  const motivo = pre('Bash', { command: 'docker inspect phati-rust-banco-1' });
  assert.match(motivo, /segredos-gate/);
  assert.match(motivo, /docker inspect/);
});

// Payload sintético: nenhum arquivo real é lido. Antes da correção estes casos devolviam
// null (medido em 2026-12-28: `cat ~/.ssh/id_ed25519`, `cat x.pem`, `python3 -c open(...ssh...)`).
test('Bash: nega cat de chave SSH, .pem e .key, e leitura por python -c', () => {
  assert.match(pre('Bash', { command: 'cat ~/.ssh/id_ed25519' }), /segredos-gate/);
  assert.match(pre('Bash', { command: 'cat /x/y/servidor.pem' }), /segredos-gate/);
  assert.match(pre('Bash', { command: 'head -1 chave-ficticia.key' }), /segredos-gate/);
  assert.match(pre('Bash', { command: 'rtk read ~/.ssh/config' }), /segredos-gate/);
  assert.match(pre('Bash', { command: "python3 -c \"print(open('/home/usuario-ficticio/.ssh/id_ed25519').read())\"" }), /segredos-gate/);
  assert.match(pre('Bash', { command: 'ls -la ~/.ssh' }), /segredos-gate/);
});

test('Bash e Read: arquivo comum, regex com \\.key e nome com .pem no meio passam', () => {
  assert.equal(pre('Bash', { command: 'rg "\\.key" scripts' }), null);
  assert.equal(pre('Bash', { command: 'cat docs/leia-me.md' }), null);
  assert.equal(pre('Bash', { command: 'cat servidor.pem.md' }), null);
  assert.equal(pre('Read', { file_path: '/projeto/docs/chave.keyboard' }), null);
  assert.match(pre('Read', { file_path: '/home/usuario-ficticio/.ssh/id_ed25519' }), /segredos-gate/);
  assert.match(pre('Edit', { file_path: '/projeto/certificado.pem' }), /segredos-gate/);
});
