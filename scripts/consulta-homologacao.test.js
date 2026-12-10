'use strict';
// Contrato da consulta de leitura da homologação: nome da lista, argumentos, SQL só de leitura e saída só de contagens.
// Roda com: node --test scripts/consulta-homologacao.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'consulta-homologacao.sh');
const NOME = 'revisoes_com_datas_divergentes';

// `ssh` de mentira no PATH: grava os argumentos e o SQL da entrada padrão, devolve a saída de `saida` e o rc de FAKE_RC.
const SAIDA_OK = 'revisoes_total|3\nrevisoes_divergentes|1\nvigentes_total|2\nvigentes_divergentes|0\n';

function ambiente(saida = SAIDA_OK, rc = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consulta-hom-'));
  const fake = path.join(dir, 'bin');
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(dir, 'saida'), saida);
  fs.writeFileSync(path.join(fake, 'ssh'), `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${dir}/args"
cat > "${dir}/sql"
cat "${dir}/saida"
exit ${rc}
`, { mode: 0o755 });
  return { dir, env: { ...process.env, PATH: `${fake}${path.delimiter}${process.env.PATH}` } };
}

function rodar(args, amb = ambiente()) {
  return spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: amb.env });
}

const chamou = (amb) => fs.existsSync(path.join(amb.dir, 'args'));

test('caminho feliz: nome da lista devolve só as contagens e roda uma vez no ssh', () => {
  const amb = ambiente();
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, SAIDA_OK);
  assert.equal(fs.readFileSync(path.join(amb.dir, 'args'), 'utf8').split('\n')[0], 'maruko');
});

test('o nome não vai ao comando remoto: ele só escolhe o SQL local', () => {
  const amb = ambiente();
  rodar([NOME], amb);
  const remoto = fs.readFileSync(path.join(amb.dir, 'args'), 'utf8');
  assert.ok(!remoto.includes(NOME), 'nome apareceu no comando remoto');
});

test('nome desconhecido é recusado antes de qualquer conexão', () => {
  const amb = ambiente();
  const r = rodar(['revisoes_qualquer'], amb);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /fora da lista/);
  assert.equal(chamou(amb), false);
});

test('nome com injeção de comando é recusado sem chamar o ssh', () => {
  const amb = ambiente();
  const r = rodar([`${NOME}; rm -rf /`], amb);
  assert.equal(r.status, 2);
  assert.equal(chamou(amb), false);
});

test('sem nome é recusado com uso', () => {
  const amb = ambiente();
  const r = rodar([], amb);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /uso:/);
  assert.equal(chamou(amb), false);
});

test('argumento extra é recusado mesmo com nome válido', () => {
  const amb = ambiente();
  const r = rodar([NOME, 'outra'], amb);
  assert.equal(r.status, 2);
  assert.equal(chamou(amb), false);
});

test('o SQL enviado é só leitura: transação READ ONLY, SELECT e sem verbo de escrita', () => {
  const amb = ambiente();
  rodar([NOME], amb);
  const sql = fs.readFileSync(path.join(amb.dir, 'sql'), 'utf8');
  assert.match(sql, /^BEGIN READ ONLY;/m);
  assert.match(sql, /^COMMIT;/m);
  assert.match(sql, /SELECT/);
  assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|VACUUM|SET)\b/i);
});

test('saída com coluna sensível (e-mail) é recusada, e o conteúdo não aparece no stderr', () => {
  const amb = ambiente('revisoes_total|3\nemail|pessoa@exemplo.org\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 4);
  assert.equal(r.stdout, '');
  assert.doesNotMatch(r.stderr, /pessoa@exemplo\.org/);
});

test('chave fora das quatro contagens é recusada (lista exata)', () => {
  const amb = ambiente('revisoes_total|3\nrevisoes_sem_itens|0\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 4);
  assert.equal(r.stdout, '');
});

test('a consulta devolve as quatro chaves e filtra vigente pelo estado', () => {
  const amb = ambiente();
  rodar([NOME], amb);
  const sql = fs.readFileSync(path.join(amb.dir, 'sql'), 'utf8');
  for (const chave of ['revisoes_total', 'revisoes_divergentes', 'vigentes_total', 'vigentes_divergentes']) {
    assert.match(sql, new RegExp(`'${chave}\\|'`));
  }
  assert.match(sql, /estado = 'vigente'/);
});

test('saída com geometria ou texto livre é recusada', () => {
  const amb = ambiente('revisoes_total|3\nfazenda|Fazenda Sol Nascente\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 4);
  assert.equal(r.stdout, '');
});

test('falha do ssh propaga o rc e não imprime saída', () => {
  const amb = ambiente('', 255);
  const r = rodar([NOME], amb);
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
});
