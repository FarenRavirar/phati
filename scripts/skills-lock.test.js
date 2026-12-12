// Testes de scripts/skills-lock.js. Sem rede: a consulta remota e o `skills update` são injetados.
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { verificarVersoes, atualizarSkills, envSemTelemetria, CLI_SKILLS } = require('./skills-lock.js');
const { ambienteFixo } = require('./revisao-pre-commit.js');

const SHA_ANTIGO = 'a'.repeat(40);
const SHA_NOVO = 'b'.repeat(40);
let raiz;

function escreverLock(skills) {
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify({ version: 2, skills }));
}

function escreverSkill(nome, conteudo = `---\nname: ${nome}\n---\n`) {
  const dir = path.join(raiz, '.agents', 'skills', nome);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), conteudo);
}

const LOCK_PADRAO = {
  'differential-review': { source: 'trailofbits/skills', commit: SHA_ANTIGO },
  'insecure-defaults': { source: 'local', commit: null, fonteRef: 'https://exemplo' },
  'karpathy-guidelines': { source: 'forrestchang/andrej-karpathy-skills', commit: SHA_ANTIGO },
};

beforeEach(() => {
  raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-lock-'));
  escreverLock(LOCK_PADRAO);
  for (const s of Object.keys(LOCK_PADRAO)) escreverSkill(s);
});

afterEach(() => {
  fs.rmSync(raiz, { recursive: true, force: true });
});

test('verificar (feliz): aponta versão nova quando o HEAD remoto difere do commit travado e pula a fonte local', () => {
  const consultados = [];
  const linhas = verificarVersoes(raiz, (fonte) => {
    consultados.push(fonte);
    return fonte === 'trailofbits/skills' ? SHA_NOVO : SHA_ANTIGO;
  });
  assert.deepEqual(consultados, ['trailofbits/skills', 'forrestchang/andrej-karpathy-skills']);
  const dif = linhas.find((l) => l.skill === 'differential-review');
  assert.equal(dif.nova, true);
  assert.equal(dif.remoto, SHA_NOVO);
  assert.equal(linhas.find((l) => l.skill === 'karpathy-guidelines').nova, false);
  assert.equal(linhas.some((l) => l.skill === 'insecure-defaults'), false);
});

test('verificar (infeliz): falha de rede vira linha de erro e não some em silêncio', () => {
  const linhas = verificarVersoes(raiz, () => {
    throw new Error('sem rede');
  });
  assert.equal(linhas.length, 2);
  assert.ok(linhas.every((l) => l.erro === 'sem rede'));
});

test('verificar (infeliz): lock ausente é erro explícito', () => {
  fs.rmSync(path.join(raiz, 'skills-lock.json'));
  const linhas = verificarVersoes(raiz, () => SHA_NOVO);
  assert.equal(linhas.length, 1);
  assert.match(linhas[0].erro, /ausente ou ilegível/);
});

test('atualizar (feliz, sem --aplicar): mostra o diff e não grava no repositório', async () => {
  const saida = [];
  const naoAplicado = await atualizarSkills({
    raiz,
    aplicar: false,
    log: (t) => saida.push(String(t)),
    executarUpdate: (dir, nomes) => {
      assert.deepEqual(nomes.sort(), ['differential-review', 'karpathy-guidelines']);
      const lock = JSON.parse(fs.readFileSync(path.join(dir, 'skills-lock.json'), 'utf8'));
      lock.skills['differential-review'].commit = SHA_NOVO;
      fs.writeFileSync(path.join(dir, 'skills-lock.json'), JSON.stringify(lock));
      fs.writeFileSync(path.join(dir, '.agents', 'skills', 'differential-review', 'SKILL.md'), '---\nname: nova\n---\n');
      return { status: 0, saida: '' };
    },
  });
  assert.equal(naoAplicado.ok, true);
  assert.equal(naoAplicado.mudou, true);
  assert.equal(naoAplicado.aplicado, false);
  assert.match(saida.join('\n'), new RegExp(`differential-review: ${SHA_ANTIGO} -> ${SHA_NOVO}`));
  assert.match(saida.join('\n'), /Nada gravado no repositório/);
  const lockAtual = JSON.parse(fs.readFileSync(path.join(raiz, 'skills-lock.json'), 'utf8'));
  assert.equal(lockAtual.skills['differential-review'].commit, SHA_ANTIGO);
});

test('atualizar (feliz, com --aplicar): grava lock e SKILL.md novos', async () => {
  const r = await atualizarSkills({
    raiz,
    aplicar: true,
    log: () => {},
    executarUpdate: (dir) => {
      const lock = JSON.parse(fs.readFileSync(path.join(dir, 'skills-lock.json'), 'utf8'));
      lock.skills['differential-review'].commit = SHA_NOVO;
      fs.writeFileSync(path.join(dir, 'skills-lock.json'), JSON.stringify(lock));
      fs.writeFileSync(path.join(dir, '.agents', 'skills', 'differential-review', 'SKILL.md'), '---\nname: nova\n---\n');
      return { status: 0, saida: '' };
    },
  });
  assert.equal(r.aplicado, true);
  const lockAtual = JSON.parse(fs.readFileSync(path.join(raiz, 'skills-lock.json'), 'utf8'));
  assert.equal(lockAtual.skills['differential-review'].commit, SHA_NOVO);
  assert.match(fs.readFileSync(path.join(raiz, '.agents', 'skills', 'differential-review', 'SKILL.md'), 'utf8'), /name: nova/);
});

