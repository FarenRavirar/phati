// Testes do rerun-implantar-gate. A consulta ao GitHub é injetada: nenhum teste faz rede.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { decidir } = require('./rerun-implantar-gate.js');

const consultaDe = (nome) => () => nome;
const consultaFalha = () => {
  throw new Error('sem rede');
};

test('feliz: rerun de run do workflow de CI passa sem pergunta', () => {
  const consultados = [];
  const v = decidir('gh run rerun 123456789', (args) => {
    consultados.push(args);
    return 'ci';
  });
  assert.equal(v, null);
  assert.deepEqual(consultados, [['123456789']]);
});

test('feliz: rerun de job de CI passa sem pergunta (consulta por --job)', () => {
  const consultados = [];
  const v = decidir('gh run rerun --job 987654', (args) => {
    consultados.push(args);
    return 'ci';
  });
  assert.equal(v, null);
  assert.deepEqual(consultados, [['--job', '987654']]);
});

test('feliz: comando que não é gh run rerun passa e não consulta nada', () => {
  let chamou = false;
  const v = decidir('gh run view 123456789', () => {
    chamou = true;
    return 'implantar';
  });
  assert.equal(v, null);
  assert.equal(chamou, false);
});

test('infeliz: rerun de run do workflow implantar pergunta (ask, motivo de deploy)', () => {
  const v = decidir('gh run rerun 123456789', consultaDe('implantar'));
  assert.ok(v);
  assert.match(v.motivo, /rerun do workflow implantar é deploy/);
});

test('infeliz: rerun de job do implantar também pergunta', () => {
  const v = decidir('rtk gh run rerun --job 555 ', consultaDe('implantar'));
  assert.ok(v);
});

test('infeliz: consulta ao GitHub falha, então pergunta (na dúvida, pergunta)', () => {
  const v = decidir('gh run rerun 123456789', consultaFalha);
  assert.ok(v);
  assert.match(v.motivo, /consulta ao workflow falhou \(sem rede\)/);
});

test('infeliz: rerun sem id de run ou job pergunta', () => {
  const v = decidir('gh run rerun', () => 'ci');
  assert.ok(v);
  assert.match(v.motivo, /sem id de run ou job/);
});

test('feliz: gh api …/actions/runs/<id>/rerun de workflow de CI passa e consulta o run', () => {
  const consultados = [];
  const v = decidir('gh api -X POST repos/o/r/actions/runs/123456/rerun', (args) => {
    consultados.push(args);
    return 'ci';
  });
  assert.equal(v, null);
  assert.deepEqual(consultados, [['123456']]);
});

test('infeliz: gh api …/actions/runs/<id>/rerun-failed-jobs do implantar pergunta', () => {
  const v = decidir('gh api -X POST repos/o/r/actions/runs/123456/rerun-failed-jobs', consultaDe('implantar'));
  assert.ok(v);
  assert.match(v.motivo, /rerun do workflow implantar é deploy/);
});

test('feliz: gh api …/actions/jobs/<id>/rerun de CI passa e consulta por --job', () => {
  const consultados = [];
  const v = decidir('gh api -X POST repos/o/r/actions/jobs/987654/rerun', (args) => {
    consultados.push(args);
    return 'ci';
  });
  assert.equal(v, null);
  assert.deepEqual(consultados, [['--job', '987654']]);
});

test('infeliz: gh api …/actions/jobs/<id>/rerun de implantar pergunta', () => {
  const v = decidir('gh api -X POST repos/o/r/actions/jobs/987654/rerun', consultaDe('implantar'));
  assert.ok(v);
});

test('infeliz: gh api de rerun com consulta falhando pergunta (na dúvida, pergunta)', () => {
  const v = decidir('gh api -X POST repos/o/r/actions/jobs/987654/rerun', consultaFalha);
  assert.ok(v);
  assert.match(v.motivo, /consulta ao workflow falhou/);
});

test('feliz: gh api que não é rerun (ex.: GET de run) passa sem consultar', () => {
  let chamou = false;
  const v = decidir('gh api repos/o/r/actions/runs/123456', () => {
    chamou = true;
    return 'implantar';
  });
  assert.equal(v, null);
  assert.equal(chamou, false);
});
