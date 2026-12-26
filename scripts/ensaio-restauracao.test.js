'use strict';
// Testes do ensaio da restauração da pilha Rust (spec 020 T8.2a): scripts/ensaio-restauracao.sh e o job que o roda no CI.
// O Docker é um dublê que anota as chamadas e responde conforme variáveis FAKE_*; o restaurar.sh de verdade roda por dentro.
// Roda com: node --test scripts/ensaio-restauracao.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const ENSAIO = path.join(__dirname, 'ensaio-restauracao.sh');
const CI = path.join(RAIZ, '.github', 'workflows', 'ci.yml');

const DUBLE = `#!/usr/bin/env bash
echo "$*" >> "$CHAMADAS"
case "$*" in
  *"network inspect"*) [[ "\${FAKE_REDE_EXISTE:-0}" == 1 ]] && exit 0; exit 1 ;;
  *"network create"*|*"network rm"*|*" down -v"*|*" logs "*) exit 0 ;;
  *"up -d --build app_azul"*|*"run --build --rm -T semente"*|*"up -d --no-deps app_azul"*) exit 0 ;;
  *" ps -q app_azul"*) echo app1 ;;
  *inspect*) if [[ "\${FAKE_APP_NAO_SAUDAVEL:-0}" == 1 ]]; then echo starting; else echo healthy; fi ;;
  *" exec -T app_azul "*) if [[ "\${FAKE_APP_ERRO:-0}" == 1 ]]; then echo 503; else echo 200; fi ;;
  *" exec -T banco "*pg_restore*)
    cat > /dev/null
    [[ "\${FAKE_RESTAURA_FALHA:-0}" == 1 ]] && exit 1
    touch "$ESTADO/restaurado" ;;
  *" exec -T banco "*pg_dump*) [[ "\${FAKE_DUMP_VAZIO:-0}" == 1 ]] || printf 'DUMP-SINTETICO' ;;
  *" exec -T banco "*psql*)
    sql="$(cat)"
    if [[ "$sql" == *CREATE* ]]; then exit 0; fi
    if [[ "$sql" == *string_agg* ]]; then
      if [[ -e "$ESTADO/restaurado" && "\${FAKE_CONTAGEM_DIFERENTE:-0}" == 1 ]]; then echo "app.x=9"; else echo "app.x=3 public.y=5"; fi
    elif [[ -e "$ESTADO/restaurado" ]]; then
      if [[ "\${FAKE_MARCADOR_FICA:-0}" == 1 ]]; then echo 1; else echo 0; fi
    else
      if [[ "\${FAKE_MARCADOR_NAO_CRIA:-0}" == 1 ]]; then echo 0; else echo 1; fi
    fi ;;
  *) exit 0 ;;
esac
`;

// Roda o ensaio com o dublê do Docker. Devolve rc, saídas, as chamadas ao Docker em ordem e o .env gerado.
function rodar(extra = {}, { semGithub = false } = {}) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'ensaio-restauracao-'));
  try {
    const dir = path.join(pasta, 'ensaio');
    const estado = path.join(pasta, 'estado');
    const chamadas = path.join(pasta, 'chamadas.log');
    const dublê = path.join(pasta, 'docker');
    fs.mkdirSync(estado);
    fs.writeFileSync(chamadas, '');
    fs.writeFileSync(dublê, DUBLE, { mode: 0o755 });
    const ambiente = {
      ...process.env,
      PHATI_ENSAIO_DIR: dir,
      DOCKER: dublê,
      CHAMADAS: chamadas,
      ESTADO: estado,
      ENSAIO_INTERVALO: '0',
      ENSAIO_TENTATIVAS: '2',
      ...extra,
    };
    if (semGithub) delete ambiente.GITHUB_ACTIONS;
    else ambiente.GITHUB_ACTIONS = 'true';
    const r = spawnSync('bash', [ENSAIO], { cwd: RAIZ, encoding: 'utf8', env: ambiente, timeout: 60000 });
    const chamadasFeitas = fs.readFileSync(chamadas, 'utf8').split('\n').filter(Boolean);
    const envPath = path.join(dir, '.env');
    const env = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : null;
    const modoEnv = fs.existsSync(envPath) ? fs.statSync(envPath).mode & 0o777 : null;
    return { status: r.status, saida: r.stdout + r.stderr, stderr: r.stderr, chamadas: chamadasFeitas, env, modoEnv };
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
}

const indice = (chamadas, trecho) => chamadas.findIndex((linha) => linha.includes(trecho));
// O `compose down -v` é a última chamada do compose; a remoção da rede stub vem depois dele (ou não existe).
const derrubou = (r) => indice(r.chamadas, ' down -v') >= 0 && indice(r.chamadas, ' down -v') < (indice(r.chamadas, 'network rm') === -1 ? Infinity : indice(r.chamadas, 'network rm'));