test('atualizar (feliz): sem versão nova não muda nada', async () => {
  const saida = [];
  const r = await atualizarSkills({
    raiz,
    aplicar: true,
    log: (t) => saida.push(String(t)),
    executarUpdate: (dir) => ({ status: 0, saida: '' }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.mudou, false);
  assert.match(saida.join('\n'), /Nenhuma versão nova/);
});

test('atualizar (infeliz): skills update com rc diferente de 0 não grava nada', async () => {
  const r = await atualizarSkills({
    raiz,
    aplicar: true,
    log: () => {},
    executarUpdate: () => ({ status: 1, saida: 'erro de rede' }),
  });
  assert.equal(r.ok, false);
  assert.match(r.motivo, /skills update falhou \(rc 1\)/);
  const lockAtual = JSON.parse(fs.readFileSync(path.join(raiz, 'skills-lock.json'), 'utf8'));
  assert.equal(lockAtual.skills['differential-review'].commit, SHA_ANTIGO);
});

test('atualizar (infeliz): lock ausente nega sem chamar o update', async () => {
  fs.rmSync(path.join(raiz, 'skills-lock.json'));
  let chamou = false;
  const r = await atualizarSkills({
    raiz,
    log: () => {},
    executarUpdate: () => {
      chamou = true;
      return { status: 0, saida: '' };
    },
  });
  assert.equal(r.ok, false);
  assert.equal(chamou, false);
});

test('atualizar: fonte local (insecure-defaults) não entra na atualização', async () => {
  let nomesRecebidos = [];
  await atualizarSkills({
    raiz,
    log: () => {},
    executarUpdate: (dir, nomes) => {
      nomesRecebidos = nomes;
      return { status: 0, saida: '' };
    },
  });
  assert.equal(nomesRecebidos.includes('insecure-defaults'), false);
});

test('envSemTelemetria: o env do npx skills leva DISABLE_TELEMETRY e DO_NOT_TRACK, sem perder o resto', () => {
  const env = envSemTelemetria({ HOME: '/h', DO_NOT_TRACK: '0' });
  assert.equal(env.DISABLE_TELEMETRY, '1');
  assert.equal(env.DO_NOT_TRACK, '1');
  assert.equal(env.HOME, '/h');
});

test('envSemTelemetria (infeliz): PATH hostil de quem chamou não vai ao CLI; sai o PATH fixo', () => {
  const env = envSemTelemetria({ PATH: '/tmp/hostil', HOME: '/h' });
  assert.equal(env.PATH, ambienteFixo({}).PATH);
  assert.ok(!env.PATH.split(path.delimiter).includes('/tmp/hostil'));
});

test('envSemTelemetria (infeliz): ambiente vazio ainda leva as duas variáveis e o PATH fixo', () => {
  const env = envSemTelemetria({});
  assert.deepEqual(Object.keys(env).sort(), ['DISABLE_TELEMETRY', 'DO_NOT_TRACK', 'PATH']);
});

test('envSemTelemetria: variável fora da lista (segredo de outro uso) não vai ao CLI', () => {
  const env = envSemTelemetria({ PATH: '/bin', CHAVE_QUALQUER: 'x', GH_TOKEN: 'y' });
  assert.equal(env.CHAVE_QUALQUER, undefined);
  assert.equal(env.GH_TOKEN, 'y');
});

test('CLI fixado: a versão do skills vem da constante, com @versão', () => {
  assert.equal(CLI_SKILLS, 'skills@1.10.1');
});

test('atualizar (feliz, com --aplicar): arquivo removido na origem sai do destino', async () => {
  fs.writeFileSync(path.join(raiz, '.agents', 'skills', 'differential-review', 'extra.md'), 'velho\n');
  const r = await atualizarSkills({
    raiz,
    aplicar: true,
    log: () => {},
    executarUpdate: (dir) => {
      const lock = JSON.parse(fs.readFileSync(path.join(dir, 'skills-lock.json'), 'utf8'));
      lock.skills['differential-review'].commit = SHA_NOVO;
      fs.writeFileSync(path.join(dir, 'skills-lock.json'), JSON.stringify(lock));
      fs.rmSync(path.join(dir, '.agents', 'skills', 'differential-review', 'extra.md'));
      fs.writeFileSync(path.join(dir, '.agents', 'skills', 'differential-review', 'SKILL.md'), '---\nname: nova\n---\n');
      return { status: 0, saida: '' };
    },
  });
  assert.equal(r.aplicado, true);
  assert.equal(fs.existsSync(path.join(raiz, '.agents', 'skills', 'differential-review', 'extra.md')), false);
});
