'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const raiz = path.resolve(__dirname, '..');
test('timer do CodeRabbit roda a cada cinco minutos', () => {
  const timer = fs.readFileSync(path.join(raiz, 'scripts/systemd/phati-coderabbit-revisao.timer'), 'utf8');
  assert.match(timer, /OnUnitActiveSec=5min/);
  assert.doesNotMatch(timer, /Persistent=true/);
  assert.match(timer, /WantedBy=timers\.target/);
});
test('instalador grava a raiz calculada e chama systemctl falso no XDG temporário', () => {
  const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'coderabbit-xdg-'));
  const bin = path.join(xdg, 'bin'); fs.mkdirSync(bin);
  const log = path.join(xdg, 'systemctl.log');
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`, { mode: 0o755 });
  const r = spawnSync('bash', [path.join(raiz, 'scripts/instalar-coderabbit-revisao.sh')], { cwd: raiz, env: { ...process.env, XDG_CONFIG_HOME: xdg, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const destino = path.join(xdg, 'systemd/user');
  const service = fs.readFileSync(path.join(destino, 'phati-coderabbit-revisao.service'), 'utf8');
  assert.match(service, new RegExp(`WorkingDirectory=${raiz.replace(/[.*+?^${}()|[\\]\\]/g, '\\\\$&')}`));
  assert.match(service, new RegExp(`${raiz.replace(/[.*+?^${}()|[\\]\\]/g, '\\\\$&')}/scripts/coderabbit-revisao\\.js --varrer`));
  assert.doesNotMatch(service, /%h\/phati-dev/);
  assert.match(fs.readFileSync(log, 'utf8'), /--user daemon-reload/);
  assert.match(fs.readFileSync(log, 'utf8'), /--user enable --now phati-coderabbit-revisao\.timer/);
});