test('feliz: o ensaio passa, na ordem dos passos, e termina com down -v', () => {
  const r = rodar();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.saida, /ensaio de restauração OK: marcador sumiu, 2 tabelas com as mesmas linhas, app 200/);
  const ordem = [
    'network create phati_default',
    'up -d --build app_azul',
    'run --build --rm -T semente',
    'pg_dump',
    'pg_restore',
    'up -d --no-deps app_azul',
  ].map((trecho) => indice(r.chamadas, trecho));
  ordem.forEach((pos, i) => assert.ok(pos >= 0, `chamada ${i} ausente`));
  for (let i = 1; i < ordem.length; i++) assert.ok(ordem[i - 1] < ordem[i], 'ordem dos passos quebrou');
  assert.ok(derrubou(r), 'compose down -v ausente depois do ensaio');
});

test('feliz: o .env é gerado em modo 600 e nenhum segredo sai na saída do ensaio', () => {
  const r = rodar();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.modoEnv, 0o600);
  for (const linha of r.env.trim().split('\n')) {
    const valor = linha.slice(linha.indexOf('=') + 1);
    if (valor.startsWith('phati')) continue;
    assert.equal(r.saida.includes(valor), false, `segredo impresso: ${linha.split('=')[0]}`);
  }
});

test('infeliz: dump vazio reprova e ainda derruba a pilha', () => {
  const r = rodar({ FAKE_DUMP_VAZIO: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /dump vazio/);
  assert.ok(derrubou(r), 'compose down -v ausente depois do ensaio');
});

test('infeliz: sem marcador antes da restauração o ensaio não prova nada e reprova antes do pg_restore', () => {
  const r = rodar({ FAKE_MARCADOR_NAO_CRIA: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /marcador não criado/);
  assert.equal(indice(r.chamadas, 'pg_restore'), -1);
});

test('infeliz: restauração que falha reprova, aponta o passo e ainda derruba a pilha', () => {
  const r = rodar({ FAKE_RESTAURA_FALHA: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /falhou no passo restaurar/);
  assert.ok(derrubou(r), 'compose down -v ausente depois do ensaio');
});

test('infeliz: falha não despeja log dos contêineres (o log pode trazer o segredo sintético)', () => {
  const r = rodar({ FAKE_RESTAURA_FALHA: '1' });
  assert.notEqual(r.status, 0);
  assert.equal(r.chamadas.some((linha) => / logs /.test(linha)), false, 'compose logs não deve rodar numa falha');
  const valores = r.env.trim().split('\n').map((linha) => linha.slice(linha.indexOf('=') + 1)).filter((v) => !v.startsWith('phati'));
  for (const valor of valores) assert.equal(r.saida.includes(valor), false, 'segredo na saída de falha');
});

test('infeliz: marcador que sobrevive à restauração reprova (o banco não voltou ao dump)', () => {
  const r = rodar({ FAKE_MARCADOR_FICA: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /marcador ainda existe depois da restauração/);
});

test('infeliz: contagens diferentes depois da restauração reprovam', () => {
  const r = rodar({ FAKE_CONTAGEM_DIFERENTE: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /contagens diferem do antes do dump/);
});

test('infeliz: app que não fica healthy reprova com o último estado', () => {
  const r = rodar({ FAKE_APP_NAO_SAUDAVEL: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /app_azul não ficou healthy \(último estado: starting\)/);
});

test('infeliz: app healthy que não responde 200 em /saude reprova', () => {
  const r = rodar({ FAKE_APP_ERRO: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /não respondeu 200 em \/saude/);
});

test('infeliz: fora do GitHub Actions recusa antes de tocar no Docker', () => {
  const r = rodar({}, { semGithub: true });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /só roda no runner do GitHub Actions/);
  assert.deepEqual(r.chamadas, []);
});

test('rede phati_default que já existe (máquina com a Django) não é criada nem removida', () => {
  const r = rodar({ FAKE_REDE_EXISTE: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(indice(r.chamadas, 'network create'), -1);
  assert.equal(indice(r.chamadas, 'network rm'), -1);
});

test('job ensaio-restauracao no ci.yml roda o script, com permissão de leitura e entra no agregador testes', () => {
  const texto = fs.readFileSync(CI, 'utf8').replace(/\r\n/g, '\n');
  const inicio = texto.indexOf('\n  ensaio-restauracao:\n');
  assert.ok(inicio > 0, 'job ensaio-restauracao precisa existir no ci.yml');
  const fim = texto.indexOf('\n  # ', inicio + 1);
  const bloco = texto.slice(inicio, fim === -1 ? undefined : fim);
  assert.match(bloco, /\n    needs: escopo\n/);
  assert.match(bloco, /\n    permissions:\n      contents: read\n/);
  assert.match(bloco, /run: bash scripts\/ensaio-restauracao\.sh/);
  assert.match(bloco, /persist-credentials: false/);
  assert.match(texto, /\n    needs: \[escopo, testes-parte, rust, web, ensaio-restauracao\]\n/);
  assert.match(texto, /ENSAIO: \$\{\{ needs\.ensaio-restauracao\.result \}\}/);
  assert.match(texto, /\[ "\$ENSAIO" != "\$SUCESSO" \]/);
});
