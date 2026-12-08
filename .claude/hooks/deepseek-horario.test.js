'use strict';
// Testes da regra única do pico DeepSeek: cálculo das janelas, feriados, config
// (inclusive ausente/quebrada) e o CLI que o wrapper usa. Fonte única comum ao
// hook executor-padrao-gate e ao wrapper phati-executor-deepseek.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const horario = require('./deepseek-horario.js');

const CLI = path.join(__dirname, 'deepseek-horario.js');

const CONFIG = {
  pico_utc: [[1, 4], [6, 10]],
  dias_uteis: [1, 2, 3, 4, 5],
  feriados: { 2027: ['2027-01-01'] },
};

// Config temporária apontada por PHATI_DEEPSEEK_HORARIO; `conteudo` undefined =
// arquivo ausente. Devolve o resultado de `fn` e restaura o ambiente.
function comConfig(conteudo, fn) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'deepseek-horario-'));
  const arquivo = path.join(pasta, 'config.json');
  if (conteudo !== undefined) fs.writeFileSync(arquivo, conteudo);
  const anterior = process.env.PHATI_DEEPSEEK_HORARIO;
  process.env.PHATI_DEEPSEEK_HORARIO = arquivo;
  try {
    return fn(arquivo);
  } finally {
    if (anterior === undefined) delete process.env.PHATI_DEEPSEEK_HORARIO;
    else process.env.PHATI_DEEPSEEK_HORARIO = anterior;
    fs.rmSync(pasta, { recursive: true, force: true });
  }
}

test('calcularJanelaPico cobre as bordas das duas janelas num dia útil', () => {
  const casos = [
    ['2026-12-02T00:59:59Z', null],
    ['2026-12-02T01:00:00Z', '2026-12-02T01'],
    ['2026-12-02T03:59:59Z', '2026-12-02T01'],
    ['2026-12-02T04:00:00Z', null],
    ['2026-12-02T05:59:59Z', null],
    ['2026-12-02T06:00:00Z', '2026-12-02T06'],
    ['2026-12-02T09:59:59Z', '2026-12-02T06'],
    ['2026-12-02T10:00:00Z', null],
  ];
  for (const [iso, esperado] of casos) {
    const janela = horario.calcularJanelaPico(iso, CONFIG);
    assert.equal(janela && janela.id, esperado, iso);
  }
});

test('calcularJanelaPico: sábado, domingo e feriado são off-peak; dia útil vizinho em pico é pico', () => {
  assert.equal(horario.calcularJanelaPico('2026-12-05T06:00:00Z', CONFIG), null); // sábado
  assert.equal(horario.calcularJanelaPico('2026-12-06T06:00:00Z', CONFIG), null); // domingo
  assert.equal(horario.calcularJanelaPico('2027-01-01T06:00:00Z', CONFIG), null); // feriado (sexta)
  assert.equal(horario.calcularJanelaPico('2027-01-04T06:00:00Z', CONFIG).id, '2027-01-04T06'); // segunda
});

test('calcularJanelaPico: ISO inválido não lança e cai no instante atual', () => {
  const janela = horario.calcularJanelaPico('não-é-data', CONFIG);
  assert.ok(janela === null || /T(01|06)$/.test(janela.id));
});

test('carregarConfig lê a fonte apontada e respeita janela e feriado próprios', () => {
  comConfig(JSON.stringify({ pico_utc: [[2, 3]], dias_uteis: [3], feriados: { 2027: ['2027-01-06'] } }), () => {
    const cfg = horario.carregarConfig();
    assert.deepEqual(cfg.pico_utc, [[2, 3]]);
    assert.deepEqual(cfg.dias_uteis, [3]);
    assert.equal(horario.calcularJanelaPico('2026-12-02T02:30:00Z').id, '2026-12-02T02'); // quarta, pico
    assert.equal(horario.calcularJanelaPico('2026-12-02T03:00:00Z'), null); // fim da janela
    assert.equal(horario.calcularJanelaPico('2027-01-06T02:30:00Z'), null); // feriado (quarta)
  });
});

test('carregarConfig com config ilegível, quebrada ou sem janela cai no padrão conservador', () => {
  for (const conteudo of [undefined, '{quebrado', JSON.stringify({ pico_utc: [], dias_uteis: [] })]) {
    comConfig(conteudo, () => {
      const cfg = horario.carregarConfig();
      assert.deepEqual(cfg.pico_utc, [[1, 4], [6, 10]], String(conteudo));
      assert.deepEqual(cfg.feriados, {}, String(conteudo));
      assert.ok(horario.calcularJanelaPico('2026-12-02T06:00:00Z'), String(conteudo)); // dia útil em pico pede
      assert.equal(horario.calcularJanelaPico('2026-12-05T06:00:00Z'), null, String(conteudo)); // sábado não
    });
  }
});

test('CLI imprime o id e sai 0 no pico; sai 1 sem saída fora do pico', () => {
  comConfig(JSON.stringify(CONFIG), (arquivo) => {
    const env = { ...process.env, PHATI_DEEPSEEK_HORARIO: arquivo };
    const pico = spawnSync(process.execPath, [CLI, '2026-12-02T06:00:00Z'], { encoding: 'utf8', env });
    assert.equal(pico.status, 0);
    assert.equal(pico.stdout, '2026-12-02T06');
    const fora = spawnSync(process.execPath, [CLI, '2026-12-02T05:00:00Z'], { encoding: 'utf8', env });
    assert.equal(fora.status, 1);
    assert.equal(fora.stdout, '');
  });
});
