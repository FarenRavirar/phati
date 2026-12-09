// Testes do requisito pequeno do job agregador do CI (servidor/requirements.cobertura.txt): as versões precisam ser as do
// requirements.lock.txt, todo pacote tem --hash sha256 válido, e o ci.yml instala por esse arquivo com --require-hashes.
// Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');
const normaliza = (nome) => nome.toLowerCase().replace(/[-_.]+/g, '-');

// Lê `nome==versao` e os --hash de cada pacote; ignora comentários e linhas de continuação.
function lerPinos(texto) {
  const versoes = new Map();
  const hashes = new Map();
  let atual = null;
  for (const linha of texto.split('\n')) {
    if (!linha.trim() || /^\s*#/.test(linha)) continue;
    const pino = /^([A-Za-z0-9._-]+)==([^\s\\]+)/.exec(linha);
    if (pino) {
      atual = normaliza(pino[1]);
      versoes.set(atual, pino[2]);
      hashes.set(atual, []);
    }
    const hash = /--hash=sha256:(\S+)/.exec(linha);
    if (hash && atual) hashes.get(atual).push(hash[1]);
  }
  return { versoes, hashes };
}

// Divergências entre o requisito do agregador e o lock: versão diferente, pacote fora do lock, sem hash ou hash inválido.
function divergencias(cobertura, lock) {
  const achados = [];
  for (const [nome, versao] of cobertura.versoes) {
    const noLock = lock.versoes.get(nome);
    if (noLock === undefined) achados.push(`${nome}: ausente no requirements.lock.txt`);
    else if (noLock !== versao) achados.push(`${nome}: ${versao} no agregador, ${noLock} no lock`);
    const hashes = cobertura.hashes.get(nome) ?? [];
    if (hashes.length === 0) achados.push(`${nome}: sem --hash`);
    for (const hash of hashes) {
      if (!/^[0-9a-f]{64}$/.test(hash)) achados.push(`${nome}: hash sha256 inválido (${hash})`);
    }
  }
  return achados;
}

const lerRepo = (arquivo) => fs.readFileSync(path.join(RAIZ, 'servidor', arquivo), 'utf8');

test('o requisito do agregador não diverge do lock e cobre diff-cover com a cadeia dele', () => {
  const cobertura = lerPinos(lerRepo('requirements.cobertura.txt'));
  const lock = lerPinos(lerRepo('requirements.lock.txt'));
  assert.deepEqual(divergencias(cobertura, lock), []);
  for (const nome of ['diff-cover', 'chardet', 'jinja2', 'markupsafe', 'pluggy', 'pygments']) {
    assert.ok(cobertura.versoes.has(nome), `${nome} fora do requisito`);
  }
});

test('o job agregador instala só por esse arquivo, com --require-hashes', () => {
  const ci = fs.readFileSync(path.join(RAIZ, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ci, /pip install --only-binary=:all: --require-hashes -r requirements\.cobertura\.txt/);
});

test('divergência: versão diferente do lock é detectada', () => {
  const cobertura = lerPinos('diff-cover==11.0.5 \\\n    --hash=sha256:' + 'a'.repeat(64));
  const lock = lerPinos('diff_cover==11.0.4\n');
  assert.deepEqual(divergencias(cobertura, lock), ['diff-cover: 11.0.5 no agregador, 11.0.4 no lock']);
});

test('divergência: pacote fora do lock e nome normalizado (PEP 503) casam', () => {
  const cobertura = lerPinos('Jinja2==3.1.6 \\\n    --hash=sha256:' + 'b'.repeat(64) + '\nnovo-pacote==1.0 \\\n    --hash=sha256:' + 'c'.repeat(64));
  const lock = lerPinos('jinja2==3.1.6\n');
  assert.deepEqual(divergencias(cobertura, lock), ['novo-pacote: ausente no requirements.lock.txt']);
});

test('divergência: pacote sem --hash e hash malformado são detectados', () => {
  const cobertura = lerPinos('pluggy==1.7.0\nchardet==7.7.0 \\\n    --hash=sha256:xyz\n');
  const lock = lerPinos('pluggy==1.7.0\nchardet==7.7.0\n');
  assert.deepEqual(divergencias(cobertura, lock), ['pluggy: sem --hash', 'chardet: hash sha256 inválido (xyz)']);
});

test('lock com versões iguais e hashes válidos não tem divergência', () => {
  const cobertura = lerPinos('pluggy==1.7.0 \\\n    --hash=sha256:' + 'd'.repeat(64) + '\n');
  const lock = lerPinos('pluggy==1.7.0\n');
  assert.deepEqual(divergencias(cobertura, lock), []);
});
