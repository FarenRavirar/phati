// Barreira do build.rs de crates/banco: `sqlx::migrate!` só recompila quando `migrations/` muda se o build script
// emitir `cargo:rerun-if-changed=migrations` (doc do sqlx 0.9.1). Sem essa linha, uma migração nova não entra no binário.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BUILD = path.join(__dirname, '..', 'crates', 'banco', 'build.rs');
const AVISO = 'cargo:rerun-if-changed=migrations';

// Verdadeiro só se o build script emite o aviso de recompilação (fora de comentário de linha `//` e de bloco `/* */`).
function emiteAvisoDeMigracoes(fonte) {
  const semComentarios = fonte.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  return semComentarios.includes(AVISO);
}

test('build.rs de banco emite rerun-if-changed=migrations', () => {
  assert.equal(emiteAvisoDeMigracoes(fs.readFileSync(BUILD, 'utf8')), true);
});

test('sem a linha do aviso, a checagem reprova (mutação: a barreira pega o erro original)', () => {
  const sem = fs.readFileSync(BUILD, 'utf8').split('\n').filter((l) => !l.includes(AVISO)).join('\n');
  assert.equal(emiteAvisoDeMigracoes(sem), false);
});

test('aviso só em comentário não conta', () => {
  assert.equal(emiteAvisoDeMigracoes(`// ${AVISO}\nfn main() {}\n`), false);
});

test('aviso dentro de comentário de bloco /* */ não conta (achado do CodeRabbit)', () => {
  assert.equal(emiteAvisoDeMigracoes(`/* ${AVISO} */\nfn main() {}\n`), false);
  assert.equal(emiteAvisoDeMigracoes(`/*\n  ${AVISO}\n*/\nfn main() {}\n`), false);
});

test('aviso de verdade depois de um comentário de bloco fechado conta', () => {
  assert.equal(emiteAvisoDeMigracoes(`/* nota */ println!("${AVISO}");`), true);
});
