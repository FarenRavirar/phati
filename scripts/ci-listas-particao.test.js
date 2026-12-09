// Testes do passo "Listas de partição do Playwright" do job navegador-parte (.github/workflows/ci.yml).
// O bloco `run` é extraído do próprio ci.yml e executado em bash, com um Playwright de mentira no lugar do real,
// para provar o comportamento do passo (não o texto do YAML). Roda com: node --test scripts/ci-listas-particao.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');

function blocoRunDoPasso() {
  const texto = fs.readFileSync(path.join(RAIZ, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const cabecalho = '- name: Listas de partição do Playwright\n';
  const inicio = texto.indexOf(cabecalho);
  assert.ok(inicio > 0, 'passo "Listas de partição do Playwright" precisa existir no ci.yml');
  const resto = texto.slice(inicio + cabecalho.length);
  const corpo = resto.slice(0, resto.indexOf('\n      - name:'));
  const linhas = corpo.split('\n').slice(1);
  return linhas.map((linha) => linha.replace(/^ {10}/, '')).join('\n');
}

// Playwright de mentira: `--list --shard=...` é a parte; sem `--shard` é a lista completa. O modo vem de STUB_PARTE/STUB_COMPLETA.
const STUB = `#!/usr/bin/env bash
if [[ " $* " == *" --shard="* ]]; then modo="$STUB_PARTE"; else modo="$STUB_COMPLETA"; fi
case "$modo" in
  cheia) echo "  [computador-1280x720] › navegador/x.spec.js:1:1 › um teste" ;;
  vazia) ;;
  erro) echo "Error: falha ao listar" >&2; exit 3 ;;
esac
`;

function rodar({ parte, completa }) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-particao-'));
  try {
    fs.mkdirSync(path.join(pasta, 'node_modules', '.bin'), { recursive: true });
    const stub = path.join(pasta, 'node_modules', '.bin', 'playwright');
    fs.writeFileSync(stub, STUB, { mode: 0o755 });
    const roteiro = path.join(pasta, 'passo.sh');
    fs.writeFileSync(roteiro, blocoRunDoPasso());
    const r = spawnSync('bash', ['-e', roteiro], {
      cwd: pasta,
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: pasta,
        PHATI_SHARD: '2/4',
        PHATI_SHARD_INDICE: '2',
        STUB_PARTE: parte,
        STUB_COMPLETA: completa,
      },
    });
    const lerParte = (nome) => {
      const caminho = path.join(pasta, 'particao-navegador', nome);
      return fs.existsSync(caminho) ? fs.readFileSync(caminho, 'utf8') : null;
    };
    return { status: r.status, stderr: r.stderr, parte: lerParte('parte-comum-2.txt'), completa: lerParte('completa-comum-2.txt') };
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
}

test('feliz: parte e lista completa com testes passam e geram os arquivos', () => {
  const r = rodar({ parte: 'cheia', completa: 'cheia' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.parte, / › /);
  assert.match(r.completa, / › /);
});

test('partição vazia (ex.: 2 testes em 4 shards) não reprova o passo e gera o arquivo vazio', () => {
  const r = rodar({ parte: 'vazia', completa: 'cheia' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.parte, '');
});

test('lista completa vazia reprova o passo (a prova precisa de lista não vazia)', () => {
  const r = rodar({ parte: 'cheia', completa: 'vazia' });
  assert.notEqual(r.status, 0);
});

test('--list com erro na parte reprova o passo, mesmo com partição não vazia', () => {
  const r = rodar({ parte: 'erro', completa: 'cheia' });
  assert.notEqual(r.status, 0);
});
