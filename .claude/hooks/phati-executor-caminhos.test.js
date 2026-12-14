// Barreira do erro E050 (.specify/memory/errors.md): os testes dos wrappers de executor não podem
// depender de arquivo em ~/ nem de caminho /home/<usuário> do repositório, e os wrappers versionados
// em scripts/ não podem trazer caminho local (chave, perfil, binário, usuário) no arquivo público.
// Rodar: `node --test phati-executor-caminhos.test.js` dentro de .claude/hooks.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');
const TESTES = ['phati-executor-gemini.test.js', 'phati-executor-deepseek.test.js', 'phati-executor-hermes.test.js'].map((n) => path.join(__dirname, n));
const WRAPPERS = ['phati-executor-gemini', 'phati-executor-deepseek', 'phati-executor-hermes'].map((n) => path.join(REPO, 'scripts', n));

// Padrões que reproduzem o erro original: wrapper em ~/.local/bin e caminho absoluto do usuário.
const PROIBIDOS_NO_TESTE = [/os\.homedir\(\)/, /\.local\/bin/, /process\.env\.HOME\b/, /\/home\/[A-Za-z0-9_.-]+\//];
// No wrapper versionado, além disso, nenhum caminho de usuário ou uid fixo.
const PROIBIDOS_NO_WRAPPER = [...PROIBIDOS_NO_TESTE, /\/run\/user\/[0-9]/];

function achados(texto, padroes) {
  return padroes.filter((p) => p.test(texto)).map(String);
}

test('detector pega o padrão original do erro (wrapper em ~/.local/bin e caminho /home/<usuário>)', () => {
  const original = "const WRAPPER = path.join(os.homedir(), '.local', 'bin', 'phati-executor-gemini');\nconst REPO = '/home/ubuntu/phati-dev';";
  assert.ok(achados(original, PROIBIDOS_NO_TESTE).length >= 2);
});

test('detector não acusa o texto limpo (raiz pelo __dirname)', () => {
  const limpo = "const REPO = path.resolve(__dirname, '..', '..');\nconst WRAPPER = path.join(REPO, 'scripts', 'phati-executor-gemini');";
  assert.deepEqual(achados(limpo, PROIBIDOS_NO_TESTE), []);
});

for (const arquivo of TESTES) {
  test(`${path.basename(arquivo)} não depende de ~/ nem de /home/<usuário>`, () => {
    assert.deepEqual(achados(fs.readFileSync(arquivo, 'utf8'), PROIBIDOS_NO_TESTE), []);
  });
}

for (const wrapper of WRAPPERS) {
  test(`${path.basename(wrapper)} está em scripts/, é executável e sem caminho local`, () => {
    assert.doesNotThrow(() => fs.accessSync(wrapper, fs.constants.X_OK));
    assert.deepEqual(achados(fs.readFileSync(wrapper, 'utf8'), PROIBIDOS_NO_WRAPPER), []);
  });
}
